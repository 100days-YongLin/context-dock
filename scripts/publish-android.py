#!/usr/bin/env python3
"""Validate an existing signed APK locally. Only explicit setup/publish use SSH."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import shlex
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
RELAY = ROOT / 'mindflow-relay'
sys.path.insert(0, str(RELAY))
from updates import MAX_SIZE, validate


def package(build, apk, notes):
    pin = build['PIN']
    build['private'](pin)
    digest = pin.read_text().strip()
    if not re.fullmatch('[a-f0-9]{64}', digest):
        raise SystemExit('签名证书指纹格式不符')
    if apk.is_symlink() or not apk.is_file() or not 0 < apk.stat().st_size <= MAX_SIZE:
        raise SystemExit('APK 路径或大小不符合要求')
    # Verify exactly the bytes submitted, even if a concurrent build replaces the original.
    data = apk.read_bytes()
    with tempfile.TemporaryDirectory() as folder:
        copy = Path(folder) / 'release.apk'
        copy.write_bytes(data)
        code = build['verify'](copy, digest)
        info = build['run'](build['TOOLS'] / 'aapt', 'dump', 'badging', copy).decode()
    match = re.search(r"^package: .*? versionName='([^']+)'", info, re.M)
    if not match:
        raise SystemExit('无法读取 versionName')
    meta = dict(versionCode=code, versionName=match[1], sha256=hashlib.sha256(data).hexdigest(),
                size=len(data), notes=notes)
    validate(meta)
    return meta, data


def send(mode, host, origin, payload):
    if (mode not in ('setup', 'publish') or not re.fullmatch(r'[a-zA-Z0-9][\w.-]*', host)
            or not re.fullmatch(r'https://[a-zA-Z0-9.-]+', origin)):
        raise SystemExit('需要 SSH 别名和不含路径的 HTTPS 域名')
    helpers = (RELAY / 'remote.py').read_text()
    script = (RELAY / 'updates.py').read_text()
    config = (RELAY / 'updates-nginx.conf').read_text()
    source = ("import sys, types\nremote=types.ModuleType('remote')\nsys.modules['remote']=remote\n"
              f"exec({helpers!r}, remote.__dict__)\n" + script +
              f"\nupdates_main({mode!r}, {origin!r}, {config!r})\n")
    result = subprocess.run(['ssh', '-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes',
                             '-oUpdateHostKeys=no', host, 'python3 -I -c ' + shlex.quote(source)],
                            input=payload)
    if result.returncode:
        raise SystemExit('操作未确认，请核对远端状态后再试')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('check', 'setup', 'publish'))
    parser.add_argument('--host')
    parser.add_argument('--origin')
    parser.add_argument('--apk', type=Path)
    parser.add_argument('--notes', default='')
    args = parser.parse_args()
    if args.mode != 'check' and not (args.host and args.origin):
        parser.error('请指定 --host 和 --origin')
    if args.mode == 'setup':
        if args.apk or args.notes:
            parser.error('setup 不接收 APK 或说明')
        send('setup', args.host, args.origin, b'')
        print('更新路径已核验')
        return
    build = runpy.run_path(str(ROOT / 'android/build-release.py'))
    os.environ.setdefault('JAVA_HOME', str(build['JAVA']))
    meta, data = package(build, args.apk or build['APK'], args.notes)
    text = json.dumps(meta, ensure_ascii=False)
    print(text, flush=True)
    if args.mode == 'publish':
        send('publish', args.host, args.origin, (text + '\n').encode() + data)
        print('APK 和清单已通过本机与公网校验')


if __name__ == '__main__':
    try:
        main()
    except (RuntimeError, OSError) as error:
        sys.exit(str(error) if isinstance(error, RuntimeError) else type(error).__name__)
