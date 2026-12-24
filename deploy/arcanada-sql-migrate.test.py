#!/usr/bin/env python3
"""Tests for arcanada-sql-migrate.py against a throwaway PostgreSQL 16 (socket only, removed at the end).

    python3 -I deploy/arcanada-sql-migrate.test.py [path/to/real-migration.sql sha256 success_regex group_sum]

With the optional arguments, the real migration file must pass admission (it is not run: its tables are absent).
"""
import hashlib
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("sqlm", HERE / "arcanada-sql-migrate.py")
sqlm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sqlm)
# No server by default: the server checks print NOT_MEASURED unless the caller names PGBIN.
PGBIN = Path(os.environ.get("PGBIN", "/nonexistent"))
FAILS = []


def check(name, cond):
    print(("ok   " if cond else "FAIL ") + name)
    if not cond:
        FAILS.append(name)


class LocalPsql:
    """DockerPsql's contract, against the throwaway server; `timeout` simulates a hung psql."""

    def __init__(self, sock, timeout=False):
        self.sock, self.timeout = sock, timeout

    def run_sql(self, container, database, script):
        if self.timeout:
            return None, "broker: psql timed out; outcome unknown"
        p = subprocess.run([str(PGBIN / "psql"), "-X", "-v", "ON_ERROR_STOP=1", "-h", self.sock, "-U", "postgres",
                            "-d", database, "-q"], input=script, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        return p.returncode, p.stdout.decode()

    def dump(self, container, database, tables, dest):
        args = [str(PGBIN / "pg_dump"), "-h", self.sock, "-U", "postgres", "-d", database, "--format=custom",
                "--data-only"]
        for t in tables:
            args += ["-t", t]
        with open(dest, "wb") as f:
            return subprocess.run(args, stdout=f).returncode

    def q(self, sql):
        return subprocess.run([str(PGBIN / "psql"), "-X", "-h", self.sock, "-U", "postgres", "-d", "mig", "-Atqc", sql],
                              capture_output=True, text=True).stdout.strip()


MIG = b"""-- sets a value; the notice is the success line
DO $m$
DECLARE n int;
BEGIN
    UPDATE t SET v = 'new' WHERE k = 1 AND v = 'old';
    GET DIAGNOSTICS n = ROW_COUNT;
    RAISE NOTICE 'MIG applied=% already=% total=1', n, 1 - n;
END $m$;
"""


def registry(tmp, entries):
    p = tmp / "registry.json"
    p.write_text(json.dumps({"schema": sqlm.SCHEMA, "migrations": entries}))
    p.chmod(0o644)
    return p


def entry(sql, **kw):
    e = {"repo": "Arcanada-one/example", "commit": "a" * 40, "path": "migrations/x.sql",
         "sha256": hashlib.sha256(sql).hexdigest(), "container": "example-postgres", "database": "mig",
         "dump_tables": ["t"], "success_regex": r"MIG applied=(\d+) already=(\d+) total=1", "success_group_sum": 1,
         "apply_allowed": False}
    e.update(kw)
    return e


def refused(fn):
    try:
        fn()
    except sqlm.Refused as exc:
        return str(exc)
    return None


def main(argv):
    # ---- lexer, no server needed
    check("DO block with BEGIN/END IF/END LOOP is admitted", sqlm.forbidden(MIG.decode()) is None)
    check("one-line COMMIT after a statement is refused",
          "COMMIT" in (sqlm.forbidden("SELECT 1; COMMIT;") or ""))
    check("mid-line meta-command is refused", "meta-command" in (sqlm.forbidden("SELECT 1 \\gexec") or ""))
    check("shell escape after a statement is refused", "meta-command" in (sqlm.forbidden("SELECT 1; \\! id") or ""))
    check("lowercase rollback at statement start is refused", sqlm.forbidden("update t set v=1;\n  rollback;") is not None)
    check("COMMIT inside a string is fine", sqlm.forbidden("SELECT 'x; COMMIT; \\\\';") is None)
    check("backslash in an E string is fine", sqlm.forbidden("SELECT E'a\\'; COMMIT; \\\\b';") is None)
    check("COMMIT in a comment is fine", sqlm.forbidden("/* COMMIT; /* nested */ \\! */ SELECT 1; -- COMMIT\n") is None)
    check("END in a quoted identifier is fine", sqlm.forbidden('SELECT 1 AS "x;END";') is None)
    check("unterminated dollar body is refused", refused(lambda: sqlm.forbidden("DO $a$ BEGIN")) is not None)
    check("$1-style text is not a dollar quote", sqlm.forbidden("SELECT format('%s', 1) AS a$1;") is None)
    for text in ["SELECT 1 AS a$$b$; COMMIT; SELECT 2 AS c$$b$;",
                 "SELECT 1 AS x$e'\\'; COMMIT; SELECT 2 --'\n;",
                 "SELECT 1 AS a\u2014$$b$; COMMIT; SELECT 2 AS c$$b$;",
                 "SELECT 1 AS x\u00e9'\\'; COMMIT; SELECT 2 --'\n;",
                 "SELECT 1 AS \u00e9$e'\\'; COMMIT; SELECT 2 --'\n;",
                 "CREATE DOMAIN x$e AS text; SELECT x$e'\\'; COMMIT; SELECT 2 --'\n;"]:
        check(f"identifier-character bypass refused: {text[:28]!r}", sqlm.forbidden(text) is not None)
    if len(argv) == 4:
        real = Path(argv[0]).read_bytes()
        check("real migration file hashes to the given sha256", hashlib.sha256(real).hexdigest() == argv[1])
        check("real migration file passes admission", sqlm.forbidden(real.decode()) is None)

    if not (PGBIN / "initdb").exists():
        print(f"NOT_MEASURED: server tests skipped, no PostgreSQL binaries at {PGBIN}")
        print(f"{len(FAILS)} failed")
        return 1 if FAILS else 0
    tmp = Path(tempfile.mkdtemp(prefix="sqlm-"))
    data, sock = tmp / "pg", str(tmp)
    try:
        subprocess.run([str(PGBIN / "initdb"), "-D", str(data), "-U", "postgres", "-A", "trust"], check=True,
                       stdout=subprocess.DEVNULL)
        subprocess.run([str(PGBIN / "pg_ctl"), "-D", str(data), "-w", "-o", f"-k {sock} -c listen_addresses=''",
                        "-l", str(tmp / "log"), "start"], check=True, stdout=subprocess.DEVNULL)
        db = LocalPsql(sock)
        subprocess.run([str(PGBIN / "createdb"), "-h", sock, "-U", "postgres", "mig"], check=True)
        db.q("CREATE TABLE t (k int primary key, v text); INSERT INTO t VALUES (1, 'old');")

        # ---- the server itself refuses transaction control from inside the broker's transaction
        rc, out = db.run_sql("", "mig", b"BEGIN;\nDO $x$ BEGIN UPDATE t SET v='bad'; COMMIT; END $x$;\nCOMMIT;\n")
        check("server refuses COMMIT inside DO within the broker transaction", rc != 0 and db.q("SELECT v FROM t") == "old")
        db.q("CREATE PROCEDURE p() LANGUAGE plpgsql AS $x$ BEGIN UPDATE t SET v='bad'; COMMIT; END $x$;")
        rc, out = db.run_sql("", "mig", b"BEGIN;\nCALL p();\nCOMMIT;\n")
        check("server refuses COMMIT in a CALLed procedure within the broker transaction",
              rc != 0 and db.q("SELECT v FROM t") == "old")

        for text in ["SELECT 1 AS a$$b$; COMMIT; SELECT 2 AS c$$b$;", "CREATE DOMAIN x$e AS text; SELECT x$e'\\'; COMMIT; SELECT 2 --'\n;"]:
            rc, out = db.run_sql("", "mig", ("BEGIN;\nUPDATE t SET v='probe';\n" + text + "\nROLLBACK;\n").encode())
            committed = db.q("SELECT v FROM t") == "probe"
            db.q("UPDATE t SET v='old'")
            check(f"server reads the bypass text as COMMIT (so refusing it matters): {text[:20]!r}", committed)
        state = tmp / "state"
        reg = registry(tmp, {"m1": entry(MIG)})
        kw = dict(registry=reg, state=state, db=db, require_root=False)

        check("wrong bytes refused", "sha256" in (refused(lambda: sqlm.run("m1", "dry-run", MIG + b" ", **kw)) or ""))
        check("unknown id refused", "not admitted" in (refused(lambda: sqlm.run("m9", "dry-run", MIG, **kw)) or ""))
        check("apply before apply_allowed refused",
              "not allowed" in (refused(lambda: sqlm.run("m1", "apply", MIG, **kw)) or ""))

        code, r = sqlm.run("m1", "dry-run", MIG, **kw)
        check("dry-run succeeds and rolls back", code == 0 and r["success"] and db.q("SELECT v FROM t") == "old")
        check("dry-run receipt records the notice", any("MIG applied=1" in n for n in r["notices"]))

        reg = registry(tmp, {"m1": entry(MIG, apply_allowed=True)})
        kw["registry"] = reg
        code, r = sqlm.run("m1", "apply", MIG, **kw)
        check("apply commits", code == 0 and r["success"] and db.q("SELECT v FROM t") == "new")
        check("apply keeps a 0600 dump", r["dump_sha256"] and oct(Path(r["dump_path"]).stat().st_mode & 0o777) == "0o600")
        check("second apply refused", "committed" in (refused(lambda: sqlm.run("m1", "apply", MIG, **kw)) or ""))
        code, r = sqlm.run("m1", "dry-run", MIG, **kw)
        check("dry-run after apply still allowed and reports already=1",
              code == 0 and any("already=1" in n for n in r["notices"]))

        # an apply whose COMMIT ran but whose check failed still blocks the next apply
        bad = MIG.replace(b"total=1", b"total=one")
        reg = registry(tmp, {"m2": entry(bad, apply_allowed=True)})
        kw["registry"] = reg
        db.q("UPDATE t SET v='old'")
        code, r = sqlm.run("m2", "apply", bad, **kw)
        check("apply with failing check reports failure", code == 1 and not r["success"] and r["psql_exit"] == 0)
        check("committed-but-failed apply blocks another apply",
              "committed" in (refused(lambda: sqlm.run("m2", "apply", bad, **kw)) or ""))

        # an apply that errors in SQL rolls back and may be retried
        err = MIG.replace(b"UPDATE t", b"UPDATE missing_table")
        reg = registry(tmp, {"m3": entry(err, apply_allowed=True)})
        kw["registry"] = reg
        code, r = sqlm.run("m3", "apply", err, **kw)
        check("SQL error during apply leaves data and reports psql exit 3",
              code == 1 and r["psql_exit"] == 3 and db.q("SELECT v FROM t") == "new")
        code, r = sqlm.run("m3", "apply", err, **kw)
        check("a rolled-back apply may be retried", code == 1 and r["psql_exit"] == 3)

        # a timeout leaves a receipt with unknown outcome and blocks apply
        reg = registry(tmp, {"m4": entry(MIG, apply_allowed=True)})
        kw.update(registry=reg, db=LocalPsql(sock, timeout=True))
        code, r = sqlm.run("m4", "apply", MIG, **kw)
        check("timeout gives unknown outcome", code == 1 and r["psql_exit"] is None and "unknown" in r["failure"])
        kw["db"] = db
        check("apply after a timeout refused", "unknown" in (refused(lambda: sqlm.run("m4", "apply", MIG, **kw)) or ""))

        # registry hygiene
        reg.chmod(0o666)
        check("group/world-writable registry refused",
              "writable" in (refused(lambda: sqlm.run("m4", "dry-run", MIG, **kw)) or ""))
        reg.chmod(0o644)
        reg = registry(tmp, {"m5": {**entry(MIG), "extra": 1}})
        kw["registry"] = reg
        check("unexpected registry field refused", "fields" in (refused(lambda: sqlm.run("m5", "dry-run", MIG, **kw)) or ""))
        reg = registry(tmp, {"m6": entry(MIG, container="x; rm -rf /")})
        kw["registry"] = reg
        check("malformed container name refused", "malformed" in (refused(lambda: sqlm.run("m6", "dry-run", MIG, **kw)) or ""))
        check("id with a path refused", "registry id" in (refused(lambda: sqlm.run("../m1", "dry-run", MIG, **kw)) or ""))
    finally:
        subprocess.run([str(PGBIN / "pg_ctl"), "-D", str(data), "-m", "immediate", "stop"],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"{len(FAILS)} failed")
    return 1 if FAILS else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
