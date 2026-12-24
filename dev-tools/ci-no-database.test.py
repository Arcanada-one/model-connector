#!/usr/bin/env python3
"""The committed workflows start no database server, and the check can fail."""
import importlib.util
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("check", ROOT / "dev-tools/ci-no-database.py")
CHECK = importlib.util.module_from_spec(spec)
spec.loader.exec_module(CHECK)

HEAD = "on:\n  push:\n    branches: [main]\njobs:\n  a:\n    runs-on: x\n"


def step(command):
    return HEAD + "    steps:\n      - run: |\n" + "".join(f"          {line}\n" for line in command.split("\n"))


SCRIPT = ('import os\nPGBIN = os.environ.get("PGBIN", "/x")\n'
          'if not (PGBIN / "initdb").exists():\n    pass\nrun("pg_ctl")\n')
CALLABLE = "on:\n  workflow_call:\njobs:\n  s:\n    steps:\n      - run: docker run -d postgres:16\n"


def caller(condition):
    return f"on:\n  pull_request:\njobs:\n  c:\n{condition}    uses: ./.github/workflows/g.yml\n"


class Check(unittest.TestCase):
    def scan(self, workflows, files=None):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name, text in {**{f".github/workflows/{k}": v for k, v in workflows.items()},
                               **(files or {})}.items():
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text(text)
            return CHECK.scan(root)[0]

    def test_committed_workflows(self):
        self.assertEqual(CHECK.scan(ROOT)[0], [])

    def test_starts_are_found(self):
        cases = [
            "apt-get install -y postgresql",
            "sudo apt-get update && sudo apt-get install -y postgresql-18",
            "docker run -d postgres:alpine",
            "docker run -d postgres",
            "docker run -d --name x \\\n  -e A=1 \\\n  postgres:16@sha256:00",
            "docker pull library/postgres",
            "/usr/lib/postgresql/18/bin/pg_ctl -D d start",
            "pg_virtualenv make test",
            "sudo systemctl start postgresql",
        ]
        for command in cases:
            with self.subTest(command=command):
                self.assertTrue(self.scan({"w.yml": step(command)}))

    def test_services_image(self):
        for image in ("postgres:16", "postgres", "pgvector/pgvector:pg18"):
            with self.subTest(image=image):
                text = HEAD + f"    services:\n      db:\n        image: {image}\n"
                self.assertTrue(self.scan({"w.yml": text}))

    def test_called_scripts_and_compose(self):
        for command in ("sh x.sh", "bash ./x.sh", "./x.sh", "pnpm db:up"):
            with self.subTest(command=command):
                self.assertTrue(self.scan(
                    {"w.yml": step(command)},
                    {"x.sh": "bash y.sh\n", "y.sh": "initdb -D d\n",
                     "package.json": '{"scripts":{"db:up":"sh x.sh"}}'}))
        self.assertTrue(self.scan({"w.yml": step("docker compose -f c.yml up -d")},
                                  {"c.yml": "services:\n  d:\n    image: postgres:18\n"}))

    def test_server_part_off_needs_the_variable_and_the_gate(self):
        files = {"t.py": SCRIPT}
        self.assertEqual(self.scan({"w.yml": step("PGBIN=/nonexistent/x python3 -B t.py")}, files), [])
        self.assertTrue(self.scan({"w.yml": step("python3 -B t.py")}, files))
        self.assertTrue(self.scan({"w.yml": step("PGBIN=/usr/bin python3 -B t.py")}, files))
        self.assertTrue(self.scan({"w.yml": step("PGBIN=/nonexistent/x python3 -B t.py")},
                                  {"t.py": "run('pg_ctl')\n"}))

    def test_usage_line_inside_a_program_is_not_a_command(self):
        files = {"t.py": '"""Usage:\n    python3 t.py\n"""\n' + SCRIPT}
        self.assertEqual(self.scan({"w.yml": step("PGBIN=/nonexistent/x python3 -B t.py")}, files), [])

    def test_called_workflow_follows_its_caller(self):
        self.assertEqual(self.scan({"g.yml": CALLABLE, "c.yml": caller("    if: false\n")}), [])
        self.assertTrue(self.scan({"g.yml": CALLABLE, "c.yml": caller("")}))
        self.assertTrue(self.scan({"g.yml": CALLABLE, "c.yml": caller("    if: github.actor != 'x'\n")}))

    def test_clients_and_addresses_are_not_findings(self):
        for command in ("apt-get install -y postgresql-client-18", "echo postgresql://a:b@h:5432/d",
                        "docker compose version", "bash -n x.sh"):
            with self.subTest(command=command):
                self.assertEqual(self.scan({"w.yml": step(command)}, {"x.sh": "initdb\n"}), [])


if __name__ == "__main__":
    unittest.main()
