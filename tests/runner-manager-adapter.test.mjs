import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const deploy=fileURLToPath(new URL('../mindflow-hub/deploy/',import.meta.url))
function fixture(t,code) {
  const home=mkdtempSync(join(tmpdir(),'runner-fixture-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const run=spawnSync('python3',['-I','-B','-c',`
import importlib.util, sys, os, json, subprocess
from pathlib import Path
from types import SimpleNamespace
root=Path.cwd()
def load(name):
    spec=importlib.util.spec_from_file_location('fixture', Path(sys.argv[1]) / (name+'.py'))
    module=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module
def forbidden(*a,**kw):
    raise AssertionError('Unexpected subprocess')
subprocess.run=forbidden
m=load('runner-manager')
m.pwd.getpwuid=lambda uid: SimpleNamespace(pw_dir=str(root))
m.time.sleep=lambda seconds: None
m.CGROUP=root/'cgroup'
parent=m.CGROUP/'system.slice'
parent.mkdir(parents=True)
(m.CGROUP/'cgroup.controllers').write_text('cpu memory')
unit=parent/'runner-manager.service'
props=dict(Id='runner-manager.service',LoadState='loaded',ActiveState='failed',SubState='failed',
           Result='exit-code',MainPID='0',ControlPID='0',Job='',Slice='system.slice',
           ControlGroup='',NeedDaemonReload='no')
calls=[]
def show():
    return ''.join(k+'='+v+chr(10) for k,v in props.items())
def fake(cmd,**kw):
    calls.append(cmd)
    assert kw['stdin']==subprocess.DEVNULL and not kw.get('shell')
    if cmd==m.SHOW:
        return SimpleNamespace(returncode=0, stdout=show().encode(), stderr=b'')
    if cmd==m.START:
        props.update(ActiveState='active',SubState='running')
        return SimpleNamespace(returncode=0, stdout=b'', stderr=b'')
    raise AssertionError(cmd)
subprocess.run=fake
`+code,deploy],{cwd:home,env:{HOME:home,PATH:process.env.PATH},encoding:'utf8',timeout:10000})
  assert.equal(run.status,0,run.stderr)
  assert.equal(run.stdout,'')
}

test('Runner status and journal only release state and priority counts',t=>fixture(t,`
assert m.handle('status')=={'state':'failed'}
assert m.handle('recover; extra')=={'state':'unknown'}
def logs(cmd,**kw):
    if cmd==m.SHOW: return fake(cmd,**kw)
    assert cmd[0]=='/usr/bin/journalctl' and '--unit=runner-manager.service' in cmd
    assert '--output-fields=PRIORITY' in cmd and '--lines=200' in cmd
    rows=[json.dumps(dict(PRIORITY=p,MESSAGE='fixture')) for p in '03456']
    return SimpleNamespace(returncode=0,stdout=chr(10).join(rows).encode(),stderr=b'')
subprocess.run=logs
assert m.handle('logs')==dict(state='failed',total=5,warnings=1,errors=2)
subprocess.run=lambda *a,**kw: SimpleNamespace(returncode=1,stderr=b'fixture',stdout=b'')
assert m.handle('logs')=={'state':'unknown'}
assert calls==[m.SHOW,m.SHOW]
`))

test('Runner refuses healthy, inactive, pending, populated and uncertain states',t=>fixture(t,`
base=props.copy()
for change in [dict(ActiveState=s) for s in ('active','inactive','activating','deactivating')] + [
    dict(ControlPID='2'),dict(MainPID='3'),dict(Job='42'),dict(Result='success'),
    dict(NeedDaemonReload='yes'),dict(LoadState='masked'),dict(Slice='other.slice'),
    dict(ControlGroup='/other'),dict(Id='other.service')]:
    props.clear()
    props.update(base,**change)
    m.handle('recover')
props.clear()
props.update(base)
unit.mkdir()
assert m.handle('recover')==dict(state='unknown')
for line in ('populated 1','invalid'):
    (unit/'cgroup.events').write_text(line)
    assert m.handle('recover')['state'] in ('busy','unknown')
assert all(c==m.SHOW for c in calls)
`))

test('Runner start is exclusive, rechecks under lock, verifies outcome and rate limits',t=>fixture(t,`
with m.repair_lock():
    assert m.handle('recover')==dict(state='busy')
assert not calls
m.time.sleep=lambda seconds: props.update(Job='12')
assert m.handle('recover')==dict(state='busy')
assert calls==[m.SHOW,m.SHOW]
props.update(Job='')
m.time.sleep=lambda seconds:None
unit.mkdir()
(unit/'cgroup.events').write_text('populated 0')
calls.clear()
assert m.handle('recover')==dict(state='recovered')
assert m.START==['/usr/bin/sudo','-n','/usr/bin/systemctl','--no-ask-password','--job-mode=fail','start','runner-manager.service']
assert calls==[m.SHOW,m.SHOW,m.START,m.SHOW]
assert m.handle('recover')==dict(state='cooldown')
assert calls.count(m.START)==1
`))

test('Runner denies permission errors and never retries an uncertain start',t=>fixture(t,`
def refused(cmd,**kw):
    if cmd==m.SHOW: return fake(cmd,**kw)
    assert cmd==m.START
    calls.append(cmd)
    return SimpleNamespace(returncode=1,stdout=b'',stderr=b'sudo: fixture')
subprocess.run=refused
assert m.handle('recover')==dict(state='unknown')
assert m.handle('recover')==dict(state='cooldown')
assert calls==[m.SHOW,m.SHOW,m.START]
`))

const mini=`
a=load('runner-adapter')
a.CONFIG=root/'runner-ssh-alias'
def configure(raw):
    a.CONFIG.write_bytes(raw)
    a.CONFIG.chmod(0o600)
configure(b'fixture-host')
subprocess.run=forbidden
denied=dict(state='unknown',busy=None,errorCount=None,action='denied')
`

test('Mini accepts only a protected local alias and a single enum',t=>fixture(t,mini+`
for raw in (b'', b'-flag', b'x y', b'x;cmd', b'user@host', b'x\\ny', b'x'*65):
    configure(raw)
    assert a.invoke('repair')==denied
configure(b'fixture-host')
assert a.invoke('repair other')==dict(denied,action='none')
a.CONFIG.chmod(0o644)
assert a.invoke('repair')==denied
a.CONFIG.rename(root/'other')
a.CONFIG.symlink_to(root/'other')
assert a.invoke('repair')==denied
`))

test('Mini to Ubuntu protocol maps all four operations through pinned SSH and sanitizes results',t=>fixture(t,mini+`
def ssh(args,**kw):
    assert args[:2]==['/usr/bin/ssh','-T']
    import shlex
    assert args[-3:-1]==['--','fixture-host']
    tokens=shlex.split(args[-1])
    assert len(tokens)==5 and tokens[:4]==['/usr/bin/python3','-I','-S','-c']
    assert '[".local", "libexec"]' in tokens[4] and '"mindflow-runner-manager.py"' in tokens[4]
    for option in ('StrictHostKeyChecking=yes','BatchMode=yes','ControlPath=none','ForwardAgent=no','ClearAllForwardings=yes'):
        assert option in args
    assert not kw.get('shell') and kw['env']==dict(PATH='/usr/bin:/bin')
    op={b'status\\n':'status',b'logs\\n':'logs',b'recover\\n':'recover'}[kw['input']]
    def remote(cmd,**opts):
        if cmd==m.JOURNAL:
            return SimpleNamespace(returncode=0,stdout=b'{"PRIORITY":"2","MESSAGE":"fixture"}',stderr=b'')
        return fake(cmd,**opts)
    subprocess.run=remote
    row=m.handle(op)
    subprocess.run=ssh
    return SimpleNamespace(returncode=0,stdout=json.dumps(row,separators=(',',':')).encode()+b'\\n',stderr=b'')
subprocess.run=ssh
assert a.invoke('status')==dict(state='failed',busy=False,errorCount=None,action='none')
for op in ('logs','diagnose'):
    assert a.invoke(op)==dict(state='failed',busy=False,errorCount=1,action='none')
assert a.invoke('repair')==dict(state='active',busy=False,errorCount=None,action='started')
assert a.invoke('repair')==dict(denied,action='cooldown')
assert a.invoke('status')==dict(state='active',busy=None,errorCount=None,action='none')
assert calls.count(m.START)==1
`))

test('Mini fails closed on invalid receipts, lost responses and excess fields',t=>fixture(t,mini+`
for data in [b'fixture',b'{"state":"failed","extra":"fixture"}\\n',b'{"state":"failed","state":"recovered"}\\n',
             b'{"state":"active","total":2,"warnings":1,"errors":2}\\n',b'x'*513]:
    subprocess.run=lambda *args,**kw: SimpleNamespace(returncode=0,stdout=data,stderr=b'')
    assert a.invoke('repair')==dict(denied,action='none')
    assert a.invoke('logs')==dict(denied,action='none')
def timeout(*args,**kw):
    calls.append(1)
    raise subprocess.TimeoutExpired('fixture',1)
subprocess.run=timeout
assert a.invoke('repair')==dict(denied,action='none') and calls==[1]
`))

test('Lost start receipt is not reported as success or explicit denial',t=>fixture(t,mini+`
def lost(cmd,**kw):
    if cmd==m.SHOW: return fake(cmd,**kw)
    assert cmd==m.START
    calls.append(cmd)
    raise subprocess.TimeoutExpired('fixture',1)
subprocess.run=lost
row=m.handle('recover')
assert row==dict(state='unconfirmed')
assert a.project('repair',json.dumps(row,separators=(',',':')).encode()+b'\\n')==dict(denied,action='none')
assert m.handle('recover')==dict(state='cooldown')
assert calls.count(m.START)==1
`))

test('Fixed SSH bootstrap runs only pinned read-only bytes under trusted account directories',t=>fixture(t,mini+`
import contextlib, io, pwd, shlex
from unittest.mock import patch
assert shlex.split(a.REMOTE)==['/usr/bin/python3','-I','-S','-c',a.BOOTSTRAP]
home=root/'account'
folder=home/'.local'/'libexec'
folder.mkdir(parents=True,mode=0o700)
script=folder/'mindflow-runner-manager.py'
original=Path(m.__file__).read_bytes()
script.write_bytes(original)
script.chmod(0o400)
real_open=os.open
def sandbox(name,flags,**kw):
    if name=='/': return real_open(root,flags)
    assert kw.get('dir_fd') is not None
    return real_open(name,flags,**kw)
def run():
    out=io.StringIO()
    with patch.object(os,'open',sandbox), patch.object(pwd,'getpwuid',return_value=SimpleNamespace(pw_dir='/account')), \\
         patch.object(sys,'stdin',SimpleNamespace(buffer=io.BytesIO(b'status\\n'))),contextlib.redirect_stdout(out):
        exec(a.BOOTSTRAP,{})
    assert json.loads(out.getvalue())==dict(state='active')
def reject():
    try: run()
    except OSError: return
    raise AssertionError('unexpected execution')
props.update(ActiveState='active')
subprocess.run=fake
run()
script.chmod(0o600)
reject()
script.write_bytes(original+b'# changed')
script.chmod(0o400)
reject()
script.unlink()
script.write_bytes(original)
script.chmod(0o400)
link=root/'copy'
os.link(script,link)
reject()
script.unlink()
script.symlink_to(link)
reject()
script.unlink()
link.rename(script)
for parent in (home,home/'.local',folder):
    parent.chmod(0o777)
    reject()
    parent.chmod(0o700)
    other=parent.with_name('saved')
    parent.rename(other)
    parent.symlink_to(other,target_is_directory=True)
    reject()
    parent.unlink()
    other.rename(parent)
assert calls==[m.SHOW]
`))
