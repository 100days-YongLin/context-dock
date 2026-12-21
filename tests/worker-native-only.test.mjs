import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {setTimeout as wait} from 'node:timers/promises'

test('native-only Dashboard and Workers isolate legacy state and retain direct routing',async t=>{
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'native-only-')))
  const vaultDir=path.join(home,'vault'),profile=path.join(home,'profile'),cli=path.join(home,'orca')
  const old={...process.env}
  t.after(()=>{
    for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key]
    Object.assign(process.env,old)
    fs.rmSync(home,{recursive:true,force:true})
  })
  for (const key of Object.keys(process.env)) if (/^(ORCA_|MINDFLOW_|CONTEXT_DOCK_|CODEX_|AGY_)/.test(key)) delete process.env[key]
  Object.assign(process.env,{HOME:home,PATH:home,MINDFLOW_NATIVE_ONLY:'1',MINDFLOW_DEFAULT_WORKER:'macbook-pro',
    ORCA_USER_DATA_PATH:profile,ORCA_CLI_COMMAND:cli,CONTEXT_DOCK_VAULT:vaultDir})
  const projectId='mf-'+'a'.repeat(24),workDir=path.join(home,'项目')
  fs.mkdirSync(workDir)
  process.env.MINDFLOW_WORKER_PROJECTS=JSON.stringify({[projectId]:workDir})
  fs.mkdirSync(profile)
  fs.writeFileSync(cli,'#!/bin/sh\necho called > "$HOME/probe"\nexit 1\n',{mode:0o700})
  const probes=[]
  for (const key of ['existsSync','readFileSync','statSync','accessSync','lstatSync']) {
    const original=fs[key]
    t.mock.method(fs,key,(file,...args)=>{
      if (String(file).startsWith(profile) || file===cli || String(file).includes('/Orca.app/')) probes.push(key)
      return original(file,...args)
    })
  }
  const requests=[],beats=[],polls=[]
  const hubUrl='https://fixture.invalid'
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.ok(url.startsWith(hubUrl+'/api/'))
    if (url.includes('/poll?')) {
      polls.push([new URL(url).searchParams.get('workerId'),options.method,
        new Headers(options.headers).get('x-mindflow-native-worker')])
      return new Promise((_,reject)=>options.signal.addEventListener('abort',()=>reject(Error('stopped'))))
    }
    if (url.endsWith('/heartbeat')) beats.push(JSON.parse(options.body))
    if (url.endsWith('/request')) requests.push(JSON.parse(options.body))
    return Response.json({ok:true,output:{pages:[]},jobs:[]})
  })
  const {startMindflowWorkerConnector}=await import('../mindflow-hub/worker-agent.mjs')
  const {workerJob}=await import('../mindflow-hub/direct-worker.mjs')
  const sid=randomUUID(),node={runtime:'orca',orcaSessionId:sid}
  for (const type of ['runNode','stopNode','verifyDelivery','focusNative','renameOrca','direct:runNode','direct:stopNode'])
    assert.throws(()=>workerJob({type,payload:{node,orcaSessionId:sid}}),{notSent:true})
  assert.throws(()=>workerJob({type:'runNode',payload:{node:{runtime:'direct'}}}),{notSent:true})
  assert.equal(workerJob({type:'direct:stopNode',payload:{node:{runtime:'direct'},nodeId:'busy'}}),'stopNode')
  assert.equal(workerJob({type:'direct:runNode',payload:{node:{runtime:'direct'}}}),'runNode')
  const worker=startMindflowWorkerConnector({hubUrl,workerId:'mini',workerName:'Mini',vaultDir})
  try { await worker.triggerHeartbeat() } finally { worker.stop() }
  const core=await import('../context-dock-plugin/src/mindflow-core.mjs')
  const {standaloneInput}=await import('../context-dock-plugin/src/standalone.mjs')
  for (const action of ['agent.launch','vault.syncOrca','mindflow.focusNative','context.aiPopulate'])
    assert.throws(()=>standaloneInput(action,{}),{notSent:true})
  const {localNativeCard}=await import('../context-dock-plugin/src/local-engines.mjs')
  const empty={host:'local',runtime:'orca'}
  assert.equal(localNativeCard(empty).runtime,'direct')
  assert.equal(empty.runtime,'orca')
  for (const lock of [{host:'mini'},{orcaSessionId:sid},{pendingApproval:true},{recovery:true},{messageQueue:[{}]}])
    assert.equal(localNativeCard({...empty,...lock}).runtime,'orca')
  const page=core.readMindflowRaw(vaultDir).pages[0]
  assert.equal(page.nodes[0].runtime,'direct')
  const target={pageId:page.id,nodeId:page.nodes[0].id}
  const queue=[{id:'keep',text:'fixture'}]
  core.saveMindflowRaw(vaultDir,raw=>{
    Object.assign(raw.pages[0].nodes[0],node,{messageQueue:queue,hasPendingQuestion:true})
    return raw
  })
  const snapshot=await core.getMindflowSnapshot(vaultDir)
  assert.equal(snapshot.catalog.hosts[0].orcaAvailable,false)
  assert.equal(snapshot.pages[0].nodes[0].readOnly,true)
  await assert.rejects(core.runOrSteerMindflowNode(vaultDir,target),{notSent:true})
  await wait(30)
  const saved=core.readMindflowRaw(vaultDir).pages[0].nodes[0]
  assert.deepEqual(saved.messageQueue,queue)
  assert.equal(saved.hasPendingQuestion,true)
  assert.equal(saved.orcaSessionId,sid)
  const bridge=await import('../context-dock-plugin/src/remote-hub-bridge.mjs')
  try {
    await bridge.setHubConfig(vaultDir,{hubUrl,workerId:'macbook-pro',skipVerify:true})
    for (const host of ['auto','mini']) await bridge.callRemoteHubIfEnabled(vaultDir,'mindflow.mutate',{op:'addNode',payload:{host}})
    assert.deepEqual(requests.map(r=>r.input.payload.host),['macbook-pro','mini'])
    assert.ok(requests.every(r=>r.input.payload.runtime==='direct'))
  } finally { bridge.stopEmbeddedRemoteWorker() }
  assert.deepEqual([...new Set(beats.map(b=>b.workerId))],['mini','macbook-pro'])
  assert.deepEqual(polls,[['mini','GET','1'],['macbook-pro','GET','1']])
  for (const {capabilities:c,models,projects} of beats) {
    assert.deepEqual(c.snapshotProjects,[projectId])
    assert.deepEqual(projects,[{id:projectId,title:'项目',workDir}])
    assert.equal(c.nativeOnly,true)
    assert.equal(c.orcaAvailable,false)
    assert.equal(c.chatHandoff,false)
    assert.equal(c.rename,false)
    assert.equal(c.directCommands,true)
    assert.deepEqual(models,[])
  }
  const {archiveRoot,digest}=await import('../mindflow-hub/direct-orca-archive.mjs')
  const {readOrcaHistory}=await import('../mindflow-hub/history.mjs')
  const root=archiveRoot(),epoch=randomUUID()
  fs.mkdirSync(path.join(root,sid,'attachments'),{mode:0o700,recursive:true})
  const data=JSON.stringify({epoch,orcaSessionId:sid,cursor:null,entries:[{ordinal:0,role:'user',text:'sample'}]})
  const manifest=JSON.stringify({version:1,source:'orca',profile:'test',host:'mini',createdAt:new Date(),
    sessions:{[sid]:{epoch,busy:true,count:1,missing:0,files:[],pages:{latest:digest(data)}}}})
  fs.writeFileSync(path.join(root,sid,'latest.json'),data)
  fs.writeFileSync(path.join(root,'manifest.json'),manifest)
  fs.writeFileSync(path.join(root,'SHA256'),digest(manifest))
  const read=archiveHost=>readOrcaHistory(()=>assert.fail('CLI'),sid,null,'',{archiveHost})
  assert.ok((await read('mini')).archived)
  await assert.rejects(read('macbook-pro'),{notSent:true})
  assert.deepEqual(probes,[])
  assert.ok(!fs.existsSync(path.join(home,'probe')))
})
