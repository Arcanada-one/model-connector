#!/usr/bin/env python3
"""Name every database test that CI does not run.

CI starts no PostgreSQL server: the laboratory runs exactly one, outside CI.
This prints the tests that are therefore NOT_MEASURED. Names are read from the test
sources, so the list follows them. It never claims a result and starts nothing.
"""
import os
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def read(path):
    return (ROOT / path).read_text(encoding="utf-8")


def rate_limit():
    spec = "src/auth/rate-limit.integration.spec.ts"
    return spec, re.findall(r"""^\s*it\(\s*(['"`])(.+?)\1""", read(spec), re.M)


def sql_migrate():
    path = "deploy/arcanada-sql-migrate.test.py"
    server = read(path).split("if not (PGBIN", 1)[1].split("finally:", 1)[0]
    return path, re.findall(r"""check\(f?(["'])(.+?)\1""", server)


def main():
    spec, limits = rate_limit()
    sql, server = sql_migrate()
    groups = [
        ("docker-e2e", spec, [name for _, name in limits]),
        ("docker-e2e", "dev-tools/first-dispatch-observation-db-contract.mjs",
         ["first-dispatch PostgreSQL invariants"]),
        ("docker-e2e", "built image against a database",
         ["prisma migrate deploy on an empty database", "container starts and answers /health",
          "/health/ready reports the database check ok", "POST /execute without auth answers 401",
          "GET /connectors without auth answers 401"]),
        ("broker-contract", sql, [name for _, name in server]),
        ("graph-admission (pull requests)", ".github/workflows/graph-admission.yml",
         ["the whole graph admission gate for this repository"]),
    ]
    lines = []
    for job, source, names in groups:
        if not names:
            # An empty list would read as "nothing is missing".
            raise SystemExit(f"no test names found in {source}: update this script")
        lines.append(f"### {job}: {source} ({len(names)})")
        for name in names:
            lines.append(f"- NOT_MEASURED: {name}")
        print(f"::warning title=NOT_MEASURED::{job}: {len(names)} from {source} did not run (no PostgreSQL in CI)")
    total = sum(len(names) for _, _, names in groups)
    lines.insert(0, f"## NOT_MEASURED: {total} database checks did not run (no PostgreSQL in CI)")
    print("\n".join(lines))
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as handle:
            handle.write("\n".join(lines) + "\n")


if __name__ == "__main__":
    main()
