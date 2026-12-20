"""Explicit opt-in only. Verification is repeated on Ubuntu against the live account store."""
import hashlib
import hmac
import json
import os
from pathlib import Path
import plistlib
import re
import time
from urllib.parse import urlsplit


def require_binding(ok):
    if not ok:
        raise RuntimeError('授权依据不完整或已改变，未启用映射')


def private_json(path):
    for file in (path.parent, path):
        st = file.lstat()
        require_binding(not file.is_symlink() and st.st_uid == os.getuid() and not st.st_mode & 0o077)
    require_binding(path.is_file() and st.st_nlink == 1)
    return json.loads(path.read_bytes())


def digest_json(value):
    return hashlib.sha256(json.dumps(value, separators=(',', ':'), ensure_ascii=False).encode()).hexdigest()


def proof(key, challenge):
    return hmac.digest(key.encode(), challenge.encode(), 'sha256').hex()


def current_binding(repo, base, commit):
    try:
        home = Path.home()
        plist = home / 'Library/LaunchAgents/local.context-dock.dashboard.plist'
        launch = plistlib.loads(plist.read_bytes())
        src = repo / 'context-dock-plugin/src'
        require_binding(Path(launch['ProgramArguments'][1]) == src / 'dashboard-server.mjs')
        require_binding("const base='" + base + "'" in (src / 'mobile-cloud.mjs').read_text())
        mount = repo / '.contextdock-mount.json'
        custom = launch.get('EnvironmentVariables', {}).get('CONTEXT_DOCK_VAULT')
        vault = custom or (json.loads(mount.read_bytes()).get('vaultDir') if mount.exists() else None)
        vault = Path(os.path.abspath(repo / Path(vault or 'ContextVault').expanduser()))
        conf = json.loads((vault / 'remote-hub.json').read_bytes())
        scope = dict(vault=str(vault), enabled=True, hubUrl=conf['hubUrl'].strip().rstrip('/'),
                     workerId=conf['workerId'].strip(), token=conf['token'].strip())
        url = urlsplit(scope['hubUrl'])
        require_binding(conf['enabled'] is True and scope['workerId'] and scope['token']
                        and url.scheme == 'http' and url.port == 18960 and url.hostname
                        and not (url.username or url.password or url.query or url.fragment or url.path))
        saved = private_json(home / '.mindflow-cloud-v1/session.json')
        auto = saved['auto']
        page, all_pages = auto['pageId'], auto.get('allPages', False)
        now = int(time.time()*1000)
        require_binding(all_pages is True and isinstance(page, str) and 0 < len(page.strip()) <= 256
                        and now < saved['expiresAt'] <= now + 31*86400000
                        and re.fullmatch('[a-f0-9]{64}', saved['token']))
        key = [saved['username'], saved['token'], digest_json(scope), page, 'allPages']
        require_binding(hmac.compare_digest(auto['key'], digest_json(key)))
        binding = dict(commit=commit, pageId=page, allPages=all_pages, expires=saved['expiresAt'],
                       now=now, nonce=os.urandom(24).hex())
        challenge = digest_json(binding)
        cloud_key = hashlib.sha256(saved['token'].encode()).hexdigest()
        return dict(binding=binding, cloud=proof(cloud_key, challenge + saved['username']),
                    hub=proof(scope['token'], challenge))
    except Exception:
        raise SystemExit('本机绑定、分享范围或身份核验失败') from None


def verified_config(evidence, accounts, token):
    b = evidence['binding']
    now = int(time.time()*1000)
    require_binding(b.get('allPages') is True and isinstance(b.get('pageId'), str)
                    and 0 < len(b['pageId'].strip()) <= 256 and not re.search(r'[\x00-\x1f\x7f]', b['pageId']))
    require_binding(abs(now - b['now']) <= 300000 and now < b['expires'] and accounts['version'] == 1)
    challenge = digest_json(b)
    require_binding(token and hmac.compare_digest(evidence['hub'], proof(token, challenge)))
    matches = [row['username'] for row in accounts['sessions'] if row['expiresAt'] == b['expires']
               and hmac.compare_digest(evidence['cloud'], proof(row['hash'], challenge + row['username']))]
    require_binding(len(matches) == 1 and sum(u['username'] == matches[0] for u in accounts['users']) == 1)
    return dict(url='http://mindflow-hub:18960', token=token,
                accounts=[dict(username=matches[0], pageId=b['pageId'], allPages=True,
                               name='MindFlow Hub', label='全部画布')])
