"""Opt-in upgrade, appended to remote.py and binding.py by the local deployer."""


SECRET_PATH = '/run/secrets/mindflow-hub.json'


def mounted_secret(container, destination):
    mounts = [m for m in container['Mounts'] if m['Destination'] == destination]
    check(len(mounts) == 1 and mounts[0]['Type'] == 'bind' and not mounts[0]['RW'], '授权挂载不符')
    file = Path(mounts[0]['Source'])
    check(not file.is_symlink() and file.is_file() and file.stat().st_mode & 0o7777 in (0o400, 0o600)
          and file.stat().st_size <= 65536, '授权文件异常')
    # Compare the live bind mount too. Replacing a host file can leave Docker
    # reading an older inode at the same path.
    digest = docker('exec', container['Id'], 'node', '-e',
                    "console.log(require('node:crypto').createHash('sha256').update("
                    "require('node:fs').readFileSync(process.argv[1])).digest('hex'))", destination)
    check(digest == hashlib.sha256(file.read_bytes()).hexdigest(), '挂载授权文件已变更')
    return file, digest


def previous_grant(root, old):
    relay = json.loads(docker('inspect', old))[0]
    keys = [v for v in relay['Config']['Env'] if v.startswith('MINDFLOW_RELAY_HUB_CONFIG=')]
    if not keys:
        check(not any(m['Destination'] == SECRET_PATH for m in relay['Mounts'])
              and set(relay['NetworkSettings']['Networks']) == {'bridge'}, '旧中继网络或授权异常')
        return None
    check(keys == ['MINDFLOW_RELAY_HUB_CONFIG=' + SECRET_PATH], '旧中继授权路径异常')
    file, digest = mounted_secret(relay, SECRET_PATH)
    check(file.parent == root and re.fullmatch(r'release-[\w-]+\.grant', file.name), '授权文件来源不符')
    networks = relay['NetworkSettings']['Networks']
    check(len(networks) == 1, '旧中继网络不唯一')
    return dict(id=relay['Id'], file=file, digest=digest, network=next(iter(networks.values()))['NetworkID'])


def ingress_key(root, hub, token, origin, url):
    check(url == origin + '/mindflow-hub' and origin.startswith('https://'), '入口不同源')
    gate = json.loads(docker('inspect', 'mindflow-hub-ingress'))[0]
    check(gate['State']['Running'] and gate['HostConfig']['NetworkMode'] == 'host'
          and gate['Args'] == ['/gate.mjs'] and any(
              p['HostPort'] == '18960' and p['HostIp'] in ('127.0.0.1', '0.0.0.0')
              for p in hub['NetworkSettings']['Ports'].get('18960/tcp', [])), 'Hub 入口链路不符')
    file, digest = mounted_secret(gate, '/run/keys.json')
    release = file.parent
    check((release / 'id').read_text().strip() == gate['Id'], '入口容器已变化')
    config = (root.parent / 'syncnote-gateway/nginx.conf').read_text()
    without_hub_ingress(config)
    start = '        # BEGIN managed MindFlow Hub ingress\n'
    end = '        # END managed MindFlow Hub ingress'
    block = config.partition(start)[2].partition(end)[0]
    check(block and block == (release / 'after').read_text().partition(start)[2].partition(end)[0],
          '入口路由已变化')
    keys = private_json(file)
    mac = release / 'mac.key'
    st = mac.lstat()
    check(not mac.is_symlink() and mac.is_file() and st.st_uid == os.getuid() and st.st_nlink == 1
          and st.st_mode & 0o7777 in (0o400, 0o600) and st.st_size == 43, '入口凭据异常')
    key = mac.read_text()
    check(hmac.compare_digest(keys['hub'], token) and re.fullmatch('[A-Za-z0-9_-]{43}', key)
          and keys['hashes'].count(hashlib.sha256(key.encode()).hexdigest()) == 1
          and digest == hashlib.sha256(file.read_bytes()).hexdigest(), '入口与 Hub 身份不符')
    return key


def hub_settings(root, evidence):
    previous = evidence.get('previous')
    if evidence['binding'].get('mode') == 'preserve' and evidence['previous'] is None:
        return None, None
    hub = json.loads(docker('inspect', 'mindflow-hub'))[0]
    networks = hub['NetworkSettings']['Networks']
    check(hub['State']['Running'] and len(networks) == 1, 'Hub 网络不唯一')
    name, endpoint = next(iter(networks.items()))
    net = json.loads(docker('network', 'inspect', endpoint['NetworkID']))[0]
    members = set(net['Containers'])
    if previous:
        check(net['Id'] == previous['network'], '授权网桥变化')
        members.discard(previous['id'])  # disconnected once the old relay stops
    check(name != 'bridge' and net['Driver'] == 'bridge' and members == {hub['Id']}
          and 'mindflow-hub' in endpoint['Aliases'] and '--token' not in hub['Args'], 'Hub 身份或网桥异常')
    tokens = [v.split('=', 1)[1] for v in hub['Config']['Env'] if v.startswith('MINDFLOW_TOKEN=')]
    check(len(tokens) == 1 and tokens[0], 'Hub 身份不可核验')
    accounts = private_json(root / 'data/auth/accounts.json')
    if previous:
        file = previous['file']
        grant = private_json(file)
        check(file.stat().st_mode & 0o7777 in (0o400, 0o600)
              and hashlib.sha256(file.read_bytes()).hexdigest() == previous['digest']
              and grant['url'] == 'http://mindflow-hub:18960' and hmac.compare_digest(grant['token'], tokens[0])
              and grant['accounts'] and all(sum(u['username'] == a['username'] for u in accounts['users']) == 1
                                            for a in grant['accounts']), '原授权或账号变化')
        return net['Id'], grant
    if 'ingress' in evidence['binding']:
        key = ingress_key(root, hub, tokens[0], evidence['origin'], evidence['binding']['ingress'])
        return net['Id'], verified_config(evidence, accounts, tokens[0], ingress_key=key)
    if evidence['binding'].get('mode') == 'ubuntu-page':
        return net['Id'], ubuntu_page_config(root, evidence['binding']['commit'], accounts, tokens[0], hub)
    return net['Id'], verified_config(evidence, accounts, tokens[0])


def maintenance(fragment, phase):
    anchor = '        location ^~ /mindflow/ {'
    result = '            location = /mindflow/result {'
    check(fragment.count(anchor) == fragment.count(result) == 1, '网关结构不符')
    allow = 'health|poll|result|logout|unshare' if phase == 'drain' else 'health'
    gated = fragment.replace(anchor, anchor + f'''
            add_header X-Relay-Maintenance {phase} always;
            if ($uri !~ ^/mindflow/({allow})$) {{ return 503; }}''')
    request = '            location = /mindflow/request {'
    gated = gated.replace(request, request + ' return 503;')
    return gated if phase == 'drain' else gated.replace(result, result + ' return 503;')


def workers(gateway):
    rows = docker('top', gateway).splitlines()
    check(rows and 'PID' in rows[0].split(), '无法核对网关进程')
    pid = rows[0].split().index('PID')
    ids = {line.split()[pid] for line in rows[1:] if 'nginx: worker process' in line}
    check(ids, '无法核对网关进程')
    return ids


def ready(gateway, prior, phase):
    deadline = time.monotonic() + 85
    while time.monotonic() < deadline:
        headers = run('curl', '-q', '-sSf', '--noproxy', '*', '--max-time', '4',
                      '-D', '-', '-o', '/dev/null', LOCAL + PATHS[2]).lower()
        matched = ('x-relay-maintenance: ' + phase in headers if phase
                   else 'x-relay-maintenance:' not in headers)
        if matched and prior.isdisjoint(workers(gateway)):
            return
        time.sleep(1)
    raise RuntimeError('网关尚未完成排空或恢复')


def idle(container):
    lines = docker('exec', container, 'cat', '/proc/net/tcp', '/proc/net/tcp6').splitlines()
    states = [l.split()[3] for l in lines if len(l.split()) >= 4 and l.split()[1].endswith(':4A17')]
    check('0A' in states and set(states) <= {'0A', '06', '07'}, '中继仍有连接或缺少监听')


def update_state(original, origin):
    if UPDATE_ROUTE.encode() not in original:
        return None
    results = []
    for base in (LOCAL, origin):
        body, _, status = run('curl', '-q', '-sS', '--noproxy', '*', '--max-time', '7',
                              '--max-filesize', '65536', '-w', '\n%{http_code}',
                              base + '/mindflow/updates/stable.json').rpartition('\n')
        check(status in ('200', '404'), '更新源响应异常')
        results.append((status, hashlib.sha256(body.encode()).digest() if status == '200' else None))
    check(results[0] == results[1], '更新源内外不一致')
    return results[0]


def upgrade(root, gateway, config, release, original, options, origin, old, fragment, evidence):
    updates = update_state(original, origin)
    network, settings = hub_settings(root, evidence)
    check(docker('port', old, '18967/tcp') == '127.0.0.1:18967'
          and inspect(old, '{{.Image}}') == docker('image', 'inspect', '--format', '{{.Id}}', IMAGE),
          '中继端口或镜像不符')
    probe = ("const r=await fetch('http://mindflow-hub:18960/api/health',"
             "{signal:AbortSignal.timeout(5000),redirect:'error'});"
             "const j=await r.json(); if(!r.ok||!j.ok||j.service!=='mindflow-hub') process.exit(1)")
    if network:
        docker('run', '--rm', '--network', network, *options, IMAGE, 'node', '--input-type=module', '-e', probe)
    gates = {}
    for phase in ('drain', 'closed'):
        content = render(original.decode(), maintenance(fragment, phase)).encode()
        candidate = release / phase
        candidate.write_bytes(content)
        docker('run', '--rm', '--network=none', '--user', f'{os.getuid()}:{os.getgid()}',
               '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--log-driver=none',
               '--tmpfs', '/tmp:mode=1777,size=16m', '-v', f'{candidate}:/etc/nginx/nginx.conf:ro',
               '--entrypoint', 'nginx', inspect(gateway, '{{.Image}}'), '-t')
        gates[phase] = content
    previous = NAME + '-' + release.name + '-previous'
    (release / 'commit').write_text(evidence['binding']['commit'] + '\n')
    grant = root / (release.name + '.grant')
    grant_created = False
    current = original
    new = None
    opened = False
    print('回滚点', release.name, previous, flush=True)

    def replace(content, phase):
        nonlocal current
        prior = workers(gateway)
        overwrite(config, current, content)
        current = content
        reload_gateway(gateway, current)
        ready(gateway, prior, phase)

    def drain(container):
        for phase, content in gates.items():
            replace(content, phase)
        for _ in range(6):
            idle(container)
            time.sleep(1)
        check(config.read_bytes() == current, '排空期间配置有变化')
        idle(container)

    try:
        drain(old)
        check(hub_settings(root, evidence) == (network, settings), '授权依据变化')
        extra = []
        if settings is not None:
            if evidence.get('previous'):
                grant = evidence['previous']['file']
            else:
                with grant.open('x') as stream:
                    grant_created = True
                    os.fchmod(stream.fileno(), 0o400)
                    json.dump(settings, stream)
                    stream.flush()
                    os.fsync(stream.fileno())
            stat = grant.lstat()
            check(stat.st_uid == os.getuid() and stat.st_nlink == 1 and stat.st_mode & 0o7777 in (0o400, 0o600)
                  and not grant.is_symlink() and grant.is_file(), '授权文件权限不符')
            extra = ['--network', network, '-v', f'{grant}:{SECRET_PATH}:ro',
                     '-e', f'MINDFLOW_RELAY_HUB_CONFIG={SECRET_PATH}']
        new = docker('create', '--name', NAME + '-' + release.name, '--label', LABEL + '=1',
                     *options, *extra, '--restart=unless-stopped',
                     '--publish', '127.0.0.1:18967:18967', '-v', f'{root / "data"}:/data:rw',
                     '-e', 'DATA_DIR=/data', IMAGE, 'node', 'server.mjs')
        idle(old)
        docker('stop', '-t', '50', old)
        check(inspect(old, '{{.State.Running}}') == 'false', '旧中继仍运行')
        # Re-read the grant after the old writer has stopped. Abort if the
        # operator withdrew it, the account expired or the page disappeared.
        check(hub_settings(root, evidence) == (network, settings), '授权依据变化')
        docker('rename', old, previous)
        docker('rename', new, NAME)
        docker('start', new)
        health(DIRECT, PATHS[:1], 8)
        if evidence.get('previous'):
            mounted = previous_grant(root, new)
            check(mounted and all(mounted[k] == evidence['previous'][k] for k in ('file', 'digest', 'network')),
                  '新中继挂载或授权变化')
        if network:
            docker('exec', new, 'node', '--input-type=module', '-e', probe)
        health(LOCAL, PATHS)
        health(origin, PATHS)
        opened = True
        replace(render(original.decode(), fragment).encode(), '')
        health(LOCAL, PATHS)
        health(origin, PATHS)
        check(update_state(original, origin) == updates, '更新源状态改变')
        check(inspect(new, '{{.State.Running}}') == 'true', '新中继未运行')
    except BaseException:
        for sig in SIGNALS:
            signal.signal(sig, signal.SIG_IGN)
        if opened and inspect(new, '{{.State.Running}}') == 'true':
            drain(new)
        if new:
            docker('rm', '-f', new)
        if inspect(old, '{{.Name}}') == '/' + previous:
            docker('rename', old, NAME)
        if inspect(old, '{{.State.Running}}') != 'true':
            docker('start', old)
        if current != original:
            replace(original, '')
        else:
            reload_gateway(gateway, original)
        if grant_created and grant.is_file():
            grant.unlink()
        health(DIRECT, PATHS[:1], 8)
        health(LOCAL, PATHS)
        health(origin, PATHS)
        print('已恢复原中继及网关', flush=True)
        raise
    print('中继升级通过，已保留旧容器', flush=True)
