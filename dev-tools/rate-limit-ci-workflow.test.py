"""Workflow controls for rate-limit CI reporting."""
from pathlib import Path
import os
import subprocess
import unittest

WORKFLOW = Path(__file__).resolve().parents[1] / '.github/workflows/ci.yml'


class WorkflowTest(unittest.TestCase):
    def test_rate_limit_assertions_are_reported_not_measured(self):
        root = WORKFLOW.parents[2]
        result = subprocess.run(['python3', '-B', str(root / 'dev-tools/ci-database-not-measured.py')],
                                env={**os.environ, 'GITHUB_STEP_SUMMARY': ''}, capture_output=True,
                                text=True, timeout=10)
        self.assertEqual(result.returncode, 0)
        spec = (root / 'src/auth/rate-limit.integration.spec.ts').read_text()
        self.assertIn(f'rate-limit.integration.spec.ts ({spec.count(chr(10) + "  it(")})', result.stdout)

    def test_docker_e2e_removed_and_marked_not_measured(self):
        text = WORKFLOW.read_text()
        self.assertNotRegex(text, r'(?m)^  docker-e2e:$')
        self.assertNotRegex(text, r'(?m)^    runs-on:.*(?<![\w-])ci-general(?![\w-])')
        self.assertIn('NOT_MEASURED', text)


if __name__ == '__main__':
    unittest.main()
