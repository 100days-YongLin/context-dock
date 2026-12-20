import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {workerJob} from '../mindflow-hub/direct-worker.mjs'
import {hubExecution} from '../mindflow-hub/hub-execution.mjs'
import {hubAccess,taskScope,executionPayload} from '../mindflow-hub/hub-access.mjs'

const sid='12121212-1111-8111-8111-111111111111',child='22222222-2222-8222-8222-222222222222'
const workDir='/fixture/project',workerId='book',legacy='legacy-session'
const ok=res=>{assert.equal(res.ok,true,res.error);return res.output}

test('an empty outbound SID cannot bypass the source binding or its access limit',t=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'task-scope-'))
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}))
  const node={id:'n',orcaSessionId:legacy}
  const read=()=>({pages:[{id:'p',nodes:[node]}]})
  const {restrict}=hubExecution({read,access:hubAccess({dataDir,fresh:Boolean})})
  const worker={id:workerId,accessMode:'full'}
  const job=(expectedSessionId,fresh)=>({type:'runNode',payload:executionPayload({
    [taskScope]:{pageId:'p',nodeId:'n',expectedSessionId,fresh},
    node:{id:'n',orcaSessionId:''},forceNewLaunch:true,modelChanged:true
  })})
  const relay=job(legacy,true)
  assert.doesNotMatch(JSON.stringify(relay),/legacy-session|expectedSessionId/)
  restrict(relay,worker)
  assert.throws(()=>restrict(job(legacy,false),worker),/会话已变化/)
  node.accessLimit='default'
  assert.throws(()=>restrict(relay,worker),/受限任务/)
  node.orcaSessionId=''
  assert.throws(()=>restrict(relay,worker),/会话已变化/)
  const first={...job('',false),type:'direct:runNode'}
  restrict(first,worker)
  check(first,true)
  node.orcaSessionId=sid
  assert.throws(()=>restrict(first,worker),/会话已变化/)
})

async function fixture(t,original=sid) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'task-limit-'))
  const node={id:'n',agent:'codex',model:'default',workDir,workDirHost:workerId,host:workerId,
    orcaSessionId:original,runtime:original===legacy?'orca':'direct',inputs:[],outputs:[]}
  fs.writeFileSync(path.join(dataDir,'hub-state.json'),JSON.stringify({
    pages:[{id:'p',workDir,projectHost:workerId,nodes:[node]}]}))
  let server
  async function close(){
    if (!server) return
    server.closeAllConnections()
    await new Promise(resolve=>server.close(resolve))
  }
  async function start(nativeOnly=true){
    await close()
    server=createStandaloneHub({dataDir,authToken:'fixture',adminToken:'admin',nativeOnly,defaultWorker:workerId}).server
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
  }
  t.after(async()=>{await close();fs.rmSync(dataDir,{recursive:true,force:true})})
  await start(original!==legacy)
  const api=async(route,data,headers={})=>(await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{
    method:data?'POST':'GET',headers:{authorization:'Bearer fixture',...headers},
    body:JSON.stringify(data),signal:AbortSignal.timeout(4000)})).json()
  const target={pageId:'p',nodeId:'n',expectedSessionId:original}
  const call=(op,input=target,headers)=>api('request',{name:'mindflow.'+op,input},headers)
  const configure=patch=>call('configureExecution',{...target,workerId,model:'default',...patch})
  const beat=(state='done',old=false,accessMode='full')=>api('worker/heartbeat',{workerId,projects:[{id:'demo',workDir}],
    agents:original===legacy&&!old?[]:[{orcaSessionId:original,state,updatedAt:Date.now(),agent:'codex',
      runtime:node.runtime,worktreeId:'repo::'+workDir,cwd:workDir}],
    capabilities:{nativeOnly:!old,orcaAvailable:old,projectSync:true,snapshotProjects:['demo'],
      ...(accessMode && {accessMode,accessLimit:true}),directEngines:{codex:true},directStatus:{codex:'ready'},
      directModels:{codex:[{id:'sample',efforts:[],isDefault:true}]}}})
  if (original===legacy) {
    ok(await beat('done',true))
    ok(await api('worker/projectSync',{workerId,projectId:'demo',pageId:'p',nodeId:'n',orcaSessionId:legacy,
      chat:{orcaSessionId:legacy,state:'done',epoch:1,updatedAt:Date.now(),snapshotId:null,
        entries:[{ordinal:1,role:'user',text:'earlier message'}]}}))
    await start()
  }
  ok(await beat())
  async function consume(pending,resultId=sid) {
    const response=await Promise.race([api('worker/poll?workerId='+workerId),...(pending?[pending]:[])])
    assert.equal(response.jobs?.length,1,response.error)
    const [job]=response.jobs
    ok(await api('worker/result',{workerId,jobId:job.jobId,ok:true,result:{
      workerId,delivery:'confirmed',orcaSessionId:resultId,execWorkDir:workDir}}))
    if (pending) ok(await pending)
    assert.equal(workerJob(job),'runNode')
    assert.equal(job.payload.node.accessLimit,undefined)
    assert.equal(job.payload.accessMode,undefined)
    return job
  }
  const run=()=>call('runNode',{...target,promptOverride:'new user input',accessLimit:'inherit',accessMode:'full'})
  const unclaimed=async()=> (await api('worker/activity?workerId='+workerId)).unclaimed
  return {call,configure,beat,consume,start,run,target,unclaimed}
}

function check(job,limited){
  assert.equal(job.type,limited?'direct:restricted':'direct:runNode')
  assert.equal(job.payload.accessLimit,limited?'default':undefined)
}

test('only the bound task can select its ceiling, omissions preserve it across restart',async t=>{
  const {configure,call,run,start,beat,consume}=await fixture(t)
  assert.equal(ok(await call('executionCatalog')).accessLimit,'inherit')
  for (const patch of [{accessLimit:'full'},{accessLimit:null},{accessMode:'full'},{expectedSessionId:''}])
    assert.equal((await configure(patch)).ok,false)
  assert.equal(ok(await configure({accessLimit:'default'})).accessLimit,'default')
  assert.equal(ok(await configure({})).accessLimit,'default')
  await start()
  ok(await beat())
  const catalog=ok(await call('executionCatalog'))
  assert.equal(catalog.accessLimit,'default')
  assert.equal(catalog.workers[0].accessMode,'full')
  check(await consume(run()),true)
})

test('a spawned child cannot escape a task ceiling with caller-supplied access settings',async t=>{
  const {call,configure,consume}=await fixture(t)
  ok(await configure({accessLimit:'default'}))
  const spawn=call('spawnSubagent',{pageId:'p',parentNodeId:'n',parentSessionId:sid,
    workDir,prompt:'child input',accessMode:'full',accessLimit:'inherit'})
  check(await consume(spawn,child),true)
})

test('queued input retains the task restriction and cannot be reconfigured while pending',async t=>{
  const {target,beat,call,configure,consume}=await fixture(t)
  ok(await configure({accessLimit:'default'}))
  ok(await beat('working'))
  ok(await call('queue',{...target,op:'enqueue',itemId:'q_queued123',text:'queued input'}))
  assert.equal((await configure({accessLimit:'inherit'})).ok,false)
  ok(await beat())
  check(await consume(),true)
})

for (const mode of ['inherit','default','admin']) test('authorized original root on first turn / '+mode,async t=>{
  const {call,configure,run,consume}=await fixture(t,legacy)
  if (mode==='admin') ok(await call('setAccessLimit',{host:workerId,mode:'default'},{'x-mindflow-admin':'admin'}))
  const accessLimit=mode==='default'?'default':'inherit'
  if (mode!=='inherit') assert.equal(ok(await configure({accessLimit})).accessLimit,accessLimit)
  const catalog=ok(await call('executionCatalog'))
  assert.equal(catalog.accessLimit,accessLimit)
  assert.equal(catalog.workers[0].accessMode,mode==='admin'?'default':'full')
  const job=await consume(run())
  check(job,mode!=='inherit')
  assert.match(job.payload.node.teamRoster,/earlier message/)
  assert.equal(job.payload.workDir,workDir)
})

test('unknown device permission cannot authorize original-root execution, even after selection',async t=>{
  const {call,configure,beat,run,unclaimed}=await fixture(t,legacy)
  ok(await configure({accessLimit:'inherit'}))
  for (const mode of [null,'unknown']) {
    ok(await beat('done',false,mode))
    const catalog=ok(await call('executionCatalog'))
    assert.equal(catalog.accessLimit,'inherit')
    assert.deepEqual(catalog.workers,[])
    assert.equal((await configure({accessLimit:'inherit'})).ok,false)
    assert.equal((await run()).ok,false)
    assert.equal(await unclaimed(),0)
  }
})

test('inherit removes only a task ceiling and never sends a full grant',async t=>{
  const {configure,consume,run}=await fixture(t)
  ok(await configure({accessLimit:'default'}))
  assert.equal(ok(await configure({accessLimit:'inherit'})).accessLimit,'inherit')
  check(await consume(run()),false)
})

test('a pending child job is narrowed if the parent is restricted before polling',async t=>{
  const {call,configure,consume,unclaimed}=await fixture(t)
  const pending=call('spawnSubagent',{pageId:'p',parentNodeId:'n',parentSessionId:sid,
    workDir,prompt:'delayed child',childNodeId:'node_delay123'})
  for (let i=0;i<50 && !await unclaimed();i++) await new Promise(resolve=>setTimeout(resolve,10))
  assert.equal(await unclaimed(),1)
  ok(await configure({accessLimit:'default'}))
  check(await consume(pending,child),true)
})
