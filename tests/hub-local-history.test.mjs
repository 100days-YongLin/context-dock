import {createHash} from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {workerJob} from '../mindflow-hub/direct-worker.mjs'

const old='11111111-1111-4111-8111-111111111111',next='22222222-2222-8222-8222-222222222222'
const workDir='/fixture/authorized',target={pageId:'board',nodeId:'task',expectedSessionId:old}
const config={...target,workerId:'original',model:'fixture',effort:'high'}
const ok=r=>{assert.equal(r.ok,true,r.error);return r.output}

async function fixture(t) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'local-history-'))
  const file=path.join(dataDir,'hub-state.json')
  const node={id:'task',workDir,workDirHost:'original',orcaSessionId:old,agent:'codex',runtime:'orca',
    host:'original',launchedHost:'original',inputs:[],outputs:[]}
  fs.writeFileSync(file,JSON.stringify({pages:[{id:'board',projectHost:'original',workDir,nodes:[node]}]}))
  let server
  async function close() {
    if (!server) return
    server.closeAllConnections()
    await new Promise(resolve=>server.close(resolve))
  }
  async function restart(options={}){
    await close()
    server=createStandaloneHub({dataDir,authToken:'fixture',...options}).server
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
  }
  t.after(async()=>{await close();fs.rmSync(dataDir,{recursive:true,force:true})})
  await restart()
  const api=async(route,data)=>(await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{
    method:data?'POST':'GET',body:JSON.stringify(data),headers:{authorization:'Bearer fixture'},signal:AbortSignal.timeout(4000)
  })).json()
  const call=(name,input=target)=>api('request',{name:'mindflow.'+name,input})
  const beat=({workerId='original',dir=workDir,auth=true,agents=[],orcaAvailable=false}={})=>api('worker/heartbeat',{
    workerId,agents,projects:[{id:'project',workDir:dir}],capabilities:{
      orcaAvailable,accessMode:'full',accessLimit:true,snapshotProjects:auth?['project']:[],projectSync:true,
      directEngines:{codex:true},directStatus:{codex:'ready'},directModels:{codex:[{id:'fixture',efforts:['high']}]}
    }})
  const live={orcaSessionId:old,state:'done',worktreeId:'repo::'+workDir,agent:'codex',updatedAt:100}
  async function seed(state='done',snapshot) {
    ok(await beat({agents:[{...live,state}],orcaAvailable:true}))
    ok(await api('worker/projectSync',{workerId:'original',projectId:'project',pageId:'board',nodeId:'task',
      orcaSessionId:old,snapshot,chat:{orcaSessionId:old,state,epoch:1,updatedAt:100,snapshotId:snapshot?.id || null,
        entries:[{role:'user',text:'earlier message',ordinal:1}]}}))
  }
  return {api,call,beat,restart,seed,live,file,read:()=>JSON.parse(fs.readFileSync(file)).pages[0].nodes[0]}
}

test('same authorized directory can continue an idle archived chat without Orca or a Git snapshot',async t=>{
  const {api,call,beat,restart,seed,read}=await fixture(t)
  await seed()
  await restart()
  ok(await beat())
  ok(await beat({workerId:'other'}))
  assert.equal(ok(await call('readChat')).entries[0].text,'earlier message')
  const catalog=ok(await call('executionCatalog'))
  assert.equal(catalog.accessLimit,'inherit')
  assert.deepEqual(catalog.workers.map(w=>w.workerId),['original'])
  assert.equal((await call('configureExecution',{...config,workerId:'other'})).ok,false)
  assert.equal(ok(await call('configureExecution',config)).accessLimit,'inherit')
  assert.equal(read().orcaSessionId,old)
  const run=call('runNode',{...target,promptOverride:'next message'})
  const result=await Promise.race([api('worker/poll?workerId=original'),run])
  const job=result.jobs?.[0]
  assert.equal(job?.type,'direct:runNode',result.error)
  assert.equal(workerJob(job),'runNode')
  assert.equal(job.payload.accessLimit,undefined)
  assert.equal(job.payload.accessMode,undefined)
  assert.equal(job.payload.workDir,workDir)
  assert.equal(job.payload.node.orcaSessionId,undefined)
  assert.equal(job.payload.node.prompt,'next message')
  assert.match(job.payload.node.teamRoster,/earlier message/)
  assert.ok(!JSON.stringify(job).includes(old))
  ok(await api('worker/result',{workerId:'original',jobId:job.jobId,ok:true,result:{
    workerId:'original',orcaSessionId:next,execWorkDir:workDir,delivery:'confirmed'}}))
  ok(await run)
  assert.equal(read().orcaSessionId,next)
  assert.equal(read().executionHistory[0].orcaSessionId,old)
  const prior=ok(await call('readChat',{...target,expectedSessionId:next,cursor:{previous:0}}))
  assert.ok(prior.readOnly)
  assert.equal(prior.entries[0].text,'earlier message')
})

test('local handoff fails closed on revoked grants, directory substitution, wrong SID and busy history',async t=>{
  const {call,seed,beat,live,read}=await fixture(t)
  await seed('working')
  ok(await beat())
  assert.equal((await call('configureExecution',config)).ok,false)
  await seed()
  assert.equal((await call('configureExecution',{...config,expectedSessionId:next})).ok,false)
  ok(await beat({agents:[live,live]}))
  assert.equal((await call('configureExecution',config)).ok,false)
  await seed()
  ok(await beat({dir:'/fixture/other'}))
  assert.equal((await call('configureExecution',config)).ok,false)
  await seed()
  ok(await call('configureExecution',config))
  ok(await beat({auth:false}))
  assert.equal((await call('runNode',{...target,promptOverride:'continue'})).ok,false)
  assert.equal(read().orcaSessionId,old)
})

function projectSnapshot() {
  const snapshot={version:1,files:[{path:'test.txt',executable:false,base64:'YQ=='}]}
  snapshot.id=createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')
  return snapshot
}

test('legacy idle snapshot without directory evidence only restores in isolation on the original machine',async t=>{
  const {api,call,beat,restart,seed,file,read}=await fixture(t)
  const snapshot=projectSnapshot()
  await seed('done',snapshot)
  const state=JSON.parse(fs.readFileSync(file))
  delete Object.values(state.projectBindings)[0].localIdle
  fs.writeFileSync(file,JSON.stringify(state))
  await restart()
  ok(await beat())
  ok(await beat())
  ok(await beat({workerId:'other'}))
  assert.equal((await call('configureExecution',{...config,workerId:'other'})).ok,false)
  ok(await call('configureExecution',config))
  assert.equal(read().executionTarget.workDir,undefined)
  const run=call('runNode',{...target,promptOverride:'continue'})
  const {jobs,error}=await Promise.race([api('worker/poll?workerId=original'),run])
  const job=jobs?.[0]
  assert.equal(job?.type,'direct:snapshot',error)
  assert.equal(job.payload.accessLimit,'default')
  assert.equal(job.payload.projectSnapshot.snapshot.id,snapshot.id)
  ok(await api('worker/result',{workerId:'original',jobId:job.jobId,ok:true,result:{
    workerId:'original',orcaSessionId:next,execWorkDir:'/fixture/isolated',delivery:'confirmed'}}))
  ok(await run)
  assert.equal(read().workDir,'/fixture/isolated')
})

test('local handoff rechecks authorization when the worker claims the job',async t=>{
  const {call,beat,seed,read}=await fixture(t)
  await seed()
  ok(await call('configureExecution',config))
  const run=call('runNode',{...target,promptOverride:'continue'})
  for(let i=0;i<50 && !read().executionAttempt;i++) await new Promise(resolve=>setTimeout(resolve,5))
  assert.ok(read().executionAttempt)
  assert.deepEqual((await beat({auth:false})).jobs,[])
  assert.equal((await run).ok,false)
  assert.equal(read().executionAttempt,undefined)
  assert.equal(read().orcaSessionId,old)
})

test('a mismatched directory receipt neither switches SID nor permits automatic resending',async t=>{
  const {api,call,seed,read}=await fixture(t)
  await seed()
  ok(await call('configureExecution',config))
  const run=call('runNode',{...target,promptOverride:'continue'})
  const {jobs}=await Promise.race([api('worker/poll?workerId=original'),run])
  ok(await api('worker/result',{workerId:'original',jobId:jobs[0].jobId,ok:true,result:{
    workerId:'original',orcaSessionId:next,execWorkDir:'/fixture/other',delivery:'confirmed'}}))
  assert.equal((await run).ok,false)
  assert.equal(read().orcaSessionId,old)
  assert.ok(read().executionAttempt)
  assert.equal((await call('configureExecution',config)).ok,false)
})

test('a legacy page without projectHost offers both the proven original root and the remote snapshot',async t=>{
  const {call,beat,restart,seed,file,read,live}=await fixture(t)
  await seed('done',projectSnapshot())
  const state=JSON.parse(fs.readFileSync(file))
  const page=state.pages[0],node=page.nodes[0]
  delete page.projectHost
  delete node.workDir
  delete node.workDirHost
  const binding=Object.values(state.projectBindings)[0]
  delete binding.localIdle
  delete binding.expectedId
  async function reload() {
    fs.writeFileSync(file,JSON.stringify(state))
    await restart()
    ok(await beat({agents:[live],orcaAvailable:true}))
    ok(await beat({workerId:'other'}))
  }
  const choices=async()=>ok(await call('executionCatalog')).workers.map(w=>w.workerId).sort()
  await reload()
  assert.deepEqual(await choices(),['original','other'])
  ok(await call('configureExecution',{...config,workerId:'other'}))
  assert.equal(read().executionTarget.id,binding.id)
  ok(await call('configureExecution',config))
  assert.equal(read().executionTarget.workDir,workDir)
  assert.equal(read().orcaSessionId,old)
  ok(await beat({agents:[{...live,worktreeId:'repo::/other/authorized'}],orcaAvailable:true}))
  assert.deepEqual(await choices(),['other'])
  assert.equal((await call('runNode',{...target,promptOverride:'continue'})).ok,false)
  ok(await beat())
  assert.deepEqual(await choices(),['other'])
  page.projectHost='other'
  await reload()
  assert.deepEqual(await choices(),['other'])
  delete page.projectHost
  page.workDir='/other/authorized'
  await reload()
  assert.deepEqual(await choices(),['other'])
  page.workDir=workDir
  binding.expectedId='f'.repeat(64)
  await reload()
  assert.deepEqual(await choices(),['other'])
  delete binding.expectedId
  await reload()
  ok(await beat({agents:[live,live],orcaAvailable:true}))
  assert.deepEqual(await choices(),['other'])
  ok(await beat({agents:[live],orcaAvailable:true}))
  ok(await beat({workerId:'other',agents:[live],orcaAvailable:true}))
  assert.deepEqual(await choices(),['other'])
  await reload()
  assert.deepEqual(await choices(),['original','other'])
  const archive=path.join(path.dirname(file),'project-history')
  fs.renameSync(archive,archive+'-unavailable')
  assert.deepEqual(await choices(),['other'])
  fs.renameSync(archive+'-unavailable',archive)
  const [key]=Object.keys(state.projectBindings)
  delete state.projectBindings[key]
  await reload()
  assert.deepEqual(await choices(),[])
})

test('native-only Hub restarts with an authorized hostless legacy snapshot and sends once from the same card',async t=>{
  const {api,call,beat,restart,seed,file,read}=await fixture(t)
  await seed('done',projectSnapshot())
  const state=JSON.parse(fs.readFileSync(file))
  const page=state.pages[0]
  delete page.projectHost
  delete page.nodes[0].workDir
  delete page.nodes[0].workDirHost
  delete Object.values(state.projectBindings)[0].localIdle
  fs.writeFileSync(file,JSON.stringify(state))
  await restart({nativeOnly:true,defaultWorker:'original'})
  ok(await beat({workerId:'mini'}))
  ok(await beat())
  const view=ok(await call('getSnapshot',{})).pages[0].nodes[0]
  assert.equal(view.executionWorkerId,'original')
  assert.equal(view.executionPending,true)
  assert.equal(read().executionTarget,undefined)
  assert.equal(ok(await call('readChat')).entries[0].text,'earlier message')
  assert.equal((await call('runNode',{pageId:'board',nodeId:'task',promptOverride:'unsafe'})).ok,false)
  const run=call('runNode',{...target,runtime:'direct',promptOverride:'new message'})
  const result=await Promise.race([api('worker/poll?workerId=original'),run])
  assert.equal(result.jobs?.length,1,result.error)
  const [job]=result.jobs
  assert.equal(job.type,'direct:snapshot')
  assert.equal(job.payload.node.prompt,'new message')
  assert.match(job.payload.projectSnapshot.context,/earlier message/)
  ok(await api('worker/result',{workerId:'original',jobId:job.jobId,ok:true,result:{
    workerId:'original',orcaSessionId:next,execWorkDir:'/fixture/isolated',delivery:'confirmed'}}))
  ok(await run)
  assert.equal(read().orcaSessionId,next)
  assert.equal(read().executionHistory[0].orcaSessionId,old)
  assert.equal((await call('runNode',{...target,promptOverride:'new message'})).ok,false)
  assert.equal((await api('worker/activity?workerId=mini')).unclaimed,0)
})
