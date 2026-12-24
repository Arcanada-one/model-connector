#!/usr/bin/env python3
"""Fail when a workflow of this repository would start a PostgreSQL server.

A text check, not a proof. It reads .github/workflows and follows the repository
scripts, package.json scripts and compose files that a run line executes.
NOT covered: remote actions and reusable workflows (except by name), Dockerfiles,
verbs of host brokers, scripts named through a variable or started from inside a
Python or Node program, test code run by a test runner (testcontainers there),
and a runner that already has a PostgreSQL service running.
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

NAMES = r"(?:postgres|postgis|pgvector|timescaledb)"
RULES = [
    ("database image", re.compile(rf"(?<![\w.-])(?:[\w.-]+/)*{NAMES}(?:-ha)?:[A-Za-z0-9_][\w.-]*")),
    ("database image", re.compile(rf"\bimage:\s*[\"']?(?:[\w.-]+/)*{NAMES}[\"']?\s*$")),
    ("container run", re.compile(
        rf"\b(?:docker|podman)\b.*\b(?:run|create|pull)\b.*\s(?:[\w.-]+/)*{NAMES}(?=\s|@|$)")),
    ("server command", re.compile(
        r"(?<![\w.-])(?:initdb|pg_ctl|pg_ctlcluster|pg_createcluster|pg_virtualenv)(?![\w.-])")),
    ("package install", re.compile(
        r"\b(?:apt|apt-get|apk|yum|dnf|brew)\b[^;&|]*\b(?:install|add)\b[^;&|]*"
        r"\bpostgresql(?!-client|-common)(?:-?\d+)?\b")),
    ("service start", re.compile(
        r"\b(?:service\s+postgresql\s+(?:re)?start|systemctl\s+(?:re)?start\b[^;&|]*postgresql)")),
    ("setup action", re.compile(r"\buses:\s*\S*(?:setup-postgres|postgresql-action|action-postgres)")),
    ("embedded server", re.compile(r"PostgreSqlContainer|embedded-postgres|@testcontainers/postgresql")),
]
EXECUTED = re.compile(
    r"(?:(?:^|[;&|(]\s*|\s)(?:bash|sh|source|python3?|node|\.)(?P<flags>(?:\s+-[\w=-]+)*)\s+|(?:^\s*|[;&|(]\s*|run:\s*))"
    r"[\"']?(?P<path>(?:\./)?[\w./-]+\.(?:sh|py|mjs|cjs|js))")
# These two files quote the patterns as data.
SELF = {"dev-tools/ci-no-database.py", "dev-tools/ci-no-database.test.py"}


def logical_lines(text):
    """(number, line) with comment lines dropped and backslash continuations joined."""
    held, start = "", 0
    for number, line in enumerate(text.splitlines(), 1):
        if line.lstrip().startswith("#"):
            continue
        start = start or number
        if line.rstrip().endswith("\\"):
            held += line.rstrip()[:-1] + " "
            continue
        yield start, held + line
        held, start = "", 0
    if held:
        yield start, held


def jobs(text):
    body = re.split(r"(?m)^jobs:\s*$", text, maxsplit=1)
    return re.split(r"(?m)^(?=  [\w-]+:\s*$)", body[1]) if len(body) == 2 else []


def only_callable(text):
    match = re.search(r"(?ms)^on:\s*\n(.*?)(?=^\S)", text)
    return bool(match) and re.findall(r"(?m)^  (\w+):", match.group(1)) == ["workflow_call"]


def called(name, texts):
    for text in texts.values():
        for job in jobs(text):
            if re.search(rf"(?m)^    uses:\s*\./\.github/workflows/{re.escape(name)}\s*$", job) and \
                    not re.search(r"(?m)^    if:\s*(?:false|\$\{\{\s*false\s*\}\})\s*(?:#.*)?$", job):
                return True
    return False


def scan(root: Path):
    root = root.resolve()
    texts = {p.name: p.read_text(encoding="utf-8")
             for p in sorted((root / ".github/workflows").glob("*.y*ml"))}
    findings, notes, seen = [], [], set()
    queue = []
    for name, text in texts.items():
        if only_callable(text) and not called(name, texts):
            notes.append(f"not run: {name} is called by no enabled job")
            continue
        queue.append((root / ".github/workflows" / name, False))
    while queue:
        path, server_off = queue.pop(0)
        if (path, server_off) in seen:
            continue
        seen.add((path, server_off))
        rel = path.relative_to(root).as_posix()
        text = path.read_text(encoding="utf-8", errors="replace")
        for number, line in logical_lines(text):
            for kind, rule in RULES:
                if rule.search(line) and not (server_off and kind == "server command"):
                    findings.append(f"{rel}:{number}: {kind}: {line.strip()[:120]}")
                    break
            if rel.endswith((".py", ".mjs", ".cjs", ".js")):
                continue  # a usage line in a program's text is not a command
            follow = []
            for match in EXECUTED.finditer(line):
                if "-n" in (match.group("flags") or "").split():
                    continue  # syntax check only
                follow.append(match.group("path"))
            if re.search(r"\bdocker[ -]compose\b.*\s(?:up|run|start|create)\b", line):
                follow += re.findall(r"(?:-f|--file)[ =]([\w./-]+)", line) or ["docker-compose.yml", "compose.yml"]
            for script in re.findall(r"\b(?:pnpm|npm)\s+(?:run\s+)?([\w:-]+)", line):
                manifest = root / "package.json"
                command = json.loads(manifest.read_text()).get("scripts", {}).get(script) if manifest.exists() else None
                if command:
                    for kind, rule in RULES:
                        if rule.search(command):
                            findings.append(f"package.json:{script}: {kind}: {command[:120]}")
                            break
                    follow += [m.group("path") for m in EXECUTED.finditer(command)]
            for item in follow:
                target = (root / item).resolve()
                if not target.is_file() or root not in target.parents:
                    continue
                if target.relative_to(root).as_posix() in SELF:
                    continue
                off = False
                if re.search(r"(?<!\S)PGBIN=/nonexistent(?:/\S*)?\s", line):
                    source = target.read_text(encoding="utf-8", errors="replace")
                    off = 'environ.get("PGBIN"' in source and "if not (PGBIN" in source
                    if off:
                        notes.append(f"server part off: {item} (PGBIN=/nonexistent)")
                queue.append((target, off))
    return findings, notes


def main():
    findings, notes = scan(Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1])
    for note in sorted(set(notes)):
        print(note)
    for finding in findings:
        print(f"::error::CI would start a database server: {finding}")
    print(f"ci-no-database: {len(findings)} finding(s)")
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
