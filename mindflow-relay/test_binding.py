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
        self.assertTrue((release/'mobile/mobile-overview.mjs').is_file())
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
        self.assertTrue((out/'mobile/mobile-chat-images.mjs').is_file())
        self.assertTrue((out/'mobile/mobile-overview.mjs').is_file())
        subprocess.run(['node', '--input-type=module', '-e',
                        "await import('./server.mjs'); const m=await import('./mobile/mobile-cloud.mjs');"
                        "if(typeof m.cloudAction!=='function') process.exit(1)"],
                       check=True, cwd=out, env={'PATH': os.environ['PATH'], 'HOME': str(self.home)})

    def test_https_release(self):
        src = self.home / 'pinned/context-dock-plugin/src'
        src.mkdir(parents=True)
        entry = src / 'dashboard-server.mjs'
        entry.touch()
        preload = self.home / 'pinned/start.mjs'
        preload.touch()
        (src / 'mobile-cloud.mjs').write_text(f"const base='{BASE}'")
        plist = self.home / 'Library/LaunchAgents/local.context-dock.dashboard.plist'
        plist.write_bytes(plistlib.dumps(dict(WorkingDirectory=str(self.repo),
                           ProgramArguments=['node', '--import', preload.as_uri(), str(entry)])))
        self.conf.update(hubUrl='https://fixture.example/mindflow-hub', token='X'*43)
        path = self.vault / 'remote-hub.json'
        path.write_text(json.dumps(self.conf))
        e = self.evidence()
        self.assertNotIn('X'*43, json.dumps(e))
        session = dict(username='owner', hash=hashlib.sha256(b'a'*64).hexdigest(), expiresAt=self.expires)
        accounts = dict(version=1, users=[dict(username='owner')], sessions=[session])
        settings = binding.verified_config(e, accounts, 'internal', ingress_key='X'*43)
        self.assertEqual(settings['token'], 'internal')
        for key in (None, 'Y'*43):
            with self.assertRaises(RuntimeError):
                binding.verified_config(e, accounts, 'internal', ingress_key=key)
        for url in ('https://elsewhere.example/mindflow-hub', self.conf['hubUrl']+'?x', self.conf['hubUrl']+'/other'):
            path.write_text(json.dumps(dict(self.conf, hubUrl=url)))
            with self.assertRaises(SystemExit):
                self.evidence()
        path.write_text(json.dumps(self.conf))
        preload.chmod(0o666)
        with self.assertRaises(SystemExit):
            self.evidence()

    def test_ingress_chain(self):
        env = vars(remote).copy()
        exec((ROOT/'binding.py').read_text() + '\n' + (ROOT/'upgrade.py').read_text(), env)
        gate = self.home/'gate'
        gate.mkdir(mode=0o700)
        conf = self.home/'syncnote-gateway/nginx.conf'
        conf.parent.mkdir()
        conf.write_text('''        # BEGIN managed MindFlow Hub ingress
        location = /mindflow-hub { access_log off; error_log /dev/null; return 404; }
        location ^~ /mindflow-hub/ {
            proxy_pass http://127.0.0.1:18969;
        }
        # END managed MindFlow Hub ingress
''')
        (gate/'after').write_bytes(conf.read_bytes())
        (gate/'id').write_text('gate')
        (gate/'mac.key').write_text('X'*43)
        (gate/'mac.key').chmod(0o600)
        file = gate/'keys.json'
        file.write_text(json.dumps(dict(hub='internal',hashes=[hashlib.sha256(b'X'*43).hexdigest()])))
        file.chmod(0o400)
        digest = hashlib.sha256(file.read_bytes()).hexdigest()
        container = dict(Id='gate', State=dict(Running=True), HostConfig=dict(NetworkMode='host'),
                         Args=['/gate.mjs'], Mounts=[dict(Destination='/run/keys.json', Type='bind',
                                                        Source=str(file), RW=False)])
        env['docker'] = lambda op,*a: json.dumps([container]) if op=='inspect' else digest
        hub = dict(NetworkSettings=dict(Ports={'18960/tcp':[dict(HostIp='127.0.0.1',HostPort='18960')]}))
        def verify(token='internal'):
            return env['ingress_key'](self.home/'relay', hub, token, 'https://fixture.example',
                                      'https://fixture.example/mindflow-hub')
        self.assertEqual(verify(), 'X'*43)
        with self.assertRaises(RuntimeError):
            verify('changed')
        digest = 'wrong'
        with self.assertRaises(RuntimeError):
            verify()

    def test_preserve_network(self):
        env = vars(remote).copy()
        exec((ROOT/'binding.py').read_text() + '\n' + (ROOT/'upgrade.py').read_text(), env)
        evidence = dict(binding=dict(mode='preserve'), previous=None)
        self.assertEqual(env['hub_settings'](self.home, evidence), (None,None))
        grant = self.home/'release-old.grant'
        settings = dict(url='http://mindflow-hub:18960',token='internal',
                        accounts=[dict(username='owner',pageId='only',allPages=False)])
        grant.write_text(json.dumps(settings))
        grant.chmod(0o400)
        auth = self.home/'data/auth'
        auth.mkdir(parents=True,mode=0o700)
        (auth/'accounts.json').write_text(json.dumps(dict(users=[dict(username='owner')])))
        (auth/'accounts.json').chmod(0o600)
        networks = dict(Networks={'private':dict(NetworkID='net',Aliases=['mindflow-hub'])})
        hub = dict(Id='hub',State=dict(Running=True),Args=[],NetworkSettings=networks,
                   Config=dict(Env=['MINDFLOW_TOKEN=internal']))
        old = dict(Id='old',NetworkSettings=networks,Mounts=[dict(Type='bind',RW=False,
                   Destination=env['SECRET_PATH'],Source=str(grant))],
                   Config=dict(Env=['MINDFLOW_RELAY_HUB_CONFIG='+env['SECRET_PATH']]))
        net = dict(Id='net',Driver='bridge',Containers={'hub':{},'old':{}})
        def docker(op,*args):
            if op=='exec':
                return hashlib.sha256(grant.read_bytes()).hexdigest()
            return json.dumps([net if op=='network' else old if args[0]=='old' else hub])
        env['docker'] = docker
        evidence['previous'] = env['previous_grant'](self.home,'old')
        def verify():
            return env['hub_settings'](self.home,evidence)
        self.assertEqual(verify(),('net',settings))
        net['Containers']['other'] = {}
        with self.assertRaises(RuntimeError):
            verify()
        net['Containers'] = {'hub':{}}
        self.assertEqual(verify(),('net',settings))
        grant.chmod(0o600)
        settings['accounts'][0]['allPages'] = True
        grant.write_text(json.dumps(settings))
        with self.assertRaises(RuntimeError):
            verify()

    def test_upgrade_command(self):
        base = next(line.split("'")[1] for line in deploy.bundle()['mobile/mobile-cloud.mjs'].splitlines()
                    if line.startswith("const base='"))
        def source(args, **kw):
            return (ROOT.parent / args[2].split(':', 1)[1]).read_bytes()
        with patch.object(binding, 'current_binding', side_effect=AssertionError), patch.object(
                subprocess, 'check_output', side_effect=source), patch.object(subprocess, 'run') as ssh:
            for sha in (None, 'bad'):
                with self.assertRaises(SystemExit):
                    deploy.main('fixture', base, commit=sha, upgrade_only=True)
            deploy.main('fixture', base, commit='b'*40, upgrade_only=True, check_only=True)
            ssh.assert_not_called()
            deploy.main('fixture', base, commit='b'*40, upgrade_only=True)
            script = ssh.call_args.kwargs['input']
            compile(script, '<offline>', 'exec')
            self.assertIn(b"'mode': 'preserve'", script)

    def test_upgrade_only(self):
        for kind in ('plain', 'bound'):
            for failure in ('', 'busy', 'startup', 'reopened'):
                with self.subTest(kind=kind, failure=failure):
                    self.exercise(failure, kind)

    def test_switch(self):
        for failure in ('', 'busy', 'create', 'startup', 'reopened'):
            with self.subTest(failure=failure):
                self.exercise(failure)

    def exercise(self, failure, kind="initial"):
        env = vars(remote).copy()
        exec((ROOT/'binding.py').read_text() + '\n' + (ROOT/'upgrade.py').read_text(), env)
        fragment = (ROOT/'gateway.conf').read_text()
        raw = ('http {\n    server {\n        location /syncnote/ {}\n' + remote.UPDATE_ROUTE +
               fragment + '        location / {}\n    }\n}').encode()
        updated = raw
        start = raw.index(b'            location = /mindflow/request {')
        raw = raw[:start] + raw[raw.index(b'            location = /mindflow/result {'):]
        self.assertTrue(remote.compatible_gateway(raw, updated))
        self.assertFalse(remote.compatible_gateway(raw, updated.replace(b'48m', b'49m')))
        for phase in ['drain', 'closed']:
            self.assertIn('/mindflow/request { return 503;', env['maintenance'](fragment, phase))
        config = self.home / 'nginx.conf'
        config.write_bytes(raw)
        release = Path(tempfile.mkdtemp(dir=self.home))
        evidence = {'binding': {'commit': 'b'*40}}
        existing = self.home/'release-original.grant'
        if kind != 'initial':
            evidence['binding']['mode'] = 'preserve'
            evidence['previous'] = None
        if kind == 'bound':
            if existing.exists():
                existing.chmod(0o600)
            existing.write_text('original')
            existing.chmod(0o400)
            evidence['previous'] = dict(file=existing, network='net', digest='fixture')
        states = {'old': True, 'new': False}
        calls = []

        def docker(op, *args, **kwargs):
            calls.append((op, *args))
            if op == 'create':
                if kind == 'plain':
                    self.assertNotIn('--network', args)
                    self.assertNotIn('MINDFLOW_RELAY_HUB_CONFIG', str(args))
                    return 'new'
                self.assertIn('--network', args)
                self.assertNotIn('fixture-token', str(args))
                grant = self.home / (release.name + '.grant')
                if kind == 'bound':
                    grant = existing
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
            if states['new'] and (failure == 'startup' or failure == 'reopened' and config.read_bytes() == updated):
                raise RuntimeError('fixture')

        def reload_gateway(gw, content):
            self.assertIn(remote.UPDATE_ROUTE.encode(), content)

        env.update(docker=docker, inspect=inspect, health=health, reload_gateway=reload_gateway,
                   previous_grant=lambda *a: evidence['previous'],
                   run=lambda *a: '{}\n200',
                   workers=lambda _: set(), ready=lambda *a: None,
                   hub_settings=lambda *a: (None,None) if kind == 'plain' else ('net', dict(token='fixture-token')))
        with patch.object(remote.time, 'sleep'), patch.object(remote.signal, 'signal'):
            def switch():
                env['upgrade'](self.home, 'gw', config, release, raw, [], BASE, 'old', fragment,
                               evidence)
            if failure:
                with self.assertRaises(RuntimeError):
                    switch()
            else:
                switch()
        self.assertEqual(states, {'old': bool(failure), 'new': not failure})
        self.assertEqual(config.read_bytes(), raw if failure else updated)
        self.assertEqual((self.home / (release.name + '.grant')).exists(), kind == 'initial' and not failure)
        if kind == 'bound':
            self.assertEqual(existing.read_text(), 'original')
        if failure == 'busy':
            self.assertFalse(any(c[0] == 'stop' for c in calls))
