#!/usr/bin/python3 -I
"""Run one command with a DATABASE_URL that holds no password. Needs Python 3.11 or newer.

Prisma's schema engine accepts its connection string only as a process argument, and /proc/<pid>/cmdline is
readable by every local account. This wrapper keeps the password out of the command it starts:

    DATABASE_URL=<real URL> database-auth-relay.py <runtime directory> <absolute command> [argument ...]

It listens on a Unix socket in a fresh 0700 directory, gives the command a DATABASE_URL that names that socket and
has no password, and answers the PostgreSQL SCRAM-SHA-256 exchange itself for each connection. After the login it
copies bytes. The real URL stays in this process's memory and environment (/proc/<pid>/environ, owner only).

What a login guarantees: the server answered with a SCRAM-SHA-256 signature that needs the stored verifier of this
password. AuthenticationOk without that proof, and every other method, is refused; after an error from the server
nothing more is passed on. What it does NOT guarantee: that
the server is the other end of this TCP connection. The certificate is not checked and there is no channel binding, so
someone on the network path can forward the exchange and then own the session. With sslmode absent, disable or prefer
that is equally true of Prisma's engine. With sslmode=require against a hostssl line the engine would notice (it uses
SCRAM-SHA-256-PLUS), so this relay refuses sslmode=require instead of being weaker.

Fail closed: anything not understood stops the login, and the real URL is never handed over as a fallback.
No message printed here contains the URL or the password. Exit code: the command's; 128+n if it died of signal n;
78 for a refused configuration or a command that cannot be started.
"""
import sys

if sys.version_info < (3, 11):
    print("database-auth-relay: refused: Python 3.11 or newer is required", file=sys.stderr)
    sys.exit(78)

import asyncio
import base64
import contextlib
import hashlib
import hmac
import os
import re
import secrets
import signal
import socket
import ssl
import stat
import struct
import tempfile
from urllib.parse import parse_qsl, unquote, urlencode, urlsplit

PROTOCOL_3, SSL_REQUEST, GSS_REQUEST = 196608, 80877103, 80877104
CONNECT_TIMEOUT = 10  # seconds, one address of the database server
LOGIN_TIMEOUT = 20  # seconds, one connection from the client's first byte to AuthenticationOk
KEEPALIVE = ((socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1), (socket.IPPROTO_TCP, socket.TCP_KEEPIDLE, 60),
             (socket.IPPROTO_TCP, socket.TCP_KEEPINTVL, 15), (socket.IPPROTO_TCP, socket.TCP_KEEPCNT, 4))
PASS_THROUGH = {"schema", "connection_limit", "connect_timeout", "pool_timeout", "socket_timeout",
                "application_name", "options", "pgbouncer", "statement_cache_size"}
# RFC 5802 server-first-message without extensions: a mandatory extension (m=) must fail the login.
SERVER_FIRST = re.compile(rb"r=([\x21-\x2b\x2d-\x7e]+),s=([A-Za-z0-9+/]+={0,2}),i=([1-9][0-9]{0,6})")


class Refused(Exception):
    pass


def say(text):
    print(f"database-auth-relay: {text}", file=sys.stderr, flush=True)


def parse_url(url):
    """Return (host, port, user, password, sslmode, parts of the URL that the command may see)."""
    try:
        u = urlsplit(url)
        port = u.port or 5432
        query = parse_qsl(u.query, keep_blank_values=True, strict_parsing=bool(u.query))
    except ValueError:
        raise Refused("DATABASE_URL cannot be parsed") from None
    if u.scheme not in ("postgresql", "postgres") or not (u.hostname and u.username and u.password):
        raise Refused("DATABASE_URL must be a PostgreSQL URL with host, user and password")
    if u.fragment or len(dict(query)) != len(query):
        raise Refused("DATABASE_URL has a fragment or a repeated parameter")
    if any(k not in PASS_THROUGH and k != "sslmode" for k, _ in query):
        raise Refused("DATABASE_URL has a parameter this relay does not support")
    sslmode = dict(query).get("sslmode", "prefer")
    if sslmode == "require":
        raise Refused("sslmode=require is not supported: this relay has no channel binding")
    if sslmode not in ("disable", "prefer"):
        raise Refused("DATABASE_URL has an sslmode this relay does not support")
    password = unquote(u.password)
    if not password.isascii() or not password.isprintable():
        raise Refused("the password must be printable ASCII")  # no SASLprep here
    keep = [(k, v) for k, v in query if k != "sslmode"]
    return u.hostname, port, unquote(u.username), password, sslmode, (u.username, port, u.path, keep)


def command_environment(url, password, parts, directory):
    """The caller's environment without any copy of the password, plus a DATABASE_URL that names the socket."""
    user, port, path, keep = parts
    local = f"postgresql://{user}@localhost:{port}{path}?" + urlencode(keep + [("host", directory), ("sslmode", "disable")])
    copies = (url, password, urlsplit(url).password)
    if any(c in text for c in copies for text in (local, unquote(local))):
        raise Refused("the password also occurs in another part of DATABASE_URL")
    dropped = sorted(k for k, v in os.environ.items() if k != "DATABASE_URL" and any(c in v for c in copies))
    if dropped:
        say("not passed to the command, they contain the password: " + " ".join(dropped))
    return {**{k: v for k, v in os.environ.items() if k not in dropped}, "DATABASE_URL": local}


def message(kind, body):
    return kind + struct.pack("!I", len(body) + 4) + body


async def read_message(reader):
    head = await reader.readexactly(5)
    size = struct.unpack("!I", head[1:])[0]
    if not 4 <= size <= 1 << 20:
        raise Refused("unexpected message size during login")
    return head[:1], await reader.readexactly(size - 4)


async def connect_tcp(host, port):
    loop = asyncio.get_running_loop()
    failure = OSError()
    for family, kind, protocol, _, address in await loop.getaddrinfo(host, port, type=socket.SOCK_STREAM):
        sock = socket.socket(family, kind, protocol)
        try:
            sock.setblocking(False)
            for option in KEEPALIVE:  # the engine's own socket is local now, so only this one can notice a dead host
                sock.setsockopt(*option)
            await asyncio.wait_for(loop.sock_connect(sock, address), CONNECT_TIMEOUT)
            return sock
        except OSError as error:  # includes TimeoutError
            sock.close()
            failure = error
        except BaseException:
            sock.close()
            raise
    raise failure


async def connect_upstream(host, port, sslmode):
    loop = asyncio.get_running_loop()
    sock = await connect_tcp(host, port)
    try:
        context = None
        if sslmode != "disable":
            await loop.sock_sendall(sock, struct.pack("!II", 8, SSL_REQUEST))
            # Exactly one byte. Anything sent early stays in the socket and breaks the TLS handshake (CVE-2021-23222).
            answer = await loop.sock_recv(sock, 1)
            if answer == b"S":
                # As the engine does for prefer: encryption without certificate verification.
                context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
                context.check_hostname, context.verify_mode = False, ssl.CERT_NONE
            elif answer != b"N":
                raise Refused("the server did not answer the TLS request with yes or no")
        return await asyncio.open_connection(sock=sock, ssl=context, server_hostname=host if context else None)
    except BaseException:
        sock.close()
        raise


async def scram(reader, writer, password, mechanisms):
    """RFC 5802/7677 client without channel binding. Returns the message after the server's proof, or its error."""
    if b"SCRAM-SHA-256" not in mechanisms.split(b"\0"):
        raise Refused("the server does not offer SCRAM-SHA-256")
    nonce = base64.b64encode(secrets.token_bytes(18))
    first = b"n=,r=" + nonce
    writer.write(message(b"p", b"SCRAM-SHA-256\0" + struct.pack("!I", len(first) + 3) + b"n,," + first))
    kind, body = await read_message(reader)
    if kind == b"E":
        return kind, body
    if kind != b"R" or body[:4] != struct.pack("!I", 11):
        raise Refused("unexpected SCRAM answer")
    server_first = body[4:]
    fields = SERVER_FIRST.fullmatch(server_first)
    if not fields or not fields[1].startswith(nonce) or fields[1] == nonce:
        raise Refused("unexpected SCRAM parameters")
    rounds = int(fields[3])
    if not 4096 <= rounds <= 1000000:
        raise Refused("the SCRAM iteration count is outside 4096..1000000")
    salted = hashlib.pbkdf2_hmac("sha256", password.encode(), base64.b64decode(fields[2]), rounds)
    sign = lambda key, data: hmac.new(key, data, hashlib.sha256).digest()
    client_key = sign(salted, b"Client Key")
    bare = b"c=biws,r=" + fields[1]
    transcript = b",".join((first, server_first, bare))
    signature = sign(hashlib.sha256(client_key).digest(), transcript)
    proof = bytes(a ^ b for a, b in zip(client_key, signature))
    writer.write(message(b"p", bare + b",p=" + base64.b64encode(proof)))
    kind, body = await read_message(reader)
    if kind == b"E":
        return kind, body
    expected = b"v=" + base64.b64encode(sign(sign(salted, b"Server Key"), transcript))
    if kind != b"R" or body[:4] != struct.pack("!I", 12) or not hmac.compare_digest(body[4:], expected):
        raise Refused("the server did not prove the password")
    kind, body = await read_message(reader)
    if kind != b"E" and (kind, body) != (b"R", struct.pack("!I", 0)):
        raise Refused("unexpected message after the SCRAM exchange")
    return kind, body


def peer_uid(sock):
    return struct.unpack("3i", sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[1]


async def login(reader, writer, opened, host, port, user, password, sslmode):
    """Take the client's startup message, log in to the server, tell the client the result. Return the server's reader, or
    None after an error."""
    if peer_uid(writer.get_extra_info("socket")) != os.geteuid():
        raise Refused("a different account connected")
    while True:
        size, code = struct.unpack("!II", await reader.readexactly(8))
        if code not in (SSL_REQUEST, GSS_REQUEST):
            break
        writer.write(b"N")
    if code != PROTOCOL_3 or not 8 < size <= 10000:
        raise Refused("unexpected startup message")  # includes CancelRequest
    startup = await reader.readexactly(size - 8)
    fields = startup.split(b"\0")
    if dict(zip(fields[::2], fields[1::2])).get(b"user") != user.encode():
        raise Refused("unexpected database user")
    up_reader, upstream = await connect_upstream(host, port, sslmode)
    opened.append(upstream)
    upstream.write(struct.pack("!II", size, code) + startup)
    kind, body = await read_message(up_reader)
    if kind == b"R" and body[:4] == struct.pack("!I", 10):
        kind, body = await scram(up_reader, upstream, password, body[4:])
    elif kind != b"E":  # AuthenticationOk too: a server that asks for no proof has not given one either
        raise Refused("the server did not ask for SCRAM-SHA-256")
    writer.write(message(kind, body))  # AuthenticationOk, or the server's own error text
    await writer.drain()
    return up_reader if kind == b"R" else None  # after an error this server has proved nothing: close, do not copy


async def copy(reader, writer):
    while data := await reader.read(65536):
        writer.write(data)
        await writer.drain()


async def serve(reader, writer, *target):
    opened = [writer]
    try:
        up_reader = await asyncio.wait_for(login(reader, writer, opened, *target), LOGIN_TIMEOUT)
        if up_reader is None:
            return
        tasks = [asyncio.create_task(copy(reader, opened[1])), asyncio.create_task(copy(up_reader, writer))]
        _, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
    except Refused as error:
        say(f"refused: {error}")
    except TimeoutError:
        say(f"login to the database not finished in time ({CONNECT_TIMEOUT} s to connect, {LOGIN_TIMEOUT} s in all)")
    except (OSError, EOFError, ValueError) as error:
        say(f"connection to the database failed: {type(error).__name__}")
    finally:
        for w in opened:
            w.close()


async def run(runtime, command):
    url = os.environ.get("DATABASE_URL", "")
    host, port, user, password, sslmode, parts = parse_url(url)
    where = os.stat(runtime)
    if not stat.S_ISDIR(where.st_mode) or where.st_uid not in (0, os.geteuid()) or where.st_mode & 0o022:
        raise Refused("the runtime directory must belong to root and be writable by its owner only")
    # Signals are kept from here on, so that none can end this process and leave the command behind.
    child, received = None, []

    def forward(number):
        received.append(number)
        if child:
            with contextlib.suppress(ProcessLookupError):
                child.send_signal(number)

    for number in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        asyncio.get_running_loop().add_signal_handler(number, forward, number)
    old_umask = os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix="db-auth-relay.", dir=runtime) as directory:
        server = await asyncio.start_unix_server(
            lambda r, w: serve(r, w, host, port, user, password, sslmode), f"{directory}/.s.PGSQL.{port}")
        os.umask(old_umask)
        environment = command_environment(url, password, parts, directory)
        say(f'the database is at {host}:{port}; "localhost:{port}" in the output below is this relay\'s local socket')
        if received:
            return 128 + received[0]
        started = await asyncio.create_subprocess_exec(*command, env=environment)
        early, child = list(received), started
        for number in early:
            with contextlib.suppress(ProcessLookupError):
                child.send_signal(number)
        code = await child.wait()
        server.close()
    return code if code >= 0 else 128 - code


def main(arguments):
    if len(arguments) < 2 or not all(map(os.path.isabs, arguments[:2])):
        say("usage: database-auth-relay.py <runtime directory> <absolute command> [argument ...]")
        return 78
    try:
        return asyncio.run(run(arguments[0], arguments[1:]))
    except Refused as error:
        say(f"refused: {error}")
    except (OSError, ValueError) as error:  # ValueError includes UnicodeError
        say(f"cannot start the command: {type(error).__name__}")
    return 78


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
