#!/usr/bin/python3 -I
"""D125: run one admitted SQL migration against a database container, with a receipt and no shell.

Installed as /usr/local/sbin/arcanada-sql-migrate (root 0755) on the database host. A CI runner calls it through
sudo; the runner hands over only a migration id, a mode and the file bytes on stdin:

    sudo /usr/local/sbin/arcanada-sql-migrate run <migration-id> dry-run|apply < migrations/<file>.sql
    sudo /usr/local/sbin/arcanada-sql-migrate status <migration-id>

The boundary: the runner chooses nothing that reaches the database. What may run is decided by the root-owned
registry /etc/arcanada-sql-migrate/registry.json, one entry per migration, admitted by review:

    {"schema": "arcanada.sql-migrate/1", "migrations": {"<id>": {
        "repo": "Arcanada-one/<repo>", "commit": "<40 hex>", "path": "migrations/<file>.sql",
        "sha256": "<64 hex>", "container": "<docker container>", "database": "<db name>",
        "dump_tables": ["<table>", ...], "success_regex": "<regex with numeric groups>",
        "success_group_sum": <int or null>, "apply_allowed": false}}}

- The stdin bytes must hash to the registered sha256, so the runner cannot substitute other SQL.
- The file may not carry transaction control or psql meta-commands (any backslash outside a literal; \\! runs a
  shell). The check lexes comments, strings and dollar-quoted bodies first, so a DO block passes. The broker wraps it: BEGIN; <file> ROLLBACK; for dry-run, COMMIT; for apply, in one psql session with
  ON_ERROR_STOP=1. An error stops psql before the closing statement, so the session ends rolled back.
- apply needs apply_allowed true in the registry (set after the dry-run receipt is read) and runs once: a second
  apply is refused after any apply whose COMMIT may have run (psql exit 0, a timeout, or a broker that stopped
  mid-run); only an apply that psql reports as failed in SQL (exit 1 or 3, rolled back) may be retried. Before apply, pg_dump --data-only of dump_tables is kept, root 0600.
- Success needs psql exit 0 and exactly one output line matching success_regex; with success_group_sum, the
  regex's numeric groups must add up to it. Anything else is a failure.
- Every run writes a JSON receipt under /var/lib/arcanada-sql-migrate/receipts and prints it.

Exit codes: 0 success, 1 the migration ran and failed its check, 2 refused before running, 64 usage.
"""
from __future__ import annotations

import datetime as _dt
import fcntl
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
from pathlib import Path

REGISTRY = Path("/etc/arcanada-sql-migrate/registry.json")
STATE = Path("/var/lib/arcanada-sql-migrate")
DOCKER = "/usr/bin/docker"
SCHEMA = "arcanada.sql-migrate/1"
MAX_SQL_BYTES = 1 << 20
ID_RE = re.compile(r"^[a-z0-9][a-z0-9_.-]{0,80}$")
NAME_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}$")
# transaction control and psql meta-commands are the broker's, never the file's
TX_WORDS = {"BEGIN", "COMMIT", "ROLLBACK", "END", "ABORT", "SAVEPOINT", "RELEASE", "PREPARE", "START"}
DOLLAR_TAG = re.compile(r"\$([A-Za-z_][A-Za-z0-9_]*)?\$")


def code_outside_literals(text: str) -> str:
    """The SQL with comments, quoted strings, quoted identifiers and dollar-quoted bodies blanked out.

    What is left is what psql and the server read as statements and meta-commands. A body of a DO block or a
    function is blanked: PL/pgSQL cannot end the broker's outer transaction from inside it (the server refuses
    COMMIT in a DO block or a CALL inside an explicit transaction block)."""
    out, i, n = [], 0, len(text)
    while i < n:
        c = text[i]
        if c.isalpha() or c == "_" or ord(c) > 127:
            # an identifier or key word is one token: letters, digits, _, $ and any non-ASCII character continue it,
            # so text such as a$$b$ or x$e'...' never starts a dollar quote or an E string in the middle of a word
            j = i + 1
            while j < n and (text[j].isalnum() or text[j] in "_$" or ord(text[j]) > 127):
                j += 1
            word = text[i:j]
            if word in ("E", "e") and j < n and text[j] == "'":
                k = j + 1
                while True:
                    if k >= n:
                        raise Refused("unterminated string literal")
                    if text[k] == "\\":
                        k += 2; continue
                    if text[k] == "'":
                        if k + 1 < n and text[k + 1] == "'":
                            k += 2; continue
                        break
                    k += 1
                out.append(" " * (k + 1 - i)); i = k + 1
            else:
                out.append(word); i = j
        elif text.startswith("--", i):
            j = text.find("\n", i)
            j = n if j < 0 else j
            out.append(" " * (j - i)); i = j
        elif text.startswith("/*", i):
            depth, j = 1, i + 2
            while j < n and depth:
                if text.startswith("/*", j):
                    depth, j = depth + 1, j + 2
                elif text.startswith("*/", j):
                    depth, j = depth - 1, j + 2
                else:
                    j += 1
            if depth:
                raise Refused("unterminated block comment")
            out.append(" " * (j - i)); i = j
        elif c == "'":
            j = i + 1
            while True:
                if j >= n:
                    raise Refused("unterminated string literal")
                if text[j] == "'":
                    if j + 1 < n and text[j + 1] == "'":
                        j += 2; continue
                    break
                j += 1
            out.append(" " * (j + 1 - i)); i = j + 1
        elif c == '"':
            j = text.find('"', i + 1)
            if j < 0:
                raise Refused("unterminated quoted identifier")
            out.append(" " * (j + 1 - i)); i = j + 1
        elif c == "$" and DOLLAR_TAG.match(text, i):
            tag = DOLLAR_TAG.match(text, i).group(0)
            j = text.find(tag, i + len(tag))
            if j < 0:
                raise Refused(f"unterminated dollar-quoted body {tag}")
            j += len(tag)
            out.append(" " * (j - i)); i = j
        else:
            out.append(c); i += 1
    return "".join(out)


def forbidden(text: str) -> str | None:
    """Why the file may not run under the broker's transaction, or None."""
    code = code_outside_literals(text)
    if "\\" in code:
        return "a psql meta-command (backslash outside a literal)"
    for stmt in code.split(";"):
        words = stmt.split()
        if words and words[0].upper() in TX_WORDS:
            return f"transaction control statement {words[0].upper()}"
    return None


class Refused(Exception):
    pass


def utc() -> str:
    return _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def stamp() -> str:
    return _dt.datetime.now(_dt.timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")


def check_root_file(path: Path, *, require_root: bool) -> None:
    st = path.stat()
    if require_root and st.st_uid != 0:
        raise Refused(f"{path} is not owned by root")
    if st.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
        raise Refused(f"{path} is writable by group or others")


def load_entry(registry: Path, mid: str, *, require_root: bool) -> dict:
    if not ID_RE.fullmatch(mid):
        raise Refused("migration id is not a registry id")
    check_root_file(registry, require_root=require_root)
    try:
        reg = json.loads(registry.read_text())
    except (OSError, ValueError):
        raise Refused("registry is unreadable or not JSON") from None
    if not isinstance(reg, dict) or reg.get("schema") != SCHEMA:
        raise Refused(f"registry is not {SCHEMA}")
    e = (reg.get("migrations") or {}).get(mid)
    if not isinstance(e, dict):
        raise Refused(f"migration {mid} is not admitted")
    need = {"repo", "commit", "path", "sha256", "container", "database", "dump_tables", "success_regex",
            "success_group_sum", "apply_allowed"}
    if set(e) != need:
        raise Refused(f"registry entry {mid} has fields {sorted(e)}, expected {sorted(need)}")
    ok = (re.fullmatch(r"[0-9a-f]{64}", str(e["sha256"])) and re.fullmatch(r"[0-9a-f]{40}", str(e["commit"]))
          and NAME_RE.fullmatch(str(e["container"])) and NAME_RE.fullmatch(str(e["database"]))
          and isinstance(e["dump_tables"], list) and all(isinstance(t, str) and NAME_RE.fullmatch(t) for t in e["dump_tables"])
          and isinstance(e["success_regex"], str) and e["success_regex"]
          and (e["success_group_sum"] is None or type(e["success_group_sum"]) is int)
          and type(e["apply_allowed"]) is bool)
    if not ok:
        raise Refused(f"registry entry {mid} is malformed")
    re.compile(e["success_regex"])
    return e


def write_receipt(path: Path, receipt: dict) -> None:
    tmp = path.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
    with os.fdopen(fd, "w") as f:
        f.write(json.dumps(receipt, indent=2) + "\n")
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def receipts(state: Path, mid: str) -> list[dict]:
    out = []
    for p in sorted((state / "receipts").glob(f"{mid}--*.json")):
        try:
            out.append(json.loads(p.read_text()))
        except (OSError, ValueError):
            continue
    return out


class DockerPsql:
    """The only path to the database: docker exec of psql and pg_dump in the registered container, no shell."""

    def run_sql(self, container: str, database: str, script: bytes) -> tuple[int | None, str]:
        try:
                p = subprocess.run([DOCKER, "exec", "-i", container, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-U",
                                "postgres", "-d", database, "-q"], input=script, stdout=subprocess.PIPE,
                               stderr=subprocess.STDOUT,
                               timeout=600, check=False, env={"PATH": "/usr/bin:/bin"})
        except subprocess.TimeoutExpired as exc:
            return None, (exc.output or b"").decode("utf-8", "replace") + "\nbroker: psql timed out; outcome unknown"
        return p.returncode, p.stdout.decode("utf-8", "replace")

    def dump(self, container: str, database: str, tables: list[str], dest: Path) -> int:
        args = [DOCKER, "exec", container, "pg_dump", "-U", "postgres", "-d", database, "--format=custom",
                "--data-only", "--no-owner", "--no-privileges"]
        for t in tables:
            args += ["-t", t]
        fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as f:
            p = subprocess.run(args, stdout=f, stderr=subprocess.PIPE, timeout=600, check=False,
                               env={"PATH": "/usr/bin:/bin"})
        return p.returncode


def evaluate(entry: dict, rc: int, output: str) -> tuple[bool, str, list[str]]:
    notices = [ln for ln in output.splitlines() if "NOTICE:" in ln]
    if rc is None:
        return False, "psql timed out; whether the transaction committed is unknown", notices
    if rc != 0:
        return False, f"psql exit code {rc}", notices
    rx = re.compile(entry["success_regex"])
    hits = [m for m in (rx.search(ln) for ln in output.splitlines()) if m]
    if len(hits) != 1:
        return False, f"{len(hits)} lines match the success pattern; exactly one is required", notices
    if entry["success_group_sum"] is not None:
        try:
            total = sum(int(g) for g in hits[0].groups())
        except (TypeError, ValueError):
            return False, "a success pattern group is not a number", notices
        if total != entry["success_group_sum"]:
            return False, f"success groups add up to {total}, not {entry['success_group_sum']}", notices
    return True, "", notices


def run(mid: str, mode: str, sql: bytes, *, registry: Path = REGISTRY, state: Path = STATE,
        db: DockerPsql | None = None, require_root: bool = True) -> tuple[int, dict]:
    db = db or DockerPsql()
    if mode not in ("dry-run", "apply"):
        raise Refused("mode must be dry-run or apply")
    entry = load_entry(registry, mid, require_root=require_root)
    if len(sql) > MAX_SQL_BYTES:
        raise Refused("migration file is too large")
    if hashlib.sha256(sql).hexdigest() != entry["sha256"]:
        raise Refused("stdin bytes do not match the admitted sha256")
    try:
        text = sql.decode("utf-8")
    except UnicodeDecodeError:
        raise Refused("migration file is not UTF-8") from None
    why = forbidden(text)
    if why:
        raise Refused(f"migration file carries {why}; the broker owns the transaction")
    for sub in ("receipts", "dumps"):
        (state / sub).mkdir(parents=True, exist_ok=True, mode=0o700)
    lock = open(state / "lock", "w")
    fcntl.flock(lock, fcntl.LOCK_EX)
    try:
        if mode == "apply":
            if not entry["apply_allowed"]:
                raise Refused(f"apply of {mid} is not allowed yet; the dry-run receipt is read first")
            if any(r.get("mode") == "apply" and r.get("psql_exit") != 1 and r.get("psql_exit") != 3
                   for r in receipts(state, mid)):
                raise Refused(f"{mid} has an apply that committed or whose outcome is unknown; "
                              "a second apply needs a new registry entry")
        started = utc()
        dump_path = dump_sha = None
        if mode == "apply":
            dest = state / "dumps" / f"{mid}--{stamp()}.dump"
            if db.dump(entry["container"], entry["database"], entry["dump_tables"], dest) != 0 or dest.stat().st_size == 0:
                raise Refused("pg_dump before apply failed; nothing was run")
            os.chmod(dest, 0o600)  # whatever created the file, a dump of production rows is root-only
            dump_path, dump_sha = str(dest), hashlib.sha256(dest.read_bytes()).hexdigest()
        rpath = state / "receipts" / f"{mid}--{mode}--{stamp()}.json"
        base = {"schema": "arcanada.sql-migrate.receipt/1", "migration_id": mid, "repo": entry["repo"],
                "commit": entry["commit"], "path": entry["path"], "sha256": entry["sha256"], "mode": mode,
                "database": entry["database"], "started_at": started, "dump_path": dump_path,
                "dump_sha256": dump_sha}
        write_receipt(rpath, {**base, "ended_at": None, "psql_exit": None, "success": False,
                              "failure": "running, or the broker stopped before the end; outcome unknown"})
        finish = "COMMIT" if mode == "apply" else "ROLLBACK"
        script = b"BEGIN;\n" + sql + (b"" if sql.endswith(b"\n") else b"\n") + finish.encode() + b";\n"
        rc, output = db.run_sql(entry["container"], entry["database"], script)
        ok, why, notices = evaluate(entry, rc, output)
        receipt = {**base, "ended_at": utc(), "psql_exit": rc, "notices": notices, "success": ok,
                   "failure": why or None}
        write_receipt(rpath, receipt)
        receipt["receipt_path"] = str(rpath)
        return (0 if ok else 1), receipt
    finally:
        fcntl.flock(lock, fcntl.LOCK_UN)
        lock.close()


def main(argv: list[str]) -> int:
    if len(argv) == 3 and argv[0] == "run":
        try:
            if os.geteuid() != 0:
                raise Refused("must run as root")
            code, receipt = run(argv[1], argv[2], sys.stdin.buffer.read(MAX_SQL_BYTES + 1))
        except Refused as exc:
            print(json.dumps({"status": "refused", "reason": str(exc)}))
            return 2
        print(json.dumps(receipt, indent=2))
        return code
    if len(argv) == 2 and argv[0] == "status":
        if not ID_RE.fullmatch(argv[1]):
            print(json.dumps({"status": "refused", "reason": "migration id is not a registry id"}))
            return 2
        print(json.dumps(receipts(STATE, argv[1]), indent=2))
        return 0
    print("usage: arcanada-sql-migrate run <migration-id> dry-run|apply < file.sql | status <migration-id>",
          file=sys.stderr)
    return 64


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
