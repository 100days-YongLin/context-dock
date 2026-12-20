"""No SSH, Docker, real account files or live HTTP."""
import hashlib
import json
import os
from pathlib import Path
import plistlib
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

import binding
import deploy
import remote

BASE = 'https://fixture.example/mindflow/'
ROOT = Path(__file__).resolve().parent


class Binding(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.repo = self.home / 'repo'
        src = self.repo / 'context-dock-plugin/src'
        src.mkdir(parents=True)
        (src / 'mobile-cloud.mjs').write_text(f"const base='{BASE}'")
        plist = self.home / 'Library/LaunchAgents/local.context-dock.dashboard.plist'
        plist.parent.mkdir(parents=True)
        plist.write_bytes(plistlib.dumps({'ProgramArguments': ['node', str(src/'dashboard-server.mjs')]}))
        cloud = self.home / '.mindflow-cloud-v1'
        cloud.mkdir(mode=0o700)
        self.file = cloud / 'session.json'
        self.vault = self.repo / 'ContextVault'
        self.vault.mkdir()
        self.conf = dict(enabled=True, hubUrl='http://fixture:18960', workerId='fixture', token='hub-test')
        (self.vault / 'remote-hub.json').write_text(json.dumps(self.conf))
        self.expires = int(time.time()*1000) + 600000

    def evidence(self, all_pages=True):
        scope = dict(vault=str(self.vault), **self.conf)
        fields = ['owner', 'a'*64, binding.digest_json(scope), 'board']
        if all_pages:
            fields.append('allPages')
        saved = dict(username='owner', token='a'*64, expiresAt=self.expires,
                     auto=dict(pageId='board', allPages=all_pages, key=binding.digest_json(fields)))
        self.file.write_text(json.dumps(saved))
        self.file.chmod(0o600)
        with patch.object(Path, 'home', return_value=self.home):
            return binding.current_binding(self.repo, BASE, 'b'*40)

    def test_verified_scope(self):
        e = self.evidence()
        for forbidden in ('owner', 'a'*64, 'hub-test'):
            self.assertNotIn(forbidden, json.dumps(e))
        session = dict(username='owner', hash=hashlib.sha256(b'a'*64).hexdigest(), expiresAt=self.expires)
        accounts = dict(version=1, users=[dict(username='owner'), dict(username='other')], sessions=[session])
        result = binding.verified_config(e, accounts, 'hub-test')
        self.assertEqual(result['url'], 'http://mindflow-hub:18960')
        self.assertEqual(result['accounts'], [
            dict(username='owner', pageId='board', allPages=True, name='MindFlow Hub', label='全部画布')
        ])
        for sessions in [[], [dict(session, username='other')], [dict(session, expiresAt=0)]]:
            with self.assertRaises(RuntimeError):
                binding.verified_config(e, dict(accounts, sessions=sessions), 'hub-test')
        with self.assertRaises(RuntimeError):
            binding.verified_config(e, accounts, 'other')
        e['binding']['allPages'] = False
        with self.assertRaises(RuntimeError):
            binding.verified_config(e, accounts, 'hub-test')

    def test_require_explicit_all_pages(self):
        for scope in [False, None, 'true', 1]:
            with self.subTest(scope=scope), self.assertRaises(SystemExit):
                self.evidence(scope)
        self.evidence()
        saved = json.loads(self.file.read_bytes())
        del saved['auto']['allPages']
        self.file.write_text(json.dumps(saved))
        with patch.object(Path, 'home', return_value=self.home), self.assertRaises(SystemExit):
            binding.current_binding(self.repo, BASE, 'b'*40)
        for scope in [False, None, 'true', 1]:
            with self.subTest(remote=scope), self.assertRaises(RuntimeError):
                binding.verified_config({'binding': {'allPages': scope}}, {}, '')

    def test_read_only_mobile_mount(self):
        sources = deploy.bundle()
        fragment = (ROOT / 'gateway.conf').read_text()
        original = ('http {\n    server {\n        location /syncnote/ {}\n' +
                    remote.UPDATE_ROUTE + fragment + '        location / {}\n    }\n}').encode()
        with patch.object(remote, 'docker', return_value='image'):
            release, updated, options = remote.stage(self.home, 'fixture', original, fragment, sources)
        self.assertEqual(updated, original)
        self.assertIn(f'{release}/mobile:/app/mobile:ro', options)
        self.assertIn(f'{release}/app:/app:ro', options)
        self.assertTrue((release/'app/hub-device.mjs').is_file())
        self.assertTrue((release/'mobile/mobile-cloud.mjs').is_file())
        self.assertTrue(all(f.suffix == '.mjs' for f in (release/'mobile').iterdir()))
        self.assertNotIn(str(self.vault), str(options))
        self.assertNotIn('MINDFLOW_RELAY_HUB_CONFIG', str(options))

    def test_local_binding(self):
        self.evidence()
        with patch.object(Path, 'home', return_value=self.home):
            for field, value in [('workerId', 'other'), ('enabled', False), ('token', 'changed')]:
                (self.vault/'remote-hub.json').write_text(json.dumps({**self.conf, field: value}))
                with self.assertRaises(SystemExit):
                    binding.current_binding(self.repo, BASE, 'b'*40)
            (self.vault/'remote-hub.json').write_text(json.dumps(self.conf))
            self.file.chmod(0o644)
            with self.assertRaises(SystemExit):
                binding.current_binding(self.repo, BASE, 'b'*40)

    def test_isolated_closure(self):
        out = self.home / 'app'
        for name, source in deploy.bundle().items():
            path = out / name
            path.parent.mkdir(exist_ok=True, parents=True)
            path.write_text(source)
        self.assertTrue((out/'mobile/direct-orca-archive.mjs').is_file())
        subprocess.run(['node', '--input-type=module', '-e',
                        "await import('./server.mjs'); const m=await import('./mobile/mobile-cloud.mjs');"
                        "if(typeof m.cloudAction!=='function') process.exit(1)"],
                       check=True, cwd=out, env={'PATH': os.environ['PATH'], 'HOME': str(self.home)})

    def test_switch(self):
        for failure in ('', 'busy', 'create', 'startup', 'reopened'):
            with self.subTest(failure=failure):
                self.exercise(failure)

    def exercise(self, failure):
        env = vars(remote).copy()
        exec((ROOT/'binding.py').read_text() + '\n' + (ROOT/'upgrade.py').read_text(), env)
        fragment = (ROOT/'gateway.conf').read_text()
        raw = ('http {\n    server {\n        location /syncnote/ {}\n' + remote.UPDATE_ROUTE +
               fragment + '        location / {}\n    }\n}').encode()
        config = self.home / 'nginx.conf'
        config.write_bytes(raw)
        release = Path(tempfile.mkdtemp(dir=self.home))
        states = {'old': True, 'new': False}
        calls = []

        def docker(op, *args, **kwargs):
            calls.append((op, *args))
            if op == 'create':
                self.assertIn('--network', args)
                self.assertNotIn('fixture-token', str(args))
                grant = self.home / (release.name + '.grant')
                self.assertIn(f'{grant}:/run/secrets/mindflow-hub.json:ro', args)
                self.assertIn('MINDFLOW_RELAY_HUB_CONFIG=/run/secrets/mindflow-hub.json', args)
                self.assertEqual(grant.stat().st_mode & 0o777, 0o400)
                self.assertEqual(grant.stat().st_uid, os.getuid())
                if failure == 'create':
                    raise RuntimeError('create')
                return 'new'
            if op == 'port':
                return '127.0.0.1:18967'
            if op == 'image':
                return 'image'
            if op in ('stop', 'rm'):
                states[args[-1]] = False
            if op == 'start':
                self.assertFalse(any(states.values()))
                states[args[0]] = True
            if op == 'exec' and args[1] == 'cat':
                return '0: 0000:4A17 0 0A\n' + ('1: 0000:4A17 0 01' if failure == 'busy' else '')

        def inspect(cid, fmt):
            if 'Image' in fmt:
                return 'image'
            if 'Name' in fmt:
                return '/' + remote.NAME + '-' + release.name + '-previous'
            return str(states[cid]).lower()

        def health(*args):
            if states['new'] and (failure == 'startup' or failure == 'reopened' and config.read_bytes() == raw):
                raise RuntimeError('fixture')

        def reload_gateway(gw, content):
            self.assertIn(remote.UPDATE_ROUTE.encode(), content)

        env.update(docker=docker, inspect=inspect, health=health, reload_gateway=reload_gateway,
                   run=lambda *a: '{}\n200',
                   workers=lambda _: set(), ready=lambda *a: None,
                   hub_settings=lambda *a: ('net', dict(token='fixture-token')))
        with patch.object(remote.time, 'sleep'), patch.object(remote.signal, 'signal'):
            def switch():
                env['upgrade'](self.home, 'gw', config, release, raw, [], BASE, 'old', fragment,
                               {'binding': {'commit': 'b'*40}})
            if failure:
                with self.assertRaises(RuntimeError):
                    switch()
            else:
                switch()
        self.assertEqual(states, {'old': bool(failure), 'new': not failure})
        self.assertEqual(config.read_bytes(), raw)
        self.assertEqual((self.home / (release.name + '.grant')).exists(), not failure)
        if failure == 'busy':
            self.assertFalse(any(c[0] == 'stop' for c in calls))
