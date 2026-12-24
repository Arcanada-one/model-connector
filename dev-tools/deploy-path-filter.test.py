#!/usr/bin/env python3
"""Runs the deploy path filter exactly as .github/workflows/ci.yml holds it, on throwaway repositories."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import textwrap
import unittest

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
STEP = re.search(r"id: deploy_filter\n.*?<<'PY'\n(.*?)\n          PY\n", WORKFLOW, re.S)
assert STEP, "deploy_filter step not found"
SCRIPT = textwrap.dedent(STEP.group(1)) + "\n"
ZERO = "0" * 40

# No GIT_* variable of the caller and no user configuration reaches the throwaway repositories.
ENV = {k: v for k, v in os.environ.items() if not k.startswith(("GIT_", "GITHUB_"))}
ENV.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)


def git(repo: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@example.invalid",
         "-c", "commit.gpgsign=false", *args],
        env=ENV, check=True, capture_output=True, text=True).stdout.strip()


def commit(repo: Path, path: str, content: str | None) -> str:
    target = repo / path
    if content is None:
        target.unlink()
    else:
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", path)
    return git(repo, "rev-parse", "HEAD")


class Push:
    """An origin with a base commit, the pushed commits, and a depth-1 checkout of the tip as the runner has it."""

    def __init__(self, tmp: Path, changes: list[tuple[str, str | None]]):
        self.tmp = tmp
        origin = tmp / "origin"
        origin.mkdir()
        git(origin, "init", "-q", "-b", "main")
        commit(origin, "deploy/run.sh", "one\n")
        self.before = commit(origin, "src/app.ts", "one\n")
        self.commits = [commit(origin, path, content) for path, content in changes]
        self.after = self.commits[-1]
        self.work = tmp / "work"
        subprocess.run(["git", "clone", "-q", "--depth=1", origin.as_uri(), str(self.work)],
                       env=ENV, check=True, capture_output=True)

    def event(self, **extra) -> dict:
        # As Actions writes it: commits without added, modified or removed.
        base = {"ref": "refs/heads/main", "before": self.before, "after": self.after,
                "commits": [{"id": sha, "message": "m", "distinct": True} for sha in self.commits]}
        base.update(extra)
        return base

    def run(self, script: str, event, name: str = "push", sha: str | None = None) -> tuple[str, str]:
        event_file, output = self.tmp / "event.json", self.tmp / "output"
        event_file.write_text(event if isinstance(event, str) else json.dumps(event), encoding="utf-8")
        output.write_text("", encoding="utf-8")
        env = dict(ENV, GITHUB_EVENT_NAME=name, GITHUB_EVENT_PATH=str(event_file),
                   GITHUB_SHA=sha or self.after, GITHUB_OUTPUT=str(output))
        done = subprocess.run([sys.executable, "-B", "-"], input=script, cwd=self.work, env=env,
                              capture_output=True, text=True, timeout=120)
        if done.returncode != 0:
            return "crash", ""
        return output.read_text(encoding="utf-8").strip(), json.loads(done.stdout)["reason"]


SRC = [("src/app.ts", "two\n")]
DEPLOY = [("deploy/run.sh", "two\n")]
FIRST_OF_TWO = [("deploy/run.sh", "two\n"), ("src/app.ts", "two\n")]


def lists(path):
    return lambda p: p.event(commits=[{"id": p.after, "added": [], "removed": [], "modified": [path]}])


# name, pushed commits, expected answer, event (None: as Actions writes it), arguments of Push.run
CASES = [
    ("actions payload, deploy changed", DEPLOY, "true", None, {}),
    ("actions payload, only src changed", SRC, "false", None, {}),
    ("deploy changed in the first commit of two", FIRST_OF_TWO, "true", None, {}),
    ("file removed from deploy", [("deploy/run.sh", None)], "true", None, {}),
    ("look-alike paths only", [("deployment.md", "x\n"), ("src/deploy/x.ts", "x\n")], "false", None, {}),
    ("lists say src only, the trees say deploy", DEPLOY, "true", lists("src/app.ts"), {}),
    ("lists present, only src changed", SRC, "false", lists("src/app.ts"), {}),
    ("truncated commit list, deploy changed earlier", FIRST_OF_TWO, "true",
     lambda p: p.event(commits=[{"id": p.after}] * 20), {}),
    ("truncated commit list and unknown before", SRC, "true",
     lambda p: p.event(before="1" * 40, commits=[{"id": p.after}] * 20), {}),
    ("before is all zeros", SRC, "true", lambda p: p.event(before=ZERO), {}),
    ("before is missing", SRC, "true", lambda p: {"commits": []}, {}),
    ("before is not a commit id", SRC, "true", lambda p: p.event(before="--output=x"), {}),
    ("event is not json", SRC, "true", lambda p: "{", {}),
    ("not a push", SRC, "true", None, {"name": "workflow_dispatch"}),
    ("checked out commit unknown", SRC, "true", None, {"sha": "2" * 40}),
    ("previous tip cannot be fetched", SRC, "true", None, {"cut_origin": True}),
]


def scenarios(script: str):
    """Yields (name, expected output, actual output) for every case."""
    for name, changes, expected, event, run in CASES:
        with tempfile.TemporaryDirectory() as tmp:
            push = Push(Path(tmp), changes)
            run = dict(run)
            if run.pop("cut_origin", False):
                git(push.work, "remote", "set-url", "origin", (Path(tmp) / "gone").as_uri())
            payload = push.event() if event is None else event(push)
            yield name, f"changed={expected}", push.run(script, payload, **run)[0]


def caught(script: str) -> bool:
    return any(expected != actual for _, expected, actual in scenarios(script))


# Planted faults: each is the real script with one thing broken and must fail at least one case.
def plant(old: str, new: str) -> str:
    assert SCRIPT.count(old) == 1, old
    return SCRIPT.replace(old, new)


FAULTS = {
    "unknown answers false": ('changed = True\nreason = "fail_open"', 'changed = False\nreason = "fail_open"'),
    "failed comparison answers false": ('reason = "compare_failed_fail_open"',
                                        'changed, reason = False, "compare_failed_fail_open"'),
    "unusable range answers false": ('reason = "no_comparable_range_fail_open"',
                                     'changed, reason = False, "no_comparable_range_fail_open"'),
    "previous tip is not fetched": ('git("fetch", ', 'git("version", '),
    "only the last commit is compared": ('before, after, "--", "deploy"', 'after + "~0", after, "--", "deploy"'),
    "another directory is compared": ('"--", "deploy")', '"--", "src")'),
    "no path limit": (', "--", "deploy")', ')'),
}


class DeployPathFilter(unittest.TestCase):
    def test_every_case(self):
        for name, expected, actual in scenarios(SCRIPT):
            with self.subTest(name):
                self.assertEqual(actual, expected)

    def test_planted_faults_are_caught(self):
        for name, (old, new) in FAULTS.items():
            with self.subTest(name):
                self.assertTrue(caught(plant(old, new)))

    def test_reading_the_commit_lists_is_caught(self):
        start, end = SCRIPT.index("changed = True\n"), SCRIPT.index("out = os.environ.get(")
        from_lists = textwrap.dedent("""\
            event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))
            changed = any(p.startswith("deploy/") for c in event.get("commits") or []
                          for k in ("added", "modified", "removed") for p in (c.get(k) or []))
            reason = "from_lists"
            """)
        self.assertTrue(caught(SCRIPT[:start] + from_lists + SCRIPT[end:]))

    def test_the_two_deploy_jobs_split_on_the_answer(self):
        self.assertIn("needs.lint-and-test.outputs.deploy_changed == 'false'\n", WORKFLOW)
        self.assertIn("needs.lint-and-test.outputs.deploy_changed != 'false'\n", WORKFLOW)
        self.assertIn("needs: [lint-and-test, broker-contract]\n", WORKFLOW)
        self.assertIn("run: PYTHONDONTWRITEBYTECODE=1 python3 -B dev-tools/deploy-path-filter.test.py\n", WORKFLOW)


if __name__ == "__main__":
    unittest.main()
