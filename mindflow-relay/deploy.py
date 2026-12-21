"""Build a source-only relay closure and send it over SSH on explicit deployment."""
import argparse
import json
from pathlib import Path
import re
import subprocess
import sys
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
SOURCES = ('server.mjs', 'auth.mjs', 'broker.mjs', 'hub-device.mjs', 'mobile/mobile-cloud.mjs',
           'mobile/mobile-actions.mjs', 'mobile/mobile-chat-images.mjs', 'mobile/mobile-overview.mjs')


def bundle():
    with subprocess.Popen(['node', '--no-warnings', '--experimental-vm-modules',
                           ROOT / 'bundle.mjs', ROOT.parent], stdout=subprocess.PIPE) as proc:
        raw, _ = proc.communicate()
        if proc.returncode:
            raise SystemExit('中继依赖闭包构建失败')
    sources = json.loads(raw)
    if not set(SOURCES).issubset(sources):
        raise SystemExit('缺少移动投影模块')
    return sources


def main(host, base, bind=False, commit=None, check_only=False, *, ubuntu_page=False, upgrade_only=False):
    if sum((bind, ubuntu_page, upgrade_only)) > 1:
        sys.exit("请选择一种授权方式")
    url = urlsplit(base)
    if not (re.fullmatch(r'[a-zA-Z0-9][\w.-]*', host) and
            re.fullmatch(r'https://[a-zA-Z0-9.-]+/mindflow/', base) and url.hostname):
        sys.exit('请提供 SSH 别名和 https://域名/mindflow/')
    sources = bundle()
    gateway = (ROOT / 'gateway.conf').read_text()
    helper = (ROOT / 'remote.py').read_text()
    if upgrade_only and "const base='" + base + "'" not in sources['mobile/mobile-cloud.mjs'].splitlines():
        sys.exit('升级地址与移动客户端不符')
    if bind or ubuntu_page or upgrade_only:
        # Match every byte being deployed, including the projection and upgrade logic.
        if not commit or not re.fullmatch('[a-f0-9]{40}', commit):
            sys.exit('升级或授权必须提供完整提交号')
        controls = {name: (ROOT / name).read_text() for name in
                    ('binding.py', 'upgrade.py', 'deploy.py', 'bundle.mjs', 'remote.py', 'gateway.conf')}
        for name, text in {**sources, **controls}.items():
            path = ('context-dock-plugin/src/' + name[7:] if name.startswith('mobile/')
                    else 'mindflow-relay/' + name)
            if subprocess.check_output(['git', 'show', commit + ':' + path], cwd=ROOT) != text.encode():
                sys.exit('部署文件与指定提交不符')
        helper += '\n' + controls['binding.py'] + '\n' + controls['upgrade.py']
    compile(helper, 'relay', 'exec')
    if check_only:
        print('本机打包检查通过，模块数', len(sources))
        return 0
    args = [f'https://{url.hostname}', sources, gateway]
    if upgrade_only:
        args.append({'binding': {'commit': commit, 'mode': 'preserve'}})
    if bind:
        from binding import current_binding
        args.append(current_binding(ROOT.parent, base, commit))
    if ubuntu_page:
        # The actual grant stays on Ubuntu, never inside SSH arguments or source.
        args.append({'binding': {'commit': commit, 'mode': 'ubuntu-page'}})
    script = helper + '\ndeploy(*' + repr(args) + ')\n'
    result = subprocess.run(['ssh', '-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes',
                             '-oUpdateHostKeys=no', host, 'python3 -I -'], input=script.encode())
    return result.returncode


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('host')
    parser.add_argument('base')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--upgrade-only', action='store_true', help='原地升级现有中继，保持未绑定状态或原有授权')
    mode.add_argument('--bind-current-pc', action='store_true')
    mode.add_argument('--bind-ubuntu-page', action='store_true',
                      help='仅按 Ubuntu 用户私有 hub-page.json 绑定一个已有账号和一个画布，不读取 Mac 分享')
    parser.add_argument('--commit')
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    if args.commit and not (args.bind_current_pc or args.bind_ubuntu_page or args.upgrade_only):
        parser.error('--commit 需指定升级或授权方式')
    sys.exit(main(args.host, args.base, args.bind_current_pc, args.commit, args.check,
                  ubuntu_page=args.bind_ubuntu_page, upgrade_only=args.upgrade_only))
