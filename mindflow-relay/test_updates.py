"""Offline fixtures only. No SDK, network, Docker or real signing material."""
import hashlib
import io
import json
from pathlib import Path
import runpy
import shlex
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

import remote
import updates as u

ROOT = Path(__file__).resolve().parent
CLI = runpy.run_path(str(ROOT.parent / 'scripts/publish-android.py'))
ORIGIN = 'https://fixture.example'
RELAY = (ROOT / 'gateway.conf').read_text()
BEFORE = remote.render('''http {
    server {
        location /syncnote/ { return 200; }
        location / { return 200; }
    }
}
''', RELAY)


def meta(number, data):
    return dict(versionCode=number, versionName='1.0', sha256=hashlib.sha256(data).hexdigest(),
                size=len(data), notes='更新\n说明')


class Updates(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.public = self.root / 'public'
        self.public.mkdir()
        self.stable = self.public / 'stable.json'

    def first(self):
        u.publish(self.root, meta(1, b'old'), b'old', Mock())
        return self.stable.read_bytes()

    def test_order_and_retry(self):
        old = self.first()
        sequence = []
        def verify(name, data):
            sequence.append(name)
            self.assertEqual((self.public / name).read_bytes(), data)
            if name.endswith('.apk'):
                self.assertEqual(self.stable.read_bytes(), old)
        new = meta(2, b'new')
        u.publish(self.root, new, b'new', verify)
        self.assertEqual(sequence, ['MindFlow-2.apk', 'stable.json'])
        self.assertEqual(json.loads(self.stable.read_bytes()), new)
        self.assertEqual((self.root / 'stable.previous.json').read_bytes(), old)
        self.assertEqual((self.public / 'MindFlow-1.apk').read_bytes(), b'old')
        u.publish(self.root, new, b'new', Mock())
        for code in [1, 2]:
            with self.assertRaises(RuntimeError):
                u.publish(self.root, meta(code, b'other'), b'other', Mock())
        self.assertEqual(json.loads(self.stable.read_bytes()), new)

    def test_verify_failure(self):
        fail = Mock(side_effect=[None, RuntimeError()])
        with self.assertRaises(RuntimeError):
            u.publish(self.root, meta(1, b'old'), b'old', fail)
        self.assertFalse(self.stable.exists())
        old = self.first()
        for events in [[RuntimeError()], [None, RuntimeError()]]:
            with self.assertRaises(RuntimeError):
                u.publish(self.root, meta(2, b'new'), b'new', Mock(side_effect=events))
            self.assertEqual(self.stable.read_bytes(), old)

    def test_reject_invalid_or_conflicting(self):
        m = meta(1, b'new')
        for diff in [dict(versionCode=True), dict(versionCode=0), dict(size=1), dict(notes=[]),
                     dict(sha256='A'*64), dict(sha256='0'*64), dict(url='bad')]:
            with self.assertRaises(RuntimeError):
                u.publish(self.root, {**m, **diff}, b'new', Mock())
        self.assertFalse(list(self.public.iterdir()))
        target = self.public / 'MindFlow-1.apk'
        target.write_bytes(b'conflict')
        with self.assertRaises(RuntimeError):
            u.publish(self.root, m, b'new', Mock())
        self.assertEqual(target.read_bytes(), b'conflict')
        self.assertFalse(self.stable.exists())

    def test_gateway_survives_relay_redeploy(self):
        after = u.route(BEFORE)
        self.assertEqual(after.replace(remote.UPDATE_ROUTE, ''), BEFORE)
        self.assertEqual(remote.render(after, RELAY), after)
        self.assertEqual(u.route(after), after)
        for bad in [BEFORE + 'location /mindflow/updates/ {}', after + remote.UPDATE_ROUTE, '']:
            with self.assertRaises(RuntimeError):
                u.route(bad)
        self.assertIn('proxy_pass_request_headers off;', remote.UPDATE_ROUTE)
        self.assertNotIn('Authorization', remote.UPDATE_ROUTE)

    def test_gateway_restore_no_business_container_change(self):
        directory = self.root / 'gateway'
        directory.mkdir()
        config = directory / 'nginx.conf'
        config.write_text(BEFORE)
        def docker(*args, **kwargs):
            if args[0] == 'compose': return 'a'*64
            if args[0] == 'exec': return BEFORE.strip()
            if args[0] == 'ps': return ''
            self.assertEqual(args[0], 'run')
            return 'new'
        def health(base, paths):
            if config.read_text() != BEFORE:
                raise RuntimeError('fixture')
        def run(*args):
            return '' if args[0] == 'ss' else 'HTTP/1.1 404 Not Found\r\nX-MindFlow-Updates: stable'
        with patch.object(u, 'docker', docker), patch.object(u, 'health', health), \
                patch.object(u, 'inspect', side_effect=['host', 'image']), patch.object(u, 'run', run), \
                patch.object(u, 'reload_gateway') as reload, self.assertRaisesRegex(RuntimeError, 'fixture'):
            u.provision(self.root, directory, ORIGIN, 'fixture')
        self.assertEqual(config.read_text(), BEFORE)
        self.assertEqual(reload.call_count, 2)

    def test_verified_copy_and_manifest(self):
        apk = self.root / 'sample.apk'
        apk.write_bytes(b'old')
        pin = self.root / 'pin'
        pin.write_text('1'*64)
        def verify(copy, digest):
            apk.write_bytes(b'changed')
            self.assertEqual(copy.read_bytes(), b'old')
            self.assertEqual(digest, '1'*64)
            return 1
        build = dict(PIN=pin, private=Mock(), verify=verify, TOOLS=self.root,
                     run=Mock(return_value=b"package: name='app.mindflow.mobile' versionCode='1' versionName='1.0'"))
        self.assertEqual(CLI['package'](build, apk, '更新\n说明'), (meta(1, b'old'), b'old'))
        build['verify'] = Mock(side_effect=SystemExit('bad signature'))
        with self.assertRaises(SystemExit):
            CLI['package'](build, apk, '')

    def test_transport(self):
        data = b'fixture-apk-contents'
        payload = json.dumps(meta(1, data)).encode() + b'\n' + data
        with patch.object(subprocess, 'run', return_value=subprocess.CompletedProcess([], 0)) as run:
            CLI['send']('publish', 'fixture', ORIGIN, payload)
            args = run.call_args.args[0]
            self.assertEqual(run.call_args.kwargs['input'], payload)
            self.assertNotIn(data.decode(), str(args))
            source = shlex.split(args[-1])[-1]
            compile(source, 'remote', 'exec')
            for origin in ['http://example.org', ORIGIN + '/other', ORIGIN + '?auth']:
                with self.assertRaises(SystemExit):
                    CLI['send']('publish', 'fixture', origin, payload)
            self.assertEqual(run.call_count, 1)

    def test_content_verification(self):
        response = io.BytesIO(b'wrong')
        response.status = 200
        response.headers = Mock()
        response.headers.get_content_type.return_value = 'application/json'
        response.headers.get.return_value = 'no-store'
        with patch.object(u.urllib.request, 'build_opener') as client, self.assertRaises(RuntimeError):
            client.return_value.open.return_value = response
            u.verify_online(ORIGIN, 'stable.json', b'right')


if __name__ == '__main__':
    unittest.main()
