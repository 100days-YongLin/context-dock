import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'

test('desktop local history survives a short Hub outage without forwarding or lease recovery',async t=>{
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf-read-local-')))
  const env={...process.env},vault=home+'/vault',src=home+'/src',store=home+'/.mindflow-direct-v1'
  let bridge,dashboard
  t.after(()=>{
    bridge?.stopEmbeddedRemoteWorker()
    dashboard?.stopDashboardServer()
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key]
    Object.assign(process.env,env)
    fs.rmSync(home,{recursive:true,force:true})
  })
  Object.assign(process.env,{HOME:home,CONTEXT_DOCK_VAULT:vault,CONTEXT_DOCK_DISABLE_ORCA_DB:'1',
    ORCA_USER_DATA_PATH:home,ORCA_CLI_COMMAND:home+'/absent',MINDFLOW_NATIVE_ONLY:'1'})
  assert.equal(os.homedir(),home)
  for (const dir of [vault,src,store]) fs.mkdirSync(dir,{mode:0o700})
  const original=new URL('../context-dock-plugin/src/',import.meta.url)
  for (const file of fs.readdirSync(original).filter(f=>f.endsWith('.mjs')))
    fs.copyFileSync(new URL(file,original),path.join(src,file))
  for (const file of ['direct-runtime','direct-store'])
    fs.copyFileSync(new URL('../mindflow-hub/'+file+'.mjs',import.meta.url),src+'/'+file+'.mjs')
  fs.writeFileSync(src+'/mobile-cloud.mjs','export function createMobileCloud(){return {stop(){}}}')
  fs.appendFileSync(src+'/remote-hub-bridge.mjs',`
    export function bind(vault,snapshot,online,age) {
      const cfg=readRemoteHubConfig(vault),key=connectorKey(cfg,vault)
      activeConnector={key,stop(){}}
      liveBridgeStatus.connected=online
      rememberRoutes(JSON.stringify([vault,cfg.hubUrl,cfg.workerId]),snapshot,key)
      routes.at-=age
    }
    export {invalidateSnapshot}
  `)
  const load=name=>import(pathToFileURL(src+'/'+name+'.mjs'))
  bridge=await load('remote-hub-bridge')
  dashboard=await load('dashboard-server')
  const {dispatchHubAction}=await load('action-router')
  const {url}=await dashboard.ensureDashboardServer({preferredPort:0})
  const sid='aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',name='mindflow.readLocalChat'
  const config={hubUrl:'http://127.0.0.1:1',workerId:'mac',token:'secret-fixture',enabled:true}
  const configure=patch=>fs.writeFileSync(vault+'/remote-hub.json',JSON.stringify({...config,...patch}))
  configure()
  assert.equal(bridge.getHubConfig(vault).localChatHistory,true)
  const input={pageId:'p',nodeId:'n',sessionHost:'mac',expectedSessionId:sid}
  const owner={agent:'codex',runtime:'direct',host:'mac',orcaSessionId:sid,workDir:home}
  const node={...owner,id:'n',sessionHost:'mac',liveState:'working'}
  const bind=(patch={},live={},online=false,age=60000)=>bridge.bind(vault,
    {pages:[{id:'p',nodes:[{...node,...patch}]}],orcaSessions:[{...owner,...live}]},online,age)
  const record={version:1,sid,epoch:'epoch',cwd:home,agent:'codex',state:'working',updatedAt:1,
    commands:['goal','usage','goal','secret-fixture'],model:'selected',actualModel:'resolved',effort:'high',
    active:{pid:1,deadline:1,token:'secret-fixture'},providerId:'secret-fixture',
    entries:Array.from({length:105},(_,i)=>({ordinal:i+1,kind:'message',role:'assistant',text:String(i)}))}
  const file=store+'/'+sid+'.json'
  const save=patch=>fs.writeFileSync(file,JSON.stringify({...record,...patch}),{mode:0o600})
  save()
  const request=globalThis.fetch
  let forwards=0,deny=false
  t.mock.method(globalThis,'fetch',async()=>{
    forwards++
    if (deny) return new Response('{}',{status:403})
    throw Error('unexpected network')
  })
  async function read(patch={},headers={}) {
    const res=await request(url+'/api/request',{method:'POST',headers:{origin:url,'sec-fetch-site':'same-origin',
      'content-type':'application/json',...headers},body:JSON.stringify({name,input:{...input,...patch}})})
    const body=await res.text()
    assert.doesNotMatch(body,/secret-fixture|pendingQuestion|stopTurnId|providerId|cwd|answerDelivery/)
    if (!res.ok) return res.status
    assert.equal(res.headers.get('cache-control'),'no-store')
    return JSON.parse(body).output
  }
  const miss={local:false}
  assert.deepEqual(await read(),miss)
  bind()
  for (const headers of [{origin:'null'},{via:'proxy'},{authorization:'Bearer fake'},{'sec-fetch-site':'cross-site'},{'x-forwarded-host':'local'}])
    assert.equal(await read({},headers),403)
  for (const extra of [{},{localDashboard:false},{localDashboard:true,clientOnly:true},{localDashboard:true,workerHub:config}])
    await assert.rejects(dispatchHubAction(name,input,extra),{statusCode:403})
  const before=fs.readFileSync(file,'utf8')
  const first=await read()
  assert.equal(first.local,true)
  assert.equal(first.entries.length,100)
  assert.deepEqual(first.cursor,{epoch:'epoch',before:6})
  const old=await read({cursor:first.cursor})
  assert.equal(old.entries.length,5)
  assert.equal(old.cursor,null)
  for (const page of [first,old]) {
    assert.deepEqual(page.commands,['goal','usage'])
    assert.equal(page.commandsKnown,true)
    assert.equal(page.model,'selected')
    assert.equal(page.actualModel,'resolved')
    assert.equal(page.effort,'high')
    assert.equal(page.runtime,'direct')
  }
  assert.equal(fs.readFileSync(file,'utf8'),before)
  save({entries:Array.from({length:305},(_,i)=>({ordinal:i+1,kind:'tool',name:'step',state:'completed'}))})
  let page=await read()
  for (const count of [100,100,5]) {
    page=await read({cursor:page.cursor})
    assert.equal(page.entries.length,count)
    assert.deepEqual(page.commands,['goal','usage'])
    assert.equal(page.actualModel,'resolved')
  }
  assert.equal(page.cursor,null)
  save({commands:undefined,actualModel:{secret:'secret-fixture'}})
  const unknown=await read()
  assert.deepEqual(unknown.commands,[])
  assert.equal(unknown.commandsKnown,false)
  assert.equal(unknown.actualModel,'')
  save({updatedAt:2,state:'waiting',pendingQuestion:{id:'secret-fixture',ordinal:106},
    entries:[...record.entries,{kind:'message',role:'assistant',ordinal:106,text:'new'}]})
  assert.equal((await read({cursor:null})).entries.at(-1).text,'new')
  for (const patch of [{pageId:'x'},{nodeId:'x'},{expectedSessionId:sid.replace('a','b')},{sessionHost:'other'},
    {workDir:home},{answerQuestion:true},{cursor:{epoch:'old',before:6}},{cursor:{epoch:'epoch',before:999}}])
    assert.deepEqual(await read(patch),miss)
  for (const patch of [{host:'other'},{workDir:vault},{agent:'antigravity'},{runtime:'orca'}]) {
    bind({},patch)
    assert.deepEqual(await read(),miss)
  }
  for (const patch of [{sessionHost:'other'},{workDir:vault},{planId:'plan'},{launchedAgent:'antigravity'},{runtime:'orca'}]) {
    bind(patch)
    assert.deepEqual(await read(),miss)
  }
  bind()
  for (const patch of [{cwd:vault},{agent:'antigravity'}]) {
    save(patch)
    assert.deepEqual(await read(),miss)
  }
  save()
  for (const patch of [{token:'changed'},{workerId:'other'},{hubUrl:'http://127.0.0.1:2'},{enabled:false}]) {
    configure(patch)
    assert.deepEqual(await read(),miss)
  }
  configure()
  bind({}, {},true,100)
  assert.equal((await read()).local,true)
  for (const [online,age] of [[true,16000],[false,301000],[false,-10000]]) {
    bind({}, {},online,age)
    assert.deepEqual(await read(),miss)
  }
  for (const [nodes,agents] of [[[node,{...node,id:'copy'}],[owner]],[[node],[owner,owner]]]) {
    bridge.bind(vault,{pages:[{id:'p',nodes}],orcaSessions:agents},false,1000)
    assert.deepEqual(await read(),miss)
  }
  bind()
  fs.chmodSync(file,0o644)
  assert.deepEqual(await read(),miss)
  fs.chmodSync(file,0o600)
  bridge.invalidateSnapshot()
  assert.deepEqual(await read(),miss)
  bind()
  bridge.stopEmbeddedRemoteWorker()
  assert.deepEqual(await read(),miss)
  assert.equal(forwards,0)
  bind()
  deny=true
  await assert.rejects(bridge.callRemoteHubIfEnabled(vault,'mindflow.getSnapshot',{},{clientOnly:true}))
  assert.deepEqual(await read(),miss)
  assert.equal(forwards,1)
})
