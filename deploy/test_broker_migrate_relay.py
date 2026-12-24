"""`migrate` of a copied broker in an owned filesystem: the relay is checked before use and pnpm runs only behind it.
Root ownership is simulated; pnpm and docker are recorders. No service, daemon or database is used.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
RECORDER = '''#!/usr/bin/python3 -I
import json, os, sys
with open({log!r}, 'a') as f:
    f.write(json.dumps([{name!r}, sys.argv[1:], os.environ.get('DATABASE_URL')]) + '\\n')
if sys.argv[1] in ('exec', 'compose') and os.path.exists({log!r} + '.fail'):
    sys.exit(3)
'''


class MigrateTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.log = self.root / 'calls'
        for name in ('bin', 'env', 'run', 'state', 'usr/local/lib/arcanada-compose-broker'):
            (self.root / name).mkdir(parents=True)
        for service in ('muneral', 'transcribator-api'):
            checkout = self.root / 'state' / service
            subprocess.run(['git', 'init', '-q', str(checkout)], check=True)
            subprocess.run(['git', '-C', str(checkout), '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit',
                            '-q', '--allow-empty', '-m', 'fixture'], check=True)
            (checkout / 'docker-compose.prod.yml').write_text('services: {}\n')
            (self.root / 'env' / f'{service}.env').write_text(
                'DATABASE_URL=postgresql://app:fixture-secret-must-not-print@192.0.2.1:5432/fixture\n')
        self.script('bin/stat', '''#!/bin/sh
case "$2" in
%U) echo root;;
%U:%G:%a) echo "root:root:$(/usr/bin/stat -c '%a' "$3")";;
*) exec /usr/bin/stat "$@";;
esac
''')
        for name in ('pnpm', 'docker'):
            self.script(f'bin/{name}', RECORDER.format(log=str(self.log), name=name))
        source = (HERE / 'arcanada-compose-broker.sh').read_text(encoding='utf-8')
        self.pin = re.search(r'^readonly MIGRATE_RELAY_SHA=([0-9a-f]{64})$', source, re.M)
        for pattern, value in ((r'^readonly STATE_ROOT=.*', f'readonly STATE_ROOT={self.root}/state'),
                               (r'^readonly ENV_ROOT=.*', f'readonly ENV_ROOT={self.root}/env'),
                               (r'^readonly PNPM=.*', f'readonly PNPM={self.root}/bin/pnpm'),
                               (r'^readonly DOCKER=.*', f'readonly DOCKER={self.root}/bin/docker'),
                               (r'^readonly PATH=.*', f'readonly PATH={self.root}/bin:/usr/bin:/bin')):
            source, count = re.subn(pattern, value, source, flags=re.M)
            self.assertEqual(count, 1, pattern)
        source = source.replace('/usr/local', f'{self.root}/usr/local').replace('for parent in /usr ', f'for parent in {self.root}/usr ')
        source = source.replace('"$relay" /run ', f'"$relay" {self.root}/run ')
        self.broker = self.script('broker', source)
        self.relay = self.root / 'usr/local/lib/arcanada-compose-broker' / f'{self.pin[1] if self.pin else "unpinned"}.py'
        self.relay.write_bytes((HERE / 'database-auth-relay.py').read_bytes())
        self.relay.chmod(0o600)

    def script(self, name, text):
        path = self.root / name
        path.write_text(text, encoding='utf-8')
        path.chmod(0o755)
        return path

    def migrate(self, service='muneral'):
        result = subprocess.run([str(self.broker), service, 'migrate'], env={'PATH': '/usr/bin:/bin', 'HOME': str(self.root)},
                                capture_output=True, text=True, timeout=15)
        self.assertNotIn('fixture-secret-must-not-print', result.stdout + result.stderr)
        calls = [json.loads(line) for line in self.log.read_text().splitlines()] if self.log.exists() else []
        return result, calls

    def refused(self, reason):
        result, calls = self.migrate()
        self.assertEqual(result.returncode, 1)
        self.assertIn(reason, result.stderr)
        self.assertEqual(calls, [], 'pnpm ran although the relay was refused')
        self.assertNotIn('BROKER_MIGRATE_PASS', result.stdout)

    def test_pin_is_the_digest_of_the_relay_in_this_tree(self):
        self.assertIsNotNone(self.pin, 'the broker pins no relay')
        self.assertEqual(self.pin[1], hashlib.sha256((HERE / 'database-auth-relay.py').read_bytes()).hexdigest())

    def test_prisma_runs_behind_the_relay_without_the_password(self):
        result, calls = self.migrate()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('BROKER_MIGRATE_PASS service=muneral', result.stdout)
        self.assertEqual([c[:2] for c in calls], [['pnpm', ['install', '--frozen-lockfile']],
                                                  ['pnpm', ['exec', 'prisma', 'migrate', 'deploy']]])
        self.assertIsNone(calls[0][2])
        self.assertNotIn('fixture-secret-must-not-print', calls[1][2])
        self.assertIn('postgresql://app@localhost:5432/fixture?host=', calls[1][2])

    def test_runtime_directory_is_fixed_in_the_broker(self):
        source = (HERE / 'arcanada-compose-broker.sh').read_text(encoding='utf-8')
        self.assertEqual(source.count('/usr/bin/python3 -I "$relay" /run "$PNPM" exec prisma migrate deploy'), 1)
        self.assertEqual(source.count('"$PNPM" exec prisma'), 1, 'a second, direct way to run prisma')

    def test_swapped_relay_is_refused(self):
        self.relay.write_text('#!/usr/bin/python3\n')
        self.refused('relay source mismatch')

    def test_missing_symlinked_or_readable_relay_is_refused(self):
        self.relay.chmod(0o644)
        self.refused('relay custody')
        real = self.relay.rename(self.root / 'elsewhere.py')
        self.refused('relay custody')
        real.chmod(0o600)
        self.relay.symlink_to(real)
        self.refused('relay custody')

    def test_relay_directory_writable_by_others_is_refused(self):
        self.relay.parent.chmod(0o777)
        self.refused('writable relay parent')

    def test_failed_migration_fails_the_broker(self):
        Path(f'{self.log}.fail').touch()
        result, calls = self.migrate()
        self.assertEqual(len(calls), 2)
        self.assertEqual(result.returncode, 3)
        self.assertNotIn('BROKER_MIGRATE_PASS', result.stdout)

    def test_compose_recipe_is_unchanged_and_needs_no_relay(self):
        self.relay.unlink()
        result, calls = self.migrate('transcribator-api')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls[-1][0], 'docker')
        self.assertEqual(calls[-1][1][-9:], ['run', '--rm', '-T', '--no-deps', '--entrypoint', 'sh', 'api', '-c',
                                             'npx prisma migrate deploy'])


if __name__ == '__main__':
    unittest.main()
