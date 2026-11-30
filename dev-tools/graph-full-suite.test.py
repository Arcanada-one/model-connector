"""Focused orchestration controls only, never the four complete product suites."""
from pathlib import Path
import ast
import hashlib
import importlib.util
import json
import os
import pwd
import shutil
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('full_suite', ROOT / 'scripts/graph_full_suite.py')
subject = importlib.util.module_from_spec(spec)
spec.loader.exec_module(subject)



def short_private_runtime(case):
    """A 0700 exec base that fits the unit '.' AF_UNIX budget (base + 71 bytes < 108) on any host.

    Candidates, in order: the account home (not the patched HOME) and /dev/shm. A candidate is used only
    when a fresh mkdtemp dir under it fits the budget and can execute a file (the regression venv runs
    from it). Runner account homes can be long (/opt/arcanada-runners/<runner>, 39 bytes), so the result
    must not depend on the home alone. When no candidate qualifies the test is skipped with that reason,
    never passed.
    """
    reasons = []
    for parent in (pwd.getpwuid(os.getuid()).pw_dir, '/dev/shm'):
        if not os.path.isdir(parent) or parent.startswith(('/tmp', '/var/tmp')):
            reasons.append(f'{parent}: absent or under /tmp')
            continue
        try:
            runtime = Path(tempfile.mkdtemp(prefix='.m', dir=parent))
        except OSError as exc:
            reasons.append(f'{parent}: {exc}')
            continue
        case.addCleanup(shutil.rmtree, runtime, ignore_errors=True)
        runtime.chmod(0o700)
        if len(str(runtime)) + 14 + 19 + 38 >= 108:
            reasons.append(f'{runtime}: too long for the unit-. socket budget')
            continue
        probe = runtime / 'exec-probe'
        probe.write_text('#!/bin/sh\nexit 0\n')
        probe.chmod(0o700)
        try:
            runnable = subprocess.run([str(probe)], timeout=10).returncode == 0
        except OSError:
            runnable = False
        probe.unlink()
        if not runnable:
            reasons.append(f'{runtime}: cannot execute files')
            continue
        return runtime
    case.skipTest('no short private exec base on this host: ' + '; '.join(reasons))

class Controls(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        # Host Git shims may require HOME. Give fixtures private home state,
        # never the caller's credential/config directory or a global repair.
        home = patch.dict(os.environ, {'HOME': str(self.root)})
        home.start()
        self.addCleanup(home.stop)
        for unit in subject.UNITS[1:]:
            (self.root / unit).mkdir(parents=True)

    def test_exact_native_cwd_contract_and_traversal(self):
        profile = json.loads((ROOT / '.arcana/verify.json').read_text())
        for unit in subject.UNITS:
            argv = profile['deployables'][unit]['full_test']
            self.assertEqual(
                (ROOT / unit / argv[1]).resolve(), ROOT / 'scripts/graph-full-suite-isolated.sh'
            )
            self.assertEqual(argv[-1], unit)
            self.assertNotIn('full_test_timeout_seconds', profile['deployables'][unit])
            subject.check_context(self.root, unit, self.root / unit)
        for unit, cwd in [('watcher', self.root), ('../escape', self.root),
                          ('packages/sdk-ts/../../.', self.root)]:
            with self.assertRaises(subject.Refusal):
                subject.check_context(self.root, unit, cwd)

    def test_symlinked_unit_and_dangling_dotenv_refuse(self):
        (self.root / 'watcher').rmdir()
        (self.root / 'watcher').symlink_to(self.root / 'packages/sdk-ts', target_is_directory=True)
        with self.assertRaises(subject.Refusal):
            subject.check_context(self.root, 'watcher', self.root / 'watcher')
        (self.root / '.env.integration').symlink_to(self.root / 'absent')
        with self.assertRaises(subject.Refusal):
            subject.check_context(self.root, '.', self.root)

    def test_source_symlink_escape_refuses(self):
        (self.root / 'source.py').symlink_to(Path(__file__))
        with self.assertRaises(subject.Refusal):
            subject.checked_file(self.root, 'source.py')

    def test_inventory_physical_changes_refuse(self):
        subprocess.run(['git', 'init', '-q', str(self.root)], check=True)
        p = self.root / 'test_contract.py'
        p.write_text('original')
        subprocess.run(['git', '-C', str(self.root), 'add', 'test_contract.py'], check=True)
        subprocess.run(['git', '-C', str(self.root), '-c', 'user.name=Fixture',
                        '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture'], check=True)
        self.assertEqual(len(subject.inventory(self.root)), 1)
        p.write_text('changed')
        with self.assertRaises(subject.Refusal):
            subject.inventory(self.root)
        p.write_text('original')
        (self.root / 'test_uncommitted.py').write_text('new')
        with self.assertRaises(subject.Refusal):
            subject.inventory(self.root)

    def test_root_union_preserves_all_types_and_external_skip_obligations(self):
        members = ['src/a.spec.ts', 'src/a.integration.spec.ts', 'test/app.e2e-spec.ts',
                   'dev-tools/contract.test.py', 'scripts/fixture.test.sh', 'deploy/test_install.py']
        rows = subject.plan('.', members)
        self.assertEqual(sorted(n for r in rows for n in r['members']), sorted(members))
        self.assertTrue(all(r['verdict'] == 'not_measured' for r in rows))
        self.assertTrue(subject.test_member('deploy/test_billing_transaction.py'))
        self.assertTrue(subject.test_member('dev-tools/rate-limit-ci-workflow.test.py'))
        self.assertFalse(subject.test_member('receipts/old/test_record.py'))

    def test_unknown_suite_cannot_drop_new_member(self):
        with self.assertRaises(subject.Refusal):
            subject.plan('packages/sdk-ts', ['packages/sdk-ts/test/a.spec.ts',
                                              'packages/sdk-ts/test/new.test.sh'])
        with self.assertRaises(subject.Refusal):
            subject.plan('watcher', ['watcher/test/a.spec.ts'])

    def template_source_fixture(self):
        names = ['templates/api-connector-scaffold/README.md',
                 'templates/api-connector-scaffold/{{name}}.connector.ts',
                 subject.AUTHORED_TEMPLATE, 'vitest.config.ts',
                 'src/connectors/base-api.connector.ts',
                 'src/connectors/interfaces/connector.interface.ts']
        for name in names:
            target = self.root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes((ROOT / name).read_bytes())
        subprocess.run(['git', 'init', '-q', str(self.root)], check=True)
        subprocess.run(['git', '-C', str(self.root), 'add', *names], check=True)
        subprocess.run(['git', '-C', str(self.root), '-c', 'user.name=Fixture',
                        '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture'], check=True)
        scratch = self.root / 'private'
        scratch.mkdir(mode=0o700)
        return scratch

    def test_authored_template_is_exact_distinct_obligation_not_prefix_omission(self):
        members = ['src/a.spec.ts', subject.AUTHORED_TEMPLATE,
                   'templates/new/new.spec.ts']
        rows = subject.plan('.', members)
        groups = {r['suite']: r['members'] for r in rows}
        self.assertEqual(groups['maintained-authored-template'], [subject.AUTHORED_TEMPLATE])
        self.assertEqual(groups['maintained-vitest'], ['src/a.spec.ts', 'templates/new/new.spec.ts'])
        self.assertEqual(sorted(n for r in rows for n in r['members']), sorted(members))

    def test_node_test_spec_outside_vitest_include_is_a_regression_member(self):
        members = ['src/a.spec.ts', 'scripts/ci/b.spec.mjs', 'provider-profiles/c.spec.mjs']
        groups = {r['suite']: r['members'] for r in subject.plan('.', members)}
        self.assertEqual(groups['maintained-vitest'], ['src/a.spec.ts', 'scripts/ci/b.spec.mjs'])
        self.assertEqual(groups['maintained-regression'], ['provider-profiles/c.spec.mjs'])

    def test_node_test_spec_runs_under_node_test_with_tap_counts(self):
        name = 'provider-profiles/fi10-persona-resolve.spec.mjs'
        argv, kind = subject.root_regression_command(ROOT, name)
        self.assertEqual((argv[:3], kind), (['node', '--test', '--test-reporter=tap'], 'node-tap'))
        self.assertEqual(argv[3], str(ROOT / name))
        with self.assertRaises(subject.Refusal):
            subject.root_regression_command(ROOT, 'scripts/ci/ci-observation.spec.mjs')

    def test_vitest_include_still_covers_every_vitest_spec_mjs(self):
        config = (ROOT / 'vitest.config.ts').read_text()
        self.assertIn("'scripts/**/*.spec.mjs'", config)
        listed = subprocess.run(['git', '-C', str(ROOT), 'ls-files', '-z', '--', '*.spec.mjs'],
                                capture_output=True, check=True).stdout.decode().split('\0')
        node_specs = [n for n in listed if n and subject.node_test_spec(n)]
        self.assertTrue(node_specs)
        for name in node_specs:
            self.assertIn("from 'node:test'", (ROOT / name).read_text())

    def test_authored_template_render_binds_actual_sources_and_keeps_assertions(self):
        scratch = self.template_source_fixture()
        result = subject.render_authored_template(self.root, scratch, [subject.AUTHORED_TEMPLATE])
        self.assertEqual(len(result['source_bindings']), 6)
        self.assertEqual(len(result['rendered_files']), 2)
        source = (ROOT / subject.AUTHORED_TEMPLATE).read_text()
        actual = (result['target'] / 'scaffoldprobe.connector.spec.ts').read_text()
        self.assertEqual(actual.count('it('), source.count('it('))
        self.assertNotIn('{{', actual)
        self.assertIn('probe-secondary', actual)
        self.assertIn('vi.stubGlobal', actual)
        self.assertIn('unmocked scaffold fetch refused',
                      (result['target'] / 'no-network.mjs').read_text())
        with self.assertRaises(subject.Refusal):
            subject.render_authored_template(self.root, scratch, ['templates/new/new.spec.ts'])

    def test_authored_template_uncommitted_dependency_refuses(self):
        scratch = self.template_source_fixture()
        (self.root / 'templates/api-connector-scaffold/README.md').write_text('changed')
        with self.assertRaises(subject.Refusal):
            subject.render_authored_template(self.root, scratch, [subject.AUTHORED_TEMPLATE])

    def test_authored_template_unknown_placeholder_refuses_even_if_committed(self):
        scratch = self.template_source_fixture()
        path = self.root / subject.AUTHORED_TEMPLATE
        path.write_text(path.read_text() + '\n// {{UNKNOWN}}\n')
        subprocess.run(['git', '-C', str(self.root), 'add', subject.AUTHORED_TEMPLATE], check=True)
        subprocess.run(['git', '-C', str(self.root), '-c', 'user.name=Fixture',
                        '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'unknown'], check=True)
        with self.assertRaises(subject.Refusal):
            subject.render_authored_template(self.root, scratch, [subject.AUTHORED_TEMPLATE])

    def test_authored_template_rendered_tamper_cannot_be_verified(self):
        scratch = self.template_source_fixture()
        runner = self.root / 'node_modules/.bin/vitest'
        runner.parent.mkdir(parents=True)
        runner.touch()
        def executor(argv, cwd, env, deadline, private, name):
            target = private / 'authored-template'
            report = {'success': True, 'numTotalTests': 1, 'numPassedTests': 1,
                      'numFailedTests': 0, 'testResults': [{
                          'name': str(target / 'scaffoldprobe.connector.spec.ts'),
                          'assertionResults': [{'status': 'passed'}]}]}
            (target / 'result.json').write_text(json.dumps(report))
            with (target / 'scaffoldprobe.connector.ts').open('a') as stream:
                stream.write('/* tamper */')
            return {'argv': argv, 'exit_code': 0, 'output': ''}
        with patch.object(subject.shutil, 'which', return_value='/owned/tool'):
            rows = subject.run_root_suites(self.root,
                subject.plan('.', [subject.AUTHORED_TEMPLATE]), scratch, executor)
        self.assertEqual(rows[0]['verdict'], 'not_measured')
        self.assertEqual(rows[0]['executions'][0]['reason'], 'rendered execution source changed')

    def test_authored_template_source_read_uses_private_home_without_ambient_home(self):
        scratch = self.template_source_fixture()
        with patch.dict(os.environ, {}, clear=True):
            result = subject.render_authored_template(self.root, scratch, [subject.AUTHORED_TEMPLATE])
        self.assertEqual(len(result['source_bindings']), 6)
        self.assertEqual((scratch / 'template-git-home').stat().st_mode & 0o777, 0o700)

    def document(self):
        return {'numTotalTests': 1, 'numPassedTests': 1, 'numFailedTests': 0,
                'testResults': [{'name': str(self.root / 'watcher/test/a.spec.ts'),
                                 'assertionResults': [{'status': 'passed'}]}]}

    def test_actual_vitest_count_parsing_and_skipped_preservation(self):
        doc = self.document()
        self.assertEqual(subject.vitest_counts(doc, ['watcher/test/a.spec.ts'], self.root),
                         {'passed': 1, 'failed': 0, 'skipped': 0})
        doc['testResults'][0]['assertionResults'][0]['status'] = 'pending'
        doc['numPassedTests'] = 0
        self.assertEqual(subject.vitest_counts(doc, ['watcher/test/a.spec.ts'], self.root)['skipped'], 1)

    def test_vitest_missing_duplicate_unexpected_zero_and_false_count(self):
        mutations = [lambda d: d.update(numTotalTests=2),
                     lambda d: d['testResults'].append(d['testResults'][0]),
                     lambda d: d['testResults'][0].update(assertionResults=[]),
                     lambda d: d['testResults'][0].update(name='/escaped/a.spec.ts')]
        for mutate in mutations:
            doc = self.document()
            mutate(doc)
            with self.assertRaises(subject.Refusal):
                subject.vitest_counts(doc, ['watcher/test/a.spec.ts'], self.root)
        with self.assertRaises(subject.Refusal):
            subject.vitest_counts(self.document(), ['watcher/test/missing.spec.ts'], self.root)

    def test_pytest_exact_identity_not_equal_count_substitution(self):
        collection = 'tests/test_client.py::test_one\ntests/test_client.py::test_two\n'
        xml = '<testsuites><testsuite><testcase classname="tests.test_client" name="test_one"/><testcase classname="tests.test_client" name="test_two"><skipped/></testcase></testsuite></testsuites>'
        counts = subject.pytest_counts(collection, xml,
                                      ['packages/sdk-python/tests/test_client.py'], 'packages/sdk-python')
        self.assertEqual(counts, {'passed': 1, 'failed': 0, 'skipped': 1})
        with self.assertRaises(subject.Refusal):
            subject.pytest_counts(collection, xml.replace('test_two', 'different'),
                                  ['packages/sdk-python/tests/test_client.py'], 'packages/sdk-python')

    def test_tap_complete_raw_counts_refuse_missing_and_duplicates(self):
        self.assertEqual(subject.bats_counts('1..2\nok 1 fixture\nok 2 other # skip unavailable\n'),
                         {'passed': 1, 'failed': 0, 'skipped': 1})
        for text in ['1..0\n', '1..2\nok 1 only\n', '1..2\nok 1 a\nok 1 b\n']:
            with self.assertRaises(subject.Refusal):
                subject.bats_counts(text)

    def test_environment_sentinel_never_in_child_argv_or_output(self):
        sentinel = 'fixture-secret-must-not-escape'
        with patch.dict(os.environ, {'PROVIDER_API_KEY': sentinel, 'NODE_OPTIONS': sentinel}):
            env = subject.clean_environment(self.root, self.root)
        self.assertNotIn(sentinel, json.dumps(env))
        command = [sys.executable, '-B', '-c',
                   "import os; assert 'PROVIDER_API_KEY' not in os.environ; assert 'NODE_OPTIONS' not in os.environ; print('fixture boundary passed')"]
        result = subject.execute(command, self.root, env, time.monotonic() + 5, self.root, 'boundary')
        self.assertEqual(result['exit_code'], 0)
        self.assertNotIn(sentinel, json.dumps(result))
        self.assertEqual(result['output'].strip(), 'fixture boundary passed')

    def test_owned_timeout_preserves124_and_native_exit(self):
        env = {'PATH': os.defpath}
        result = subject.execute([sys.executable, '-B', '-c', 'import time; time.sleep(10)'],
                                 self.root, env, time.monotonic() + .05, self.root, 'timeout')
        self.assertEqual(result['exit_code'], 124)
        result = subject.execute([sys.executable, '-B', '-c', 'raise SystemExit(9)'],
                                 self.root, env, time.monotonic() + 5, self.root, 'failure')
        self.assertEqual(result['exit_code'], 9)

    def test_missing_command_not_measured127(self):
        result = subject.execute(['/fixture/no-such-command'], self.root, {},
                                 time.monotonic() + 5, self.root, 'missing')
        self.assertEqual(result['exit_code'], 127)

    def test_skipped_suite_and_unrun_build_bats_not_pass(self):
        suites = subject.plan('watcher', ['watcher/test/a.spec.ts', 'watcher/test/a.bats'])
        def child(argv, cwd, env, deadline, scratch, name):
            doc = self.document()
            doc['numPassedTests'] = 0
            doc['testResults'][0]['assertionResults'][0]['status'] = 'pending'
            Path(argv[-1].split('=', 1)[1]).write_text(json.dumps(doc))
            return {'argv': argv, 'exit_code': 0, 'output': '', 'duration_s': 0}
        results = subject.run_suites(self.root, 'watcher', suites, self.root, child)
        self.assertEqual([r['verdict'] for r in results], ['not_measured'] * 3)

    def root_entrypoint_fixture(self):
        scripts = self.root / 'scripts'
        scripts.mkdir()
        for name in ['graph-full-suite.sh', 'graph_full_suite.py']:
            (scripts / name).write_bytes((ROOT / 'scripts' / name).read_bytes())
        (self.root / 'test_contract.py').write_text('import unittest\nclass Fixture(unittest.TestCase):\n def test_boundary(self): self.assertTrue(True)\nif __name__ == "__main__": unittest.main()\n')
        (self.root / 'test').mkdir()
        (self.root / 'test/app.e2e-spec.ts').write_text('throw new Error("must never execute")')
        subprocess.run(['git', 'init', '-q', str(self.root)], check=True)
        subprocess.run(['git', '-C', str(self.root), 'add', 'scripts', 'test_contract.py', 'test'], check=True)
        subprocess.run(['git', '-C', str(self.root), '-c', 'user.name=Fixture',
                        '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture'], check=True)

    def test_actual_root_entrypoint_refuses_missing_empty_public_and_symlink_tmpdir(self):
        self.root_entrypoint_fixture()
        public = self.root / 'public'
        public.mkdir(mode=0o755)
        public.chmod(0o755)
        private = self.root / 'private'
        private.mkdir(mode=0o700)
        link = self.root / 'link'
        link.symlink_to(private, target_is_directory=True)
        for value in [None, '', str(public), str(link)]:
            env = {'PATH': os.defpath, 'HOME': str(self.root)}
            if value is not None:
                env['TMPDIR'] = value
            with self.subTest(TMPDIR=value):
                result = subprocess.run(['bash', 'scripts/graph-full-suite.sh', '.'], cwd=self.root,
                                        env=env, capture_output=True, text=True, timeout=10)
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn('FULL_FALLBACK_TEST_REFUSED: invalid source/path/environment', result.stderr)
                self.assertEqual(list(self.root.rglob('execution.json')), [])

    def test_isolated_entrypoint_provisions_private_tmpdir_and_preserves_exit_status(self):
        scripts = self.root / 'scripts'
        scripts.mkdir()
        (self.root / 'node_modules').mkdir()
        (scripts / 'graph-full-suite-isolated.sh').write_bytes(
            (ROOT / 'scripts/graph-full-suite-isolated.sh').read_bytes())
        runner = scripts / 'graph-full-suite.sh'
        runner.write_text(
            '#!/usr/bin/env bash\n'
            '[[ "$1" == watcher ]] || exit 9\n'
            'printf "%s\\n%s\\n%s\\n" "$TMPDIR" "$HOME" "$(stat -c %a "$TMPDIR")"\n'
            '[[ -z "${FIXTURE_SECRET:-}" ]] || exit 10\n'
            'exit 23\n'
        )
        # The private dir must live outside /tmp (world-writable); the base is a short 0700 dir under the account home
        # (not the patched HOME), so it fits the unit-. socket budget whatever the depth of the host home.
        runtime = short_private_runtime(self)
        self.assertFalse(str(runtime).startswith(('/tmp/', '/var/tmp/')), runtime)
        # Unit '.' additionally builds the hash-locked regression venv from PyPI (scripts/graph-full-suite-
        # regression.requirements.txt), which this hermetic fixture cannot do; the private TMPDIR/HOME and
        # exit-status contract is the same for every unit, so it is checked on 'watcher' here, and unit '.'
        # must refuse - never skip its regressions - when the lock is absent.
        env = {'PATH': os.defpath, 'HOME': str(self.root), 'FIXTURE_SECRET': 'must-not-leak',
               'XDG_RUNTIME_DIR': str(runtime)}
        refused = subprocess.run(['bash', 'scripts/graph-full-suite-isolated.sh', '.'], cwd=self.root,
                                 env=env, capture_output=True, text=True, timeout=10)
        self.assertEqual(refused.returncode, 1, refused.stdout + refused.stderr)
        self.assertIn('FULL_FALLBACK_TEST_REFUSED: regression lock file missing', refused.stderr)
        self.assertEqual(list(runtime.iterdir()), [])
        result = subprocess.run(
            ['bash', 'scripts/graph-full-suite-isolated.sh', 'watcher'],
            cwd=self.root,
            env={'PATH': os.defpath, 'HOME': str(self.root), 'FIXTURE_SECRET': 'must-not-leak',
                 'XDG_RUNTIME_DIR': str(runtime)},
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(result.returncode, 23, result.stdout + result.stderr)
        tempdir, home, mode = result.stdout.strip().splitlines()
        self.assertEqual(mode, '700')
        self.assertEqual(Path(home).parent.parent, self.root / 'node_modules/.cache/graph-full-suite/runs')
        self.assertFalse(Path(tempdir).exists())
        self.assertEqual(Path(tempdir).parent, runtime.resolve())
        self.assertFalse(str(Path(tempdir)).startswith(('/tmp/', '/var/tmp/')), tempdir)
        self.assertNotIn('must-not-leak', result.stdout + result.stderr)

    def test_isolated_entrypoint_unit_root_installs_only_the_hash_locked_wheelhouse(self):
        # Unit '.' succeeds hermetically when the lock and matching wheels are provided offline
        # (GRAPH_FULL_SUITE_WHEELHOUSE -> --no-index --find-links): the suite then runs on the private
        # venv python, which resolves the locked jsonschema from the venv. A wheel whose bytes do not
        # match the locked sha256 is refused and the suite never starts.
        import hashlib, zipfile
        scripts = self.root / 'scripts'
        scripts.mkdir()
        (self.root / 'node_modules').mkdir()
        (scripts / 'graph-full-suite-isolated.sh').write_bytes(
            (ROOT / 'scripts/graph-full-suite-isolated.sh').read_bytes())
        (scripts / 'graph-full-suite.sh').write_text(
            '#!/usr/bin/env bash\n'
            '[[ "$1" == . ]] || exit 9\n'
            'python3 -c "import sys, jsonschema; print(sys.executable); print(jsonschema.__file__)"\n'
            'exit 23\n'
        )
        wheelhouse = self.root / 'wheelhouse'
        wheelhouse.mkdir(mode=0o700)
        wheel = wheelhouse / 'jsonschema-4.23.0-py3-none-any.whl'
        files = {
            'jsonschema/__init__.py': 'FIXTURE = True\n',
            'jsonschema-4.23.0.dist-info/METADATA': 'Metadata-Version: 2.1\nName: jsonschema\nVersion: 4.23.0\n',
            'jsonschema-4.23.0.dist-info/WHEEL': 'Wheel-Version: 1.0\nGenerator: fixture\nRoot-Is-Purelib: true\nTag: py3-none-any\n',
        }
        record = ''.join(f'{name},,\n' for name in files) + 'jsonschema-4.23.0.dist-info/RECORD,,\n'
        with zipfile.ZipFile(wheel, 'w') as archive:
            for name, body in files.items():
                archive.writestr(name, body)
            archive.writestr('jsonschema-4.23.0.dist-info/RECORD', record)
        digest = hashlib.sha256(wheel.read_bytes()).hexdigest()
        lock = scripts / 'graph-full-suite-regression.requirements.txt'
        runtime = short_private_runtime(self)
        env = {'PATH': os.defpath, 'HOME': str(self.root), 'XDG_RUNTIME_DIR': str(runtime),
               'GRAPH_FULL_SUITE_WHEELHOUSE': str(wheelhouse)}

        lock.write_text(f'jsonschema==4.23.0 --hash=sha256:{digest}\n')
        result = subprocess.run(['bash', 'scripts/graph-full-suite-isolated.sh', '.'], cwd=self.root,
                                env=env, capture_output=True, text=True, timeout=180)
        self.assertEqual(result.returncode, 23, result.stdout + result.stderr)
        executable, module = result.stdout.strip().splitlines()[-2:]
        venv = (self.root / 'node_modules/.cache/graph-full-suite/runs').resolve()
        self.assertTrue(executable.startswith(str(venv) + '/'), executable)
        self.assertTrue(executable.endswith('/regression-python/bin/python3'), executable)
        self.assertTrue(module.startswith(str(venv) + '/'), module)

        lock.write_text(f'jsonschema==4.23.0 --hash=sha256:{"0" * 64}\n')
        tampered = subprocess.run(['bash', 'scripts/graph-full-suite-isolated.sh', '.'], cwd=self.root,
                                  env=env, capture_output=True, text=True, timeout=180)
        self.assertEqual(tampered.returncode, 1, tampered.stdout + tampered.stderr)
        self.assertIn('FULL_FALLBACK_TEST_REFUSED: hash-locked regression dependencies could not be installed',
                      tampered.stderr)
        self.assertNotIn('regression-python/bin/python3', tampered.stdout)

    def test_actual_root_entrypoint_dispatches_local_regression_retains_app_hold(self):
        self.root_entrypoint_fixture()
        temp = self.root / 'private'
        temp.mkdir(mode=0o700)
        result = subprocess.run(['bash', 'scripts/graph-full-suite.sh', '.'], cwd=self.root,
                                env={'PATH': os.defpath, 'TMPDIR': str(temp), 'HOME': str(self.root),
                                     'PROVIDER_API_KEY': 'fixture-secret-no-escape'}, capture_output=True, text=True)
        self.assertEqual(result.returncode, 127, result.stderr)
        self.assertNotIn('fixture-secret-no-escape', result.stdout + result.stderr)
        paths = list(temp.glob('mc-full-*/execution.json'))
        self.assertEqual(len(paths), 1)
        report = json.loads(paths[0].read_text())
        self.assertEqual([r['verdict'] for r in report['results']], ['not_measured', 'verified'])
        self.assertEqual(report['results'][1]['executions'][0]['counts']['passed'], 1)
        self.assertEqual(report['results'][0]['held_members'], ['test/app.e2e-spec.ts'])
        self.assertEqual(report['exit_code'], 127)
        self.assertEqual(len(list(temp.glob('mc-full-*/*.log'))), 1)

    def root_dispatch_fixture(self, members):
        for member in members:
            p = self.root / member
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text('fixture only')
        runner = self.root / 'node_modules/.bin/vitest'
        runner.parent.mkdir(parents=True)
        runner.write_text('fixture only')
        return subject.plan('.', members)

    def root_child(self, calls, status='passed', missing=False):
        def child(argv, cwd, env, deadline, scratch, name):
            calls.append(argv)
            self.assertNotIn('PROVIDER_API_KEY', env)
            self.assertNotIn('DATABASE_URL', env)
            self.assertNotIn('NODE_OPTIONS', env)
            if argv[0] == 'pnpm':
                output = next(a.split('=', 1)[1] for a in argv if a.startswith('--outputFile='))
                members = [a for a in argv[argv.index('--outputFile=' + output) + 1:]
                           if not a.startswith('-')]
                document = {'numTotalTests': len(members),
                            'numPassedTests': len(members) if status == 'passed' else 0,
                            'numFailedTests': 0,
                            'testResults': [{'name': str(self.root / m),
                                             'assertionResults': [{'status': status}]} for m in members]}
                if missing:
                    document['testResults'] = []
                Path(output).write_text(json.dumps(document))
            return {'argv': argv, 'exit_code': 0, 'output': '', 'duration_s': 0}
        return child

    def test_root_dispatches_exact_local_members_and_retains_live_and_app(self):
        offline = sorted(subject.OFFLINE_INTEGRATION)[0]
        members = ['src/a.spec.ts', offline, 'src/auth/live.integration.spec.ts',
                   'test/app.e2e-spec.ts', 'scripts/control.test.sh']
        suites = self.root_dispatch_fixture(members)
        calls = []
        with patch.object(subject.shutil, 'which', return_value='/fixture/runner'), patch.dict(os.environ, {
                'PROVIDER_API_KEY': 'sentinel-secret', 'DATABASE_URL': 'sentinel-secret',
                'MC_ALLOW_LIVE': '1', 'NODE_OPTIONS': 'sentinel-secret'}):
            result = subject.run_root_suites(self.root, suites, self.root, self.root_child(calls))
        self.assertEqual(len(calls), 3)
        full_vitest_calls = [args for args in calls if args[0] == 'pnpm' and '--maxWorkers=4' in args]
        self.assertEqual(len(full_vitest_calls), 1)
        self.assertEqual(sorted(n for r in result for n in r['members']), sorted(members))
        held = [n for r in result for n in r.get('held_members', [])]
        self.assertEqual(set(held), {'src/auth/live.integration.spec.ts', 'test/app.e2e-spec.ts'})
        self.assertFalse(any('live.integration.spec.ts' in a or 'app.e2e-spec.ts' in a for args in calls for a in args))
        self.assertEqual([r['verdict'] for r in result], ['not_measured', 'not_measured', 'verified', 'verified'])
        self.assertEqual(subject.execution_code(result), 127)

    def test_disposable_store_profile_runs_only_fixed_members_with_red_controls(self):
        members = sorted(subject.DISPOSABLE_STORE_INTEGRATION) + [
            sorted(subject.OFFLINE_INTEGRATION)[0],
            'src/connectors/image-generation/provider.integration.spec.ts',
            'test/app.e2e-spec.ts']
        suites = self.root_dispatch_fixture(members)
        with tempfile.TemporaryDirectory() as directory:
            scratch = Path(directory)
            runner_temp = scratch / 'runner'
            socket = runner_temp / 'mc-owned-postgres-123-1-456/socket'
            socket.mkdir(parents=True)
            env = {'GITHUB_REPOSITORY': 'Arcanada-one/model-connector',
                   'GRAPH_DISPOSABLE_STORE_PROFILE': subject.DISPOSABLE_STORE_PROFILE,
                   'DATABASE_URL': 'postgresql://test:test@127.0.0.1:55432/connector_test',
                   'REDIS_HOST': '127.0.0.1', 'REDIS_PORT': '56379',
                   'REDIS_PREFIX': 'mc-ga-123-1-456:', 'RUNNER_TEMP': str(runner_temp),
                   'GITHUB_RUN_ID': '123', 'GITHUB_RUN_ATTEMPT': '1', 'GRAPH_CHECK_RUN_ID': '456',
                   'BENCH_OWNED_TEST_PG_SOCKET': str(socket)}
            calls = []
            def child(argv, cwd, child_env, deadline, private, name):
                calls.append((argv, child_env.copy(), name))
                if name.startswith('disposable-store-control-'):
                    spec_name = argv[-1]
                    report = {'success': False, 'numTotalTests': 1, 'numPassedTests': 0,
                              'numFailedTests': 1, 'testResults': [{'name': str(self.root / spec_name),
                                  'assertionResults': [{'status': 'failed'}]}]}
                    Path(argv[argv.index('--reporter=json') + 1].split('=', 1)[1]).write_text(json.dumps(report))
                    return {'argv': argv, 'exit_code': 1, 'output': '', 'duration_s': 0}
                if argv[0] == 'pnpm' and 'migrate' in argv:
                    return {'argv': argv, 'exit_code': 0, 'output': '', 'duration_s': 0}
                selected = [a for a in argv[argv.index('--reporter=json') + 1:]
                            if not a.startswith('--')]
                report = {'success': True, 'numTotalTests': len(selected),
                          'numPassedTests': len(selected), 'numFailedTests': 0,
                          'testResults': [{'name': str(self.root / name),
                              'assertionResults': [{'status': 'passed'}]} for name in selected]}
                Path(argv[argv.index('--reporter=json') + 1].split('=', 1)[1]).write_text(json.dumps(report))
                return {'argv': argv, 'exit_code': 0, 'output': '', 'duration_s': 0}
            with patch.dict(os.environ, env, clear=True), patch.object(subject.shutil, 'which', return_value='/fixture/pnpm'):
                rows = subject.run_root_suites(self.root, suites, scratch, child)
        store = next(row for row in rows if row['suite'] == 'maintained-integration-disposable-store')
        self.assertEqual(store['verdict'], 'verified')
        self.assertEqual(store['control'], {'result': 'PASS_RED'})
        self.assertEqual([c['result'] for c in store['controls']], ['PASS_RED', 'PASS_RED'])
        self.assertEqual(set(store['members']), subject.DISPOSABLE_STORE_INTEGRATION)
        self.assertTrue(all('DATABASE_URL' in child_env for _, child_env, _ in calls))
        self.assertFalse(any('provider.integration.spec.ts' in arg for args, _, _ in calls for arg in args))
        self.assertEqual(subject.execution_code(rows), 127)

    def test_disposable_store_profile_validation_is_exact_and_fail_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            runner_temp = Path(directory) / 'runner'
            socket = runner_temp / 'mc-owned-postgres-123-1-456/socket'
            socket.mkdir(parents=True)
            env = {'GITHUB_REPOSITORY': 'Arcanada-one/model-connector',
                   'GRAPH_DISPOSABLE_STORE_PROFILE': subject.DISPOSABLE_STORE_PROFILE,
                   'DATABASE_URL': 'postgresql://test:test@127.0.0.1:55432/connector_test',
                   'REDIS_HOST': '127.0.0.1', 'REDIS_PORT': '56379',
                   'REDIS_PREFIX': 'mc-ga-123-1-456:', 'RUNNER_TEMP': str(runner_temp),
                   'GITHUB_RUN_ID': '123', 'GITHUB_RUN_ATTEMPT': '1', 'GRAPH_CHECK_RUN_ID': '456',
                   'BENCH_OWNED_TEST_PG_SOCKET': str(socket)}
            with patch.dict(os.environ, env, clear=True):
                accepted = subject.disposable_store_environment(Path(directory))
            self.assertEqual(accepted['RUN_INTEGRATION'], '1')
            for key, value in [('GITHUB_REPOSITORY', 'Arcanada-one/other'),
                               ('REDIS_PREFIX', 'foreign:')]:
                mutated = dict(env, **{key: value})
                with patch.dict(os.environ, mutated, clear=True), self.assertRaises(subject.Refusal):
                    subject.disposable_store_environment(Path(directory))

    def test_root_missing_runner_refuses_before_spawn(self):
        suites = self.root_dispatch_fixture(['src/a.spec.ts'])
        with patch.object(subject.shutil, 'which', return_value=None):
            result = subject.run_root_suites(self.root, suites, self.root,
                lambda *args: self.fail('missing runner spawned a child'))
        self.assertEqual(result[0]['verdict'], 'not_measured')
        self.assertEqual(subject.execution_code(result), 127)

    def test_root_skipped_missing_and_zero_counts_never_verify(self):
        for status, missing in [('pending', False), ('passed', True)]:
            with self.subTest(status=status, missing=missing), tempfile.TemporaryDirectory() as directory:
                scratch = Path(directory)
                if not (self.root / 'src/a.spec.ts').exists():
                    suites = self.root_dispatch_fixture(['src/a.spec.ts'])
                calls = []
                with patch.object(subject.shutil, 'which', return_value='/fixture/runner'):
                    result = subject.run_root_suites(self.root, suites, scratch,
                        self.root_child(calls, status, missing))
                self.assertEqual(result[0]['verdict'], 'not_measured')
                self.assertEqual(subject.execution_code(result), 127)
        for output in ['', 'Ran 0 tests in 0s\n\nOK\n']:
            with self.assertRaises(subject.Refusal):
                subject.regression_counts('unittest', output)

    def test_root_new_unknown_type_and_duplicate_members_refuse_before_spawn(self):
        for members in [['dev-tools/new.test.ts'], ['src/a.spec.ts', 'src/a.spec.ts']]:
            with self.subTest(members=members), tempfile.TemporaryDirectory() as directory:
                scratch = Path(directory)
                for member in members:
                    p = self.root / member
                    p.parent.mkdir(parents=True, exist_ok=True)
                    p.write_text('fixture only')
                with self.assertRaises(subject.Refusal):
                    subject.run_root_suites(self.root, subject.plan('.', members), scratch,
                        lambda *args: self.fail('invalid member spawned a child'))

    def test_root_raw_failure_and_timeout_keep_suffix_and_held_obligations(self):
        for code in [9, 124]:
            with self.subTest(code=code), tempfile.TemporaryDirectory() as directory:
                scratch = Path(directory)
                members = ['scripts/a.test.sh', 'scripts/b.test.sh', 'test/app.e2e-spec.ts']
                for member in members:
                    p = self.root / member
                    p.parent.mkdir(parents=True, exist_ok=True)
                    p.write_text('fixture only')
                calls = []
                def child(argv, *args):
                    calls.append(argv)
                    return {'argv': argv, 'exit_code': code, 'output': 'fixture failure', 'duration_s': 0}
                with patch.object(subject.shutil, 'which', return_value='/fixture/runner'):
                    result = subject.run_root_suites(self.root, subject.plan('.', members), scratch, child)
                self.assertEqual(len(calls), 1)
                self.assertEqual(result[1]['held_members'], ['scripts/b.test.sh'])
                self.assertEqual(result[1]['executions'][0]['exit_code'], code)
                self.assertEqual(subject.execution_code(result), 1 if code == 9 else 124)

    def test_root_maintained_regression_commands_and_real_count_parsers(self):
        members = ['scripts/a.test.sh', 'scripts/a.test.mjs', 'dev-tools/a.spec.bats', 'dev-tools/test_a.py']
        for member in members:
            p = self.root / member
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text('fixture only')
        commands = [subject.root_regression_command(self.root, member) for member in members]
        self.assertEqual([c[0][0] for c in commands], ['bash', 'node', 'bats', sys.executable])
        self.assertEqual(subject.regression_counts('unittest', 'Ran 2 tests in 0.1s\nOK (skipped=1)\n'),
                         {'passed': 1, 'failed': 0, 'skipped': 1})
        tap = '# tests 2\n# pass 1\n# fail 0\n# skipped 1\n# cancelled 0\n# todo 0\n'
        self.assertEqual(subject.regression_counts('node-tap', tap)['skipped'], 1)
        for text in ['', tap + '# tests 2\n', tap.replace('# pass 1', '# pass 2')]:
            with self.assertRaises(subject.Refusal):
                subject.regression_counts('node-tap', text)

    def test_root_missing_physical_vitest_dependency_refuses_before_spawn(self):
        suites = self.root_dispatch_fixture(['src/a.spec.ts'])
        (self.root / 'node_modules/.bin/vitest').unlink()
        with patch.object(subject.shutil, 'which', return_value='/fixture/runner'):
            result = subject.run_root_suites(self.root, suites, self.root,
                lambda *args: self.fail('missing dependency spawned a child'))
        self.assertEqual(result[0]['verdict'], 'not_measured')
        self.assertIn('owned Vitest dependency', result[0]['executions'][0]['reason'])

    def test_root_source_escape_and_expected_failure_cannot_verify(self):
        suites = self.root_dispatch_fixture(['src/a.spec.ts'])
        path = self.root / 'src/a.spec.ts'
        path.unlink()
        path.symlink_to(Path(__file__))
        with self.assertRaises(subject.Refusal):
            subject.run_root_suites(self.root, suites, self.root,
                lambda *args: self.fail('escaped source spawned a child'))
        self.assertEqual(subject.regression_counts('unittest',
            'Ran 1 test in 0.1s\nOK (expected failures=1)\n')['skipped'], 1)


class ArmEvidence(unittest.TestCase):
    """KCP-0027 arm evidence emitted by the root runner: data only, never a verdict."""

    def repo(self, tmp):
        root = Path(tmp)
        (root / '.arcana').mkdir()
        (root / '.arcana/verify.json').write_text('{"schema":"VerifyProfile/v1"}\n')
        git = ['git', '-C', str(root), '-c', 'user.name=t', '-c', 'user.email=t@example.invalid']
        subprocess.run(['git', '-C', str(root), 'init', '-q'], check=True)
        subprocess.run([*git, 'add', '.'], check=True)
        subprocess.run([*git, 'commit', '-qm', 'x'], check=True)
        return root, subprocess.run(['git', '-C', str(root), 'rev-parse', 'HEAD'],
                                    capture_output=True, check=True).stdout.decode().strip()

    def results(self):
        ok = {'verdict': 'verified', 'counts': {'passed': 3, 'failed': 0, 'skipped': 0}}
        return [
            {'suite': 'maintained-app-e2e', 'verdict': 'not_measured', 'held_members': ['test/app.e2e-spec.ts']},
            {'suite': 'maintained-authored-template', 'executions': [dict(ok)]},
            {'suite': 'maintained-integration', 'executions': [dict(ok)],
             'held_members': ['src/connectors/image-generation/vertex/vertex-auth.service.integration.spec.ts']},
            {'suite': 'maintained-integration-disposable-store', 'executions': [dict(ok)],
             'control': {'result': 'PASS_RED'}},
            {'suite': 'maintained-regression',
             'executions': [dict(ok), {'verdict': 'verified', 'counts': None}]},
            {'suite': 'maintained-vitest', 'executions': [dict(ok)]},
        ]

    def test_executed_arms_carry_counts_and_held_arms_are_not_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, head = self.repo(tmp)
            arms = subject.build_arms(root, self.results(), head)
        self.assertEqual(set(arms), {'schema', 'head', 'definition', 'arms', 'not_run'})
        self.assertEqual(arms['not_run'], ['app-e2e', 'integration-external-provider'])
        by_name = {a['name']: a for a in arms['arms']}
        self.assertEqual(set(by_name), {'authored-template', 'integration-offline-contracts',
                                        'integration-disposable-store', 'regression', 'vitest-default'})
        # An exit-status validator counts as exactly one passed check; nothing is invented beyond that.
        self.assertEqual(by_name['regression']['counts'], {'total': 4, 'passed': 4, 'failed': 0, 'skipped': 0})
        for arm in arms['arms']:
            self.assertEqual(arm['head'], head)
            if arm['name'] == 'integration-disposable-store':
                self.assertEqual(arm['backend'], 'real_disposable')
                self.assertEqual(arm['control'], {'result': 'PASS_RED'})
            else:
                self.assertEqual(arm['backend'], 'stub')
        self.assertEqual(len(arms['definition']['sha256']), 64)

    def test_unexecuted_or_skipped_or_unclassified_never_becomes_an_executed_arm(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, head = self.repo(tmp)
            results = self.results()
            results[5] = {'suite': 'maintained-vitest', 'executions': [{'verdict': 'not_measured', 'exit_code': 127}]}
            results[4]['held_members'] = ['deploy/x.sh']
            arms = subject.build_arms(root, results, head)
            self.assertNotIn('vitest-default', {a['name'] for a in arms['arms']})
            self.assertNotIn('regression', {a['name'] for a in arms['arms']})
            self.assertIn('vitest-default', arms['not_run'])
            self.assertIn('regression', arms['not_run'])
            results = self.results()
            results[2]['held_members'] = ['src/new-area/thing.integration.spec.ts']
            with self.assertRaises(subject.Refusal):
                subject.build_arms(root, results, head)

    def test_committed_definition_names_every_arm_the_runner_can_emit(self):
        profile = json.loads((ROOT / '.arcana/verify.json').read_text())
        defined = {a['name']: a['requires'] for a in profile['deployables']['.']['full_test_arms']}
        self.assertEqual(defined, {
            'vitest-default': 'stub_ok', 'integration-offline-contracts': 'stub_ok',
            'authored-template': 'stub_ok', 'regression': 'stub_ok',
            'integration-disposable-store': 'real_disposable',
            'integration-external-provider': 'real_external', 'app-e2e': 'real_disposable'})


class ProgramDisposableStoreContract(unittest.TestCase):
    PROGRAM_WORKFLOW_BLOB = '8813746a06478bf2de69b67d1e5e4125a3ef6bd7'

    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix='program-store-contract-')
        self.addCleanup(temp.cleanup)
        self.runner_temp = Path(temp.name).resolve()
        fixture_path = ROOT / 'dev-tools/fixtures/program-disposable-store-contract.json'
        self.fixture = json.loads(fixture_path.read_text(encoding='utf-8'))
        self.assertEqual(self.PROGRAM_WORKFLOW_BLOB, self.fixture['program_workflow_blob'])
        wrapper = (ROOT / 'scripts/graph-full-suite-isolated.sh').read_text(encoding='utf-8')
        self.bash_block = wrapper[wrapper.index('disposable_store_env=()\n'):wrapper.index('\nset +e\nenv -i')]
        self.environment = {'PATH': os.defpath, 'RUNNER_TEMP': str(self.runner_temp), **self.fixture['job']}
        self.binding = {
            key: value.replace('${RUNNER_TEMP}', str(self.runner_temp))
            for key, value in self.fixture['binding'].items()
        }

    def verified_program_workflow(self, source):
        raw = source.read_bytes()
        blob = hashlib.sha1(f'blob {len(raw)}\0'.encode() + raw).hexdigest()
        self.assertEqual(self.PROGRAM_WORKFLOW_BLOB, blob,
                         'Program workflow differs from the pinned blob; the signed caller refresh is required')
        return raw

    def producer_binding(self, raw, stub_source):
        step = raw.decode().split('        id: candidate_disposable_stores\n', 1)[1]
        setup = textwrap.dedent(step.split('        run: |\n', 1)[1].split('\n      - name:', 1)[0])
        # Extract the committed Program Docker stub without importing its test harness.
        tree = ast.parse(stub_source.read_text(encoding='utf-8'))
        fixture = next(node for node in tree.body
                       if isinstance(node, ast.ClassDef) and node.name == 'CandidateDisposableStores')
        stub = next(node for node in ast.walk(fixture) if isinstance(node, ast.Call)
                    and isinstance(node.func, ast.Attribute) and node.func.attr == 'write_text'
                    and isinstance(node.func.value, ast.Name) and node.func.value.id == 'docker')
        docker = self.runner_temp / 'docker'
        docker.write_text(textwrap.dedent(ast.literal_eval(stub.args[0].args[0])), encoding='utf-8')
        docker.chmod(0o700)
        capture = self.runner_temp / 'graph-admission/stage-userpath/run.fixture'
        capture.mkdir(parents=True, mode=0o700)
        env = {**self.environment, 'PATH': str(self.runner_temp) + os.pathsep + os.defpath,
               'RANGE_BASE': self.fixture['candidate_base'], 'CAPTURE_ROOT': str(capture),
               'GITHUB_OUTPUT': str(self.runner_temp / 'setup-output')}
        run = subprocess.run(['/bin/bash', '-e', '-o', 'pipefail'], input=setup, cwd=ROOT,
                             env=env, text=True, capture_output=True, timeout=20)
        self.assertEqual(0, run.returncode, run.stderr)
        data = (self.runner_temp / 'graph-admission/run.fixture.stores').read_bytes().split(b'\0')
        self.assertEqual(b'', data.pop())
        self.assertEqual(len(self.binding), len(data))
        return dict(zip(self.binding, (field.decode() for field in data), strict=True))

    def bash_environment(self, env):
        header = "set -euo pipefail\nset -- .\nrefuse() { printf '%s\\n' \"$1\" >&2; exit 1; }\n"
        emit = """printf '%s\\0' "${disposable_store_env[@]}"
"""
        return subprocess.run(['/bin/bash', '-e', '-o', 'pipefail'], input=header + self.bash_block + emit,
                              cwd=ROOT, env=env, text=True, capture_output=True, timeout=10)

    def test_workflow_pin_refuses_byte_drift(self):
        workflow = ROOT / '.github/workflows/graph-admission.yml'
        mutated = self.runner_temp / 'graph-admission.yml'
        mutated.write_bytes(workflow.read_bytes() + b'\n# fixture mutation\n')
        with self.assertRaisesRegex(AssertionError, 'workflow differs from the pinned blob'):
            self.verified_program_workflow(mutated)

    def test_pinned_program_binding_accepts_and_refuses_job_drift(self):
        source = os.environ.get('MC_TEST_PINNED_PROGRAM_WORKFLOW')
        stub = os.environ.get('MC_TEST_PINNED_PROGRAM_DOCKER_TEST')
        self.assertEqual(bool(source), bool(stub))
        workflow = Path(source) if source else ROOT / '.github/workflows/graph-admission.yml'
        raw = self.verified_program_workflow(workflow)
        if stub:
            actual = self.producer_binding(raw, Path(stub))
            self.assertEqual(self.binding, actual)
        else:
            # The signed caller refresh supplies the exact producer bytes to public CI.
            # Verify those bytes before using the recorded non-secret binding transcript.
            actual = self.binding
            Path(actual['BENCH_OWNED_TEST_PG_SOCKET']).mkdir(parents=True)
        env = {**self.environment, **actual}
        positive = self.bash_environment(env)
        self.assertEqual(0, positive.returncode, positive.stderr)
        forwarded = dict(item.split('=', 1) for item in positive.stdout.split('\0') if item)
        self.assertEqual({key: value for key, value in env.items() if key != 'PATH'}, forwarded)
        # Revalidate both directly and after Bash's env -i allowlist boundary.
        for values in (env, forwarded):
            with patch.dict(os.environ, values, clear=True):
                accepted = subject.disposable_store_environment(self.runner_temp)
            self.assertEqual({**actual, 'RUN_INTEGRATION': '1'}, accepted)

        old_socket = self.runner_temp / 'graph-admission/mc-owned-postgres/socket'
        old_socket.mkdir(parents=True)
        foreign_socket = self.runner_temp / 'mc-owned-postgres-123-2-457/socket'
        foreign_socket.mkdir(parents=True)
        cases = [
            ('old prefix', {'REDIS_PREFIX': 'mc-ga-123-2:'}, 'prefix is not job-bound'),
            ('old socket', {'BENCH_OWNED_TEST_PG_SOCKET': str(old_socket)}, 'owned PostgreSQL socket path'),
            ('foreign check run', {'REDIS_PREFIX': 'mc-ga-123-2-457:',
                                   'BENCH_OWNED_TEST_PG_SOCKET': str(foreign_socket)}, 'prefix is not job-bound'),
            ('foreign socket alone', {'BENCH_OWNED_TEST_PG_SOCKET': str(foreign_socket)}, 'owned PostgreSQL socket path'),
            ('absent check ID', {'GRAPH_CHECK_RUN_ID': ''}, 'job identity is invalid'),
            ('unknown profile', {'GRAPH_DISPOSABLE_STORE_PROFILE': 'invalid'}, 'profile is not bound'),
        ]
        for name, mutation, reason in cases:
            with self.subTest(name=name):
                mutated = {**env, **mutation}
                refused = self.bash_environment(mutated)
                self.assertEqual(1, refused.returncode, refused.stderr)
                self.assertIn(reason, refused.stderr)
                with patch.dict(os.environ, mutated, clear=True), self.assertRaisesRegex(subject.Refusal, reason):
                    subject.disposable_store_environment(self.runner_temp)


if __name__ == '__main__':
    unittest.main()
