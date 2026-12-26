#!/usr/bin/env python3
"""Workflow contract: no Docker CI jobs remain in ci.yml.

NOT_MEASURED: image build, image publication and check of the published image
do not run in CI; no suitable runner for this repository.
"""
from __future__ import annotations

import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
WORKFLOW = (ROOT / ".github/workflows/ci.yml").read_text()


class DockerE2EConcurrencyContract(unittest.TestCase):
    def test_removed_docker_jobs_absent(self) -> None:
        for job_name in ("docker-e2e", "publish-image", "verify-published-image"):
            self.assertNotRegex(WORKFLOW, rf"(?m)^  {job_name}:$")
        self.assertNotRegex(WORKFLOW, r"(?m)^    runs-on:.*(?<![\w-])ci-general(?![\w-])")

    def test_no_service_containers(self) -> None:
        self.assertNotRegex(WORKFLOW, r"(?m)^    services:")
        self.assertNotIn("job.services.", WORKFLOW)

    def test_not_measured_note_present(self) -> None:
        self.assertIn("NOT_MEASURED", WORKFLOW)

    def test_workflow_still_wires_the_contract_test(self) -> None:
        self.assertIn(
            "PYTHONDONTWRITEBYTECODE=1 python3 -B dev-tools/docker-e2e-concurrency-contract.test.py",
            WORKFLOW,
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
