#!/usr/bin/env python3
"""What keeps a push from deploying: the deploy job's wiring in ci.yml, read as YAML, and its tip check, run."""
from __future__ import annotations

import copy
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = yaml.safe_load((ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8"))
GATES = ("lint-and-test", "broker-contract")
ON_MAIN_PUSH = "github.ref == 'refs/heads/main' && github.event_name == 'push'"
IS_TIP = "steps.tip.outputs.current == 'true'"
BROKER = "arcanada-compose-broker model-connector"
# The one step of a gate that may fail without failing its job: it selects the docker e2e job.
TOLERATED = {("lint-and-test", "docker_e2e_filter")}

# No GIT_* or GITHUB_* variable of the caller and no user configuration reaches the throwaway repository.
ENV = {k: v for k, v in os.environ.items() if not k.startswith(("GIT_", "GITHUB_"))}
ENV.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)


def step_index(steps: list[dict], needle: str) -> list[int]:
    return [i for i, step in enumerate(steps) if needle in step.get("run", "")]


def wiring(workflow: dict) -> list[str]:
    """Every way the workflow lets a deploy run that should not. Empty means none of the known ones."""
    jobs, bad = workflow["jobs"], []
    deployers = [name for name, job in jobs.items() if step_index(job.get("steps", []), f"{BROKER} run-deploy")]
    if deployers != ["deploy"]:
        return [f"deploying jobs: {deployers}"]
    deploy = jobs["deploy"]
    needs = deploy.get("needs")
    needs = [needs] if isinstance(needs, str) else needs or []
    bad += [f"deploy does not need {gate}" for gate in GATES if gate not in needs]
    if deploy.get("if") != ON_MAIN_PUSH:
        bad.append("deploy job condition changed (a status function runs it after a red need)")
    if "continue-on-error" in deploy:
        bad.append("deploy has continue-on-error")
    for name in GATES:
        job = jobs.get(name, {})
        if "continue-on-error" in job:
            bad.append(f"{name} has continue-on-error")
        for step in job.get("steps", []):
            if "continue-on-error" in step and (name, step.get("id")) not in TOLERATED:
                bad.append(f"a step of {name} has continue-on-error")
    for step in jobs.get("broker-contract", {}).get("steps", []):
        run = step.get("run", "")
        if "if" in step or "|| true" in run or "|| :" in run or "set +e" in run:
            bad.append("a step of broker-contract can be skipped or cannot fail")
    lock = deploy.get("concurrency") or {}
    if lock != {"group": "deploy-model-connector", "cancel-in-progress": False, "queue": "max"}:
        bad.append("deploy jobs are not queued one after another")
    if workflow.get("concurrency", {}).get("cancel-in-progress") != "${{ github.event_name == 'pull_request' }}":
        bad.append("a push run can be cancelled")
    steps = deploy.get("steps", [])
    tips = [i for i, step in enumerate(steps) if step.get("id") == "tip"]
    acting = step_index(steps, BROKER)
    if len(tips) != 1:
        bad.append("no tip check")
    else:
        tip = steps[tips[0]]
        if "if" in tip or "continue-on-error" in tip:
            bad.append("the tip check can be skipped or ignored")
        if not acting or tips[0] > min(acting):
            bad.append("the tip check is not before the deploy")
    for i in acting:
        if steps[i].get("if") != IS_TIP or "continue-on-error" in steps[i]:
            bad.append(f"step '{steps[i].get('name')}' does not depend on the tip check")
    return bad


def git(*args: str) -> str:
    return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid",
                           "-c", "commit.gpgsign=false", *args],
                          env=ENV, check=True, capture_output=True, text=True).stdout.strip()


def tip_check(workflow: dict) -> list[str]:
    """Run the tip step as Actions does (bash -e) and name every case it gets wrong."""
    steps = workflow["jobs"].get("deploy", {}).get("steps", [])
    script = next((s["run"] for s in steps if s.get("id") == "tip"), None)
    if script is None:
        return ["no tip check"]
    bad = []
    with tempfile.TemporaryDirectory() as tmp:
        top = Path(tmp)
        work, origin = top / "work", top / "owner" / "repo.git"
        git("init", "-q", "-b", "main", str(work))
        shas = []
        for message in ("older", "tip"):
            git("-C", str(work), "commit", "-q", "--allow-empty", "-m", message)
            shas.append(git("-C", str(work), "rev-parse", "HEAD"))
        git("clone", "-q", "--bare", str(work), str(origin))
        fake = top / "bin"
        fake.mkdir()

        def run(sha: str, server: str = top.as_uri(), answer: str | None = None) -> tuple[int, str]:
            output = top / "output"
            output.write_text("", encoding="utf-8")
            env = dict(ENV, GITHUB_SERVER_URL=server, GITHUB_REPOSITORY="owner/repo", GITHUB_SHA=sha,
                       GITHUB_OUTPUT=str(output), GITHUB_STEP_SUMMARY=str(top / "summary"))
            if answer is not None:
                (fake / "git").write_text(f"#!/bin/sh\nprintf '%b' '{answer}'\n", encoding="utf-8")
                (fake / "git").chmod(0o755)
                env["PATH"] = f"{fake}{os.pathsep}{env['PATH']}"
            done = subprocess.run(["bash", "-e", "-c", script], cwd=top, env=env,
                                  capture_output=True, text=True, timeout=60)
            return done.returncode, output.read_text(encoding="utf-8").strip()

        if run(shas[1]) != (0, "current=true"):
            bad.append("the tip is not deployed")
        if run(shas[0]) != (0, "current=false"):
            bad.append("an older commit is not refused")
        ref = "\\trefs/heads/main\\n"
        unreadable = {
            "no such repository": {"server": (top / "gone").as_uri()},
            "empty answer": {"answer": ""},
            "not a commit id": {"answer": "error" + ref},
            "another ref": {"answer": shas[1] + "\\trefs/heads/other\\n"},
            "two lines": {"answer": shas[1] + ref + shas[0] + ref},
        }
        for name, how in unreadable.items():
            code, output = run(shas[1], **how)
            if code == 0 or "current=true" in output:
                bad.append(f"unreadable tip passes: {name}")
    return bad


def problems(workflow: dict) -> list[str]:
    return wiring(workflow) + tip_check(workflow)


def job(w: dict, name: str = "deploy") -> dict:
    return w["jobs"][name]


def named(w: dict, part: str) -> dict:
    return next(s for s in job(w)["steps"] if part in s.get("name", ""))


def rewrite(w: dict, old: str, new: str) -> None:
    step = named(w, "current tip")
    assert step["run"].count(old) == 1, old
    step["run"] = step["run"].replace(old, new)


def move_tip_after_deploy(w: dict) -> None:
    steps = job(w)["steps"]
    steps.append(steps.pop(steps.index(named(w, "current tip"))))


def path_filter_twin(w: dict) -> None:
    w["jobs"]["deploy-broker-gated"] = copy.deepcopy(job(w))
    job(w)["needs"] = ["lint-and-test"]


FAULTS = {
    "broker-contract leaves the needs": lambda w: job(w).update(needs=["lint-and-test"]),
    "deploy gets always()": lambda w: job(w).update({"if": "always() && " + ON_MAIN_PUSH}),
    "broker-contract gets continue-on-error": lambda w: job(w, "broker-contract").update({"continue-on-error": True}),
    "deploy gets !cancelled()": lambda w: job(w).update({"if": "!cancelled() && " + ON_MAIN_PUSH}),
    "a broker-contract step gets continue-on-error":
        lambda w: job(w, "broker-contract")["steps"][-1].update({"continue-on-error": True}),
    "a broker-contract step is switched off": lambda w: job(w, "broker-contract")["steps"][-1].update({"if": "false"}),
    "a broker-contract step cannot fail":
        lambda w: job(w, "broker-contract")["steps"][-1].update(run="bash deploy/deploy.test.sh || true"),
    "lint-and-test gets continue-on-error": lambda w: job(w, "lint-and-test").update({"continue-on-error": True}),
    "a second deploy job": path_filter_twin,
    "the tip check is removed": lambda w: job(w)["steps"].remove(named(w, "current tip")),
    "the tip check runs after the deploy": move_tip_after_deploy,
    "the tip check may fail": lambda w: named(w, "current tip").update({"continue-on-error": True}),
    "the deploy ignores the tip check": lambda w: named(w, "Deploy (build").pop("if"),
    "the sync gets always()": lambda w: named(w, "Sync broker").update({"if": "always()"}),
    "an unreadable tip is deployed": lambda w: rewrite(
        w, "stop() { echo", 'stop() { echo "current=true" >> "$GITHUB_OUTPUT"; exit 0; echo'),
    "a failed read is ignored": lambda w: rewrite(w, "refs/heads/main)\" || stop",
                                                  "refs/heads/main)\" || answer=\"$GITHUB_SHA refs/heads/main\""),
    "the answer is not checked": lambda w: rewrite(w, "refs/heads/main$ ]] || stop", "refs/heads/main$ ]] || true"),
    "an older commit is deployed": lambda w: rewrite(w, "current=false", "current=true"),
    "a newer deploy can be cancelled": lambda w: job(w)["concurrency"].pop("queue"),
    "a running deploy can be cancelled": lambda w: job(w)["concurrency"].update({"cancel-in-progress": True}),
}


class DeployJob(unittest.TestCase):
    def test_the_workflow_as_it_is(self):
        self.assertEqual(problems(WORKFLOW), [])

    def test_every_planted_fault_is_caught(self):
        for name, plant in FAULTS.items():
            with self.subTest(name):
                broken = copy.deepcopy(WORKFLOW)
                plant(broken)
                self.assertNotEqual(broken, WORKFLOW)
                self.assertNotEqual(wiring(broken) or tip_check(broken), [])

    def test_lint_and_test_runs_this_file(self):
        runs = [s.get("run", "") for s in job(WORKFLOW, "lint-and-test")["steps"]]
        self.assertIn("PYTHONDONTWRITEBYTECODE=1 python3 -B dev-tools/deploy-job.test.py", runs)


if __name__ == "__main__":
    unittest.main()
