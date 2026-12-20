"""Static Android updates. Remote entry point is sent together with remote.py."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import tempfile
import urllib.request

from remote import (LOCAL, NAME, PATHS, UPDATE_ROUTE, docker, health, inspect,
                    overwrite, reload_gateway, run)

MAX_SIZE = 256 * 1024 * 1024
PREFIX = '/mindflow/updates/'
STATIC = 'mindflow-android-updates'


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def validate(m):
    require(isinstance(m, dict) and set(m) == {'versionCode', 'versionName', 'sha256', 'size', 'notes'}
            and type(m['versionCode']) is int and 0 < m['versionCode'] <= 2100000000
            and isinstance(m['versionName'], str) and 0 < len(m['versionName'].strip()) <= 128
            and type(m['size']) is int and 0 < m['size'] <= MAX_SIZE
            and isinstance(m['sha256'], str) and re.fullmatch('[0-9a-f]{64}', m['sha256'])
            and isinstance(m['notes'], str) and len(m['notes'].encode()) <= 8192, '清单格式错误')


def verify_bytes(data, meta):
    require(len(data) == meta['size'] and hashlib.sha256(data).hexdigest() == meta['sha256'],
            'APK 长度或摘要不一致')


def atomic(path, data, exclusive=False):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        tmp = Path(f.name)
        try:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
            if exclusive:
                os.link(tmp, path)
            else:
                os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)
    fd = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def publish(root, m, data, verify):
    validate(m)
    verify_bytes(data, m)
    public = root / 'public'
    stable = public / 'stable.json'
    apk = public / f"MindFlow-{m['versionCode']}.apk"
    require(not stable.is_symlink() and not apk.is_symlink(), '不允许符号链接')
    old = stable.read_bytes() if stable.exists() else None
    if old is not None:
        previous = json.loads(old)
        validate(previous)
        require(m['versionCode'] > previous['versionCode'] or m == previous, '禁止降级或改写同版本')
        prior = public / f"MindFlow-{previous['versionCode']}.apk"
        require(prior.is_file() and not prior.is_symlink(), '上版 APK 缺失')
        verify_bytes(prior.read_bytes(), previous)
    if apk.exists():
        require(apk.is_file(), 'APK 路径冲突')
        verify_bytes(apk.read_bytes(), m)
    else:
        atomic(apk, data, exclusive=True)
    verify(apk.name, data)
    if old is not None and previous == m:
        verify(stable.name, old)
        return
    manifest = (json.dumps(m, ensure_ascii=False, separators=(',', ':')) + '\n').encode()
    if old is not None:
        atomic(root / 'stable.previous.json', old)
    require((stable.read_bytes() if stable.exists() else None) == old, '清单已被其他发布修改')
    try:
        atomic(stable, manifest)
        verify(stable.name, manifest)
    except BaseException:
        if stable.exists() and stable.read_bytes() == manifest:
            if old is None:
                stable.unlink()
            else:
                atomic(stable, old)
        raise


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def verify_online(origin, filename, expected):
    client = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    for base in (LOCAL, origin):
        with client.open(base + PREFIX + filename, timeout=30) as response:
            manifest = filename == 'stable.json'
            mime = 'application/json' if manifest else 'application/vnd.android.package-archive'
            policy = 'no-store' if manifest else 'immutable'
            require(response.status == 200 and response.headers.get_content_type() == mime
                    and policy in response.headers.get('Cache-Control', '')
                    and response.read(len(expected) + 1) == expected, '线上内容或缓存策略不符')


def route(original):
    marker = '        # BEGIN managed MindFlow relay'
    require(original.count(marker) == 1 and original.count(UPDATE_ROUTE) <= 1, '网关托管区异常')
    clean = original.replace(UPDATE_ROUTE, '')
    require(not re.search(r'/mindflow/updates|18968', clean, re.I), '更新路径或端口冲突')
    candidate = clean.replace(marker, UPDATE_ROUTE + marker)
    require(original in (clean, candidate), '更新路由位置异常')
    return candidate


def provision(root, directory, origin, static_config):
    gateway = docker('compose', 'ps', '-q', 'gateway', cwd=directory)
    require(re.fullmatch('[a-f0-9]{12,64}', gateway)
            and inspect(gateway, '{{.HostConfig.NetworkMode}}') == 'host', '网关状态异常')
    config = directory / 'nginx.conf'
    require(config.is_file() and not config.is_symlink(), '网关配置异常')
    old = config.read_bytes()
    require(docker('exec', gateway, 'cat', '/etc/nginx/nginx.conf') == old.decode().strip(),
            '网关挂载不一致')
    new = route(old.decode()).encode()
    health(LOCAL, PATHS)
    health(origin, PATHS)
    image = inspect(gateway, '{{.Image}}')
    release = Path(tempfile.mkdtemp(prefix='gateway-', dir=root))
    print('网关备份', release.name, flush=True)
    (release / 'nginx.before').write_bytes(old)
    candidate = release / 'nginx.after'
    candidate.write_bytes(new)
    opts = ['--user', f'{os.getuid()}:{os.getgid()}', '--read-only', '--cap-drop=ALL',
            '--security-opt=no-new-privileges', '--log-driver=none', '--tmpfs', '/tmp:mode=1777,size=16m']
    docker('run', '--rm', '--network=none', *opts, '-v', f'{candidate}:/etc/nginx/nginx.conf:ro',
           '--entrypoint', 'nginx', image, '-t')
    settings = root / 'nginx.conf'
    if settings.exists():
        require(not settings.is_symlink() and settings.read_text() == static_config, '静态配置冲突')
    else:
        atomic(settings, static_config.encode(), exclusive=True)
    current = docker('ps', '-aq', '--filter', 'name=^/' + STATIC + '$')
    if current:
        require(inspect(current, '{{.State.Running}}') == 'true'
                and inspect(current, '{{index .Config.Labels "mindflow.updates"}}') == '1'
                and docker('port', current, '8080/tcp') == '127.0.0.1:18968'
                and docker('exec', current, 'cat', '/etc/nginx/nginx.conf') == static_config.strip(),
                '同名容器冲突')
        mounts = json.loads(inspect(current, '{{json .Mounts}}'))
        for dest, source in [('/srv', root / 'public'), ('/etc/nginx/nginx.conf', settings)]:
            require(any(m['Destination'] == dest and m['Source'] == str(source) and not m['RW']
                        for m in mounts), '静态目录挂载异常')
    else:
        require(not run('ss', '-Hln', '-t', 'sport = :18968'), '静态端口已占用')
        docker('run', '--rm', '--network=none', *opts,
               '-v', f'{settings}:/etc/nginx/nginx.conf:ro', '--entrypoint', 'nginx', image, '-t')
        docker('run', '-d', '--name', STATIC, '--label', 'mindflow.updates=1', *opts,
               '--restart=unless-stopped', '-p', '127.0.0.1:18968:8080',
               '-v', f'{settings}:/etc/nginx/nginx.conf:ro', '-v', f'{root / "public"}:/srv:ro',
               '--entrypoint', 'nginx', image, '-g', 'daemon off;')
    def probe(url):
        for _ in range(8):
            try:
                headers = run('curl', '-q', '--noproxy', '*', '-sSI', '--max-time', '5', url)
                code = '200' if (root / 'public/stable.json').exists() else '404'
                if (re.match(r'HTTP/\S+ ' + code + r'\b', headers)
                        and 'x-mindflow-updates: stable' in headers.lower()):
                    return
            except subprocess.CalledProcessError:
                pass
            time.sleep(1)
        raise RuntimeError('静态入口未就绪')
    probe('http://127.0.0.1:18968/stable.json')
    if old != new:
        overwrite(config, old, new)
    try:
        if old != new:
            reload_gateway(gateway, new)
        for base in (LOCAL, origin):
            probe(base + PREFIX + 'stable.json')
            health(base, PATHS)
    except BaseException:
        if old != new:
            overwrite(config, new, old)
            reload_gateway(gateway, old)
        raise


def updates_main(mode, origin, static_config):
    os.umask(0o077)
    apps = Path.home() / 'apps'
    root = apps / STATIC
    require(os.getuid() != 0 and mode in ('setup', 'publish'), '操作类型或用户异常')
    for p in (root, root / 'public'):
        if mode == 'setup':
            p.mkdir(mode=0o700, exist_ok=True)
        require(p.resolve() == p and p.is_dir() and p.stat().st_uid == os.getuid()
                and p.stat().st_mode & 0o777 == 0o700, '更新目录异常')
    with (apps / NAME / 'deploy.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if mode == 'setup':
            provision(root, apps / 'syncnote-gateway', origin, static_config)
        else:
            m = json.loads(sys.stdin.buffer.readline(65536))
            validate(m)
            data = sys.stdin.buffer.read(m['size'] + 1)
            publish(root, m, data, lambda name, raw: verify_online(origin, name, raw))
