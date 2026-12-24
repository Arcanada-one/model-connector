"""Execute only the CI glue with disposable command doubles, never Docker/services."""
from pathlib import Path
import json
import os
import subprocess
import tempfile
import textwrap
import unittest

WORKFLOW = Path(__file__).resolve().parents[1] / '.github/workflows/ci.yml'


def step(name):
    lines = WORKFLOW.read_text().splitlines()
    start = lines.index('      - name: ' + name)
    assert lines[start + 1] == '        run: |'
    body = []
    for line in lines[start + 2:]:
        if line and not line.startswith('          '):
            break
        body.append(line)
    return textwrap.dedent('\n'.join(body))


class WorkflowTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='mc-ci-glue-')
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        self.events = self.root / 'events.jsonl'
        docker = self.bin / 'docker'
        docker.write_text('''#!/usr/bin/env python3
import json,os,sys
with open(os.environ['MC_TEST_EVENTS'],'a') as f:f.write(json.dumps(sys.argv[1:])+'\\n')
''')
        docker.chmod(0o700)
        self.env = {**os.environ, 'PATH': str(self.bin) + ':' + os.environ['PATH'],
                    'MC_TEST_EVENTS': str(self.events), 'GITHUB_RUN_ID': '123',
                    'GITHUB_RUN_ATTEMPT': '2', 'PYTHONDONTWRITEBYTECODE': '1'}

    def execute(self, name, **extra):
        return subprocess.run(['bash', '-c', step(name)], cwd=self.root,
                              env={**self.env, **extra}, capture_output=True, timeout=10)

    def read_events(self):
        return [json.loads(line) for line in self.events.read_text().splitlines()] if self.events.exists() else []

    def test_rate_limit_assertions_are_reported_not_measured(self):
        root = WORKFLOW.parents[2]
        result = subprocess.run(['python3', '-B', str(root / 'dev-tools/ci-database-not-measured.py')],
                                env={**os.environ, 'GITHUB_STEP_SUMMARY': ''}, capture_output=True,
                                text=True, timeout=10)
        self.assertEqual(result.returncode, 0)
        spec = (root / 'src/auth/rate-limit.integration.spec.ts').read_text()
        self.assertIn(f'rate-limit.integration.spec.ts ({spec.count(chr(10) + "  it(")})', result.stdout)

    def test_dotenv_override_refuses_before_image_build(self):
        (self.root / '.env.integration').write_text('')
        result = self.execute('Build isolated rate-limit test stage')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.read_events(), [])

    def test_dangling_dotenv_link_refuses_before_image_build(self):
        (self.root / '.env.integration').symlink_to(self.root / 'absent')
        result = self.execute('Build isolated rate-limit test stage')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.read_events(), [])


if __name__ == '__main__':
    unittest.main()
