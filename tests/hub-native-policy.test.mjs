import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {createHash} from 'node:crypto'
import {bindProof,correlation,scheduleCheck,reconcile} from '../mindflow-hub/direct-delivery-proof.mjs'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'

const book='macbook-pro',mini='mac-mini',old='legacy-session',workDir='/fixture/project'
const sid='11111111-1111-8111-8111-111111111111'
const target={pageId:'p',nodeId:'n',expectedSessionId:old}
const base={id:'n',agent:'codex',model:'default',inputs:[],outputs:[],host:book,orcaSessionId:old}
const ok=r=>{assert.equal(r.ok,true,r.error);return r.output}

async function fixture(t,nodes=[base],nativeOnly=true,extra={}){
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-policy-'))
  const file=path.join(dataDir,'hub-state.json')
  fs.writeFileSync(file,JSON.stringify({...extra,pages:[{id:'p',title:'Fixture',workDir,nodes}]}))
  let server
  async function close(){
    if (!server) return
    server.closeAllConnections()
    await new Promise(resolve=>server.close(resolve))
  }
  async function restart(mode=true,requireNativeWorker=false){
    await close()
    server=createStandaloneHub({dataDir,authToken:'fixture',nativeOnly:mode,defaultWorker:book,requireNativeWorker}).server
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
  }
  t.after(async()=>{await close();fs.rmSync(dataDir,{recursive:true,force:true})})
  await restart(nativeOnly)
  async function api(route,body,headers={}){
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{
      method:body?'POST':'GET',headers:{authorization:'Bearer fixture',...headers},body:JSON.stringify(body),signal:AbortSignal.timeout(3500)})
    return res.json()
  }
  const call=(name,input={})=>api('request',{name:'mindflow.'+name,input})
  const read=()=>JSON.parse(fs.readFileSync(file)).pages[0].nodes
  const beat=(workerId,agents=[],orcaAvailable=false)=>api('worker/heartbeat',{workerId,agents,
    projects:[{id:'demo',workDir}],capabilities:{nativeOnly:!orcaAvailable,orcaAvailable,projectSync:true,snapshotProjects:['demo'],
      accessMode:'default',accessLimit:true,directEngines:{codex:true},directStatus:{codex:'ready'},
      directModels:{codex:[{id:'sample',label:'Sample',efforts:[],isDefault:true}]}}})
  const poll=async workerId=>{
    const {jobs}=await api('worker/poll?workerId='+workerId)
    assert.equal(jobs.length,1)
    return jobs[0]
  }
  const finish=(workerId,job)=>api('worker/result',{workerId,jobId:job.jobId,ok:true,result:{
    workerId,delivery:'confirmed',orcaSessionId:sid,execWorkDir:workDir,state:'working'}})
  return {read,api,beat,call,restart,poll,finish,graph:()=>fs.readFileSync(file,'utf8')}
}

test('native Hub pins the default even when Mini registers first and honours explicit selection',async t=>{
  const {read,call,beat,poll,finish}=await fixture(t,[{...base,host:'auto',orcaSessionId:''}])
  const add=(host,runtime)=>call('mutate',{op:'addNode',payload:{pageId:'p',host,runtime,workDir}})
  ok(await beat(mini))
  const view=ok(await call('getSnapshot'))
  assert.equal(view.catalog.hosts[0].id,book)
  assert.equal(view.catalog.hosts[0].online,false)
  assert.equal(view.pages[0].nodes[0].runtime,'direct')
  assert.match((await add()).error,/离线/)
  assert.match((await call('runNode',{pageId:'p',nodeId:'n',promptOverride:'new'})).error,/离线/)
  ok(await add(mini))
  assert.equal(read().at(-1).host,mini)
  assert.equal(read().at(-1).runtime,'direct')
  ok(await beat(book))
  ok(await add())
  assert.equal(read().at(-1).host,book)
  assert.equal(read().at(-1).runtime,'direct')
  assert.equal((await add(book,'orca')).ok,false)
  const result=call('runNode',{pageId:'p',nodeId:'n',promptOverride:'new'})
  const job=await poll(book)
  assert.equal(job.type,'direct:runNode')
  await finish(book,job)
  ok(await result)
  assert.equal(read()[0].orcaSessionId,sid)
  assert.equal(read()[0].runtime,'direct')
})

test('native Hub never drains, answers, probes or stops a legacy queue via an old Worker',async t=>{
  const messageQueue=[{id:'queued',text:'keep',expectedHost:book,expectedSessionId:old}]
  const {read,call,beat,api}=await fixture(t,[{...base,messageQueue}])
  const agents=[{orcaSessionId:old,state:'done',agent:'codex',updatedAt:10}]
  for (let i=0;i<2;i++) assert.deepEqual((await beat(book,agents,true)).jobs,[])
  const view=ok(await call('getSnapshot'))
  assert.equal(view.catalog.hosts[0].orcaAvailable,false)
  assert.equal(ok(await call('readChat',target)).state,'offline')
  for (const op of ['enqueue','resume','sendNow'])
    assert.equal((await call('queue',{...target,op,itemId:'queued',text:'new'})).ok,false)
  for (const op of ['stopNode','focusNative','runNode'])
    assert.equal((await call(op,{...target,promptOverride:'new'})).ok,false)
  assert.equal((await call('runNode',{...target,promptOverride:'answer',answerQuestion:true,questionId:'q'})).ok,false)
  assert.equal((await api('worker/activity?workerId='+book)).unclaimed,0)
  assert.deepEqual(read()[0].messageQueue,messageQueue)
  assert.equal(read()[0].orcaSessionId,old)
  assert.equal(read()[0].queuePaused,undefined)
})

async function archivedFixture(t,node) {
  const hub=await fixture(t,[node],false)
  const {beat,api,restart}=hub
  ok(await beat(book,[{orcaSessionId:old,state:'done',agent:'codex',updatedAt:10,worktreeId:'demo::'+workDir}],true))
  const snapshot={version:1,files:[{path:'demo.txt',executable:false,base64:'YQ=='}]}
  snapshot.id=createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')
  ok(await api('worker/projectSync',{pageId:'p',nodeId:'n',workerId:book,projectId:'demo',orcaSessionId:old,
    snapshot,chat:{orcaSessionId:old,state:'done',updatedAt:10,epoch:1,snapshotId:snapshot.id,
      entries:[{kind:'message',role:'user',text:'context',ordinal:1}]}}))
  await restart(true,true)
  return hub
}

test('native upgrade reads a hostless page from archive and only an explicit message claims the verified project',async t=>{
  const {call,api,beat,restart,graph,finish,read}=await archivedFixture(t,base)
  const archived=graph()
  for (const caps of [undefined,{}, {orcaAvailable:true},{orcaAvailable:false},
    {nativeOnly:false,orcaAvailable:false},{nativeOnly:'true',orcaAvailable:false},
    {nativeOnly:1,orcaAvailable:false},{nativeOnly:true},{nativeOnly:true,orcaAvailable:true},
    {nativeOnly:true,orcaAvailable:0},{nativeOnly:true,orcaAvailable:'false'}]){
    const refused=await api('worker/heartbeat',{workerId:book,agents:[{orcaSessionId:old,state:'working'}],capabilities:caps})
    assert.equal(refused.ok,false)
    assert.equal(graph()===archived,true)
  }
  assert.equal((await api('worker/activity?workerId='+book)).ok,false)
  ok(await beat(mini))
  assert.equal((await call('runNode',{...target,promptOverride:'new'})).ok,false)
  assert.equal((await api('worker/activity?workerId='+mini)).unclaimed,0)
  ok(await beat(book))
  const chat=ok(await call('readChat',target))
  assert.equal(chat.readOnly,true)
  assert.equal(chat.entries[0].text,'context')
  assert.equal(ok(await call('getSnapshot')).pages[0].nodes[0].executionWorkerId,book)
  assert.ok(ok(await call('executionCatalog',target)).workers.some(w=>w.workerId===book && w.ready))
  assert.equal(read()[0].executionTarget,undefined)
  assert.equal((await call('runNode',{...target,expectedSessionId:'changed',promptOverride:'new'})).ok,false)
  const sent=call('runNode',{...target,runtime:'direct',promptOverride:'new'})
  const activity=()=>api('worker/activity?workerId='+book)
  for(let i=0;i<50 && !(await activity()).unclaimed;i++) await new Promise(resolve=>setTimeout(resolve,10))
  const before=await activity()
  assert.equal(before.unclaimed,1)
  const staged=graph()
  const pollRoute='worker/poll?workerId='+book
  assert.equal((await api(pollRoute)).ok,false)
  assert.equal((await api('worker/heartbeat',{workerId:book,agents:[],
    capabilities:{orcaAvailable:false}})).ok,false)
  assert.equal((await beat(book,[{orcaSessionId:old,state:'working'}],true)).ok,false)
  assert.equal(graph()===staged,true)
  const after=await activity()
  assert.equal(after.unclaimed,1)
  assert.equal(after.heartbeatAt,before.heartbeatAt)
  const {jobs}=await api(pollRoute,undefined,{'x-mindflow-native-worker':'1'})
  assert.equal(jobs.length,1)
  const [job]=jobs
  assert.ok(['direct:snapshot','direct:restricted'].includes(job.type))
  assert.equal(job.payload.node.prompt,'new')
  assert.ok(!job.payload.node.orcaSessionId)
  assert.equal(job.payload.accessLimit,'default')
  await finish(book,job)
  ok(await sent)
  assert.equal(read()[0].executionHistory[0].orcaSessionId,old)
  assert.equal(read()[0].orcaSessionId,sid)
})

test('an existing direct Mini thread stays on Mini while new tasks and plans default to the MacBook',async t=>{
  const node={...base,host:mini,launchedHost:mini,runtime:'direct',orcaSessionId:sid,workDir}
  const {api,call,beat,read,poll,finish}=await fixture(t,[node])
  ok(await beat(mini,[{orcaSessionId:sid,runtime:'direct',agent:'codex',state:'done',cwd:workDir}]))
  ok(await beat(book))
  const start=call('runNode',{...target,expectedSessionId:sid,promptOverride:'resume'})
  const job=await poll(mini)
  assert.equal(job.type,'direct:runNode')
  assert.equal(job.payload.node.orcaSessionId,sid)
  ok(await finish(mini,job))
  ok(await start)
  assert.equal(read()[0].host,mini)
  assert.equal((await api('worker/activity?workerId='+book)).unclaimed,0)
  const save=step=>call('plan',{pageId:'p',op:'save',plan:{title:'Demo',goal:'Check',steps:[
    {id:'first',kind:'task',title:'Build',dir:workDir,...step}]}})
  assert.equal((await save({runtime:'orca'})).ok,false)
  const [first]=ok(await save({})).steps
  assert.deepEqual([first.runtime,first.model,first.host],['direct','codex::default',book])
})

test('a new workspace and spawned child use the default native Worker without Orca',async t=>{
  const {call,beat,read,poll,finish}=await fixture(t,[{...base,orcaSessionId:'',runtime:'direct',workDir}])
  ok(await beat(mini))
  ok(await beat(book))
  const page=ok(await call('mutate',{op:'addPage',payload:{title:'New',workDir}})).pages.at(-1)
  assert.equal(page.projectHost,book)
  assert.equal(page.nodes[0].runtime,'direct')
  const pending=call('spawnSubagent',{pageId:'p',parentNodeId:'n',workDir,prompt:'child task'})
  const job=await poll(book)
  assert.equal(job.type,'direct:runNode')
  assert.equal(job.payload.node.runtime,'direct')
  ok(await finish(book,job))
  ok(await pending)
  assert.equal(read().at(-1).host,book)
  assert.equal(read().at(-1).orcaSessionId,sid)
})

test('a persisted mixed plan cannot advance an old pending dispatch on native restart',async t=>{
  const {workflows}=await import('../mindflow-hub/workflows.mjs')
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'native-plan-'))
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}))
  const plan={id:'plan',rev:1,state:'running',steps:[
    {id:'old',kind:'task',state:'sending',host:book},
    {id:'new',kind:'task',runtime:'direct',state:'pending',host:book,deps:[]}]}
  fs.writeFileSync(path.join(dataDir,'plans.json'),JSON.stringify({plans:[plan],templates:[]}))
  const forbidden=()=>assert.fail('legacy plan must not be changed or dispatched')
  const plans=workflows({dataDir,nativeOnly:true,write:forbidden,dispatch:forbidden,changed:forbidden,worker:forbidden})
  plans.tick()
  assert.deepEqual(await plans.action({op:'get',id:'plan'}),plan)
  await assert.rejects(plans.action({op:'retry',id:'plan',rev:1,stepId:'old'}),/旧计划/)
})

test('strict gate is opt-in with native mode, compatible native heartbeats can still claim jobs',async t=>{
  const {restart,beat,call,finish,api}=await fixture(t,[{...base,orcaSessionId:'',runtime:'direct',workDir}])
  await restart(false,true)
  ok(await beat(book,[],true))
  await restart(true,true)
  ok(await beat(book))
  const sent=call('runNode',{pageId:'p',nodeId:'n',promptOverride:'new'})
  for(let i=0;i<30 && !(await api('worker/activity?workerId='+book)).unclaimed;i++)
    await new Promise(resolve=>setTimeout(resolve,10))
  const {jobs}=await beat(book)
  assert.equal(jobs.length,1)
  assert.equal(jobs[0].type,'direct:runNode')
  ok(await finish(book,jobs[0]))
  ok(await sent)
})

const paused={...base,sessionBlocked:true,queuePaused:true,sessionBlockCause:'queued',sessionBlockKey:'incident',
  sessionBlockedAt:1234,sessionBlockReason:'Orca 已排队',recovery:{reason:'receipt',state:'failed'},
  queueRevision:138,messageQueue:[],delivery:'unconfirmed'}
const review={...target,op:'resume',reviewed:true,expectedQueueRevision:138}

test('native Hub reviews an empty historical queue without sending, changing delivery or granting a project',async t=>{
  const {call,read,beat,api,graph,restart}=await fixture(t,[paused])
  ok(await beat(book))
  const before=graph()
  for (const patch of [{reviewed:false},{reviewed:1},{expectedSessionId:undefined},{expectedSessionId:'other'},
    {expectedQueueRevision:137},{expectedQueueRevision:undefined},{expectedQueueRevision:'138'},
    {text:'extra'},{itemId:'extra'},{expectedHost:book},{images:[]},{dispatchedBy:'other'},{expectedTurnId:'turn'},{op:'enqueue',text:'new'},{op:'sendNow'}]){
    assert.equal((await call('queue',{...review,...patch})).ok,false)
    assert.equal(graph(),before)
  }
  const replies=await Promise.all([call('queue',review),call('queue',review)])
  assert.equal(replies.filter(r=>r.ok).length,1)
  const {snapshot,withdrawn}=ok(replies.find(r=>r.ok))
  assert.equal(withdrawn,null)
  assert.equal(snapshot.pages[0].nodes[0].sessionBlocked,undefined)
  const [n]=read()
  assert.equal(n.orcaSessionId,old)
  assert.equal(n.delivery,'unconfirmed')
  assert.equal(n.sessionReviewed,'incident')
  assert.equal(n.queueRevision,139)
  assert.deepEqual(n.messageQueue,[])
  for (const key of ['sessionBlocked','queuePaused','queueResumeKey','recovery','executionTarget']) assert.equal(n[key],undefined)
  assert.equal((await call('runNode',{...target,promptOverride:'new'})).ok,false)
  assert.equal((await api('worker/activity?workerId='+book)).unclaimed,0)
  await restart()
  assert.deepEqual(read()[0],n)
})

test('historical review rejects pending work, aliases, active recovery and changed bindings atomically',async t=>{
  for (const patch of [{messageQueue:[{id:'hold'}]},{messageQueue:{}},{queueFailure:'keep'},{queueResumeKey:'keep'},
    {hasPendingQueue:true},{pendingQuestion:true},{pendingApproval:true},{state:'working'},{executionTarget:{workerId:mini}},
    {executionAttempt:{}},{executionUnconfirmed:true},{recovery:{reason:'receipt',state:'checking'}},{recovery:{reason:'auth',state:'failed'}},
    {readOnly:true},{sessionBlocked:false},{queuePaused:false},{kind:'resource'},null]){
    const nodes=patch?[{...paused,...patch}]:[paused,{...base,id:'alias'}]
    const {call,graph}=await fixture(t,nodes)
    const before=graph()
    assert.equal((await call('queue',review)).ok,false,JSON.stringify(patch))
    assert.equal(graph(),before)
  }
})

test('review restores authorized archive handoff eligibility without claiming a job or changing the thread',async t=>{
  const {call,beat,api,read}=await archivedFixture(t,paused)
  ok(await beat(book))
  const before=ok(await call('getSnapshot')).pages[0].nodes[0]
  assert.equal(before.executionPending,undefined)
  const view=ok(await call('queue',review)).snapshot.pages[0].nodes[0]
  assert.equal(view.executionPending,true)
  assert.equal(view.executionWorkerId,book)
  assert.equal(view.orcaSessionId,old)
  assert.equal(read()[0].executionTarget,undefined)
  assert.equal(read()[0].delivery,'unconfirmed')
  assert.equal((await api('worker/activity?workerId='+book)).unclaimed,0)
  assert.ok(ok(await call('executionCatalog',target)).workers.some(w=>w.workerId===book && w.ready))
})

test('old cards without a stored queue revision require an explicit numeric zero',async t=>{
  const {call,read}=await fixture(t,[{...paused,queueRevision:undefined}])
  for (const expectedQueueRevision of [undefined,null,false,'0',1,-1])
    assert.equal((await call('queue',{...review,expectedQueueRevision})).ok,false)
  ok(await call('queue',{...review,expectedQueueRevision:0}))
  assert.equal(read()[0].queueRevision,1)
})

test('failed queued receipt at revision 138 can be reviewed only against its original proof',async t=>{
  const node={...paused,launchedHost:book},state={pages:[{id:'p',nodes:[node]}]}
  const proof=bindProof(old,correlation(old,{sessionId:old,epoch:'epoch',operationId:'op'}),book)
  scheduleCheck(state,old,[node],proof)
  assert.equal(node.recovery.state,'checking')
  await reconcile({read:()=>state,save:fn=>fn(state),agents:new Map(),probe:()=>assert.fail('no probe')})
  assert.deepEqual(node.recovery,{state:'failed',reason:'receipt'})
  const [[key,check]]=Object.entries(state.deliveryChecks)
  const other={id:'unrelated'}
  for (const change of [{version:'stale'},{host:mini},{id:'invalid'}]) {
    const {call,graph}=await fixture(t,[node],true,{deliveryChecks:{[key]:{...check,...change}}})
    const before=graph()
    assert.equal((await call('queue',review)).ok,false)
    assert.equal(graph(),before)
  }
  const {call,read,graph}=await fixture(t,[node],true,{deliveryChecks:{[key]:check,other},queueReceipts:{keep:other}})
  const before=graph()
  assert.equal((await call('queue',{...review,expectedQueueRevision:137})).ok,false)
  assert.equal(graph(),before)
  ok(await call('queue',review))
  assert.deepEqual(JSON.parse(graph()).deliveryChecks,{other})
  assert.deepEqual(JSON.parse(graph()).queueReceipts,{keep:other})
  assert.equal(read()[0].queueRevision,139)
  assert.equal(read()[0].delivery,'unconfirmed')
  assert.equal(read()[0].queueResumeKey,undefined)
  assert.equal(read()[0].sessionBlocked,undefined)
})
