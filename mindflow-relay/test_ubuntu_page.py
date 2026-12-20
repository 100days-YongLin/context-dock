"""No SSH, real credentials, Docker, or live network."""
import json
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

import binding
import deploy
import remote


class UbuntuPage(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        apps = Path(folder.name).resolve()
        self.root = apps / 'mindflow-relay'
        self.root.mkdir(mode=0o700)
        self.sha = 'b' * 40
        self.path = self.root / 'hub-page.json'
        self.grant = dict(commit=self.sha, username='owner', pageId='board', allPages=False)
        self.approve()
        self.login = dict(username='owner', expiresAt=int(time.time()*1000)+600000)
        self.accounts = dict(version=1, users=[dict(username='owner')], sessions=[self.login])
        data = apps / 'mindflow-hub/data'
        data.mkdir(parents=True)
        self.state = data / 'hub-state.json'
        self.state.write_text('{"pages":[{"id":"board","nodes":[]},{"id":"other","nodes":[]}]}')
        self.hub = dict(Mounts=[dict(Destination='/data', Source=str(data))])

    def approve(self, **changes):
        self.path.write_text(json.dumps({**self.grant, **changes}))
        self.path.chmod(0o600)

    def settings(self):
        return binding.ubuntu_page_config(self.root, self.sha, self.accounts, 'fixture', self.hub)

    def test_narrow_scope_without_mac(self):
        with patch.object(Path, 'home', side_effect=AssertionError):
            self.assertEqual(self.settings()['accounts'], [
                dict(username='owner', pageId='board', allPages=False, name='MindFlow Hub', label='授权画布')])

    def test_bad_scope(self):
        for change in [dict(allPages=x) for x in (True, 0, None, 'false')] + [
            dict(commit='a'*40), dict(username='other'), dict(pageId='unknown'),
            dict(extra='no'), dict(pageId='board\n')]:
            self.approve(**change)
            with self.assertRaises(RuntimeError):
                self.settings()
        self.approve()
        self.path.write_text(self.path.read_text()[:-1]+',"allPages":false}')
        with self.assertRaises(RuntimeError):
            self.settings()

    def test_missing_expired_future_login(self):
        for sessions in [[], [dict(self.login, expiresAt=0)], [dict(self.login, username='another')],
                         [dict(self.login, expiresAt=int(time.time()*1000)+31*86400000)]]:
            self.accounts['sessions'] = sessions
            with self.assertRaises(RuntimeError):
                self.settings()

    def test_mount_and_duplicate_page(self):
        self.state.write_text('{"pages":[{"id":"board","nodes":[]},{"id":"board","nodes":[]}]}')
        with self.assertRaises(RuntimeError):
            self.settings()
        self.hub['Mounts'] = []
        with self.assertRaises(RuntimeError):
            self.settings()

    def test_permissions(self):
        self.path.chmod(0o644)
        with self.assertRaises(RuntimeError):
            self.settings()
        self.path.chmod(0o600)
        other = self.path.rename(self.root/'moved')
        self.path.symlink_to(other)
        with self.assertRaises(RuntimeError):
            self.settings()

    def test_deploy_selection(self):
        def source(args, **kw):
            return (deploy.ROOT.parent / args[2].split(':', 1)[1]).read_bytes()
        with patch.object(binding, 'current_binding', side_effect=AssertionError), \
             patch.object(subprocess, 'check_output', side_effect=source), \
             patch.object(subprocess, 'run') as ssh:
            base = 'https://fixture.invalid/mindflow/'
            with self.assertRaises(SystemExit):
                deploy.main('fixture', base, True, self.sha, ubuntu_page=True)
            deploy.main('fixture', base, commit=self.sha, ubuntu_page=True, check_only=True)
            ssh.assert_not_called()
            deploy.main('fixture', base, commit=self.sha, ubuntu_page=True)
            raw = ssh.call_args.kwargs['input']
            compile(raw, '<offline>', 'exec')
            self.assertIn(b"'mode': 'ubuntu-page'", raw)
            self.assertNotIn(str(self.path).encode(), raw)

    def test_ubuntu_lookup_and_worker_pids(self):
        env = vars(remote).copy()
        exec((deploy.ROOT/'binding.py').read_text() + '\n' + (deploy.ROOT/'upgrade.py').read_text(), env)
        self.hub.update(Id='hub', State=dict(Running=True), Args=['server.mjs'],
                        NetworkSettings=dict(Networks={'private': dict(NetworkID='net', Aliases=['mindflow-hub'])}),
                        Config=dict(Env=['MINDFLOW_TOKEN=fixture']))
        network = dict(Id='net', Driver='bridge', Containers={'hub': {}})
        def docker(op, *args):
            if op == 'top':
                return 'UID PID PPID CMD\n100 501 100 nginx: worker process'
            return json.dumps([self.hub if op == 'inspect' else network])
        env.update(docker=docker, private_json=lambda p: self.accounts)
        evidence = dict(binding=dict(commit=self.sha, mode='ubuntu-page'))
        self.assertEqual(env['hub_settings'](self.root, evidence), ('net', self.settings()))
        self.assertEqual(env['workers']('gateway'), {'501'})
        self.approve(allPages=True)
        with self.assertRaises(RuntimeError):
            env['hub_settings'](self.root, evidence)

    def test_sibling_route_preserved(self):
        ingress = '''        # BEGIN managed MindFlow Hub ingress
        location = /mindflow-hub { access_log off; error_log /dev/null; return 404; }
        location ^~ /mindflow-hub/ {
            if ($http_x_forwarded_proto != https) { return 403; }
            proxy_set_header X-MindFlow-Desktop $http_x_mindflow_desktop;
            proxy_pass http://127.0.0.1:18969;
        }
        # END managed MindFlow Hub ingress
'''
        fragment = (deploy.ROOT/'gateway.conf').read_text()
        raw = ('http {\n    server {\n        location /syncnote/ {}\n' + remote.UPDATE_ROUTE +
               ingress + fragment + '        location / {}\n    }\n}')
        self.assertEqual(remote.render(raw, fragment), raw)
        for extra in ['location /mindflow/ {}','include /tmp/file;', 'proxy_pass http://localhost:18967;']:
            with self.assertRaises(RuntimeError):
                remote.render(raw.replace('            proxy_set_header', '            '+extra+'\n            proxy_set_header'),fragment)
        with self.assertRaises(RuntimeError):
            remote.render(ingress+raw,fragment)


if __name__ == '__main__':
    unittest.main()
