import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync,spawnSync} from 'node:child_process'

function fixture(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'device-settings-'))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  return home
}

test('saved credentials stay server-side, scoped to one endpoint, and worker identity survives disconnect',async t=>{
  const home=fixture(t)
  const {setHubConfig,getHubConfig,readRemoteHubConfig}=await import('../context-dock-plugin/src/remote-hub-bridge.mjs')
  assert.equal(getHubConfig(home).workerName,os.hostname().replace(/\.local$/i,'').trim() || 'Worker')
  const original={hubUrl:'https://first.invalid/team',token:'demo-secret',enabled:true,workerId:'original-id',workerName:'编辑室'}
  const file=path.join(home,'remote-hub.json')
  fs.writeFileSync(file,JSON.stringify(original))
  assert.equal(JSON.stringify(getHubConfig(home)).includes(original.token),false)
  const requests=[]
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    requests.push({url,options})
    return new Response('{}',{status:url.endsWith('/health')?200:401})
  })
  for (const hubUrl of [original.hubUrl+'/', 'https://first.invalid/other','https://other.invalid/team','http://first.invalid/team']) {
    await assert.rejects(setHubConfig(home,{hubUrl}),/密钥/)
    const request=requests.at(-1)
    assert.equal(request.options.redirect,'error')
    assert.equal(request.options.headers.Authorization,hubUrl===original.hubUrl+'/'?'Bearer demo-secret':undefined)
  }
  await assert.rejects(setHubConfig(home,{hubUrl:'https://other.invalid',token:original.token}),/新 Hub/)
  assert.equal(requests.length,8)
  assert.deepEqual(readRemoteHubConfig(home),original)
  const off=await setHubConfig(home,{enabled:false})
  assert.ok(off.tokenConfigured && !off.token)
  assert.deepEqual(readRemoteHubConfig(home),{...original,enabled:false})
  assert.equal(fs.statSync(file).mode & 0o777,0o600)
  await setHubConfig(home,{enabled:false,workerName:'新名称',hubUrl:'https://other.invalid'})
  assert.deepEqual(readRemoteHubConfig(home),{...original,enabled:false,hubUrl:'https://other.invalid',token:'',workerName:'新名称'})
})

// The scripts run only against temporary paths. Service commands are replaced
// in the copied text, with no sudo, systemctl or launchctl on the isolated PATH.
function installer(t,platform) {
  const home=fixture(t)
  const bin=path.join(home,'bin')
  fs.mkdirSync(bin)
  for (const tool of ['mkdir','dirname','whoami','openssl','grep','sed','tee','plutil']) {
    const exe=['/bin/','/usr/bin/'].map(dir=>dir+tool).find(x=>fs.existsSync(x))
    if (exe) fs.symlinkSync(exe,path.join(bin,tool))
  }
  fs.symlinkSync(process.execPath,path.join(bin,'node'))
  fs.writeFileSync(path.join(bin,'orca'),'#!/bin/sh\nexit 1\n',{mode:0o700})
  const script=fs.readFileSync(new URL('../mindflow-hub/deploy/install-'+platform+'.sh',import.meta.url),'utf8')
    .replaceAll('/etc/',home+'/').replaceAll('/Applications/Orca.app',home+'/mock.app')
    .replace(/^[ \t]*launchctl .+|^sudo systemctl .+/gm,':')
    .replaceAll('sudo sed','sed').replaceAll('sudo tee','tee')
    .replace('sudo install -m 600 /dev/stdin "$SECRET_FILE"','(umask 077; tee "$SECRET_FILE" >/dev/null)')
  assert.doesNotMatch(script,/^\s*(?:sudo|systemctl|launchctl)\s|\/etc\//m)
  const file=path.join(home,'deploy','install.sh')
  fs.mkdirSync(path.dirname(file))
  const modules=['direct-quota-rpc.mjs']
  if (platform==='mac-worker') {
    modules.push('direct-catalog-cli.mjs','direct-codex-path.mjs','direct-quota.mjs')
    fs.writeFileSync(path.join(home,'worker-agent.mjs'),'')
  }
  for (const name of modules)
    fs.copyFileSync(new URL('../mindflow-hub/'+name,import.meta.url),path.join(home,name))
  fs.writeFileSync(file,script)
  const run=(env={},status=0)=>{
    const r=spawnSync('/bin/bash',[file],{env:{HOME:home,PATH:bin,...env},encoding:'utf8',cwd:home})
    assert.equal(r.status,status,r.stderr)
    return r.stdout+r.stderr
  }
  return {home,run}
}

test('Ubuntu example migrates old service tokens and keeps generated credentials private on reinstall',t=>{
  const {home,run}=installer(t,'ubuntu-hub')
  const service=path.join(home,'systemd/system/mindflow-hub.service')
  fs.mkdirSync(path.dirname(service),{recursive:true})
  const file=path.join(home,'mindflow-hub.env')
  const output=run()
  const generated=fs.readFileSync(file,'utf8')
  assert.match(generated,/^MINDFLOW_TOKEN='[a-f0-9]{32}'\n$/)
  assert.equal(output.includes(generated.split("'")[1]),false)
  assert.equal(fs.statSync(file).mode & 0o777,0o600)
  run()
  assert.equal(fs.readFileSync(file,'utf8'),generated)
  fs.unlinkSync(file)
  fs.writeFileSync(service,'Environment=MINDFLOW_TOKEN=legacy-token\n')
  assert.doesNotMatch(run(),/legacy-token/)
  assert.equal(fs.readFileSync(file,'utf8'),"MINDFLOW_TOKEN='legacy-token'\n")
  assert.doesNotMatch(fs.readFileSync(service,'utf8'),/legacy-token/)
})

test('macOS example preserves old device identity without putting credentials in launch arguments',
  {skip:process.platform!=='darwin'},t=>{
  const {home,run}=installer(t,'mac-worker')
  const file=path.join(home,'Library/LaunchAgents/com.contextdock.mindflow-worker.plist')
  const read=()=>JSON.parse(execFileSync('/usr/bin/plutil',['-convert','json','-o','-',file]))
  const hub='https://one.invalid'
  const env={MINDFLOW_HUB_URL:hub}
  assert.doesNotMatch(run({...env,MINDFLOW_TOKEN:'fake-key'}),/fake-key/)
  const initial=read()
  assert.equal(initial.ProgramArguments.at(-1),os.hostname().replace(/\.local$/i,'') || 'Worker')
  fs.writeFileSync(file,JSON.stringify({ProgramArguments:[...initial.ProgramArguments.slice(0,2),'--hub',hub,'--token','old-key','--id','custom','--name','编辑 & 设计']}))
  assert.doesNotMatch(run(env),/old-key/)
  const cfg=read()
  assert.equal(cfg.EnvironmentVariables.MINDFLOW_TOKEN,'old-key')
  assert.deepEqual(cfg.ProgramArguments.slice(-4),['--id','custom','--name','编辑 & 设计'])
  assert.ok(!cfg.ProgramArguments.includes('old-key'))
  assert.equal(fs.statSync(file).mode & 0o777,0o600)
  run({MINDFLOW_HUB_URL:'https://other.invalid'},1)
  assert.deepEqual(read(),cfg)
  run({MINDFLOW_HUB_URL:'https://other.invalid',MINDFLOW_TOKEN:'other-key'})
  assert.equal(read().EnvironmentVariables.MINDFLOW_TOKEN,'other-key')
})
