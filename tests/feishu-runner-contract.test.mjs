import {fileURLToPath} from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

// Worker -> Mini adapter. The Ubuntu endpoint's stdin verbs are a separate boundary.
const examples={
  status:{state:'active',busy:null,errorCount:null,action:'none'},
  diagnose:{state:'failed',busy:false,errorCount:2,action:'none'},
  logs:{state:'inactive',busy:null,errorCount:3,action:'none'},
  repair:{state:'active',busy:false,errorCount:null,action:'started'}
}

function adapter(t,rows=examples){
  const dir=mkdtempSync(join(tmpdir(),'mf-runner-contract-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const file=join(dir,'adapter')
  const trace=join(dir,'calls')
  writeFileSync(trace,'')
  writeFileSync(file,'#!'+process.execPath+'\n'+`
    const fs=require('node:fs')
    const args=process.argv.slice(2)
    fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(args)+'\\n')
    const rows=${JSON.stringify(rows)}
    if(args.length!==1 || !Object.hasOwn(rows,args[0]))process.exit(64)
    const row=rows[args[0]]
    process.stdout.write((typeof row==='string'?row:JSON.stringify(row))+'\\n')
  `,{mode:0o700})
  const env={HOME:dir,TMPDIR:dir,PATH:dir,MINDFLOW_RUNNER_ADAPTER:file}
  const calls=()=>readFileSync(trace,'utf8').split('\n').filter(Boolean).map(JSON.parse)
  return {env,dir,file,calls}
}

test('Runner adapter fixture accepts one enum and emits exactly one JSON line',t=>{
  const {env,file,dir}=adapter(t)
  const invoke=args=>spawnSync(file,args,{env,cwd:dir,encoding:'utf8',timeout:3000})
  for(const [op,row] of Object.entries(examples)){
    const res=invoke([op])
    assert.equal(res.status,0)
    assert.equal(res.stdout,JSON.stringify(row)+'\n')
    assert.equal(res.stderr,'')
  }
  for(const args of [[],['restart'],['repair','extra'],['status;echo']]){
    const res=invoke(args)
    assert.equal(res.status,64)
    assert.equal(res.stdout,'')
  }
})

// Exercise the real Ubuntu decision logic without invoking SSH, systemd, sudo or a real lock.
test('Runner endpoint only starts the fixed failed unit after confirming no pending job or descendant',t=>{
  const dir=mkdtempSync(join(tmpdir(),'mf-runner-endpoint-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const endpoint=fileURLToPath(new URL('../mindflow-hub/deploy/runner-manager.py',import.meta.url))
  const script=String.raw`
import sys, os, subprocess, importlib.util, tempfile, contextlib
from pathlib import Path

def blocked(*args, **kwargs):
    raise AssertionError('unexpected process')
subprocess.Popen=blocked
spec=importlib.util.spec_from_file_location('endpoint',sys.argv[1])
m=importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
unit='runner-manager.service'
assert m.UNIT==unit
m.time.sleep=lambda _: None
m.CGROUP=Path.cwd()
(m.CGROUP/'cgroup.controllers').write_text('cpu')
group=m.CGROUP/'system.slice'/unit
group.mkdir(parents=True)
events=group/'cgroup.events'
base=dict(Id=unit,LoadState='loaded',ActiveState='failed',SubState='failed',Result='exit-code',
          MainPID='0',ControlPID='0',Job='0',Slice='system.slice',ControlGroup='/system.slice/'+unit,
          NeedDaemonReload='no')
def scenario(patch,populated='0',second=None,permit=False):
    events.write_text('populated '+populated+'\n')
    calls=[]
    def fixture(argv):
        if argv==m.SHOW:
            row={**base,**patch}
            if calls and second: row.update(second)
            if 'start' in calls: row.update(ActiveState='active')
            calls.append('show')
            return ''.join(k+'='+v+'\n' for k,v in row.items())
        assert argv==['/usr/bin/sudo','-n','/usr/bin/systemctl','--no-ask-password','--job-mode=fail','start',unit]
        calls.append('start')
        return ''
    m.command=fixture
    with tempfile.TemporaryFile(dir='.') as lock:
        m.repair_lock=lambda:contextlib.nullcontext(lock.fileno())
        m.handle('recover')
        if permit:
            assert calls==['show','show','start','show'],calls
            m.handle('recover')
            assert calls.count('start')==1
        else:
            assert 'start' not in calls,calls
for patch in [dict(ActiveState='active'),dict(ActiveState='inactive'),dict(Job='123'),dict(MainPID='1'),
              dict(ControlPID='3'),dict(Id='other.service'),dict(NeedDaemonReload='yes')]:
    scenario(patch)
scenario({},'1')
scenario({},'unknown')
scenario({},second=dict(Job='12'))
scenario({},permit=True)
`
  const result=spawnSync('python3',['-I','-B','-c',script,endpoint],{cwd:dir,timeout:5000,
    env:{HOME:dir,TMPDIR:dir,PATH:'/usr/bin:/bin'},encoding:'utf8'})
  assert.equal(result.status,0,result.stderr)
})

// Fresh process per scenario so the executor's five-minute reservation stays local.
const runner=new URL('../mindflow-hub/feishu-runner.mjs',import.meta.url).href
function execute(f,texts){
  const code=`
    import {runFeishuRunner} from ${JSON.stringify(runner)}
    const results=[]
    for(const [i,text] of ${JSON.stringify(texts)}.entries()){
      const requestId=i.toString(16).padStart(64,'0')
      results.push(await runFeishuRunner({requestId,presetPrompt:'固定职责 PRIVATE_DUTY',text}))
    }
    console.log(JSON.stringify(results))
  `
  const result=spawnSync(process.execPath,['--input-type=module','-e',code],
    {env:f.env,cwd:f.dir,encoding:'utf8',timeout:10000})
  assert.equal(result.status,0,result.stderr)
  assert.equal(result.stderr,'')
  assert.doesNotMatch(result.stdout,/PRIVATE|runner-fixture|runner-manager\.service/)
  const rows=JSON.parse(result.stdout)
  assert.equal(rows.length,texts.length)
  return rows.map((row,i)=>{
    assert.deepEqual(row,{requestId:i.toString(16).padStart(64,'0'),text:row.text})
    assert.ok(typeof row.text==='string' && row.text.trim())
    return row.text
  })
}

test('Real Runner executor passes only the enum and returns a public summary bound to each request',t=>{
  const f=adapter(t)
  const [status,diagnose,logs,other]=execute(f,['查询 Runner 状态','诊断 Runner','查看 Runner 日志','状态; echo PRIVATE'])
  assert.deepEqual(f.calls(),[['status'],['diagnose'],['logs']])
  assert.match(status,/运行中/)
  assert.match(diagnose,/故障.*2 条/)
  assert.match(logs,/未运行.*3 条/)
  assert.match(other,/仅支持/)
})

test('Runner network diagnosis only recovers a confirmed idle failure on explicit request',t=>{
  const request='诊断Runner网络问题并修复'
  const f=adapter(t,examples)
  const [query,reply]=execute(f,['排查一下 Ubuntu Runner 的网络问题',request])
  assert.match(query,/2 条/)
  assert.match(reply,/故障.*2 条.*已恢复/)
  assert.deepEqual(f.calls(),[['diagnose'],['diagnose'],['repair']])
  for(const [state,busy] of [['active',false],['unknown',false],['failed',true],['failed',null]]){
    const g=adapter(t,{...examples,diagnose:{...examples.diagnose,state,busy}})
    assert.match(execute(g,[request])[0],/未执行恢复/)
    assert.deepEqual(g.calls(),[['diagnose']])
  }
})

test('Real Runner executor does not repair healthy, inactive, unknown, busy or unverified services',t=>{
  for(const [state,busy] of [['active',false],['inactive',false],['unknown',false],['failed',true],['failed',null]]){
    const f=adapter(t,{...examples,status:{...examples.status,state,busy}})
    const [reply]=execute(f,['修复 Runner'])
    assert.deepEqual(f.calls(),[['status']])
    assert.match(reply,/未执行恢复/)
  }
})

test('Runner repair requires failed and idle, handles denied or lost receipts and never starts twice',t=>{
  for(const [repair,expected] of [[examples.repair,/已恢复/],
    [{...examples.diagnose,action:'denied'},/未获许可/],
    [{...examples.diagnose,action:'cooldown'},/冷却/],
    [JSON.stringify(examples.repair)+'\nPRIVATE',/未确认/],
    [{...examples.repair,output:'PRIVATE'},/未确认/]]){
    const f=adapter(t,{status:examples.diagnose,repair})
    const [reply,repeat]=execute(f,['修复 Runner','修复 Runner'])
    assert.deepEqual(f.calls(),[['status'],['repair']])
    assert.match(reply,expected)
    assert.match(repeat,/冷却/)
  }
})

test('Executor to Mini adapter to Ubuntu endpoint uses pinned SSH and only the fixed service',t=>{
  const dir=mkdtempSync(join(tmpdir(),'mf-runner-wire-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const deploy=fileURLToPath(new URL('../mindflow-hub/deploy/',import.meta.url))
  const file=join(dir,'offline-adapter')
  writeFileSync(join(dir,'runner-ssh-alias'),'runner-fixture\n',{mode:0o600})
  // Import the adapter only after preventing all child processes. Run both
  // Python modules in memory, routing SSH stdin to the endpoint handler.
  writeFileSync(file,String.raw`#!/usr/bin/python3 -I
import contextlib, io, json, os, runpy, subprocess, sys, time, pwd
from pathlib import Path
from types import SimpleNamespace
root=Path(__file__).parent
deploy=Path(${JSON.stringify(deploy)})
op=sys.argv[1]
def block(*args,**kwargs):
    raise AssertionError('process blocked')
subprocess.Popen=block
def trace(value):
    with (root/'trace').open('a') as log:
        print(value,file=log)
def ssh(args,**kwargs):
    assert args[:2]==['/usr/bin/ssh','-T']
    import shlex
    assert args[-3:-1]==['--','runner-fixture']
    tokens=shlex.split(args[-1])
    assert len(tokens)==5 and tokens[:4]==['/usr/bin/python3','-I','-S','-c']
    assert '[".local", "libexec"]' in tokens[4] and '"mindflow-runner-manager.py"' in tokens[4]
    assert 'StrictHostKeyChecking=yes' in args and 'BatchMode=yes' in args
    assert not kwargs.get('shell')
    data=kwargs['input']
    assert data=={'status':b'status\n','logs':b'logs\n','diagnose':b'logs\n','repair':b'recover\n'}[op]
    trace(op+' '+data.decode().strip())
    endpoint=runpy.run_path(str(deploy/'runner-manager.py'))
    g=endpoint['handle'].__globals__
    g['CGROUP']=root
    g['pwd']=SimpleNamespace(getpwuid=lambda _:SimpleNamespace(pw_dir=str(root)))
    g['time']=SimpleNamespace(time=time.time,sleep=lambda _:None)
    unit='runner-manager.service'
    def command(argv):
        if argv==g['SHOW']:
            assert argv[-1]==unit
            state='active' if (root/'started').exists() else 'failed'
            row=dict(Id=unit,LoadState='loaded',ActiveState=state,SubState=state,Result='exit-code',
                     MainPID='0',ControlPID='0',Job='0',Slice='system.slice',ControlGroup='',NeedDaemonReload='no')
            return ''.join(k+'='+v+'\n' for k,v in row.items())
        if argv==g['JOURNAL']:
            assert '--unit='+unit in argv
            return '{"PRIORITY":"3"}\n{"PRIORITY":"4"}\n'
        assert argv==g['START'] and argv[-2:]==['start',unit]
        (root/'started').touch(exist_ok=False)
        trace('start')
        return ''
    g['command']=command
    row=endpoint['handle'](data.decode().strip())
    return SimpleNamespace(returncode=0,stdout=(json.dumps(row,separators=(',',':'))+'\n').encode(),stderr=b'')
subprocess.run=ssh
runpy.run_path(str(root/'runner-adapter.py'),run_name='__main__')
`,{mode:0o700})
  writeFileSync(join(dir,'runner-adapter.py'),readFileSync(join(deploy,'runner-adapter.py')))
  writeFileSync(join(dir,'cgroup.controllers'),'cpu')
  mkdirSync(join(dir,'system.slice'))
  const f={dir,env:{HOME:dir,TMPDIR:dir,PATH:dir,MINDFLOW_RUNNER_ADAPTER:file}}
  const [status,diagnose,logs,repair]=execute(f,['查询状态','诊断','查看日志','修复 Runner'])
  assert.match(status,/故障/)
  assert.match(diagnose,/错误记录 1 条/)
  assert.match(logs,/错误记录 1 条/)
  assert.match(repair,/已恢复/)
  assert.deepEqual(readFileSync(join(dir,'trace'),'utf8').trim().split('\n'),
    ['status status','diagnose logs','logs logs','status status','repair recover','start'])
})
