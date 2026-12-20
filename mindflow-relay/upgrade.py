"""Opt-in upgrade, appended to remote.py and binding.py by the local deployer."""


SECRET_PATH = '/run/secrets/mindflow-hub.json'


def hub_settings(root, evidence):
    hub = json.loads(docker('inspect', 'mindflow-hub'))[0]
    networks = hub['NetworkSettings']['Networks']
    check(hub['State']['Running'] and len(networks) == 1, 'Hub 网络不唯一')
    name, endpoint = next(iter(networks.items()))
    net = json.loads(docker('network', 'inspect', endpoint['NetworkID']))[0]
    check(name != 'bridge' and net['Driver'] == 'bridge' and set(net['Containers']) == {hub['Id']}
          and 'mindflow-hub' in endpoint['Aliases'] and '--token' not in hub['Args'], 'Hub 身份或网桥异常')
    tokens = [v.split('=', 1)[1] for v in hub['Config']['Env'] if v.startswith('MINDFLOW_TOKEN=')]
    check(len(tokens) == 1, 'Hub 身份不可核验')
    accounts = private_json(root / 'data/auth/accounts.json')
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
        with grant.open('x') as stream:
            grant_created = True
            os.fchmod(stream.fileno(), 0o400)
            json.dump(settings, stream)
            stream.flush()
            os.fsync(stream.fileno())
        stat = grant.lstat()
        check(stat.st_uid == os.getuid() and stat.st_nlink == 1 and stat.st_mode & 0o7777 in (0o400, 0o600)
              and not grant.is_symlink() and grant.is_file(), '授权文件权限不符')
        new = docker('create', '--name', NAME + '-' + release.name, '--label', LABEL + '=1',
                     *options, '--network', network, '--restart=unless-stopped',
                     '--publish', '127.0.0.1:18967:18967', '-v', f'{root / "data"}:/data:rw',
                     '-v', f'{grant}:{SECRET_PATH}:ro', '-e', 'DATA_DIR=/data',
                     '-e', f'MINDFLOW_RELAY_HUB_CONFIG={SECRET_PATH}', IMAGE, 'node', 'server.mjs')
        idle(old)
        docker('stop', '-t', '50', old)
        check(inspect(old, '{{.State.Running}}') == 'false', '旧中继仍运行')
        # Re-read the grant after the old writer has stopped. Abort if the
        # operator withdrew it, the account expired or the page disappeared.
        if evidence['binding'].get('mode') == 'ubuntu-page':
            check(hub_settings(root, evidence) == (network, settings), '授权依据变化')
        docker('rename', old, previous)
        docker('rename', new, NAME)
        docker('start', new)
        health(DIRECT, PATHS[:1], 8)
        docker('exec', new, 'node', '--input-type=module', '-e', probe)
        health(LOCAL, PATHS)
        health(origin, PATHS)
        opened = True
        replace(original, '')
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
    print('单账号授权部署通过，已保留旧容器', flush=True)
