import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {pathToFileURL} from 'node:url'

test('Dashboard opens only a verified idle local Codex thread',{skip:process.platform!=='darwin'},async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'mf-thread-'))
  const env={...process.env}, vault=home+'/vault', src=home+'/src', root=home+'/.codex'
  let dashboard,bridge
  t.after(()=>{
    bridge?.stopEmbeddedRemoteWorker()
    dashboard?.stopDashboardServer()
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k]
    Object.assign(process.env,env)
    fs.rmSync(home,{recursive:true,force:true})
  })
  Object.assign(process.env,{HOME:home,CONTEXT_DOCK_VAULT:vault,CONTEXT_DOCK_DISABLE_ORCA_DB:'1',ORCA_USER_DATA_PATH:home,
    ORCA_CLI_COMMAND:home+'/absent',MINDFLOW_NATIVE_ONLY:'1'})
  assert.equal(os.homedir(),home)
  delete process.env.CODEX_HOME
  const store=home+'/.mindflow-direct-v1'
  for (const dir of [vault,src,root,store]) fs.mkdirSync(dir,{mode:0o700})
  const original=new URL('../context-dock-plugin/src/',import.meta.url)
  for (const name of fs.readdirSync(original).filter(n=>n.endsWith('.mjs')))
    fs.copyFileSync(new URL(name,original),path.join(src,name))
  fs.writeFileSync(src+'/mobile-cloud.mjs','export function createMobileCloud(){return {stop(){}}}')
  const file=src+'/codex-thread-dashboard.mjs'
  const code=fs.readFileSync(file,'utf8').replace("'node:child_process'","'./fake.mjs'")
  assert.ok(code.includes("'./fake.mjs'") && !code.includes('child_process'))
  fs.writeFileSync(file,code)
  fs.writeFileSync(src+'/fake.mjs',`export const calls=[]
    export function execFile(cmd,args,opts,cb){ calls.push([cmd,args]); cb(null) }`)
  fs.appendFileSync(src+'/remote-hub-bridge.mjs',`
    export function snapshot(v,s,age=0){
      const key=connectorKey(readRemoteHubConfig(v),v)
      activeConnector={key,stop(){}}
      liveBridgeStatus.connected=true
      rememberRoutes('',s,key)
      routes.at-=age
    }`)
  const load=name=>import(pathToFileURL(src+'/'+name+'.mjs'))
  bridge=await load('remote-hub-bridge')
  dashboard=await load('dashboard-server')
  const {calls}=await load('fake')
  const sid='aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa', id='bbbbbbbb-bbbb-7bbb-9bbb-bbbbbbbbbbbb'
  const input={pageId:'p',nodeId:'n',expectedSessionId:sid,sessionHost:'local'}
  const node={id:'n',agent:'codex',runtime:'direct',orcaSessionId:sid,host:'local',workDir:home}
  const graph=n=>({pages:[{id:'p',nodes:[n]}]})
  const write=(name,data)=>fs.writeFileSync(name,JSON.stringify(data),{mode:0o600})
  const bind=patch=>write(vault+'/mindflow.json',graph({...node,...patch}))
  const record=patch=>write(store+'/'+sid+'.json',{version:1,sid,entries:[],agent:'codex',cwd:home,state:'done',providerId:id,...patch})
  bind()
  record()
  const db=(name,sql)=>execFileSync('/usr/bin/sqlite3',[root+'/'+name+'.sqlite',sql])
  db('state_5',`CREATE TABLE threads(id,cwd,archived); INSERT INTO threads VALUES('${id}','${home.replaceAll("'","''")}',0)`)
  db('thread_history_1',`CREATE TABLE thread_turns(thread_id,rollout_ordinal,status); INSERT INTO thread_turns VALUES('${id}',1,'completed')`)
  const {url}=await dashboard.ensureDashboardServer({preferredPort:0})
  const name='mindflow.openCodexThread'
  const call=async(patch={},headers={})=>(await fetch(url+'/api/request',{method:'POST',
    headers:{origin:url,'content-type':'application/json','sec-fetch-site':'same-origin',...headers},
    body:JSON.stringify({name,input:{...input,...patch}})})).json()
  const success={ok:true,output:{opened:true}}
  assert.deepEqual(await call(),success)
  assert.deepEqual(calls,[['/usr/bin/open',['-b','com.openai.codex','codex://threads/'+id]]])
  for (const headers of [{'x-forwarded-for':'localhost'},{'sec-fetch-site':'cross-site'},{authorization:'test'}])
    assert.equal((await call({},headers)).ok,false)
  for (const patch of [{url:'file:///tmp'},{expectedSessionId:id},{nodeId:'other'},{sessionHost:'pc'}])
    assert.equal((await call(patch)).ok,false)
  for (const patch of [{host:'other'},{workDir:vault},{agent:'antigravity'},{messageQueue:[{}]},{executionPending:true}]) {
    bind(patch)
    assert.equal((await call()).ok,false)
  }
  bind()
  for (const patch of [{state:'working'},{active:{}},{pendingQuestion:{}},{providerId:'../bad'},{providerId:sid},{cwd:vault}]) {
    record(patch)
    assert.equal((await call()).ok,false)
  }
  record()
  db('state_5','UPDATE threads SET archived=1')
  assert.equal((await call()).ok,false)
  db('state_5','UPDATE threads SET archived=0')
  db('thread_history_1',"UPDATE thread_turns SET status='inProgress'")
  assert.equal((await call()).ok,false)
  db('thread_history_1',"UPDATE thread_turns SET status='completed'")
  const {openCodexThread}=await load('codex-thread-dashboard')
  let checks=0
  await assert.rejects(openCodexThread(vault,input,()=>{if (++checks===2) record({active:{}});return true}))
  record()
  write(vault+'/remote-hub.json',{enabled:true,workerId:'pc',hubUrl:'http://127.0.0.1:1',token:'fixture'})
  const pc={sessionHost:'pc'}
  const snapshot={...graph({...node,host:'pc',liveState:'done'}),orcaSessions:[
    {orcaSessionId:sid,host:'pc',agent:'codex',runtime:'direct',state:'done',workDir:home}]}
  assert.equal((await call(pc)).ok,false)
  bridge.snapshot(vault,snapshot,16000)
  assert.equal((await call(pc)).ok,false)
  for (const patch of [{workDir:vault},{state:'working'},{host:'other'}]) {
    bridge.snapshot(vault,{...snapshot,orcaSessions:[{...snapshot.orcaSessions[0],...patch}]})
    assert.equal((await call(pc)).ok,false)
  }
  bridge.snapshot(vault,snapshot)
  assert.equal((await call()).ok,false)
  await assert.rejects(bridge.callRemoteHubIfEnabled(vault,name,input),/仅限本机/)
  assert.equal(calls.length,1)
  assert.deepEqual(await call(pc),success)
  assert.deepEqual(calls[1],calls[0])
})
