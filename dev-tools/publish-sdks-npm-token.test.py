"""Require self-hosted npm publish via NPM_TOKEN for publish-sdks.yml.

Operator decision 2026-11-18: npm packages publish from our self-hosted runners
with the protected npm token passed through a private descriptor. OIDC
is GitHub-hosted-only, so publish-ts must not use ubuntu-*/macos-*/windows-*,
must drop id-token: write, must not pass --provenance, and must keep the
existing dry-run path that needs no secret.
"""

from __future__ import annotations

import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

import yaml

ROOT = pathlib.Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github" / "workflows" / "publish-sdks.yml"
HOSTED_PREFIXES = ("ubuntu-", "macos-", "windows-")
# Match build-ts labels already used in this workflow.
REQUIRED_LABELS = {"self-hosted", "Linux", "ci-general"}


def _runs_on_values(raw: object) -> list[str]:
    if isinstance(raw, str):
        return [raw]
    if isinstance(raw, list):
        return [str(item) for item in raw]
    raise AssertionError(f"unexpected runs-on shape: {raw!r}")


class PublishSdksNpmTokenTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        raw = WORKFLOW.read_text(encoding="utf-8")
        cls.raw = raw
        cls.doc = yaml.safe_load(raw)

    def test_publish_ts_refuses_github_hosted_runners(self) -> None:
        publish = self.doc["jobs"]["publish-ts"]
        labels = _runs_on_values(publish["runs-on"])
        for label in labels:
            self.assertFalse(
                label.startswith(HOSTED_PREFIXES),
                f"publish-ts runs-on includes GitHub-hosted label {label!r}",
            )
        self.assertEqual(set(labels), REQUIRED_LABELS)

    def test_publish_ts_uses_token_not_oidc(self) -> None:
        publish = self.doc["jobs"]["publish-ts"]
        self.assertEqual(publish.get("environment"), "npm")
        perms = publish.get("permissions") or {}
        self.assertNotIn("id-token", perms)
        dumped = yaml.dump(publish)
        self.assertNotIn("--provenance", dumped)
        self.assertIn("NPM_CONFIG_USERCONFIG", dumped)
        self.assertIn("secrets.NPM_TOKEN", dumped)

    def test_npm_token_is_only_in_npm_environment_publish_job(self) -> None:
        jobs = self.doc["jobs"]
        jobs_with_npm_token = [
            name
            for name, job in jobs.items()
            if "secrets.NPM_TOKEN" in yaml.dump(job)
        ]
        self.assertEqual(jobs_with_npm_token, ["publish-ts"])
        self.assertEqual(jobs["publish-ts"].get("environment"), "npm")

    def test_run_bodies_use_shell_variables_for_credentials(self) -> None:
        for name, job in self.doc["jobs"].items():
            for step in job.get("steps", []):
                self.assertNotIn("${{", step.get("run", ""), name)

    def test_fork_sdk_tags_cannot_select_publish_entry_jobs(self) -> None:
        canonical = "Arcanada-one/model-connector"
        canonical_guard = f"github.repository == '{canonical}'"
        tag = "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/sdk-v')"
        pull = (
            "github.event_name == 'pull_request' && "
            "github.event.pull_request.head.repo.full_name == github.repository"
        )
        jobs = self.doc["jobs"]
        build = f"{canonical_guard} && (({tag}) || ({pull}))"
        publish = f"{canonical_guard} && {tag}"
        conditions = {
            "build-ts": (jobs["build-ts"]["if"], build),
            "build-python": (jobs["build-python"]["if"], build),
            "tag-ancestor-gate": (jobs["tag-ancestor-gate"]["if"], publish),
            "publish-ts": (jobs["publish-ts"]["if"], publish),
            "publish-pypi": (
                next(step["if"] for step in jobs["build-python"]["steps"]
                     if step.get("name") == "Publish to PyPI"),
                publish,
            ),
        }
        for entry, (condition, expected) in conditions.items():
            condition = " ".join(condition.split())
            self.assertEqual(condition, expected, entry)
            repository_guard = condition.partition(" && ")[0]
            accepted_repository = repository_guard.split("'")[1]
            for repository, allowed in ((canonical, True), ("fork-owner/model-connector", False)):
                with self.subTest(entry=entry, repository=repository, ref="refs/tags/sdk-v1"):
                    self.assertEqual(repository.lower() == accepted_repository.lower(), allowed)

    def test_publish_step_passes_the_token_only_through_a_private_descriptor(self) -> None:
        step = next(step for step in self.doc["jobs"]["publish-ts"]["steps"]
                    if step.get("name") == "Publish to npm")
        self.assertEqual(step["env"], {"SDK_NPM_TOKEN": "${{ secrets.NPM_TOKEN }}"})
        token = "synthetic-sdk-publish-fixture"
        for offered, status in ((token, 0), ("", 1), ("invalid-token\nline", 1)):
            with self.subTest(status=status), tempfile.TemporaryDirectory() as work:
                scratch = pathlib.Path(work)
                stub = scratch / "stub"
                stub.write_text(
                    f"#!{sys.executable}\n"
                    "import os, pathlib, stat, sys, tempfile\n"
                    f"token = {token!r}\n"
                    "assert not any(k in os.environ for k in "
                    "('SDK_NPM_TOKEN', 'NODE_AUTH_TOKEN', 'NPM_TOKEN', 'npm_token'))\n"
                    "assert not any(token in v for v in [*sys.argv, *os.environ.values()])\n"
                    "if pathlib.Path(sys.argv[0]).name == 'mktemp':\n"
                    "    parent = pathlib.Path(sys.argv[1]).parent\n"
                    "    fd, path = tempfile.mkstemp(prefix='sdk-npm-auth.', dir=parent)\n"
                    "    os.close(fd)\n"
                    "    print(path)\n"
                    "    sys.exit(0)\n"
                    "assert sys.argv[1:] == ['--filter', '@arcanada/model-connector-sdk', "
                    "'publish', '--access', 'public', '--no-git-checks', '--ignore-scripts']\n"
                    "assert not pathlib.Path('/proc/self/fd/3').exists()\n"
                    "guard = pathlib.Path(os.environ['GITHUB_WORKSPACE'], 'dev-tools/npm-publish-origin.cjs')\n"
                    "assert os.environ['NODE_OPTIONS'] == f'--require=\"{guard}\"'\n"
                    "assert os.environ['NPM_CONFIG_REGISTRY'] == 'https://registry.npmjs.org/'\n"
                    "config = pathlib.Path(os.environ['NPM_CONFIG_USERCONFIG'])\n"
                    "assert stat.S_IMODE(config.stat().st_mode) == 0o600\n"
                    "assert os.readlink(config).endswith(' (deleted)')\n"
                    "assert config.read_bytes() == "
                    "f'//registry.npmjs.org/:_authToken={token}\\n'.encode()\n"
                    "pathlib.Path(os.environ['RUNNER_TEMP'], 'publisher-called').touch()\n",
                    encoding="utf-8",
                )
                stub.chmod(0o700)
                for command in ("mktemp", "pnpm"):
                    (scratch / command).symlink_to(stub)
                result = subprocess.run(
                    ["bash", "-ax", "-c", step["run"]],
                    env={
                        "PATH": f"{work}:{os.defpath}",
                        "RUNNER_TEMP": work,
                        "GITHUB_WORKSPACE": str(ROOT),
                        "SDK_NPM_TOKEN": offered,
                        "NODE_AUTH_TOKEN": "synthetic-ambient",
                        "NPM_TOKEN": "synthetic-ambient",
                        "npm_token": "synthetic-ambient",
                    },
                    text=True,
                    capture_output=True,
                    timeout=10,
                    check=False,
                )
                self.assertNotIn(token, result.stdout + result.stderr)
                self.assertEqual(result.returncode, status, result.stderr)
                self.assertEqual((scratch / "publisher-called").is_file(), status == 0)
                self.assertFalse(list(scratch.glob("sdk-npm-auth.*")))

    def test_authenticated_http_requests_stay_at_the_exact_registry_origin(self) -> None:
        guard = ROOT / "dev-tools" / "npm-publish-origin.cjs"
        fixture = """
          const assert = require("node:assert/strict");
          const http = require("node:http");
          const https = require("node:https");
          const calls = [];
          for (const transport of [http, https]) {
            transport.request = transport.get = (...args) => { calls.push(args); };
          }
          require(process.argv[1]);
          https.request("https://registry.npmjs.org/package", () => {});
          https.get({ hostname: "registry.npmjs.org", port: 443, path: "/package" });
          for (const invoke of [
            () => http.request("http://registry.npmjs.org/package"),
            () => https.request("https://registry.npmjs.org:444/package"),
            () => https.get("https://elsewhere.invalid/package"),
            () => https.request("https://registry.npmjs.org/package", { hostname: "elsewhere.invalid" }),
            () => https.request({ hostname: "registry.npmjs.org", socketPath: "/tmp/example" }),
          ]) {
            assert.throws(invoke, /canonical npm registry origin/);
          }
          assert.equal(calls.length, 2);
        """
        result = subprocess.run(
            ["node", "-e", fixture, str(guard)],
            text=True,
            capture_output=True,
            timeout=10,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_publish_ts_tag_only(self) -> None:
        publish_if = str(self.doc["jobs"]["publish-ts"].get("if") or "")
        self.assertIn("github.event_name == 'push'", publish_if)
        self.assertIn("refs/tags/sdk-v", publish_if)
        self.assertNotIn("pull_request", publish_if)
        on = self.doc.get("on") or self.doc.get(True) or {}
        self.assertNotIn("workflow_dispatch", on)

    def test_every_checkout_uses_event_sha_and_no_user_ref(self) -> None:
        self.assertNotIn("inputs.ref", self.raw)
        checkouts = []
        for job_name, job in self.doc["jobs"].items():
            for step in job.get("steps", []):
                if str(step.get("uses", "")).startswith("actions/checkout@"):
                    checkouts.append((job_name, step))

        self.assertEqual(len(checkouts), 4)
        for job_name, checkout in checkouts:
            with self.subTest(job=job_name):
                self.assertEqual(
                    checkout.get("with", {}).get("ref"), "${{ github.sha }}"
                )

    def test_publish_ts_requires_tokenless_tag_ancestor_gate(self) -> None:
        jobs = self.doc["jobs"]
        gate = jobs["tag-ancestor-gate"]
        gate_if = str(gate.get("if") or "")
        self.assertIn("github.event_name == 'push'", gate_if)
        self.assertIn("refs/tags/sdk-v", gate_if)

        checkout = next(
            step for step in gate["steps"]
            if str(step.get("uses", "")).startswith("actions/checkout@")
        )
        self.assertEqual(checkout.get("with", {}).get("fetch-depth"), 0)
        gate_script = "\n".join(
            step["run"] for step in gate["steps"] if isinstance(step.get("run"), str)
        )
        self.assertIn(
            "git fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main",
            gate_script,
        )
        self.assertIn(
            'git merge-base --is-ancestor "$GH_SHA" refs/remotes/origin/main',
            gate_script,
        )
        self.assertIn("exit 1", gate_script)
        gate_dump = yaml.dump(gate)
        self.assertNotIn("secrets.NPM_TOKEN", gate_dump)
        self.assertNotIn("NODE_AUTH_TOKEN", gate_dump)

        needs = jobs["publish-ts"].get("needs") or []
        self.assertIn("build-ts", needs)
        self.assertIn("tag-ancestor-gate", needs)

    def test_build_ts_dry_run_needs_no_secret(self) -> None:
        build = self.doc["jobs"]["build-ts"]
        dumped = yaml.dump(build)
        self.assertIn("--dry-run", dumped)
        self.assertIn("github.event.pull_request.head.repo.full_name", str(build.get("if")))
        self.assertIn("github.repository", str(build.get("if")))
        self.assertNotIn("secrets.NPM_TOKEN", dumped)
        self.assertNotIn("NODE_AUTH_TOKEN", dumped)

    def test_contract_runs_in_tokenless_pull_request_build(self) -> None:
        build = self.doc["jobs"]["build-ts"]
        contract_steps = [
            step
            for step in build["steps"]
            if "dev-tools/publish-sdks-npm-token.test.py" in step.get("run", "")
        ]
        self.assertEqual(len(contract_steps), 1)
        step = contract_steps[0]
        self.assertEqual(step.get("if"), "github.event_name == 'pull_request'")
        self.assertNotIn("secrets.", yaml.dump(step))
        self.assertNotIn("environment", build)
        on = self.doc.get("on") or self.doc[True]
        self.assertIn(
            "dev-tools/publish-sdks-npm-token.test.py", on["pull_request"]["paths"]
        )

    def test_red_control_detects_ubuntu_latest(self) -> None:
        fake = {"jobs": {"publish-ts": {"runs-on": "ubuntu-latest"}}}
        labels = _runs_on_values(fake["jobs"]["publish-ts"]["runs-on"])
        hosted = [label for label in labels if label.startswith(HOSTED_PREFIXES)]
        self.assertEqual(hosted, ["ubuntu-latest"])


if __name__ == "__main__":
    # Fail closed if the contract file is missing when invoked directly.
    if not WORKFLOW.is_file():
        print(f"MISSING {WORKFLOW}", file=sys.stderr)
        sys.exit(2)
    unittest.main()
