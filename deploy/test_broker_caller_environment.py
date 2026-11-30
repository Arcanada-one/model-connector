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

    def workflow_run_bodies(self, name):
        workflow = (WORKFLOW.parent / name).read_text(encoding='utf-8')
        return [dedent(body.partition('\n')[2]) if body.startswith('|\n') else body
                for body in re.findall(
                    r'^        (?:- )?run: ([^\n]*\n(?:^          .*\n|^\n)*)', workflow, re.M)]

    def test_workflow_run_bodies_use_shell_variables_for_credentials(self):
        for workflow in ('ci.yml', 'deploy.yml'):
            rendered = '\n'.join(self.workflow_run_bodies(workflow))
            self.assertNotRegex(rendered, r'\$\{\{\s*secrets(?:\.|\[)')
            self.assertNotRegex(rendered,
                                r"""\$\{\{\s*github(?:\.token\b|\[\s*['"]token['"]\s*\])""")
            self.assertNotRegex(rendered, r'\$\{\{\s*(?:env|steps)[^}]*token')

    def test_exact_workflow_steps_enforce_freshness_and_token_custody(self):
        sha, stale = 'a' * 40, 'b' * 40
        push, = [body for body in self.workflow_run_bodies('ci.yml')
                 if 'model-connector deploy-current' in body]
        manual, = [body for body in self.workflow_run_bodies('deploy.yml')
                   if 'actions/runs/$CI_RUN_ID' in body]
        final, = [body for body in self.workflow_run_bodies('deploy.yml')
                  if 'publication_pull_ok' in body]

        with tempfile.TemporaryDirectory(prefix='broker-workflow-') as directory:
            child = Path(directory) / 'child'
            child.write_text(
                r"""#!/usr/bin/python3
import json
import os
from pathlib import Path
import sys

fixture = Path(__file__).parent
command = Path(sys.argv[0]).name
environment = Path("/proc/self/environ").read_bytes()
assert b"fixture-token" not in environment
assert not any(item.startswith((b"GH_TOKEN=", b"mc_read_token="))
               for item in environment.split(bytes([0])))
assert all("fixture-token" not in arg for arg in sys.argv[1:])
with (fixture / "calls").open("a") as log:
    print(command, sys.argv[-1], file=log)
case = os.environ["FIXTURE_CASE"]
sha = os.environ["GITHUB_SHA"]
if command == "sudo":
    assert sys.argv[1:] == ["-n", "/usr/local/sbin/arcanada-compose-broker",
                           "model-connector", "deploy-current", sha]
    assert sys.stdin.buffer.read() == b""
elif command == "docker":
    if sys.argv[1:3] == ["image", "inspect"]:
        print(sha)
elif command == "curl":
    assert sys.argv[1] == "--disable"
    assert "--no-location" in sys.argv and "--location" not in sys.argv
    assert sys.stdin.buffer.read() == b"Authorization: Bearer fixture-token\n"
    if case == "transport":
        sys.exit(6)
    if sys.argv[-1].endswith("/actions/runs/99"):
        print(json.dumps({"head_sha": sha, "head_branch": "main", "event": "push",
                          "status": "completed", "conclusion": "success",
                          "path": ".github/workflows/ci.yml"}))
    else:
        assert sys.argv[-1].endswith("/git/ref/heads/main")
        if case == "duplicate":
            print('{"object":{"sha":"a","sha":"b"}}')
        elif case == "trailing":
            print("{} {}")
        else:
            print(json.dumps({"ref": "refs/heads/main" if case != "wrong-ref" else "refs/heads/old",
                              "object": {"type": "commit", "sha": ("b" * 40) if case == "stale"
                                         else "short" if case == "short" else sha}}))
    print("302" if case == "redirect" else "403" if case == "forbidden" else "200")
""", encoding='utf-8')
            child.chmod(0o700)
            for name in ('sudo', 'docker', 'curl'):
                (Path(directory) / name).symlink_to(child)
            (Path(directory) / 'scripts').symlink_to(HERE.parent / 'scripts', target_is_directory=True)
            for name, script in [('push', push), ('manual', manual), ('final', final)]:
                for case in ('current', 'stale', 'transport', 'duplicate', 'trailing',
                             'wrong-ref', 'short', 'redirect', 'forbidden'):
                    with self.subTest(step=name, case=case):
                        trace = Path(directory) / 'calls'
                        trace.write_text('')
                        result = subprocess.run(
                            ['/bin/bash', '-a', '-x', '-c', script],
                            cwd=directory,
                            env={'PATH': directory + ':/usr/bin:/bin', 'LC_ALL': 'C',
                                 'GH_TOKEN': 'fixture-token', 'mc_read_token': 'inherited-placeholder',
                                 'GITHUB_SHA': sha, 'GITHUB_REF': 'refs/heads/main',
                                 'RELEASE_SHA': sha, 'CI_RUN_ID': '99',
                                 'IMAGE_DIGEST': 'sha256:' + stale + 'b' * 24,
                                 'GITHUB_STEP_SUMMARY': str(Path(directory) / 'summary'),
                                 'FIXTURE_CASE': case},
                            capture_output=True, text=True, timeout=5)
                        self.assertNotIn('fixture-token', result.stdout + result.stderr)
                        expected = 0 if case == 'current' or (name, case) == ('push', 'stale') else 1
                        self.assertEqual(expected, result.returncode, result.stderr)
                        calls = trace.read_text()
                        self.assertEqual('sudo ' in calls, (name, case) == ('push', 'current'))
                        self.assertEqual('/actions/runs/99' in calls, (name, case) == ('manual', 'current'))
                        if case == 'redirect':
                            self.assertEqual(sum(row.startswith('curl ') for row in calls.splitlines()), 1)
                        # The final step writes a public receipt only on a current result.
                        output = Path(directory) / 'digest-post-state.json'
                        if (name, case) == ('final', 'current'):
                            self.assertTrue(output.exists())
                            output.unlink()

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
            redirects = []
            received = []

            class OtherOrigin(SimpleHTTPRequestHandler):
                def log_message(self, *_):
                    pass

                def do_GET(self):
                    received.append(self.headers.get('Authorization'))
                    self.send_error(404)

            class Handler(SimpleHTTPRequestHandler):
                protocol_version = 'HTTP/1.1'

                def log_message(self, *_):
                    pass

                def do_GET(self):
                    if self.headers.get('Authorization') != authorization:
                        self.send_response(401)
                        self.send_header('WWW-Authenticate', 'Basic realm="fixture"')
                        self.send_header('Content-Length', '0')
                        self.end_headers()
                        return
                    authenticated.append(self.path)
                    if redirects:
                        self.send_response(302)
                        self.send_header('Location', redirects[0])
                        self.send_header('Content-Length', '0')
                        self.end_headers()
                        return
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
                command = ['/bin/bash', '-c', broker + '\nsync_remote fixture "$1"\n',
                           'broker-fixture', str(checkout)]
                worker = Thread(target=server.serve_forever)
                worker.start()
                try:
                    run(command, input=token)
                    self.assertFalse(Path(marker.read_text()).exists(), 'credential file remained')
                    with ThreadingHTTPServer(('127.0.0.1', 0), OtherOrigin) as other:
                        redirects.append(f'http://127.0.0.1:{other.server_port}/unexpected')
                        listener = Thread(target=other.serve_forever)
                        listener.start()
                        try:
                            result = subprocess.run(command, env=env, input=token, text=True,
                                                    capture_output=True, timeout=15)
                        finally:
                            other.shutdown()
                            listener.join()
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn('302', result.stderr)
                    self.assertNotIn(token, result.stdout + result.stderr)
                    self.assertEqual(received, [], 'Git followed a cross-origin redirect')
                finally:
                    server.shutdown()
                    worker.join()
            self.assertTrue(authenticated, 'git made no authenticated HTTPS requests')
            self.assertEqual(run(['git', '-C', str(checkout), 'cat-file', '-t', commit]),
                             'commit')
            self.assertFalse(Path(marker.read_text()).exists(), 'credential file remained')


if __name__ == '__main__':
    unittest.main()
