import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'

const script='mindflow-hub/deploy/install-mac-worker.sh'
const worker='com.contextdock.mindflow-worker',orca='com.contextdock.orca-headless'
const hub='https://hub.example.invalid'
function fixture(t) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'Worker 安装 ')))
  t.after(()=>fs.promises.rm(home,{recursive:true,force:true,maxRetries:4}))
  const repo=path.join(home,'checkout'),bin=path.join(home,'commands'),custom=path.join(home,'engines')
  const agents=path.join(home,'Library/LaunchAgents'),calls=path.join(home,'actions')
  const plist=name=>path.join(agents,name+'.plist')
  const read=name=>JSON.parse(fs.readFileSync(plist(name),'utf8'))
  const write=(name,data)=>fs.writeFileSync(plist(name),JSON.stringify(data))
  const tool=(file,text='exit 99')=>fs.writeFileSync(file,'#!/bin/bash\nset -eu\n'+text+'\n',{mode:0o700})
  const program=path.join(repo,'mindflow-hub/worker-agent.mjs')
  const mcp=path.join(repo,'context-dock-plugin/src/mcp-server.mjs')
  const local=path.join(home,'.local/bin')
  for (const dir of [bin,local,custom,agents,path.dirname(mcp),path.dirname(program)+'/deploy']) fs.mkdirSync(dir,{recursive:true})
  for (const file of [script,'mindflow-hub/direct-quota.mjs','mindflow-hub/direct-quota-rpc.mjs','mindflow-hub/feishu-inbox-worker.mjs','mindflow-hub/direct-catalog-cli.mjs','mindflow-hub/direct-codex-path.mjs']) fs.copyFileSync(new URL('../'+file,import.meta.url),path.join(repo,file))
  fs.writeFileSync(program,'')
  fs.writeFileSync(mcp,'')
  fs.symlinkSync(process.execPath,path.join(bin,'node'))
  fs.symlinkSync('/usr/bin/dirname',path.join(bin,'dirname'))
  // Plists use JSON in the fixture. Only the mock launchctl exists on PATH.
  tool(path.join(bin,'plutil'),'[[ -z "${TOKEN:-}${MINDFLOW_TOKEN:-}${MINDFLOW_FEISHU_OPENAI_API_KEY:-}" ]] || exit 91\nif [[ "$5" == - ]]; then /bin/cat; else /bin/cat "$5"; fi')
  tool(path.join(bin,'launchctl'),'[[ -z "${TOKEN:-}${MINDFLOW_TOKEN:-}${MINDFLOW_FEISHU_OPENAI_API_KEY:-}" ]] || exit 92\necho "$@" >> "$HOME/actions"')
  const token=randomUUID()
  const env={HOME:home,TMPDIR:home,PATH:[bin,custom].join(':'),ORCA_CLI_COMMAND:path.join(bin,'orca'),
    MINDFLOW_HUB_URL:hub,MINDFLOW_TOKEN:token}
  const actions=()=>fs.existsSync(calls)?fs.readFileSync(calls,'utf8').trim().split('\n'):[]
  const run=(args=[],overrides={},ok=true)=>{
    const result=spawnSync('/bin/bash',[script,...args],{env:{...env,...overrides},cwd:repo,encoding:'utf8',timeout:15000})
    const log=result.stdout+result.stderr
    for (const secret of [token,overrides.MINDFLOW_TOKEN,overrides.MINDFLOW_FEISHU_OPENAI_API_KEY]) if (secret) assert.ok(!log.includes(secret))
    assert.equal(result.status===0,ok,log)
    return log
  }
  return {home,env,token,custom,local,bin,program,mcp,actions,run,tool,read,write,plist}
}

test('Mac Worker discovers either direct CLI without Orca and records only necessary executable directories',t=>{
  for (const agent of ['codex','agy']) {
    const f=fixture(t)
    const cli=agent==='codex'?f.custom:f.local
    f.tool(path.join(cli,agent))
    f.run(['--id','desk','--name','Studio'])
    const data=f.read(worker),env=data.EnvironmentVariables
    assert.equal(data.Label,worker)
    assert.equal(data.RunAtLoad && data.KeepAlive,true)
    assert.equal(fs.statSync(f.plist(worker)).mode&0o777,0o600)
    assert.deepEqual(data.ProgramArguments,[process.execPath,f.program,'--hub',hub,'--id','desk','--name','Studio'])
    assert.equal(env.MINDFLOW_TOKEN,f.token)
    assert.equal(env.ORCA_CLI_COMMAND,undefined)
    assert.equal(fs.existsSync(f.plist(orca)),false)
    assert.deepEqual(f.actions(),['unload '+f.plist(worker),'load -w '+f.plist(worker)])
    const probe=spawnSync(process.execPath,['--input-type=module','-e',
      "import {executable} from './direct-catalog-cli.mjs'; console.log(executable(process.argv[1]))",agent],
      {cwd:path.dirname(f.program),env:{HOME:f.home,PATH:env.PATH},encoding:'utf8'})
    assert.equal(probe.stdout.trim(),path.join(cli,agent))
    assert.ok(env.PATH.split(':').includes(cli))
    assert.ok(env.PATH.split(':').includes(path.dirname(process.execPath)))
    assert.ok(!env.PATH.split(':').includes(f.bin))
  }
})

test('direct upgrades retain identity, custom vault and scoped credentials without touching the Orca agent',t=>{
  const f=fixture(t)
  f.tool(f.env.ORCA_CLI_COMMAND)
  f.tool(path.join(f.custom,'agy'))
  const vault=path.join(f.home,'mounted')
  const old={Label:worker,ProgramArguments:[process.execPath,f.program,'--hub',hub+'/','--token',f.token,
    '--id','stable','--name','Studio','--vault',vault],WorkingDirectory:f.home,
    EnvironmentVariables:{PATH:f.custom,ORCA_USER_DATA_PATH:f.home+'/profile',CUSTOM:'keep'}}
  f.write(worker,old)
  f.write(orca,{untouched:true})
  f.run(['--standalone'],{MINDFLOW_TOKEN:'',PATH:f.bin})
  const data=f.read(worker),env=data.EnvironmentVariables
  assert.deepEqual(data.ProgramArguments,[process.execPath,f.program,'--hub',hub,'--id','stable','--name','Studio','--vault',vault])
  assert.equal(data.WorkingDirectory,f.home)
  assert.equal(env.MINDFLOW_TOKEN,f.token)
  assert.equal(env.CUSTOM,'keep')
  assert.equal(env.ORCA_USER_DATA_PATH,f.home+'/profile')
  assert.deepEqual(f.read(orca),{untouched:true})
  assert.ok(f.actions().every(command=>!command.includes(orca)))
  const other='https://other.example.invalid'
  for (const token of ['',f.token]) {
    assert.match(f.run(['--standalone','--hub',other],{MINDFLOW_TOKEN:token},false),/new Hub credential/)
    assert.deepEqual(f.read(worker),data)
  }
  assert.equal(f.actions().length,2)
  const changed=randomUUID()
  f.run(['--standalone','--hub',other,'--name','New'],{MINDFLOW_TOKEN:changed})
  assert.equal(f.read(worker).EnvironmentVariables.MINDFLOW_TOKEN,changed)
  assert.ok(f.read(worker).ProgramArguments.includes('stable'))
})

test('invalid endpoint, missing tools and foreign installations fail before launchctl or plist changes',t=>{
  const f=fixture(t)
  assert.match(f.run([],{},false),/codex or agy/)
  f.tool(path.join(f.local,'codex'))
  for (const url of ['file:///tmp','https://user:pass@host.invalid','https://example.invalid/?token='+f.token,'invalid'+f.token]) {
    assert.match(f.run(['--hub',url],{},false),/Hub address/)
  }
  fs.unlinkSync(f.mcp)
  assert.match(f.run([],{},false),/full checkout/)
  assert.equal(fs.existsSync(f.plist(worker)),false)
  const old={Label:worker,ProgramArguments:[process.execPath,'/other/worker-agent.mjs']}
  f.write(worker,old)
  assert.match(f.run([],{},false),/original Worker/)
  assert.deepEqual(f.read(worker),old)
  assert.deepEqual(f.actions(),[])
})

test('existing Orca-only installation still installs both launch agents',t=>{
  const f=fixture(t)
  f.tool(f.env.ORCA_CLI_COMMAND)
  f.run()
  assert.equal(f.read(worker).EnvironmentVariables.ORCA_CLI_COMMAND,f.env.ORCA_CLI_COMMAND)
  assert.deepEqual(f.read(orca).ProgramArguments,[f.env.ORCA_CLI_COMMAND,'serve','--supervise'])
  assert.ok(f.actions().includes('load -w '+f.plist(orca)))
  assert.ok(f.actions().includes('load -w '+f.plist(worker)))
  // Do not search the test host's standard install paths on the second run.
  const prior=f.read(worker)
  prior.EnvironmentVariables.PATH=f.bin
  f.write(worker,prior)
  assert.match(f.run(['--standalone'],{},false),/codex or agy/)
  assert.equal(f.actions().length,4)
})

test('native plutil serializes and reloads the isolated direct Worker configuration',
  {skip:process.platform!=='darwin'},t=>{
    const f=fixture(t)
    f.tool(path.join(f.bin,'plutil'),'exec /usr/bin/plutil "$@"')
    f.tool(path.join(f.custom,'codex'))
    const env={CONTEXT_DOCK_VAULT:path.join(f.home,'Vault & Projects'),ORCA_USER_DATA_PATH:path.join(f.home,'history')}
    f.run(['--standalone','--id','studio','--name','Studio & Lab'],env)
    const file=f.plist(worker)
    const before=fs.readFileSync(file)
    assert.ok(before.includes('<plist version="1.0">'))
    assert.ok(before.includes('Studio &amp; Lab'))
    assert.ok(before.includes('Vault &amp; Projects'))
    assert.ok(before.includes(env.ORCA_USER_DATA_PATH))
    f.run(['--standalone'],{MINDFLOW_TOKEN:''})
    assert.ok(fs.readFileSync(file).equals(before))
    assert.equal(f.actions().length,4)
  })

test('native-only installation and update leave Orca alone even when its CLI is available',t=>{
  const f=fixture(t)
  f.tool(f.env.ORCA_CLI_COMMAND)
  f.tool(path.join(f.custom,'codex'))
  const modules=new URL('../mindflow-hub/',import.meta.url)
  for (const file of fs.readdirSync(modules).filter(file=>file.endsWith('.mjs') && file!=='worker-agent.mjs'))
    fs.copyFileSync(new URL(file,modules),path.join(path.dirname(f.program),file))
  const grant=JSON.stringify({fixture:f.custom})
  f.run(['--id','mini'],{MINDFLOW_NATIVE_ONLY:'1',MINDFLOW_DEFAULT_WORKER:'macbook-pro',
    MINDFLOW_NATIVE_CODEX:'1',MINDFLOW_WORKER_PROJECTS:grant})
  f.run([],{MINDFLOW_TOKEN:''})
  const {ProgramArguments:args,EnvironmentVariables:env}=f.read(worker)
  assert.equal(args[args.indexOf('--id')+1],'mini')
  assert.equal(env.MINDFLOW_NATIVE_ONLY,'1')
  assert.equal(env.MINDFLOW_NATIVE_CODEX,'1')
  assert.equal(env.MINDFLOW_WORKER_PROJECTS,grant)
  assert.equal(env.MINDFLOW_DEFAULT_WORKER,'macbook-pro')
  assert.equal(env.ORCA_CLI_COMMAND,undefined)
  assert.equal(fs.existsSync(f.plist(orca)),false)
  assert.ok(f.actions().every(line=>line.endsWith(f.plist(worker))))
})

test('Feishu API credentials stay scoped to the same Worker and Hub across launchd upgrades',t=>{
  const key='MINDFLOW_FEISHU_OPENAI_API_KEY',model='MINDFLOW_FEISHU_OPENAI_MODEL'
  for (const changeHub of [true,false]) {
    const f=fixture(t)
    f.tool(path.join(f.bin,'orca'))
    const config={[key]:randomUUID(),[model]:'fixture-model'}
    f.run(['--id','mini'],{[key]:config[key]},false)
    assert.equal(fs.existsSync(f.plist(worker)),false)
    f.run(['--id','mini'],config)
    f.run([])
    const plist=f.read(worker)
    assert.equal(plist.EnvironmentVariables[key],config[key])
    assert.equal(plist.EnvironmentVariables[model],config[model])
    assert.ok(!JSON.stringify(plist.ProgramArguments).includes(config[key]))
    assert.ok(!JSON.stringify(f.read(orca)).includes(config[key]))
    f.run(changeHub?['--hub','https://other.invalid']:['--id','other'],{MINDFLOW_TOKEN:randomUUID()})
    assert.equal(f.read(worker).EnvironmentVariables[key],undefined)
    assert.equal(f.read(worker).EnvironmentVariables[model],undefined)
  }
})
