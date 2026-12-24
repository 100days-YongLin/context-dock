#!/usr/bin/python3 -I
"""Install on Mini in a protected directory outside the checkout.
Set MINDFLOW_RUNNER_ADAPTER to this executable's absolute path. Place one
provisioned OpenSSH alias in adjacent runner-ssh-alias (owner-only, mode 0600).
Use a dedicated key, pinned known_hosts and a forced command matching REMOTE.
"""
import json
import os
import re
import shlex
import stat
import subprocess
import sys
from pathlib import Path

# Fixed SSH command. Resolve ~/.local/libexec/mindflow-runner-manager.py
# from the login account, never from environment variables or group input.
# Install mode 0400 without replacing any existing file. On endpoint changes
# review and update this digest together with the endpoint.
BOOTSTRAP = """import hashlib,os,pwd,stat
uid = os.geteuid()
home = pwd.getpwuid(uid).pw_dir
if not uid or not home.startswith("/") or home == "/":
    raise PermissionError()
flags = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
directory = os.open("/", flags)
for name in home.split("/")[1:] + [".local", "libexec"]:
    if name in ("", ".", ".."):
        raise PermissionError()
    child = os.open(name, flags, dir_fd=directory)
    os.close(directory)
    directory = child
    meta = os.fstat(directory)
    if meta.st_uid not in (0, uid) or meta.st_mode & 0o022:
        raise PermissionError()
fd = os.open("mindflow-runner-manager.py", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
os.close(directory)
with os.fdopen(fd, "rb") as stream:
    meta = os.fstat(fd)
    if (not stat.S_ISREG(meta.st_mode) or meta.st_uid != uid or meta.st_nlink != 1
            or stat.S_IMODE(meta.st_mode) not in (0o400, 0o444) or meta.st_size > 65536):
        raise PermissionError()
    source = stream.read(65537)
if hashlib.sha256(source).hexdigest() != "ed2e4e6589d40c2b141405004ad0f709b7e70c00d8fc7aad716a44857cdc43ca":
    raise PermissionError()
exec(compile(source, "mindflow-runner-manager.py", "exec"), {"__name__": "__main__"})
"""
REMOTE = '/usr/bin/python3 -I -S -c ' + shlex.quote(BOOTSTRAP)
CONFIG = Path(__file__).resolve().with_name('runner-ssh-alias')
OPERATIONS = {'status': b'status\n', 'diagnose': b'logs\n',
              'logs': b'logs\n', 'repair': b'recover\n'}
OPTIONS = ('BatchMode=yes', 'StrictHostKeyChecking=yes', 'UpdateHostKeys=no',
           'IdentitiesOnly=yes', 'ClearAllForwardings=yes', 'ForwardAgent=no',
           'ForwardX11=no', 'PermitLocalCommand=no', 'ControlMaster=no',
           'ControlPath=none', 'ConnectTimeout=5', 'ConnectionAttempts=1',
           'PreferredAuthentications=publickey')


def alias():
    parent = CONFIG.parent.stat()
    if parent.st_uid not in (0, os.geteuid()) or parent.st_mode & 0o022:
        raise PermissionError()
    fd = os.open(CONFIG, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        meta = os.fstat(fd)
        if (not stat.S_ISREG(meta.st_mode) or meta.st_nlink != 1 or
                meta.st_uid not in (0, os.geteuid()) or meta.st_mode & 0o077 or
                meta.st_size > 65):
            raise PermissionError()
        raw = os.read(fd, 66)
        if len(raw) != meta.st_size or not re.fullmatch(rb'[A-Za-z][A-Za-z0-9_-]{0,63}\n?', raw):
            raise ValueError()
        return raw.rstrip(b'\n').decode('ascii')
    finally:
        os.close(fd)


def project(op, data):
    # Accept only the endpoint's canonical JSON. Duplicate keys, banners and
    # unexpected fields never reach the worker, even on SSH or sudo errors.
    row = json.loads(data)
    if (not isinstance(row, dict) or
            json.dumps(row, separators=(',', ':')).encode() + b'\n' != data):
        raise ValueError()
    state = row['state']
    errors = None
    if op in ('logs', 'diagnose'):
        if set(row) != {'state', 'total', 'warnings', 'errors'}:
            raise ValueError()
        total, warnings, errors = row['total'], row['warnings'], row['errors']
        if (any(type(n) is not int or not 0 <= n <= 200 for n in (total, warnings, errors))
                or warnings + errors > total):
            raise ValueError()
    elif set(row) != {'state'}:
        raise ValueError()
    action = 'none'
    busy = None
    if state == 'busy':
        state, busy = 'unknown', True
    elif state == 'failed':
        busy = False
    elif state == 'recovered' and op == 'repair':
        state, busy, action = 'active', False, 'started'
    elif state == 'unconfirmed' and op == 'repair':
        return dict(state='unknown', busy=None, errorCount=None, action='none')
    elif state == 'cooldown' and op == 'repair':
        state, action = 'unknown', 'cooldown'
    elif state not in ('active', 'inactive', 'unknown'):
        raise ValueError()
    if op == 'repair' and action == 'none' and state != 'active':
        action = 'denied'
    return dict(state=state, busy=busy, errorCount=errors, action=action)


def invoke(op):
    sent = False
    try:
        payload = OPERATIONS[op]
        args = ['/usr/bin/ssh', '-T']
        for option in OPTIONS:
            args.extend(['-o', option])
        args.extend(['--', alias(), REMOTE])
        sent = True
        result = subprocess.run(args, input=payload, cwd='/', env={'PATH': '/usr/bin:/bin'},
                                capture_output=True, timeout=65 if op == 'repair' else 25, check=False)
        if result.returncode or len(result.stdout) > 512:
            raise ValueError()
        return project(op, result.stdout)
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError):
        pass
    return dict(state='unknown', busy=None, errorCount=None, action='denied' if op == 'repair' and not sent else 'none')


if __name__ == '__main__':
    if len(sys.argv) != 2 or sys.argv[1] not in OPERATIONS:
        sys.exit(64)
    print(json.dumps(invoke(sys.argv[1]), separators=(',', ':')))
