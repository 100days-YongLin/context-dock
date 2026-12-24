"""Fixed Ubuntu endpoint. Install read-only and run with /usr/bin/python3 -I.
A dedicated SSH key may force this command. Only a single enum goes on stdin.
"""
import fcntl
import json
import os
import pwd
import stat
import subprocess
import sys
import time
from contextlib import contextmanager
from pathlib import Path

UNIT = 'runner-manager.service'
SYSTEMCTL = '/usr/bin/systemctl'
FIELDS = ('Id', 'LoadState', 'ActiveState', 'SubState', 'Result', 'MainPID',
          'ControlPID', 'Job', 'Slice', 'ControlGroup', 'NeedDaemonReload')
SHOW = [SYSTEMCTL, '--no-pager', '--all', 'show', '--property=' + ','.join(FIELDS), UNIT]
# An existing, exact sudoers rule may authorize this argv. Never prompt,
# reset a failed unit, cancel a pending job or restart a healthy process.
START = ['/usr/bin/sudo', '-n', SYSTEMCTL, '--no-ask-password', '--job-mode=fail', 'start', UNIT]
JOURNAL = ['/usr/bin/journalctl', '--system', '--no-pager', '--unit=' + UNIT,
           '--since=-30min', '--lines=200', '--output=json', '--output-fields=PRIORITY']
CGROUP = Path('/sys/fs/cgroup')
COOLDOWN = 300


def command(argv):
    result = subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True,
                            env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'},
                            timeout=12, cwd='/', check=False)
    if argv == START and result.returncode and result.stderr.startswith(b'sudo:'):
        raise PermissionError()
    if result.returncode or result.stderr or len(result.stdout) > 262144:
        raise RuntimeError()
    return result.stdout.decode('utf-8')


def observe():
    values = {}
    for row in command(SHOW).splitlines():
        key, sep, value = row.partition('=')
        if not sep or key in values or key not in FIELDS:
            raise ValueError()
        values[key] = value
    if (len(values) != len(FIELDS) or values['Id'] != UNIT or
            values['LoadState'] != 'loaded' or values['NeedDaemonReload'] != 'no'):
        raise RuntimeError()
    if values['Job'] not in ('', '0') or values['ControlPID'] != '0':
        return 'busy'
    state = values['ActiveState']
    if state == 'active':
        return 'active'
    if state != 'failed':
        return 'inactive' if state == 'inactive' else 'busy'
    if values['MainPID'] != '0':
        return 'busy'
    if (values['SubState'] != 'failed' or values['Result'] in ('', 'success') or
            values['Slice'] != 'system.slice' or
            values['ControlGroup'] not in ('', '/system.slice/' + UNIT)):
        return 'unknown'
    # cgroup v2 populated includes descendants, even after the main PID died.
    # A failed service's empty cgroup is usually removed by systemd. Require a
    # readable parent hierarchy before treating absence as proof of emptiness.
    (CGROUP / 'cgroup.controllers').read_text()
    parent = CGROUP / 'system.slice'
    if UNIT not in os.listdir(parent):
        return 'failed'
    events = (parent / UNIT / 'cgroup.events').read_text().splitlines()
    populated = [line for line in events if line.startswith('populated ')]
    if populated == ['populated 0']:
        return 'failed'
    return 'busy' if populated == ['populated 1'] else 'unknown'


def statistics():
    counts = {'total': 0, 'warnings': 0, 'errors': 0}
    for row in command(JOURNAL).splitlines():
        priority = json.loads(row)['PRIORITY']
        if priority not in tuple('01234567') or counts['total'] >= 200:
            raise ValueError()
        counts['total'] += 1
        counts['errors'] += int(priority) <= 3
        counts['warnings'] += priority == '4'
    return counts


@contextmanager
def repair_lock():
    uid = os.geteuid()
    directory = Path(pwd.getpwuid(uid).pw_dir) / '.mindflow-runner'
    directory.mkdir(mode=0o700, exist_ok=True)
    folder = os.open(directory, os.O_NOFOLLOW | os.O_DIRECTORY | os.O_RDONLY)
    try:
        meta = os.fstat(folder)
        if meta.st_uid != uid or meta.st_mode & 0o077:
            raise PermissionError()
        fd = os.open('recovery.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK,
                     0o600, dir_fd=folder)
        try:
            meta = os.fstat(fd)
            if (not stat.S_ISREG(meta.st_mode) or meta.st_uid != uid or meta.st_nlink != 1
                    or meta.st_mode & 0o077 or meta.st_size > 20):
                raise PermissionError()
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield fd
        finally:
            os.close(fd)
    finally:
        os.close(folder)


def recover():
    with repair_lock() as fd:
        previous = os.read(fd, 21)
        if previous and (not previous.isdigit() or len(previous) > 20):
            return 'unknown'
        if int(time.time()) - int(previous or b'0') < COOLDOWN:
            return 'cooldown'
        for attempt in range(2):
            state = observe()
            if state != 'failed':
                return state
            if not attempt:
                time.sleep(1)
        # Consume the cooldown before the write, even if its receipt is lost.
        stamp = str(int(time.time())).encode('ascii')
        if os.pwrite(fd, stamp, 0) != len(stamp):
            raise OSError()
        os.ftruncate(fd, len(stamp))
        os.fsync(fd)
        try:
            command(START)
            return 'recovered' if observe() == 'active' else 'unconfirmed'
        except PermissionError:
            return 'unknown'
        except (OSError, RuntimeError, ValueError, subprocess.SubprocessError):
            return 'unconfirmed'


def handle(action):
    try:
        if action == 'status':
            return {'state': observe()}
        if action == 'logs':
            return {'state': observe(), **statistics()}
        if action == 'recover':
            return {'state': recover()}
    except BlockingIOError:
        return {'state': 'busy'}
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, subprocess.SubprocessError):
        pass
    return {'state': 'unknown'}


if __name__ == '__main__':
    data = sys.stdin.buffer.read(16)
    op = {b'status\n': 'status', b'logs\n': 'logs', b'recover\n': 'recover'}.get(data)
    print(json.dumps(handle(op), separators=(',', ':')))
