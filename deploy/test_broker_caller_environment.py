"""Isolated broker caller controls without daemon or service effects."""
import base64
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import re
import ssl
import subprocess
import tempfile
from textwrap import dedent
from threading import Thread
import unittest


HERE = Path(__file__).resolve().parent
WORKFLOW = HERE.parent / '.github/workflows/ci.yml'


class CallerEnvironment(unittest.TestCase):
    def test_installer_refuses_forged_path_identity_before_any_install(self):
        if os.getuid() == 0:
            self.skipTest('receiving negative requires the actual unprivileged UID')
        with tempfile.TemporaryDirectory(prefix='broker-owned-path-') as directory:
            root = Path(directory)
            marker = root / 'identity-called'
            fake = root / 'id'
            # The forged utility ignores the ordinary -u argument and reports root.
            fake.write_text(f'#!/bin/sh\nprintf called > "{marker}"\nprintf "0\\n"\n', encoding='utf-8')
            fake.chmod(0o755)
            result = subprocess.run(
                ['/bin/bash', str(HERE / 'install-arcanada-compose-broker.sh')],
                env={'PATH': str(root) + ':/usr/bin:/bin', 'HOME': str(root), 'LC_ALL': 'C'},
                capture_output=True, text=True, timeout=5)
            self.assertEqual(result.returncode, 1)
            self.assertIn('must run as root', result.stderr)
            self.assertFalse(marker.exists(), 'caller-owned identity utility executed')

    def test_broker_keeps_external_utility_path_readonly(self):
        raw = (HERE / 'arcanada-compose-broker.sh').read_text(encoding='utf-8')
        # Execute only the exact source prefix preceding the service tables.
        prefix = raw.split('declare -rA REPOS=(', 1)[0]
        result = subprocess.run(
            ['/bin/bash', '-c', prefix + '\nprintf "%s\\n" "$PATH"\nPATH=/caller-owned\n'],
            env={'PATH': '/caller-owned', 'LC_ALL': 'C'},
            capture_output=True, text=True, timeout=5)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout.strip(), '/usr/sbin:/usr/bin:/sbin:/bin')
        self.assertIn('readonly variable', result.stderr)

    def workflow_run_bodies(self):
        workflow = WORKFLOW.read_text(encoding='utf-8')
        bodies = re.findall(r'^        (?:- )?run: ([^\n]*\n(?:^          .*\n|^\n)*)',
                            workflow, re.M)
        sync = [body for body in bodies if 'model-connector sync "$GITHUB_SHA"' in body]
        self.assertEqual(len(sync), 1)
        marker, script = sync[0].split('\n', 1)
        self.assertEqual(marker, '|')
        return bodies, dedent(script)

    def test_workflow_run_bodies_use_shell_variables_for_credentials(self):
        bodies, sync = self.workflow_run_bodies()
        rendered_bodies = '\n'.join(bodies)
        self.assertIn('"$GH_TOKEN"', sync)
        self.assertNotRegex(rendered_bodies, r'\$\{\{\s*secrets(?:\.|\[)')
        self.assertNotRegex(rendered_bodies,
                            r"""\$\{\{\s*github(?:\.token\b|\[\s*['"]token['"]\s*\])""")
        self.assertNotRegex(sync, r'\$\{\{\s*(?:env|steps)(?:\.|\[)')

    def test_workflow_sync_sends_credential_only_on_stdin(self):
        _, script = self.workflow_run_bodies()
        token = 'dummy-workflow-credential-fixture'
        sha = 'a' * 40
        with tempfile.TemporaryDirectory(prefix='broker-workflow-') as directory:
            sudo = Path(directory) / 'sudo'
            sudo.write_text(
                '#!/usr/bin/python3\n'
                'import sys\n'
                'from pathlib import Path\n'
                'environment = Path("/proc/self/environ").read_bytes()\n'
                'assert b"GH_TOKEN=" not in environment\n'
                f'assert {token.encode()!r} not in environment\n'
                f'assert sys.argv[1:] == ["-n", "/usr/local/sbin/arcanada-compose-broker", '
                f'"model-connector", "sync", {sha!r}]\n'
                f'assert sys.stdin.buffer.read() == {token.encode()!r}\n'
                'print("synthetic broker reached")\n',
                encoding='utf-8')
            sudo.chmod(0o700)
            result = subprocess.run(
                ['/bin/bash', '-a', '-x', '-c', script],
                env={'PATH': directory + ':/usr/bin:/bin', 'LC_ALL': 'C',
                     'GH_TOKEN': token, 'GITHUB_SHA': sha,
                     'broker_git_credential': 'inherited-placeholder'},
                capture_output=True, text=True, timeout=5)

        self.assertNotIn(token, result.stdout + result.stderr)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), 'synthetic broker reached')

    def test_authenticated_fetch_keeps_credential_out_of_git_child(self):
        token = 'dummy-broker-credential-fixture'
        authorization = 'Basic ' + base64.b64encode(
            f'x-access-token:{token}'.encode()).decode()
        with tempfile.TemporaryDirectory(prefix='broker-fetch-') as directory:
            root = Path(directory)
            env = {'PATH': '/usr/bin:/bin', 'HOME': directory,
                   'GIT_CONFIG_NOSYSTEM': '1', 'LC_ALL': 'C'}

            def run(args, **kwargs):
                return subprocess.run(args, env=env, check=True, capture_output=True,
                                      text=True, timeout=15, **kwargs).stdout.strip()

            remote = root / 'fixture.git'
            run(['git', 'init', '--bare', '--quiet', str(remote)])
            tree = run(['git', '-C', str(remote), 'mktree'], input='')
            commit = run(['git', '-C', str(remote), '-c', 'user.name=Fixture', '-c',
                          'user.email=fixture@example.invalid', 'commit-tree', tree,
                          '-m', 'Fixture content'])
            run(['git', '-C', str(remote), 'update-ref', 'refs/heads/main', commit])
            run(['git', '-C', str(remote), 'update-server-info'])
            checkout = root / 'checkout'
            run(['git', 'init', '--quiet', str(checkout)])
            run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
                 '-days', '1', '-subj', '/CN=localhost', '-addext',
                 'subjectAltName=IP:127.0.0.1', '-keyout', str(root / 'key.pem'),
                 '-out', str(root / 'cert.pem')])
            env['GIT_SSL_CAINFO'] = str(root / 'cert.pem')
            authenticated = []

            class Handler(SimpleHTTPRequestHandler):
                def log_message(self, *_):
                    pass

                def do_GET(self):
                    if self.headers.get('Authorization') != authorization:
                        self.send_response(401)
                        self.send_header('WWW-Authenticate', 'Basic realm="fixture"')
                        self.end_headers()
                        return
                    authenticated.append(self.path)
                    super().do_GET()

            with ThreadingHTTPServer(
                    ('127.0.0.1', 0),
                    lambda *args: Handler(*args, directory=directory)) as server:
                tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
                tls.load_cert_chain(root / 'cert.pem', root / 'key.pem')
                server.socket = tls.wrap_socket(server.socket, server_side=True)
                url = f'https://127.0.0.1:{server.server_port}/fixture.git'
                run(['git', '-C', str(checkout), 'remote', 'add', 'origin', url])

                git_child = root / 'git-child'
                marker = root / 'credential-dir'
                git_child.write_text(
                    '#!/usr/bin/python3\n'
                    'import os, stat, sys\n'
                    'from pathlib import Path\n'
                    'environment = Path("/proc/self/environ").read_bytes()\n'
                    f'assert {token.encode()!r} not in environment\n'
                    f'assert {authorization.split()[1].encode()!r} not in environment\n'
                    'assert b"GIT_CONFIG_VALUE_0=" not in environment\n'
                    f'assert all({token!r} not in arg for arg in sys.argv[1:])\n'
                    'for arg in sys.argv[1:]:\n'
                    '    if arg.startswith("credential.https://"):\n'
                    '        directory = Path(arg.split(".helper=", 1)[1]).parent\n'
                    '        assert stat.S_IMODE(directory.stat().st_mode) == 0o700\n'
                    '        assert stat.S_IMODE((directory / "credential").stat().st_mode) == 0o600\n'
                    f'        Path({str(marker)!r}).write_text(str(directory))\n'
                    'os.execv("/usr/bin/git", ["git", *sys.argv[1:]])\n',
                    encoding='utf-8')
                git_child.chmod(0o700)
                raw = (HERE / 'arcanada-compose-broker.sh').read_text(encoding='utf-8')
                self.assertTrue(raw.endswith('main "$@"\n'))
                broker = raw.removesuffix('main "$@"\n')
                broker = re.sub(r'^readonly GIT=.*$', f'readonly GIT="{git_child}"',
                                broker, flags=re.M)
                broker = broker.replace('declare -rA REPOS=(',
                                        f'declare -rA REPOS=(\n  [fixture]="{url}"')
                broker = broker.replace('declare -rA AUTH=(',
                                        'declare -rA AUTH=(\n  [fixture]=1')
                worker = Thread(target=server.serve_forever)
                worker.start()
                try:
                    run(['/bin/bash', '-c', broker + '\nsync_remote fixture "$1"\n',
                         'broker-fixture', str(checkout)], input=token)
                finally:
                    server.shutdown()
                    worker.join()
            self.assertTrue(authenticated, 'git made no authenticated HTTPS requests')
            self.assertEqual(run(['git', '-C', str(checkout), 'cat-file', '-t', commit]),
                             'commit')
            self.assertFalse(Path(marker.read_text()).exists(), 'credential file remained')


if __name__ == '__main__':
    unittest.main()
