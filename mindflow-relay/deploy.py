"""Send only the relay sources and deployment recipe to a trusted SSH alias."""
from pathlib import Path
import re
import subprocess
import sys
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
SOURCES = ('server.mjs', 'auth.mjs', 'broker.mjs')


def main(host, base):
    url = urlsplit(base)
    if not (re.fullmatch(r'[a-zA-Z0-9][\w.-]*', host) and
            re.fullmatch(r'https://[a-zA-Z0-9.-]+/mindflow/', base) and url.hostname):
        sys.exit('请提供 SSH 别名和 https://域名/mindflow/')
    sources = {}
    for name in SOURCES:
        path = ROOT / name
        if path.is_symlink() or not path.is_file():
            sys.exit('缺少常规文件 ' + name)
        subprocess.run(['node', '--check', path], check=True)
        sources[name] = path.read_text()
    args = [f'https://{url.hostname}', sources, (ROOT / 'gateway.conf').read_text()]
    script = (ROOT / 'remote.py').read_text() + '\ndeploy(*' + repr(args) + ')\n'
    # Python parses the entire input before executing it. Never pass payloads in argv.
    result = subprocess.run(['ssh', '-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes',
                             '-oUpdateHostKeys=no', host, 'python3 -I -'],
                            input=script.encode())
    return result.returncode


if __name__ == '__main__':
    if len(sys.argv) != 3:
        sys.exit('deploy.py SSH_ALIAS https://HOST/mindflow/')
    sys.exit(main(*sys.argv[1:]))
