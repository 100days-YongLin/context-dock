import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {createHash,randomUUID} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {hubDevices} from '../mindflow-relay/hub-device.mjs'
import {correlation} from '../mindflow-hub/direct-delivery-proof.mjs'
import {readAccessMode} from '../mindflow-hub/direct-access.mjs'

const session=()=>randomUUID().replace(/^(.{14})./,'$18')
const node=s=>s.pages.find(p=>p.id==='board').nodes.find(n=>n.id==='task')
const workerId='owner'
async function fixture(t,capabilities={mobileReceiptProbe:true}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'distributed-phone-'))
  const env={HOME:root,TMPDIR:root,PATH:'',MINDFLOW_DISABLE_QUEUE_DRAIN:'0'}
  const before=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]))
  Object.assign(process.env,env)
  let server,port
  async function close(){
    if (!server?.listening) return
    const closed=once(server,'close')
    server.close()
    server.closeAllConnections()
    await closed
  }
  t.after(async()=>{
    await close()
    for (const key of Object.keys(env)) {
      if (before[key]===undefined) delete process.env[key]
      else process.env[key]=before[key]
    }
    fs.rmSync(root,{recursive:true,force:true})
  })
  const file=path.join(root,'hub-state.json'),mapping=path.join(root,'mapping.json')
  const sid=session(),target={pageId:'board',nodeId:'task',expectedSessionId:sid}
  const task={id:'task',agent:'codex',runtime:'direct',model:'default',host:workerId,launchedHost:workerId,
    workDir:path.join(root,'private'),orcaSessionId:sid,inputs:[],outputs:[],messageQueue:[]}
  fs.writeFileSync(file,JSON.stringify({activePageId:'board',pages:[
    {id:'board',nodes:[task]},{id:'other',nodes:[{...task,orcaSessionId:session()}]}
  ]}))
  const token=randomUUID(),adminToken=randomUUID()
  async function restart(image){
    await close()
    if (image) fs.writeFileSync(file,image)
    server=createStandaloneHub({dataDir:root,authToken:token,adminToken}).server
    // Do not reuse a socket belonging to the previous Hub instance.
    server.prependListener('request',(_,res)=>res.setHeader('Connection','close'))
    server.listen(port || 0,'127.0.0.1')
    await once(server,'listening')
    port=server.address().port
  }
  await restart()
  const url='http://127.0.0.1:'+port
  fs.writeFileSync(mapping,JSON.stringify({url,token,accounts:[{username:'tester',pageId:'board'}]}),{mode:0o600})
  // Reopening the relay adapter drops its in-memory sent set, keeping the same device identity.
  let deviceId
  function connect(){
    const auth={hasAccount:u=>u==='tester',verify:()=>({username:'tester'})}
    const device=hubDevices(mapping,auth).get('tester')
    deviceId ??= device.info.id
    assert.equal(device.info.id,deviceId)
    return async(op,input={})=>{
      const result=await device.request({name:'mindflow.'+op,input},'fake-ticket',AbortSignal.timeout(4000))
      assert.equal(result.ok,true)
      assert.ok(!JSON.stringify(result).includes(token))
      return result.output
    }
  }
  const phone=connect()
  async function api(route,body,admin=false,status=200){
    const res=await fetch(url+'/api/'+route,{method:body?'POST':'GET',redirect:'error',
      headers:{...(admin && {'X-MindFlow-Admin':adminToken}),authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:JSON.stringify(body),signal:AbortSignal.timeout(4000)})
    const result=await res.json()
    assert.equal(res.status,status,result.error)
    assert.equal(result.ok,status===200,result.error)
    return result
  }
  const pc=async(op='getSnapshot',input={})=>(await api('request',{name:'mindflow.'+op,input})).output
  const limit=(mode,admin=true)=>api('request',{name:'mindflow.setAccessLimit',input:{host:workerId,mode}},admin,admin?200:403)
  const activity=()=>api('worker/activity?workerId='+workerId)
  let stamp=Date.now()
  async function beat(state,id=sid,at=stamp=Math.max(stamp+1,Date.now())){
    const row={orcaSessionId:id,agent:'codex',runtime:'direct',state,...(at && {updatedAt:at,lastActivityAt:at})}
    const {jobs}=await api('worker/heartbeat',{workerId,agents:[row],capabilities:{orcaAvailable:false,directEngines:{codex:true},...capabilities}})
    assert.deepEqual(jobs,[])
  }
  const workerRequests=new Map()
  async function enqueue(input){
    const id='mobile:'+deviceId+':'+input.requestId
    const itemId='q_mobile_'+createHash('sha256').update(id).digest('hex').slice(0,40)
    async function checkReceipt(){
      const {jobs}=await api('worker/poll?workerId='+workerId)
      assert.equal(jobs.length,1)
      const [{jobId,type,payload}]=jobs
      assert.equal(type,'direct:verifyDelivery')
      const proof=correlation(sid,null,id)
      assert.deepEqual(payload,{orcaSessionId:sid,proof,mobileProbe:true})
      const result={workerId,orcaSessionId:sid,proofId:proof.id,mobileSeen:false,delivery:'unknown'}
      assert.equal((await api('worker/result',{workerId,jobId,ok:true,result})).matched,true)
    }
    const [view]=await Promise.all([phone('runNode',input),capabilities.mobileReceiptProbe && checkReceipt()])
    assert.equal(view.dispatchQueued,true)
    assert.equal(node(await pc()).messageQueue.at(-1).id,itemId)
    workerRequests.set(itemId,id)
  }
  async function shared(texts){
    const view=await phone('getSnapshot'),items=node(await pc()).messageQueue
    assert.deepEqual(view.pages.map(p=>p.id),['board'])
    assert.deepEqual(items.map(q=>q.text),texts)
    assert.equal(node(view).queueCount,texts.length)
    assert.deepEqual(node(view).queuePreview,texts.slice(0,3))
    return items.map(q=>q.id)
  }
  async function deliver(itemId,prompt,restricted=false,beforeClaim){
    await beat('done')
    assert.equal((await activity()).unclaimed,1)
    await beforeClaim?.()
    const {jobs}=await api('worker/poll?workerId='+workerId)
    assert.equal(jobs.length,1)
    const [{type,payload,jobId}]=jobs
    assert.equal(type,restricted?'direct:restricted':'direct:runNode')
    assert.equal(payload.accessLimit,restricted?'default':undefined)
    assert.ok(!Object.hasOwn(payload.node,'messageQueue'))
    assert.equal(payload.requestId,workerRequests.get(itemId) ?? itemId)
    assert.equal(payload.node.orcaSessionId,sid)
    assert.equal(payload.node.prompt,prompt)
    assert.equal(node(await pc()).messageQueue[0].id,itemId)
    const beforeReceipt=fs.readFileSync(file)
    const result={workerId,orcaSessionId:sid,delivery:'confirmed'}
    assert.equal((await api('worker/result',{workerId,jobId,ok:true,result})).matched,true)
    await beat('working')
    assert.equal((await activity()).pendingMutations,0)
    return beforeReceipt
  }
  const message=promptOverride=>({...target,promptOverride,requestId:randomUUID(),runtime:'direct'})
  await beat('working')
  return {limit,api,phone,enqueue,connect,message,pc,beat,activity,shared,restart,deliver,target,file}
}

test('distributed FIFO interleaves phone and legacy PC sends and survives Hub restart',async t=>{
  const {phone,enqueue,connect,message,pc,beat,activity,shared,restart,deliver,target}=await fixture(t)
  const first=message('one'),last=message('three')
  await enqueue(first)
  await pc('queue',{op:'enqueue',pageId:target.pageId,nodeId:target.nodeId,text:'two'})
  await enqueue(last)
  const texts=['one','two','three']
  const ids=await shared(texts)
  assert.equal(new Set(ids).size,3)
  await assert.rejects(phone('runNode',first),{statusCode:409})
  await restart()
  assert.deepEqual(await shared(texts),ids)
  await beat('idle',target.expectedSessionId,null)
  assert.equal((await activity()).pendingMutations,0)
  await beat('working')
  const replay=await connect()('runNode',first)
  assert.equal(replay.dispatchQueued,true)
  await assert.rejects(connect()('runNode',{...first,promptOverride:'conflicting body'}),
    e=>[403,409,504].includes(e.statusCode))
  assert.deepEqual(await shared(texts),ids)
  for (const [i,id] of ids.entries()){
    await deliver(id,texts[i])
    assert.deepEqual(await shared(texts.slice(i+1)),ids.slice(i+1))
  }
  await restart()
  await beat('working')
  assert.equal((await connect()('runNode',last)).dispatchQueued,false)
  await shared([])
  await beat('done')
  assert.equal((await activity()).pendingMutations,0)
})

test('a Worker without mobileReceiptProbe delivers a fresh queued send with its original mobile ID',async t=>{
  const {enqueue,message,shared,activity,deliver}=await fixture(t,{})
  await enqueue(message('fresh'))
  const [id]=await shared(['fresh'])
  assert.equal((await activity()).unclaimed,0)
  await deliver(id,'fresh')
  await shared([])
  const {pendingMutations,unclaimed}=await activity()
  assert.equal(pendingMutations,0)
  assert.equal(unclaimed,0)
})

test('mobile scope rejects cross-page sends, stale sessions, raw queue and device privilege overrides',async t=>{
  const {phone,message,activity,shared,pc,target}=await fixture(t)
  for (const extra of [{pageId:'other'},{expectedSessionId:session()},{accessMode:'full'},{host:'foreign'},{runtime:'orca'}])
    await assert.rejects(phone('runNode',{...message('blocked'),...extra}),{statusCode:403})
  await assert.rejects(phone('queue',{...target,op:'enqueue',text:'blocked'}),{statusCode:403})
  await assert.rejects(pc('queue',{...target,expectedSessionId:session(),op:'enqueue',text:'stale'}),/会话已切换/)
  assert.equal(readAccessMode(),'default')
  await shared([])
  assert.equal((await activity()).pendingMutations,0)
})

test('only the independent Hub admin can cap execution, including jobs already awaiting claim',async t=>{
  const caps={accessMode:'full',accessLimit:true,mobileReceiptProbe:true}
  const {limit,phone,enqueue,message,pc,beat,restart,shared,deliver}=await fixture(t,caps)
  async function scope(mode){
    const host=(await pc()).catalog.hosts.find(h=>h.id===workerId)
    assert.equal(host.accessMode,mode)
    assert.equal(node(await phone('getSnapshot')).accessMode,mode)
  }
  await scope('full')
  await enqueue(message('first'))
  await enqueue(message('second'))
  const [a,b]=await shared(['first','second'])
  await deliver(a,'first',true,()=>limit('default'))
  await scope('default')
  await restart()
  await scope(undefined)
  await beat('working')
  await limit('full',false)
  await assert.rejects(phone('setAccessLimit',{host:workerId,mode:'full'}),{statusCode:403})
  await scope('default')
  await deliver(b,'second',true)
  await shared([])
  caps.accessMode='default'
  await beat('working')
  await limit('full')
  await scope('default')
  assert.equal(readAccessMode(),'default')
})

// A regression must not leave a pending Hub job (and its timeout) behind.
// Consume the unexpected job with a fake receipt, then fail on its presence.
async function unexpectedJob(f){
  if (!(await f.activity()).unclaimed) return false
  const {jobs}=await f.api('worker/poll?workerId='+workerId)
  for (const {jobId,payload} of jobs) {
    await f.api('worker/result',{workerId,jobId,ok:true,
      result:{workerId,orcaSessionId:payload.node.orcaSessionId,delivery:'confirmed'}})
  }
  return jobs.length>0
}

test('a persisted phone queue cannot follow a card rebound to a different session',async t=>{
  const f=await fixture(t)
  const original=f.message('original')
  await f.enqueue(original)
  await f.shared(['original'])
  // Model a restored graph with a changed binding, not a stale client write.
  const graph=JSON.parse(fs.readFileSync(f.file))
  const replacement=session()
  node(graph).orcaSessionId=replacement
  await f.restart(JSON.stringify(graph))
  await f.beat('done',replacement)
  const sent=await unexpectedJob(f)
  await assert.rejects(f.phone('runNode',f.message('stale')),{statusCode:403})
  assert.equal(sent,false,'old queue head reached the replacement session')
  const task=node(await f.pc())
  assert.equal(task.orcaSessionId,replacement)
  assert.equal(task.messageQueue.length,1)
  assert.equal(task.messageQueue[0].text,'original')
  assert.equal((await f.activity()).pendingMutations,0)
})

test('a confirmed queued request cannot become a fresh direct send after relay and Hub restart',async t=>{
  const f=await fixture(t)
  const original=f.message('once')
  await f.enqueue(original)
  const [id]=await f.shared(['once'])
  await f.deliver(id,'once')
  await f.shared([])
  await f.restart()
  await f.beat('done')
  assert.equal(node(await f.pc()).liveState,'done')
  let settled=false
  const retry=f.connect()('runNode',original).finally(()=>{settled=true})
  async function watch(){
    while (!settled) {
      await delay(5)
      if (await unexpectedJob(f)) return true
    }
    return false
  }
  const [replay,sent]=await Promise.all([retry,watch()])
  assert.equal(sent,false,'replayed mobile request reached the Worker again')
  assert.equal(replay.dispatchQueued,false)
  assert.equal((await f.activity()).pendingMutations,0)
  await f.shared([])
})

test('restoring the exact pre-receipt graph holds the uncertain head and all following messages',async t=>{
  const f=await fixture(t)
  await f.enqueue(f.message('one'))
  await f.enqueue(f.message('two'))
  const ids=await f.shared(['one','two'])
  // Finish the fake job to release timers, then restore only the pre-ack disk image.
  const image=await f.deliver(ids[0],'one')
  await f.restart(image)
  await f.beat('done')
  assert.equal(await unexpectedJob(f),false)
  assert.deepEqual(await f.shared(['one','two']),ids)
  const task=node(await f.phone('getSnapshot'))
  assert.equal(task.queueFailed,true)
  assert.equal(task.canQueue,false)
  await assert.rejects(f.phone('runNode',f.message('blocked')),{statusCode:409})
  assert.equal((await f.activity()).pendingMutations,0)
})

test('PC withdrawal checks the phone queue revision and survives delayed enqueue after restart',async t=>{
  const f=await fixture(t)
  const original=f.message('withdraw')
  await f.enqueue(original)
  const [itemId]=await f.shared(['withdraw'])
  const input={...f.target,op:'withdraw',itemId,expectedQueueRevision:node(await f.pc()).queueRevision}
  await f.enqueue(f.message('keep'))
  await assert.rejects(f.pc('queue',input),/队列已变化/)
  const [,remaining]=await f.shared(['withdraw','keep'])
  const {withdrawn}=await f.pc('queue',{...input,expectedQueueRevision:node(await f.pc()).queueRevision})
  assert.equal(withdrawn.id,itemId)
  await f.restart()
  await f.beat('working')
  await assert.rejects(f.connect()('runNode',original),{statusCode:409})
  assert.deepEqual(await f.shared(['keep']),[remaining])
  await f.deliver(remaining,'keep')
  await f.shared([])
})

test('a confirmed immediate phone send cannot enter the busy FIFO on replay after restart',async t=>{
  const f=await fixture(t)
  await f.beat('done')
  const original=f.message('immediate')
  const [view]=await Promise.all([f.phone('runNode',original),(async()=>{
    const {jobs}=await f.api('worker/poll?workerId='+workerId)
    assert.equal(jobs.length,1)
    const [{jobId,payload,type}]=jobs
    assert.equal(type,'direct:runNode')
    assert.equal(payload.node.orcaSessionId,f.target.expectedSessionId)
    assert.equal(payload.node.prompt,original.promptOverride)
    const result={workerId,orcaSessionId:f.target.expectedSessionId,delivery:'confirmed'}
    assert.equal((await f.api('worker/result',{workerId,jobId,ok:true,result})).matched,true)
  })()])
  assert.equal(view.dispatchQueued,false)
  await f.restart()
  await f.beat('working')
  assert.equal((await f.connect()('runNode',original)).dispatchQueued,false)
  await f.shared([])
  await f.beat('done')
  assert.equal(await unexpectedJob(f),false)
  assert.equal((await f.activity()).pendingMutations,0)
})
