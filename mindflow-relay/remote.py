"""Ubuntu side. Invoked via deploy.py, not installed as a service."""
import fcntl
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import tempfile
import time

NAME = 'mindflow-relay'
IMAGE = 'node:22-alpine'
LABEL = 'mindflow.relay.managed'
DIRECT = 'http://127.0.0.1:18967'
LOCAL = 'http://127.0.0.1:8080'
PATHS = ('/health', '/syncnote/health', '/mindflow/health')
SIGNALS = (signal.SIGHUP, signal.SIGINT, signal.SIGTERM)

# Optional sibling route, provisioned separately. A relay redeploy must leave
# it alone. Only this exact block is exempt from the route conflict check.
UPDATE_ROUTE = '''        location ^~ /mindflow/updates/ {
            access_log off;
            error_log /dev/null;
            if ($request_method !~ ^(GET|HEAD)$) { return 405; }
            proxy_pass_request_headers off;
            proxy_pass_request_body off;
            proxy_set_header Content-Length "";
            proxy_set_header Host localhost;
            proxy_cache off;
            proxy_buffering off;
            proxy_max_temp_file_size 0;
            proxy_pass http://127.0.0.1:18968/;
        }
'''


def check(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def run(*args, cwd=None, timeout=90):
    result = subprocess.run(args, cwd=cwd, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=timeout)
    if result.returncode:
        if args[0] == 'curl':
            raise subprocess.CalledProcessError(result.returncode, 'curl')
        raise RuntimeError('命令失败 ' + ' '.join(args[:2]) + f' (exit {result.returncode})')
    return result.stdout.decode().strip()


def docker(*args, **kwargs):
    return run('docker', *args, **kwargs)


def inspect(container, fmt):
    return docker('inspect', '--type=container', '--format', fmt, container)


def without_hub_ingress(text):
    # Only exempt the existing sibling from conflict detection. Never modify it.
    start = '        # BEGIN managed MindFlow Hub ingress\n'
    end = '        # END managed MindFlow Hub ingress\n'
    if start not in text and end not in text:
        return text
    check(text.count(start) == text.count(end) == 1, 'Hub 网关标记异常')
    before, _, rest = text.partition(start)
    block, last, after = rest.partition(end)
    check(last and block.startswith('        location = /mindflow-hub { access_log off; error_log /dev/null; return 404; }\n'
                                    '        location ^~ /mindflow-hub/ {\n')
          and block.endswith('        }\n') and block.count('location') == 2
          and block.count('proxy_pass ') == 1 and 'proxy_pass http://127.0.0.1:18969;' in block
          and not re.search(r'/mindflow/|/syncnote|18967|\b(?:include|rewrite|server|alias|root)\b', block, re.I)
          and all(line.startswith('            ') and
                  (not re.search('[{}]', line) or re.fullmatch(r' +if \(.+\) \{ return (?:403|404); \}', line))
                  for line in block.splitlines()[2:-1]), 'Hub 网关边界异常')
    return before + after


def compatible_gateway(original, updated):
    # Only the exact photo request block can be added during an account upgrade.
    block = b'''            location = /mindflow/request {
                client_max_body_size 4m;
                proxy_pass http://127.0.0.1:18967/request;
            }
'''
    return original == updated or (updated.count(block) == 1 and updated.replace(block, b'') == original)


def render(original, fragment):
    start, end = fragment.splitlines()[0], fragment.splitlines()[-1]
    if start in original or end in original:
        check(original.count(start) == original.count(end) == 1, '网关标记异常')
        before, _, body = original.partition(start)
        block, _, after = body.partition(end)
        check(end in body and 'location / {' not in block and '/syncnote' not in block,
              '托管区边界异常')
        clean = before + after
        candidate = before + fragment.rstrip() + after
    else:
        clean = original
        anchor = '        location / {'
        candidate = original.replace(anchor, fragment + anchor)
    clean = without_hub_ingress(clean.replace(UPDATE_ROUTE, '', 1))
    check(clean.count('        location / {') == 1 and 'location /syncnote/' in clean
          and len(re.findall(r'(?m)^\s*server\s*\{', clean)) == 1
          and not re.search(r'mindflow|18967|^\s*include\s', clean, re.I | re.M),
          '网关结构不匹配或路由冲突')
    return candidate


def health(origin, paths, attempts=3):
    for path in paths:
        for attempt in range(attempts):
            try:
                reply = run('curl', '-q', '-sS', '--noproxy', '*', '--max-time', '7',
                            '--max-filesize', '65536', '-w', '\n%{http_code}', origin + path,
                            timeout=9)
                body, _, code = reply.rpartition('\n')
                if code == '200' and ((origin != DIRECT and path != PATHS[2]) or
                                      json.loads(body).get('ok') is True):
                    break
            except (subprocess.SubprocessError, ValueError, AttributeError):
                pass
            if attempt + 1 == attempts:
                raise RuntimeError('健康检查未通过 ' + path)
            time.sleep(1)


def overwrite(path, expected, content):
    # A single-file bind mount follows the inode, not a renamed replacement.
    with path.open('r+b') as stream:
        check(stream.read() == expected, '网关发生并发修改')

        def write(data):
            stream.seek(0)
            stream.write(data)
            stream.truncate()
            stream.flush()
            os.fsync(stream.fileno())
        try:
            write(content)
        except BaseException:
            write(expected)
            raise


def reload_gateway(gateway, content):
    check(docker('exec', gateway, 'cat', '/etc/nginx/nginx.conf') == content.decode().strip(),
          '网关挂载内容不一致')
    docker('exec', gateway, 'nginx', '-t')
    docker('exec', gateway, 'nginx', '-s', 'reload')


def stage(root, gateway, original, fragment, sources):
    release = Path(tempfile.mkdtemp(prefix='release-', dir=root))
    (release / 'nginx.before').write_bytes(original)
    updated = render(original.decode(), fragment).encode()
    candidate = release / 'nginx.after'
    candidate.write_bytes(updated)
    app = release / 'app'
    app.mkdir()
    mobile = release / 'mobile'
    for name, source in sources.items():
        check(re.fullmatch(r'(?:mobile/)?[a-zA-Z0-9_-]+[.]mjs', name), '非法中继模块路径')
        file = mobile / name[7:] if name.startswith('mobile/') else app / name
        file.parent.mkdir(exist_ok=True)
        file.write_text(source)
    user = f'{os.getuid()}:{os.getgid()}'
    common = ['--user', user, '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
              '--log-driver=none']
    docker('run', '--rm', '--network=none', *common, '--tmpfs', '/tmp:mode=1777,size=16m',
           '-v', f'{candidate}:/etc/nginx/nginx.conf:ro', '--entrypoint', 'nginx',
           inspect(gateway, '{{.Image}}'), '-t')
    options = [*common, '-v', f'{app}:/app:ro', '-w', '/app']
    if mobile.is_dir():
        check((mobile / 'mobile-cloud.mjs').is_file(), '缺少移动端投影入口')
        (app / 'mobile').mkdir()
        options.extend(['-v', f'{mobile}:/app/mobile:ro'])
    docker('run', '--rm', '--network=none', *options, IMAGE, 'node', '--check', 'server.mjs',
           timeout=240)
    if 'hub-device.mjs' in sources:
        docker('run', '--rm', '--network=none', *options, IMAGE, 'node', '--input-type=module', '-e',
               "await import('./server.mjs'); const m=await import('./mobile/mobile-cloud.mjs');"
               "if(typeof m.cloudAction!=='function') process.exit(1)")
    return release, updated, options


def switch(root, gateway, config, release, original, updated, options, origin, old):
    name = NAME + '-' + release.name
    previous = name + '-previous'
    print('备份目录', release.name, flush=True)
    new = docker('create', '--name', name, '--label', LABEL + '=1', *options,
                 '--restart=unless-stopped', '--publish', '127.0.0.1:18967:18967',
                 '-v', f'{root / "data"}:/data:rw', '-e', 'DATA_DIR=/data',
                 IMAGE, 'node', 'server.mjs')
    changed = False
    try:
        if old:
            docker('stop', '-t', '50', old)
            docker('rename', old, previous)
        docker('rename', new, NAME)
        docker('start', new)
        health(DIRECT, PATHS[:1], 8)
        if original != updated:
            changed = True
            overwrite(config, original, updated)
        reload_gateway(gateway, updated)
        health(LOCAL, PATHS, 6)
        health(origin, PATHS)
        check(inspect(new, '{{.State.Running}}') == 'true', '容器已退出')
    except BaseException:
        for sig in SIGNALS:
            signal.signal(sig, signal.SIG_IGN)
        failures = []

        def restore(step, fn):
            try:
                fn()
                return True
            except Exception:
                failures.append(step)
                return False

        def restore_config():
            current = config.read_bytes()
            if current != original:
                check(current == updated, '存在其他配置改动')
                overwrite(config, updated, original)
            reload_gateway(gateway, original)

        if changed:
            restore('nginx.before', restore_config)
        removed = restore('移除候选容器', lambda: docker('rm', '-f', new))
        # Never bring up two writers against the same account directory.
        if old and removed:
            def resume():
                if inspect(old, '{{.Name}}') == '/' + previous:
                    docker('rename', old, NAME)
                docker('start', old)
                health(DIRECT, PATHS[:1], 8)
            restore('恢复原容器', resume)
        paths = PATHS if old else PATHS[:2]
        restore('本机健康检查', lambda: health(LOCAL, paths))
        restore('公网健康检查', lambda: health(origin, paths))
        print('回滚需核查 ' + '、'.join(failures) if failures else '已回滚并复核原服务', flush=True)
        raise
    print('三个公网健康检查均通过', flush=True)


def install(root, directory, origin, sources, fragment, binding=None):
    gateway = docker('compose', 'ps', '-q', 'gateway', cwd=directory)
    check(re.fullmatch('[a-f0-9]{12,64}', gateway), '需要一个运行中的网关')
    config = directory / 'nginx.conf'
    check(not config.is_symlink() and config.is_file(), '网关文件异常')
    original = config.read_bytes()
    check(docker('exec', gateway, 'cat', '/etc/nginx/nginx.conf') == original.decode().strip(),
          '挂载配置不同步')
    docker('exec', gateway, 'nginx', '-t')
    old = docker('ps', '-aq', '--no-trunc', '--filter', 'name=^/' + NAME + '$')
    if old:
        preserve = binding is not None and binding['binding'].get('mode') == 'preserve'
        if not preserve:
            check('MINDFLOW_RELAY_HUB_CONFIG=' not in inspect(old, '{{range .Config.Env}}{{println .}}{{end}}'),
                  '已存在 Hub 授权，请用 --upgrade-only 保留原范围')
        check(inspect(old, '{{index .Config.Labels "mindflow.relay.managed"}}') == '1'
              and inspect(old, '{{.State.Running}}') == 'true'
              and inspect(old, '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}')
              == str(root / 'data'), '同名服务来源、状态或数据挂载不符')
        health(DIRECT, PATHS[:1])
    else:
        check(not run('ss', '-Hln', '-t', 'sport = :18967'), '端口已占用')
    if binding is not None:
        check(old, '升级要求已有中继')
        if preserve:
            binding['previous'] = previous_grant(root, old)
        if 'ingress' in binding['binding']:
            check(binding['binding']['ingress'] == origin + '/mindflow-hub', '入口不同源')
            binding['origin'] = origin
    paths = PATHS if old else PATHS[:2]
    health(LOCAL, paths)
    health(origin, paths)
    release, updated, options = stage(root, gateway, original, fragment, sources)
    check(config.read_bytes() == original, '准备期间网关已变化')
    if binding is not None:
        check(old and compatible_gateway(original, updated), '授权升级要求已有中继且网关仅增加图片请求限额')
        upgrade(root, gateway, config, release, original, options, origin, old, fragment, binding)
    else:
        switch(root, gateway, config, release, original, updated, options, origin, old)


def deploy(origin, sources, fragment, binding=None):
    def abort(*_):
        raise RuntimeError('部署被中断')

    for sig in SIGNALS:
        signal.signal(sig, abort)
    os.umask(0o077)
    apps = Path.home() / 'apps'
    root = apps / NAME
    try:
        check(os.getuid() != 0, '请用非 root 用户执行')
        for path in [root, root / 'data']:
            path.mkdir(mode=0o700, exist_ok=True)
            check(not path.is_symlink() and path.is_dir()
                  and path.stat().st_uid == os.getuid() and path.stat().st_mode & 0o777 == 0o700,
                  '服务目录必须归当前用户所有且权限为 0700')
        with (root / 'deploy.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            install(root, apps / 'syncnote-gateway', origin, sources, fragment, binding)
    except Exception as error:
        reason = str(error) if isinstance(error, RuntimeError) else type(error).__name__
        raise SystemExit('部署未完成 ' + reason) from None
