"""Explicit opt-in only. Verification is repeated on Ubuntu against the live account store."""
import hashlib
import hmac
import json
import os
from pathlib import Path
import plistlib
import re
import time
from urllib.parse import urlsplit, unquote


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
        args = launch['ProgramArguments']
        entry = Path(args[-1])
        if args[1:] != [str(src / 'dashboard-server.mjs')]:
            # A pinned Dashboard release may use a private Node preload,
            # with the workspace still fixed by launchd's WorkingDirectory.
            require_binding(len(args) == 4 and Path(args[0]).name == 'node' and args[1] == '--import'
                            and launch['WorkingDirectory'] == str(repo) and entry.is_absolute()
                            and entry.parts[-3:] == ('context-dock-plugin', 'src', 'dashboard-server.mjs'))
            module = urlsplit(args[2])
            preload = Path(unquote(module.path))
            release = entry.parents[2]
            require_binding(module.scheme == 'file' and not (module.netloc or module.query or module.fragment)
                            and preload.suffix == '.mjs' and preload.resolve().is_relative_to(release.resolve())
                            and entry.resolve().is_relative_to(release.resolve()))
            for path in (release, plist, entry, preload, entry.parent / 'mobile-cloud.mjs'):
                st = path.lstat()
                require_binding(not path.is_symlink() and st.st_uid == os.getuid() and not st.st_mode & 0o022
                                and (path.is_dir() if path == release else path.is_file()))
        for directory in {src, entry.parent}:
            require_binding("const base='" + base + "'" in (directory / 'mobile-cloud.mjs').read_text().splitlines())
        mount = repo / '.contextdock-mount.json'
        custom = launch.get('EnvironmentVariables', {}).get('CONTEXT_DOCK_VAULT')
        vault = custom or (json.loads(mount.read_bytes()).get('vaultDir') if mount.exists() else None)
        vault = Path(os.path.abspath(repo / Path(vault or 'ContextVault').expanduser()))
        conf = json.loads((vault / 'remote-hub.json').read_bytes())
        scope = dict(vault=str(vault), enabled=True, hubUrl=conf['hubUrl'].strip().rstrip('/'),
                     workerId=conf['workerId'].strip(), token=conf['token'].strip())
        url = urlsplit(scope['hubUrl'])
        ingress = scope['hubUrl'] == 'https://' + urlsplit(base).netloc + '/mindflow-hub'
        require_binding(conf['enabled'] is True and scope['workerId'] and scope['token']
                        and (ingress or (url.scheme == 'http' and url.port == 18960 and url.hostname
                        and not (url.username or url.password or url.query or url.fragment or url.path))))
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
        if ingress:
            require_binding(re.fullmatch('[A-Za-z0-9_-]{43}', scope['token']))
            binding['ingress'] = scope['hubUrl']
        challenge = digest_json(binding)
        cloud_key = hashlib.sha256(saved['token'].encode()).hexdigest()
        return dict(binding=binding, cloud=proof(cloud_key, challenge + saved['username']),
                    hub=proof(scope['token'], challenge))
    except Exception:
        raise SystemExit('本机绑定、分享范围或身份核验失败') from None


def verified_config(evidence, accounts, token, *, ingress_key=None):
    b = evidence['binding']
    now = int(time.time()*1000)
    require_binding(b.get('allPages') is True and isinstance(b.get('pageId'), str)
                    and 0 < len(b['pageId'].strip()) <= 256 and not re.search(r'[\x00-\x1f\x7f]', b['pageId']))
    require_binding(abs(now - b['now']) <= 300000 and now < b['expires'] and accounts['version'] == 1)
    challenge = digest_json(b)
    require_binding(('ingress' in b) == (ingress_key is not None))
    require_binding(token and hmac.compare_digest(evidence['hub'], proof(ingress_key or token, challenge)))
    matches = [row['username'] for row in accounts['sessions'] if row['expiresAt'] == b['expires']
               and hmac.compare_digest(evidence['cloud'], proof(row['hash'], challenge + row['username']))]
    require_binding(len(matches) == 1 and sum(u['username'] == matches[0] for u in accounts['users']) == 1)
    return dict(url='http://mindflow-hub:18960', token=token,
                accounts=[dict(username=matches[0], pageId=b['pageId'], allPages=True,
                               name='MindFlow Hub', label='全部画布')])


def ubuntu_page_config(root, commit, accounts, token, hub):
    """A private operator approval, independent of a Mac login or sharing state.

    Before --bind-ubuntu-page, authorize exactly one existing account/page
    in ~/apps/mindflow-relay/hub-page.json (0600, parent 0700):
    {"commit":"<full SHA>","username":"<canonical login>","pageId":"<id>","allPages":false}
    The account must have a valid login predating the approval. The generated
    grant persists until revoked by the operator, not until the Mac logs out.
    """
    def unique(pairs):
        obj = dict(pairs)
        require_binding(len(obj) == len(pairs))
        return obj

    request = root / 'hub-page.json'
    st = request.lstat()
    require_binding(root.resolve() == root and root.stat().st_uid == os.getuid()
                    and root.stat().st_mode & 0o7777 == 0o700 and request.is_file()
                    and not request.is_symlink() and st.st_nlink == 1 and st.st_uid == os.getuid()
                    and st.st_mode & 0o7777 in (0o400, 0o600) and st.st_size <= 4096)
    with os.fdopen(os.open(request, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as f:
        require_binding(os.path.samestat(st, os.fstat(f.fileno())))
        grant = json.loads(f.read(4097), object_pairs_hook=unique)
    require_binding(set(grant) == {'commit', 'username', 'pageId', 'allPages'}
                    and re.fullmatch('[a-f0-9]{40}', commit) and grant['commit'] == commit
                    and grant['allPages'] is False)
    user, page = grant['username'], grant['pageId']
    require_binding(isinstance(user, str) and re.fullmatch('[a-z0-9_.-]{3,32}', user)
                    and isinstance(page, str) and page == page.strip() and 0 < len(page) <= 256
                    and not re.search(r'[\x00-\x1f\x7f]', page) and token and not re.search(r'\s', token))
    # auth.mjs v1 issues 30-day sessions. Do not allow future registrations to
    # satisfy a stale approval for a name that did not exist when authorized.
    issued = st.st_mtime_ns // 1000000
    now = int(time.time()*1000)
    require_binding(issued <= now and accounts['version'] == 1
                    and sum(u['username'] == user for u in accounts['users']) == 1
                    and any(s['username'] == user and type(s['expiresAt']) is int
                            and now < s['expiresAt'] <= issued + 30*86400000
                            for s in accounts['sessions']))
    # Check the existing Hub's page index locally. No Hub data mount in the relay.
    mounts = [m for m in hub['Mounts'] if m['Destination'] == '/data']
    expected = root.parent / 'mindflow-hub/data'
    require_binding(len(mounts) == 1 and mounts[0]['Source'] == str(expected)
                    and expected.resolve() == expected)
    state = expected / 'hub-state.json'
    require_binding(state.is_file() and not state.is_symlink())
    pages = json.loads(state.read_bytes())['pages']
    matches = [p for p in pages if p.get('id') == page]
    require_binding(len(matches) == 1 and isinstance(matches[0].get('nodes'), list))
    return dict(url='http://mindflow-hub:18960', token=token,
                accounts=[dict(username=user, pageId=page, allPages=False,
                               name='MindFlow Hub', label='授权画布')])
