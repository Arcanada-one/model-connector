"""Database auth relay against a fake PostgreSQL server in this process; made-up values, no real database."""
import asyncio
import base64
import hashlib
import hmac
import importlib.util
import json
import os
from pathlib import Path
import secrets
import socket
import ssl
import struct
import subprocess
import tempfile
import threading
import time
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parent
RELAY = HERE / 'database-auth-relay.py'
spec = importlib.util.spec_from_file_location('database_auth_relay', RELAY)
relay = importlib.util.module_from_spec(spec)
spec.loader.exec_module(relay)

PASSWORD = 'MARKERpa=ss,w0rd'
SERVER_ERROR = b'SFATAL\0C57P03\0Mnot now\0\0'
READY = b'S' + struct.pack('!I', 24) + b'server_version\x0018.4\0' + b'Z\0\0\0\x05I'

# Stand-in for the schema engine: logs in over the socket that DATABASE_URL names and reports what it got.
CLIENT = r'''
import json, os, socket, struct, sys
from urllib.parse import parse_qsl, unquote, urlsplit
u = urlsplit(os.environ["DATABASE_URL"]); q = dict(parse_qsl(u.query)); path = f"{q['host']}/.s.PGSQL.{u.port}"
mode = [oct(os.stat(p).st_mode & 0o777) for p in (q["host"], path)]
s = socket.socket(socket.AF_UNIX); s.settimeout(8); s.connect(path)
body = struct.pack("!I", 196608) + b"user\0" + unquote(u.username).encode() + b"\0database\0" + u.path[1:].encode() + b"\0\0"
s.sendall(struct.pack("!I", len(body) + 4) + body); f = s.makefile("rb"); kinds = ""; error = ""
while True:
    head = f.read(5)
    if len(head) < 5: break
    data = f.read(struct.unpack("!I", head[1:])[0] - 4); kinds += head[:1].decode()
    if head[:1] == b"E": error = data.replace(b"\0", b"|").decode()
    if head[:1] in b"EZ": break
print(json.dumps({"kinds": kinds, "error": error, "mode": mode}))
sys.exit(0 if kinds.endswith("Z") else 1)
'''


def message(kind, body):
    return kind + struct.pack('!I', len(body) + 4) + body


def auth(code, body=b''):
    return message(b'R', struct.pack('!I', code) + body)


def sign(key, data):
    return hmac.new(key, data, hashlib.sha256).digest()


def proofs(password, salt, rounds, transcript):
    """RFC 5802: (client proof, server signature), both base64."""
    salted = hashlib.pbkdf2_hmac('sha256', password.encode(), salt, rounds)
    client = sign(salted, b'Client Key')
    signature = sign(hashlib.sha256(client).digest(), transcript)
    return (base64.b64encode(bytes(a ^ b for a, b in zip(client, signature))),
            base64.b64encode(sign(sign(salted, b'Server Key'), transcript)))


class Server:
    """One behaviour of a PostgreSQL server, named by `mode`."""

    def __init__(self, test, mode='normal', tls=None, rounds=4096):
        self.mode, self.tls, self.rounds, self.log = mode, tls, rounds, []
        self.listener = socket.create_server(('127.0.0.1', 0))
        self.port = self.listener.getsockname()[1]
        test.addCleanup(self.listener.close)
        threading.Thread(target=self.accept, daemon=True).start()

    def accept(self):
        while True:
            try:
                connection, _ = self.listener.accept()
            except OSError:
                return
            threading.Thread(target=self.handle, args=(connection,), daemon=True).start()

    def handle(self, connection):
        connection.settimeout(8)
        self.log.append('connect')
        try:
            self.talk(connection)
        except (OSError, EOFError, struct.error, ValueError) as error:
            self.log.append(type(error).__name__)
        finally:
            connection.close()

    @staticmethod
    def exactly(connection, size):
        data = b''
        while len(data) < size:
            part = connection.recv(size - len(data))
            if not part:
                raise EOFError
            data += part
        return data

    def receive(self, connection):
        head = self.exactly(connection, 5)
        return self.exactly(connection, struct.unpack('!I', head[1:])[0] - 4)

    def talk(self, c):
        if self.mode == 'silent':
            c.recv(1)
            time.sleep(6)
            return
        size, code = struct.unpack('!II', self.exactly(c, 8))
        if code == 80877103:
            if self.mode == 'tls-error':
                c.sendall(message(b'E', b'SFATAL\0Mfake\0\0'))
                return
            if self.tls:
                c.sendall(b'S' + (auth(0) + READY if self.mode == 'early-plaintext' else b''))
                with self.tls.wrap_socket(c, server_side=True) as protected:
                    self.log.append('tls')
                    self.session(protected, *struct.unpack('!II', self.exactly(protected, 8)))
                return
            c.sendall(b'N')
            size, code = struct.unpack('!II', self.exactly(c, 8))
        self.session(c, size, code)

    def session(self, c, size, code):
        if code != 196608:
            raise ValueError(code)
        self.exactly(c, size - 8)
        if self.mode == 'error-then-ok':
            c.sendall(message(b'E', SERVER_ERROR) + auth(0) + READY)
            return
        if self.mode in ('size-3', 'size-above-1-MiB'):
            c.sendall(b'R' + struct.pack('!I', 3 if self.mode == 'size-3' else (1 << 20) + 1))
            c.recv(1)
            return
        if self.mode in ('no-authentication', 'cleartext', 'md5'):
            c.sendall({'no-authentication': auth(0) + READY, 'cleartext': auth(3), 'md5': auth(5, b'salt')}[self.mode])
            answer = c.recv(200)
            self.log.append('answered' if answer else 'closed')
            return
        c.sendall(auth(10, b'SCRAM-SHA-256\0\0'))
        name, rest = self.receive(c).split(b'\0', 1)
        bare = rest[4:].removeprefix(b'n,,')
        self.log.append(name.decode())
        salt, nonce = secrets.token_bytes(16), bare.split(b'r=', 1)[1] + b'server'
        if self.mode == 'own-nonce':
            nonce = nonce.removesuffix(b'server')
        if self.mode == 'foreign-nonce':
            nonce = b'x' + nonce
        first = b'r=' + nonce + b',s=' + base64.b64encode(salt) + b',i=%d' % self.rounds
        if self.mode == 'mandatory-extension':
            first = b'm=unknown,' + first
        c.sendall(auth(11, first))
        final, proof = self.receive(c).rsplit(b',p=', 1)
        self.log.append('proof-received')
        if self.mode == 'error-after-proof-then-ok':
            c.sendall(message(b'E', SERVER_ERROR) + auth(0) + READY)
            return
        expected, signature = proofs(PASSWORD, salt, self.rounds, b','.join((bare, first, final)))
        if proof != expected:
            c.sendall(message(b'E', b'SFATAL\0C28P01\0Mpassword authentication failed\0\0'))
            return
        self.log.append('proof-ok')
        if self.mode == 'wrong-signature':
            signature = base64.b64encode(b'0' * 32)
        c.sendall(auth(12, b'v=' + signature) + auth(0) + READY)
        c.recv(1)


class RelayCase(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.runtime = Path(temporary.name)

    def url(self, port, extra='', password=PASSWORD):
        return f'postgresql://mig:{password}@127.0.0.1:{port}/db{extra}'

    def relay(self, url, *command, env=None, runtime=None):
        """Run the relay as the broker does. Whatever happens, the output holds neither the password nor the URL."""
        command = command or ('/usr/bin/python3', '-I', '-c', CLIENT)
        result = subprocess.run(
            ['/usr/bin/python3', '-I', str(RELAY), str(runtime or self.runtime), *command],
            env={'PATH': '/usr/bin:/bin', 'DATABASE_URL': url, **(env or {})}, capture_output=True, text=True, timeout=15)
        for secret in {'MARKER', url} - {''}:
            self.assertNotIn(secret, result.stdout + result.stderr)
        self.assertNotIn('Traceback', result.stderr)
        self.assertEqual([p.name for p in self.runtime.glob('db-auth-relay.*')], [])
        return result

    def certificate(self):
        base = self.runtime / 'server'
        subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=fake',
                        '-keyout', f'{base}.key', '-out', f'{base}.crt'], check=True, capture_output=True)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(f'{base}.crt', f'{base}.key')
        return context


class LoginTests(RelayCase):
    def refused(self, server, reason, extra=''):
        result = self.relay(self.url(server.port, extra))
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertNotIn('R', json.loads(result.stdout)['kinds'])
        self.assertIn(reason, result.stderr)

    def test_fake_server_reproduces_rfc_7677_vector(self):
        nonce = 'rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0'
        transcript = f'n=user,r=rOprNGfwEbeRWgbNEkqO,r={nonce},s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096,c=biws,r={nonce}'
        self.assertEqual(proofs('pencil', base64.b64decode('W22ZaJ0SNY7soEsUEjb6gQ=='), 4096, transcript.encode()),
                         (b'dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=', b'6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4='))

    def test_correct_login_over_private_socket(self):
        server = Server(self)
        result = self.relay(self.url(server.port, '?connect_timeout=0&schema=public'))
        self.assertEqual(result.returncode, 0, result.stderr)
        answer = json.loads(result.stdout)
        self.assertEqual(answer['kinds'], 'RSZ')
        self.assertEqual(answer['mode'], ['0o700', '0o700'])
        self.assertIn('proof-ok', server.log)
        self.assertIn(f'the database is at 127.0.0.1:{server.port}', result.stderr)
        self.assertIn("is this relay's local socket", result.stderr)

    def test_correct_login_over_tls(self):
        server = Server(self, tls=self.certificate())
        result = self.relay(self.url(server.port))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(server.log[:5], ['connect', 'tls', 'SCRAM-SHA-256', 'proof-received', 'proof-ok'])

    def test_wrong_password_passes_the_servers_own_error(self):
        result = self.relay(self.url(Server(self).port, password='MARKERwrong'))
        self.assertEqual(result.returncode, 1)
        self.assertIn('password authentication failed', json.loads(result.stdout)['error'])

    def test_server_that_skips_authentication_is_refused(self):
        self.refused(Server(self, 'no-authentication'), 'did not ask for SCRAM-SHA-256')

    def test_server_with_wrong_signature_is_refused(self):
        self.refused(Server(self, 'wrong-signature'), 'did not prove the password')

    def test_other_methods_get_no_answer(self):
        for mode in ('cleartext', 'md5'):
            with self.subTest(mode):
                server = Server(self, mode)
                self.refused(server, 'did not ask for SCRAM-SHA-256')
                self.assertNotIn('answered', server.log)

    def test_mandatory_scram_extension_is_refused(self):
        self.refused(Server(self, 'mandatory-extension'), 'unexpected SCRAM parameters')

    def test_iteration_count_outside_limits_is_named(self):
        self.refused(Server(self, rounds=4095), 'iteration count')

    def test_iteration_count_above_the_limit_is_named(self):
        self.refused(Server(self, rounds=1000001), 'iteration count')

    def test_server_nonce_must_extend_ours(self):
        for mode in ('foreign-nonce', 'own-nonce'):
            with self.subTest(mode):
                server = Server(self, mode)
                self.refused(server, 'unexpected SCRAM parameters')
                self.assertNotIn('proof-received', server.log)

    def test_message_size_outside_limits_is_refused(self):
        for mode in ('size-3', 'size-above-1-MiB'):
            with self.subTest(mode):
                self.refused(Server(self, mode), 'unexpected message size during login')

    def test_plaintext_sent_before_tls_is_not_taken_as_protected(self):
        self.refused(Server(self, 'early-plaintext', tls=self.certificate()), 'connection to the database failed: SSLError')

    def test_error_to_tls_request_is_not_reported_as_missing_tls(self):
        self.refused(Server(self, 'tls-error'), 'did not answer the TLS request with yes or no')


class ConfigurationTests(RelayCase):
    def test_unsupported_urls_exit_78_before_the_command_starts(self):
        started = self.runtime / 'started'
        for name, url, reason in (
                ('unknown parameter', self.url(1, '?channel_binding=require'), 'parameter this relay does not support'),
                ('certificate parameter', self.url(1, '?sslcert=x'), 'parameter this relay does not support'),
                ('sslmode require', self.url(1, '?sslmode=require'), 'no channel binding'),
                ('sslmode verify-full', self.url(1, '?sslmode=verify-full'), 'sslmode'),
                ('repeated parameter', self.url(1, '?schema=a&schema=b'), 'repeated parameter'),
                ('fragment', self.url(1, '#x'), 'fragment'),
                ('no password', 'postgresql://mig@127.0.0.1/db', 'host, user and password'),
                ('other database', 'mysql://mig:MARKERx@127.0.0.1/db', 'PostgreSQL URL'),
                ('bad port', 'postgresql://mig:MARKERx@127.0.0.1:x/db', 'cannot be parsed'),
                ('non-ASCII password', self.url(1, password='MARKER%C3%A9'), 'printable ASCII'),
                ('password also in the user name', 'postgresql://MARKERx:MARKERx@127.0.0.1/db', 'also occurs'),
                ('empty', '', 'host, user and password')):
            with self.subTest(name):
                result = self.relay(url, '/usr/bin/touch', str(started))
                self.assertEqual(result.returncode, 78)
                self.assertIn(reason, result.stderr)
                self.assertFalse(started.exists())

    def test_sslmode_disable_never_asks_for_tls(self):
        server = Server(self, tls=self.certificate())
        self.assertEqual(self.relay(self.url(server.port, '?sslmode=disable')).returncode, 0)
        self.assertNotIn('tls', server.log)

    def test_start_errors_are_one_line_and_exit_78(self):
        for name, command, runtime in (('missing command', '/nonexistent/command', None),
                                       ('missing directory', '/bin/true', '/nonexistent/directory')):
            with self.subTest(name):
                result = self.relay(self.url(1), command, runtime=runtime)
                self.assertEqual(result.returncode, 78)
                self.assertIn('cannot start the command: FileNotFoundError', result.stderr)

    def test_runtime_directory_writable_by_others_is_refused(self):
        shared = self.runtime / 'shared'
        shared.mkdir()
        shared.chmod(0o777)
        result = self.relay(self.url(1), '/bin/true', runtime=shared, env={'RELAY_RUNTIME_DIR': str(self.runtime)})
        self.assertEqual(result.returncode, 78)
        self.assertIn('runtime directory', result.stderr)

    def test_old_python_is_refused_before_anything_else(self):
        source = RELAY.read_text(encoding='utf-8')
        code = "import sys\nsys.version_info = (3, 10, 9)\nexec(compile(sys.stdin.read(), 'relay', 'exec'))"
        result = subprocess.run(['/usr/bin/python3', '-I', '-c', code], input=source, capture_output=True, text=True, timeout=5)
        self.assertEqual((result.returncode, result.stderr),
                         (78, 'database-auth-relay: refused: Python 3.11 or newer is required\n'))


class CommandTests(RelayCase):
    def test_command_sees_no_copy_of_the_password(self):
        url = self.url(5499, '?schema=public', password='MARKER%3Dx')
        result = self.relay(url, '/usr/bin/python3', '-I', '-c', 'import json, os; print(json.dumps(dict(os.environ)))'.replace(
            'dict(os.environ)', '{k: v.replace("MARKER", "LEAK") for k, v in os.environ.items()}'),
            env={'DIRECT_URL': url, 'PGPASSWORD': 'MARKER=x', 'OTHER_URL': 'redis://:MARKER%3Dx@h', 'KEPT': 'yes'})
        self.assertEqual(result.returncode, 0, result.stderr)
        seen = json.loads(result.stdout)
        self.assertNotIn('LEAK', result.stdout)
        self.assertEqual(seen['KEPT'], 'yes')
        self.assertRegex(seen['DATABASE_URL'], r'^postgresql://mig@localhost:5499/db\?schema=public&host=\S+db-auth-relay\.\S+&sslmode=disable$')
        self.assertIn('they contain the password: DIRECT_URL OTHER_URL PGPASSWORD\n', result.stderr)

    def test_short_password_is_not_left_in_another_variable(self):
        result = self.relay(self.url(5499, password='MARKER7'), '/usr/bin/env', env={'PGPASSWORD': 'MARKER7', 'KEPT': 'yes'})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('KEPT=yes', result.stdout)
        self.assertIn('they contain the password: PGPASSWORD\n', result.stderr)

    def test_exit_code_and_signal_death_are_passed_on(self):
        self.assertEqual(self.relay(self.url(1), '/bin/sh', '-c', 'exit 7').returncode, 7)
        self.assertEqual(self.relay(self.url(1), '/bin/sh', '-c', 'kill -9 $$').returncode, 137)

    def test_sigterm_at_any_moment_ends_the_command_too(self):
        class Child:
            signals = []

            def send_signal(self, number):
                self.signals.append(number)

            async def wait(self):
                return -15

        async def start(*_, **__):
            os.kill(os.getpid(), 15)  # arrives while the command is being started
            await asyncio.sleep(0.05)
            return Child()

        with mock.patch.object(relay.asyncio, 'create_subprocess_exec', start), mock.patch.object(relay, 'say'), \
                mock.patch.dict(os.environ, {'DATABASE_URL': self.url(1)}):
            self.assertEqual(relay.main([str(self.runtime), '/bin/true']), 143)
        self.assertEqual(Child.signals, [15])


class InProcessTests(RelayCase):
    """Cases that need another account or a shorter limit: `serve` is called on a real socket, with one value replaced."""

    def serve(self, port, startup=None):
        if startup is None:
            body = struct.pack('!I', 196608) + b'user\0mig\0database\0db\0\0'
            startup = struct.pack('!I', len(body) + 4) + body

        async def scenario():
            path = str(self.runtime / 'socket')
            done = asyncio.Event()

            async def handler(reader, writer):
                await relay.serve(reader, writer, '127.0.0.1', port, 'mig', PASSWORD, 'prefer')
                done.set()

            async with await asyncio.start_unix_server(handler, path):
                reader, writer = await asyncio.open_unix_connection(path)
                try:
                    writer.write(startup)
                    try:
                        answer = await asyncio.wait_for(reader.read(), 5)
                    except ConnectionResetError:  # closed with the startup message unread
                        answer = b''
                    await asyncio.wait_for(done.wait(), 5)
                    return answer
                finally:
                    writer.close()

        lines = []
        began = time.monotonic()
        with mock.patch.object(relay, 'say', lines.append):
            answer = asyncio.run(scenario())
        self.assertNotIn('MARKER', ' '.join(lines))
        return answer, ' '.join(lines), time.monotonic() - began

    def test_other_local_account_is_refused_before_the_server_is_contacted(self):
        server = Server(self)
        with mock.patch.object(relay, 'peer_uid', lambda sock: os.geteuid() + 1):
            answer, said, _ = self.serve(server.port)
        self.assertEqual((answer, said, server.log), (b'', 'refused: a different account connected', []))

    def test_nothing_follows_a_server_error(self):
        for mode in ('error-then-ok', 'error-after-proof-then-ok'):
            with self.subTest(mode):
                answer, said, _ = self.serve(Server(self, mode).port)
                self.assertEqual((answer, said), (message(b'E', SERVER_ERROR), ''))

    def test_unexpected_startup_is_refused_before_the_server_is_contacted(self):
        other = struct.pack('!I', 196608) + b'user\0other\0database\0db\0\0'
        for name, startup, reason in (
                ('other user', struct.pack('!I', len(other) + 4) + other, 'unexpected database user'),
                ('cancel request', struct.pack('!IIII', 16, 80877102, 1, 2), 'unexpected startup message'),
                ('size 8', struct.pack('!II', 8, 196608), 'unexpected startup message'),
                ('size 10001', struct.pack('!II', 10001, 196608), 'unexpected startup message')):
            with self.subTest(name):
                server = Server(self)
                self.assertEqual(self.serve(server.port, startup)[:2], (b'', 'refused: ' + reason))
                self.assertEqual(server.log, [])

    def test_peer_uid_is_the_connecting_account(self):
        left, right = socket.socketpair()
        with left, right:
            self.assertEqual(relay.peer_uid(left), os.geteuid())

    def test_silent_server_ends_at_the_login_limit(self):
        with mock.patch.object(relay, 'LOGIN_TIMEOUT', 0.4):
            answer, said, seconds = self.serve(Server(self, 'silent').port)
        self.assertEqual(answer, b'')
        self.assertIn('not finished in time', said)
        self.assertLess(seconds, 3)

    def test_silent_client_ends_at_the_login_limit(self):
        with mock.patch.object(relay, 'LOGIN_TIMEOUT', 0.4):
            answer, said, _ = self.serve(1, startup=b'')
        self.assertEqual(answer, b'')
        self.assertIn('not finished in time', said)

    def test_connect_has_its_own_limit(self):
        async def never(*_):
            await asyncio.sleep(30)

        async def scenario():
            with mock.patch.object(asyncio.get_running_loop(), 'sock_connect', never):
                await relay.connect_tcp('127.0.0.1', 1)

        began = time.monotonic()
        with mock.patch.object(relay, 'CONNECT_TIMEOUT', 0.2), self.assertRaises(TimeoutError):
            asyncio.run(asyncio.wait_for(scenario(), 3))
        self.assertLess(time.monotonic() - began, 2, 'ended by the limit of this test, not by the relay')

    def test_keepalive_is_set_on_the_database_connection(self):
        async def scenario():
            with await relay.connect_tcp('127.0.0.1', Server(self).port) as sock:
                return [sock.getsockopt(level, option) for level, option, _ in relay.KEEPALIVE]
        self.assertEqual(asyncio.run(scenario()), [1, 60, 15, 4])


if __name__ == '__main__':
    unittest.main()
