"""Offline deployment tests. No Docker daemon, SSH connection or live gateway."""
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import deploy
import remote as r

BASE = 'https://relay.example'
FRAGMENT = (deploy.ROOT / 'gateway.conf').read_text()
BEFORE = '''http {
    server {
        location /syncnote/ { proxy_pass http://127.0.0.1:8789/; }
        location / { proxy_pass http://127.0.0.1:8000; }
    }
}
'''


class Deployment(unittest.TestCase):
    def test_payload(self):
        with patch.object(deploy.subprocess, 'run') as run:
            deploy.main('fixture', BASE + '/mindflow/')
            ssh = run.call_args
            self.assertEqual(ssh.args[0][0], 'ssh')
            script = ssh.kwargs['input']
            compile(script, '<ssh>', 'exec')
            self.assertNotIn(b'test_deploy.py', script)
            for name in deploy.SOURCES:
                self.assertIn(name.encode(), script)
            for bad in ('http://relay.example/mindflow/', BASE + '/mindflow/?secret'):
                with self.assertRaises(SystemExit):
                    deploy.main('fixture', bad)

    def test_gateway(self):
        new = r.render(BEFORE, FRAGMENT)
        self.assertEqual(r.render(new, FRAGMENT), new)
        self.assertEqual(new.replace(FRAGMENT, ''), BEFORE)
        for directive in ('proxy_next_upstream off', 'proxy_request_buffering off',
                          'proxy_buffering off', 'proxy_cache off', 'access_log off',
                          'client_max_body_size 48m', 'client_max_body_size 1m'):
            self.assertIn(directive + ';', new)
        for bad in (BEFORE * 2, BEFORE + 'location /mindflow/ {}', new.split('# END')[0]):
            with self.assertRaises(RuntimeError):
                r.render(bad, FRAGMENT)

    def test_health_requires_200_and_json(self):
        for response in ('{}\n200', '{"ok":true}\n302', 'bad\n200'):
            with patch.object(r, 'run', return_value=response), self.assertRaises(RuntimeError):
                r.health(BASE, r.PATHS[2:], 1)

    def exercise(self, old='', failure=''):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            config = root / 'nginx.conf'
            before = (r.render(BEFORE, FRAGMENT) if old else BEFORE).encode()
            config.write_bytes(before)
            inode = config.stat().st_ino
            data = root / 'data'
            data.mkdir()
            marker = data / 'fixture'
            marker.write_text('preserve')
            calls = []
            checks = []

            def docker(*args, **kwargs):
                calls.append(args)
                if args[0] == 'compose':
                    return 'a' * 64
                if args[0] == 'ps':
                    return old
                if args[0] == 'inspect':
                    fmt = args[-2]
                    if 'Mounts' in fmt:
                        return str(data)
                    if 'Labels' in fmt:
                        return '1'
                    if 'Name' in fmt:
                        return '/' + next(c[-1] for c in calls if c[:2] == ('rename', 'old'))
                    return 'true'
                if args[0] == 'create':
                    return 'new'
                if args[0] == 'exec' and args[2] == 'cat':
                    return config.read_text().strip()
                if failure == 'syntax' and args[0] == 'run' and args[-1] == '-t':
                    raise RuntimeError('syntax')
                if failure == 'reload' and args[-1] == 'reload' and config.read_bytes() != before:
                    raise RuntimeError('reload')
                return ''

            def health(origin, paths, *args):
                checks.append((origin, paths))
                if failure == 'public' and origin == BASE and paths == r.PATHS and ('start', 'new') in calls:
                    if ('rm', '-f', 'new') not in calls:
                        raise RuntimeError('public')

            with patch.object(r, 'docker', docker), patch.object(r, 'health', health), \
                    patch.object(r, 'run', return_value=''), patch.object(r.signal, 'signal'), \
                    redirect_stdout(StringIO()):
                def install():
                    r.install(root, root, BASE, {'server.mjs': ''}, FRAGMENT)
                if failure:
                    with self.assertRaisesRegex(RuntimeError, failure):
                        install()
                    self.assertEqual(config.read_bytes(), before)
                    if failure == 'syntax':
                        self.assertFalse(any(c[0] in ('create', 'stop') for c in calls))
                    else:
                        self.assertIn(('rm', '-f', 'new'), calls)
                        if old:
                            self.assertIn(('start', old), calls)
                else:
                    install()
                    self.assertEqual(config.read_text(), r.render(BEFORE, FRAGMENT))
                    self.assertEqual(checks[-1], (BASE, r.PATHS))
                    create = next(c for c in calls if c[0] == 'create')
                    for flag in ('--read-only', '--user', '--log-driver=none',
                                 '127.0.0.1:18967:18967', 'DATA_DIR=/data', 'node:22-alpine'):
                        self.assertIn(flag, create)
                self.assertEqual(inode, config.stat().st_ino)
                self.assertEqual(marker.read_text(), 'preserve')
                self.assertEqual(next(root.glob('release-*/nginx.before')).read_bytes(), before)

    def test_initial(self):
        self.exercise()

    def test_upgrade(self):
        self.exercise('old')

    def test_preflight_failure(self):
        self.exercise(failure='syntax')

    def test_reload_failure(self):
        self.exercise(failure='reload')

    def test_public_failure(self):
        self.exercise(failure='public')

    def test_upgrade_rollback(self):
        self.exercise('old', 'public')


if __name__ == '__main__':
    unittest.main()
