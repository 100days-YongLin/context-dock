import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'

const direct='12345678-1111-8111-8111-111111111111'
const agent=(state='done',extra={})=>({orcaSessionId:'session',state,...extra})
async function fixture(t,props={},disable=false) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mf-drain-'))
  const file=path.join(dir,'hub-state.json')
  const node={id:'n',host:'owner',launchedHost:'owner',agent:'codex',model:'default',
    orcaSessionId:'session',inputs:[],messageQueue:[{id:'q_test123',text:'fixture',expectedSessionId:props.orcaSessionId ?? 'session'}],...props}
  fs.writeFileSync(file,JSON.stringify({activePageId:'p',pages:[{id:'p',nodes:[node]}]}))
  const before=process.env.MINDFLOW_DISABLE_QUEUE_DRAIN
  process.env.MINDFLOW_DISABLE_QUEUE_DRAIN=disable?'1':'0'
  const {server}=createStandaloneHub({dataDir:dir,authToken:'mock'})
  if (before===undefined) delete process.env.MINDFLOW_DISABLE_QUEUE_DRAIN
  else process.env.MINDFLOW_DISABLE_QUEUE_DRAIN=before
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close();fs.rmSync(dir,{recursive:true,force:true})})
  async function api(route,body) {
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{
      method:body?'POST':'GET',headers:{authorization:'Bearer mock'},body:JSON.stringify(body),
      signal:AbortSignal.timeout(2500)})
    const result=await res.json()
    assert.ok(result.ok,result.error)
    return result
  }
  const beat=(agents,workerId='owner')=>api('worker/heartbeat',{workerId,agents,
    capabilities:{directEngines:{codex:true}}})
  const read=()=>JSON.parse(fs.readFileSync(file)).pages[0].nodes[0]
  const pending=()=>api('worker/activity?workerId=owner')
  async function held() {
    const info=await pending()
    assert.equal(info.pendingMutations,0)
    assert.equal(info.dispatching,0)
    assert.deepEqual(read().messageQueue,node.messageQueue)
    assert.ok(!read().queuePaused)
  }
  async function finish(job,sid=node.orcaSessionId || 'new') {
    assert.ok(job)
    await api('worker/result',{jobId:job.jobId,workerId:'owner',ok:true,
      result:{orcaSessionId:sid,workerId:'owner',delivery:'confirmed'}})
    for (let i=0;i<20 && read().messageQueue.length;i++) await delay(5)
    assert.equal(read().messageQueue.length,0)
  }
  return {api,beat,read,pending,held,finish}
}

test('a bound queue needs a unique, fresh, explicit idle session on its original host',async t=>{
  const {beat,held,pending,finish}=await fixture(t)
  for (const agents of [[],undefined,[agent('unknown')],[agent('offline')],[agent('running')],
    [agent('working')],[agent('waiting')],[agent('blocked')],[agent('done'),agent('idle')],
    [agent('done',{hasPendingQueue:true})],[agent('done',{hasPendingApproval:true})],
    [agent('done',{agent:'antigravity'})],[agent('done',{archived:true})],
    [agent('idle',{hasPendingQuestion:true})],[agent('idle',{journal:{hasPendingQueue:true}})],
    [agent('done',{orcaSessionId:'other'})]]) {
    assert.deepEqual((await beat(agents)).jobs,[])
    await held()
  }
  await beat([agent()],'other')
  await held()
  await beat([agent()])
  await held()
  await beat([],'other')
  assert.equal((await pending()).unclaimed,1)
  await finish((await beat([agent('idle')])).jobs[0])
})

test('late idle heartbeat older than the last working report cannot release the queue',async t=>{
  const {beat,held,finish,api}=await fixture(t)
  await beat([agent('working',{updatedAt:200})])
  for (const updatedAt of [100,150]) {
    await beat([agent('idle',{updatedAt})])
    await held()
  }
  await beat([agent('done',{updatedAt:300})])
  await finish((await api('worker/poll?workerId=owner')).jobs[0])
})

for (const change of ['missing','omitted','busy','duplicate','wrong-host','expired']) {
  test('recheck at claim defers queued job on '+change+' without marking failed or consuming the head',async t=>{
    let now=Date.now()
    t.mock.method(Date,'now',()=>now)
    const {beat,api,pending,held,finish}=await fixture(t)
    await beat([agent()])
    assert.equal((await pending()).unclaimed,1)
    if (change==='expired') now+=16000
    if (change==='wrong-host') await beat([agent()],'foreign')
    const update={missing:[],omitted:undefined,busy:[agent('working')],duplicate:[agent(),agent()]}
    const reply=Object.hasOwn(update,change)?await beat(update[change]):await api('worker/poll?workerId=owner')
    assert.deepEqual(reply.jobs,[])
    await held()
    if (change==='wrong-host') await beat([],'foreign')
    else await beat([agent()])
    await finish((await api('worker/poll?workerId=owner')).jobs[0])
  })
}

test('unknown or conflicting graph ownership never resolves to a default worker',async t=>{
  for (const props of [{host:'auto',launchedHost:''},{sessionHost:'another'},{host:'another'}]) {
    const {beat,held}=await fixture(t,props)
    await beat([agent()])
    await held()
  }
})

test('direct binding requires a matching session too; unbound first send does not',async t=>{
  for (const sid of [direct,'']) {
    const {beat,held,api,finish}=await fixture(t,{runtime:'direct',orcaSessionId:sid,workDir:'/fixture'})
    await beat([])
    if (sid) {
      await held()
      await beat([{orcaSessionId:sid,state:'done',runtime:'direct'}])
    }
    const [job]=(await api('worker/poll?workerId=owner')).jobs
    assert.equal(job.type,'direct:runNode')
    await finish(job,direct)
  }
})

test('startup maintenance disables heartbeat, enqueue and timer drains without changing persisted pause',async t=>{
  const {api,beat,read,pending,held}=await fixture(t,{},true)
  await beat([agent()])
  await held()
  await api('request',{name:'mindflow.queue',input:{op:'enqueue',pageId:'p',nodeId:'n',text:'next'}})
  await delay(2100)
  assert.deepEqual((await beat([agent()])).jobs,[])
  assert.equal((await pending()).pendingMutations,0)
  assert.equal(read().messageQueue.length,2)
  assert.ok(!read().queuePaused)
  assert.ok(read().messageQueue.every(q=>!q.sendError))
})

test('an unpinned pre-upgrade item is recoverable but never eligible for sendNow or automatic dispatch',async t=>{
  const legacy={id:'q_legacy123',text:'recover this',createdAt:123,imageMeta:[],fileMeta:[]}
  const {api,beat,read,pending}=await fixture(t,{messageQueue:[legacy]})
  await beat([agent()])
  const input={pageId:'p',nodeId:'n',itemId:legacy.id,expectedSessionId:'session'}
  const act=op=>api('request',{name:'mindflow.queue',input:{...input,op}})
  assert.match(read().messageQueue[0].sendError,/无法核实/)
  await assert.rejects(act('sendNow'),/无法核实/)
  assert.equal((await pending()).pendingMutations,0)
  assert.equal((await act('withdraw')).output.withdrawn.text,legacy.text)
  assert.equal(read().messageQueue.length,0)
})

test('only an explicitly unbound follower inherits the confirmed first launch',async t=>{
  const {api,beat,read}=await fixture(t,{runtime:'direct',orcaSessionId:'',workDir:'/fixture',messageQueue:[]})
  for (const text of ['first','second']) await api('request',{name:'mindflow.queue',
    input:{pageId:'p',nodeId:'n',op:'enqueue',text}})
  assert.deepEqual(read().messageQueue.map(item=>item.expectedSessionId),['',''])
  await beat([])
  const [job]=(await api('worker/poll?workerId=owner')).jobs
  await api('worker/result',{jobId:job.jobId,workerId:'owner',ok:true,
    result:{orcaSessionId:direct,workerId:'owner',delivery:'confirmed'}})
  for (let i=0;i<20 && read().messageQueue.length>1;i++) await delay(5)
  const [follower]=read().messageQueue
  assert.equal(follower.text,'second')
  assert.equal(follower.expectedSessionId,direct)
  assert.equal(follower.expectedHost,'owner')
})

const stopped={orcaSessionId:direct,state:'interrupted',runtime:'direct',agent:'codex',updatedAt:200}
const binding={pageId:'p',nodeId:'n',expectedSessionId:direct}
const stoppedItems=['first','second'].map((text,i)=>({id:'q_stopped_'+i,text,createdAt:i+1,
  expectedSessionId:direct,expectedHost:'owner',imageMeta:[],fileMeta:[]}))
const directQueue={runtime:'direct',orcaSessionId:direct,workDir:'/fixture',messageQueue:stoppedItems,queueRevision:3}

test('stop and merge keep the FIFO paused until resume authorizes one interrupted head',async t=>{
  const {api,beat,read,pending,finish}=await fixture(t,directQueue)
  await beat([{...stopped,state:'working',updatedAt:100}])
  const stop=api('request',{name:'mindflow.stopNode',input:binding})
  const [interrupt]=(await api('worker/poll?workerId=owner')).jobs
  assert.match(interrupt.type,/stopNode/)
  await api('worker/result',{jobId:interrupt.jobId,workerId:'owner',ok:true,result:{workerId:'owner',mode:'requested'}})
  await stop
  assert.equal(read().queuePaused,true)
  const queue=op=>api('request',{name:'mindflow.queue',input:{...binding,op,expectedQueueRevision:read().queueRevision}})
  await queue('merge')
  assert.equal(read().queuePaused,true)
  assert.equal(read().messageQueue[0].text,'first\n\nsecond')
  await beat([stopped])
  assert.equal((await pending()).unclaimed,0)
  await queue('resume')
  const [job]=(await api('worker/poll?workerId=owner')).jobs
  assert.equal(job.type,'direct:runNode')
  assert.equal(job.payload.node.orcaSessionId,direct)
  assert.equal(job.payload.node.prompt,'first\n\nsecond')
  assert.ok(!job.payload.steer)
  await finish(job)
  await beat([stopped])
  assert.equal((await pending()).unclaimed,0)
})

test('resuming a running queue cannot authorize dispatch on a subsequent interruption',async t=>{
  const {api,beat,read,pending}=await fixture(t,{...directQueue,queuePaused:true})
  await beat([{...stopped,state:'working',updatedAt:100}])
  await api('request',{name:'mindflow.queue',input:{...binding,op:'resume',expectedQueueRevision:3}})
  assert.ok(!read().queuePaused)
  assert.equal((await pending()).unclaimed,0)
  await beat([stopped])
  assert.equal((await pending()).unclaimed,0)
  assert.equal(read().queuePaused,true)
})

test('interrupted alone, stale resume, an active lease and pending approvals cannot release a queue',async t=>{
  const {api,beat,read,pending}=await fixture(t,directQueue)
  await beat([stopped])
  assert.equal((await pending()).unclaimed,0)
  assert.equal(read().queuePaused,true)
  const queue=(op,rev)=>api('request',{name:'mindflow.queue',input:{...binding,op,
    ...(op==='sendNow' && {itemId:stoppedItems[0].id}),expectedQueueRevision:rev}})
  await assert.rejects(queue('resume',3),/队列已变化/)
  for (const patch of [{busy:true},{hasPendingQuestion:true},{pendingApproval:true},
    {steerTurnId:'stale'},{hasPendingQueue:true},{dispatching:true},{blocked:true}]) {
    await beat([{...stopped,...patch}])
    for(const op of ['resume','sendNow']) await assert.rejects(queue(op,read().queueRevision),/无法确认/)
    assert.equal(read().queuePaused,true)
    assert.deepEqual(read().messageQueue,stoppedItems)
    assert.equal((await pending()).unclaimed,0)
  }
})

test('explicit sendNow after a stop sends just the selected item, leaving the rest paused',async t=>{
  const {api,beat,read,pending}=await fixture(t,{...directQueue,queuePaused:true})
  await beat([stopped])
  const send=api('request',{name:'mindflow.queue',input:{...binding,op:'sendNow',itemId:stoppedItems[1].id,expectedQueueRevision:3}})
  const [job]=(await api('worker/poll?workerId=owner')).jobs
  assert.equal(job.type,'direct:runNode')
  assert.equal(job.payload.node.prompt,'second')
  await api('worker/result',{jobId:job.jobId,workerId:'owner',ok:true,result:{workerId:'owner',orcaSessionId:direct,delivery:'confirmed'}})
  await send
  assert.deepEqual(read().messageQueue,[stoppedItems[0]])
  assert.equal(read().queuePaused,true)
  await beat([stopped])
  assert.equal((await pending()).unclaimed,0)
})


test('an occupied stopped session stays blocked even on explicit queue operations',async t=>{
  const {api,beat,read,pending}=await fixture(t,{...directQueue,queuePaused:true})
  await beat([{...stopped,sessionOccupied:true}])
  for(const op of ['resume','sendNow']) {
    await assert.rejects(api('request',{name:'mindflow.queue',input:{...binding,op,
      ...(op==='sendNow' && {itemId:stoppedItems[0].id}),expectedQueueRevision:read().queueRevision}}),/占用|核对/)
    assert.equal(read().queuePaused,true)
    assert.equal(read().sessionBlocked,true)
    assert.equal((await pending()).unclaimed,0)
  }
})

test('a later interruption before claim invalidates the previous resume',async t=>{
  const {api,beat,read,pending}=await fixture(t,{...directQueue,queuePaused:true})
  await beat([stopped])
  await api('request',{name:'mindflow.queue',input:{...binding,op:'resume',expectedQueueRevision:3}})
  assert.equal((await pending()).unclaimed,1)
  const later={...stopped,updatedAt:400}
  assert.deepEqual((await beat([later])).jobs,[])
  await beat([later])
  assert.equal((await pending()).unclaimed,0)
  assert.equal(read().queuePaused,true)
  assert.deepEqual(read().messageQueue,stoppedItems)
})

test('a new ordinary direct thread requires delivery confirmation before consuming its first queued prompt',async t=>{
  const {beat,api,read,pending}=await fixture(t,{runtime:'direct',orcaSessionId:'',workDir:'/fixture'})
  await beat([])
  const [job]=(await api('worker/poll?workerId=owner')).jobs
  assert.equal(job.type,'direct:runNode')
  await api('worker/result',{jobId:job.jobId,workerId:'owner',ok:true,
    result:{workerId:'owner',orcaSessionId:direct}})
  for(let i=0;i<50 && !read().messageQueue?.[0]?.deliveryState;i++) await delay(10)
  assert.equal(read().orcaSessionId,'')
  assert.equal(read().messageQueue[0].deliveryState,'unknown')
  assert.equal(read().messageQueue[0].text,'fixture')
  await beat([])
  assert.equal((await pending()).unclaimed,0)
})
