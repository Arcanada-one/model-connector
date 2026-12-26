#!/usr/bin/env python3
"""Focused, offline workflow-control matrix for Docker e2e path selection."""
from __future__ import annotations

import importlib.util
import pathlib
import re
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[1]
FILTER_PATH = ROOT / "dev-tools/docker-e2e-path-filter.py"
SPEC = importlib.util.spec_from_file_location("docker_e2e_path_filter", FILTER_PATH)
FILTER = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(FILTER)
WORKFLOW_TEXT = (ROOT / ".github/workflows/ci.yml").read_text()
EVENT = {
    "ref": "refs/heads/main",
    "pull_request": {
        "base": {"sha": "a" * 40, "repo": {"full_name": "Arcanada-one/model-connector"}},
        "head": {"sha": "b" * 40, "repo": {"full_name": "Arcanada-one/model-connector"}},
    },
}
REPO = "Arcanada-one/model-connector"
IGNORE = FILTER.dockerignore_contract((ROOT / ".dockerignore").read_text())


class DecisionMatrix(unittest.TestCase):
    def test_main_push_keeps_full_e2e(self):
        self.assertEqual(FILTER.decide("push", EVENT, REPO, ["README.md"], IGNORE),
                         (True, "main_full_qualification"))

    def test_docs_only_same_repo_pr_skips_docker_context(self):
        self.assertEqual(FILTER.decide("pull_request", EVENT, REPO,
                                       ["README.md", "docs/operations.md"], IGNORE),
                         (False, "ignored_context_only"))

    def test_template_only_same_repo_pr_skips_docker_context(self):
        self.assertEqual(FILTER.decide("pull_request", EVENT, REPO,
                                       ["templates/sample.yml"], IGNORE),
                         (False, "ignored_context_only"))

    def test_runtime_source_change_runs_e2e(self):
        self.assertEqual(FILTER.decide("pull_request", EVENT, REPO, ["src/main.ts"], IGNORE),
                         (True, "docker_context_input_changed"))

    def test_image_and_dependency_inputs_run_e2e(self):
        for path in ("Dockerfile", ".dockerignore", "package.json", "pnpm-lock.yaml",
                     "prisma/schema.prisma", "src/auth/rate-limit.integration.spec.ts",
                     "dev-tools/first-dispatch-observation-db-contract.mjs", "entrypoint.sh",
                     "deploy/bench-receiving-package.py", ".github/workflows/ci.yml"):
            with self.subTest(path=path):
                self.assertTrue(FILTER.decide("pull_request", EVENT, REPO, [path], IGNORE)[0])

    def test_selector_and_its_control_test_require_e2e_individually_and_mixed(self):
        for path in ("dev-tools/docker-e2e-path-filter.py", "dev-tools/docker-e2e-path-filter.test.py"):
            with self.subTest(path=path):
                self.assertTrue(FILTER.context_ignored(path, IGNORE))
                self.assertEqual(FILTER.decide("pull_request", EVENT, REPO, [path], IGNORE),
                                 (True, "qualification_source_changed"))
                self.assertTrue(FILTER.decide("pull_request", EVENT, REPO,
                                              ["README.md", path], IGNORE)[0])

    def test_unknown_dockerignore_contract_fails_open(self):
        self.assertTrue(FILTER.decide("pull_request", EVENT, REPO, ["README.md"], None)[0])
        self.assertTrue(FILTER.decide("pull_request", EVENT, REPO, ["README.md"],
                                      (*IGNORE, "new-pattern"))[0])

    def test_fork_pr_runs_full_e2e_even_when_docs_only(self):
        fork = {**EVENT, "pull_request": {**EVENT["pull_request"],
                "head": {"sha": "b" * 40, "repo": {"full_name": "contributor/model-connector"}}}}
        self.assertTrue(FILTER.decide("pull_request", fork, REPO, ["README.md"], IGNORE)[0])

    def test_missing_empty_or_unknown_event_fails_open(self):
        self.assertTrue(FILTER.decide("pull_request", EVENT, REPO, None, IGNORE)[0])
        self.assertTrue(FILTER.decide("pull_request", EVENT, REPO, [], IGNORE)[0])
        self.assertTrue(FILTER.decide("workflow_dispatch", EVENT, REPO, ["README.md"], IGNORE)[0])

    def test_dotenv_and_known_ignored_paths_are_skipped(self):
        for env_path in (".env", ".env.local", ".env.integration", "nested/.env", "src/.env.schema"):
            with self.subTest(env_path=env_path):
                self.assertTrue(FILTER.context_ignored(env_path, IGNORE))
        self.assertFalse(FILTER.context_ignored("src/env.schema.ts", IGNORE))
        self.assertTrue(FILTER.context_ignored(".github/workflows/other.yml", IGNORE))
        self.assertTrue(FILTER.decide("pull_request", EVENT, REPO,
                                     [".github/workflows/ci.yml"], IGNORE)[0])

    def test_dockerignore_excludes_all_dotenv_files(self):
        lines = [
            line.strip()
            for line in (ROOT / ".dockerignore").read_text().splitlines()
            if line.strip() and not line.lstrip().startswith("#")
        ]
        self.assertIn(".env", lines)
        self.assertIn(".env.*", lines)
        self.assertIn("**/.env*", lines)
        self.assertNotIn("!.env.example", lines)
        self.assertIsNotNone(IGNORE)

    def test_unrelated_workflow_change_skips_docker_e2e(self):
        self.assertFalse(FILTER.decide("pull_request", EVENT, REPO,
                                      [".github/workflows/public-surface.yml"], IGNORE)[0])

    def test_partial_output_write_cannot_publish_skip_value(self):
        with tempfile.TemporaryDirectory() as directory:
            output = pathlib.Path(directory) / "github-output"
            output.touch()
            real_write = FILTER.os.write
            calls = 0

            def short_then_fail(fd, payload):
                nonlocal calls
                calls += 1
                if calls == 1:
                    return real_write(fd, payload[:8])
                return 0

            with mock.patch.object(FILTER.os, "write", side_effect=short_then_fail):
                self.assertFalse(FILTER._write_outputs(str(output), False, "ignored_context_only", 1))
            self.assertNotIn(b"required=false", output.read_bytes())

    def test_complete_output_write_publishes_required_value_last(self):
        with tempfile.TemporaryDirectory() as directory:
            output = pathlib.Path(directory) / "github-output"
            output.touch()
            self.assertTrue(FILTER._write_outputs(str(output), False, "ignored_context_only", 1))
            data = output.read_bytes()
            self.assertTrue(data.endswith(b"required=false\n"))


class WorkflowContract(unittest.TestCase):
    def test_workflow_still_runs_for_main_and_pr_without_trigger_paths(self):
        self.assertRegex(WORKFLOW_TEXT, r"(?m)^on:\n  push:\n    branches: \[main\]\n  pull_request:\n    branches: \[main\]$")
        self.assertNotRegex(WORKFLOW_TEXT, r"(?m)^    paths:")

    def test_pr_supersession_and_deploy_serialization_are_preserved(self):
        self.assertIn("group: ${{ github.workflow }}-${{ github.event_name == 'pull_request' && github.ref || github.run_id }}", WORKFLOW_TEXT)
        self.assertIn("cancel-in-progress: ${{ github.event_name == 'pull_request' }}", WORKFLOW_TEXT)
        deploy = re.search(r"(?ms)^  deploy:\n(.*?)(?=^  [a-zA-Z0-9_-]+:|\Z)", WORKFLOW_TEXT)
        self.assertIsNotNone(deploy)
        deploy_text = deploy.group(1)
        self.assertIn("needs: [lint-and-test, broker-contract]", deploy_text)
        self.assertIn("if: github.ref == 'refs/heads/main' && github.event_name == 'push'", deploy_text)
        self.assertIn("group: deploy-model-connector", deploy_text)
        self.assertIn("cancel-in-progress: false", deploy_text)

    def test_docker_jobs_removed_with_not_measured(self):
        for job_name in ("docker-e2e", "publish-image", "verify-published-image"):
            self.assertNotRegex(WORKFLOW_TEXT, rf"(?m)^  {job_name}:$")
        self.assertNotRegex(WORKFLOW_TEXT, r"(?m)^    runs-on:.*(?<![\w-])ci-general(?![\w-])")
        self.assertNotIn("docker_e2e_required:", WORKFLOW_TEXT)
        self.assertIn("NOT_MEASURED", WORKFLOW_TEXT)


if __name__ == "__main__":
    unittest.main(verbosity=2)
