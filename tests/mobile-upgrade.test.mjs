import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {once} from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {directSend} from '../mindflow-hub/direct-runtime.mjs'
import {verifyDelivery} from '../mindflow-hub/delivery.mjs'
import {correlation} from '../mindflow-hub/direct-delivery-proof.mjs'
import {mobileAction} from '../context-dock-plugin/src/mobile-actions.mjs'

const sid='11111111-1111-8111-8111-111111111111'
const replacement='22222222-2222-8222-8222-222222222222'
const workerId='fixture-worker'
const deviceId='33333333-3333-4333-8333-333333333333'
const requestId='44444444-4444-4444-8444-444444444444'
const original='mobile:'+deviceId+':'+requestId
const prompt='fixture turn'
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const task=graph=>graph.pages[0].nodes[0]

// Minimal 041bf85 hub-state.json. No Hub progress or direct mobile receipt.
// Busy phones could not enqueue then. PC and later transitional mobile items
// both lack expectedSessionId/expectedHost, but use different ID formats.
function legacyGraph(workDir,itemId){
  const messageQueue=itemId?[{id:itemId,text:prompt,createdAt:1700000000000,imageMeta:[],fileMeta:[]}]:[]
  const node={id:'task',host:workerId,launchedHost:workerId,orcaSessionId:sid,runtime:'direct',
    agent:'codex',model:'default',workDir,inputs:[],outputs:[],prompt:itemId?'previous':prompt,
    messageQueue,...(itemId && {queueRevision:1})}
  return {version:2,activePageId:'board',selectedNodeId:'task',
    pages:[{id:'board',selectedNodeId:'task',nodes:[node]}]}
}

async function fixture(t,itemId,mobileReceiptProbe=false){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mf-upgrade-'))
  const dataDir=path.join(root,'hub'),workDir=path.join(root,'work')
  const file=path.join(dataDir,'hub-state.json')
  const vars={HOME:root,TMPDIR:root,PATH:'',MINDFLOW_DISABLE_QUEUE_DRAIN:'0'}
  const saved=Object.entries(vars).map(([key])=>[key,process.env[key]])
  let server,url
  async function close(){
    if (!server?.listening) return
    const closed=once(server,'close')
    server.close()
    server.closeAllConnections()
    await closed
  }
  t.after(async()=>{
    await close()
    for (const [key,value] of saved) {
      if (value===undefined) delete process.env[key]
      else process.env[key]=value
    }
    fs.rmSync(root,{recursive:true,force:true})
  })
  Object.assign(process.env,vars)
  fs.mkdirSync(dataDir)
  fs.mkdirSync(workDir)
  const graph=legacyGraph(workDir,itemId)
  fs.writeFileSync(file,JSON.stringify(graph))
  const receiptFile=path.join(root,'.mindflow-direct-v1',sid+'.json')
  if (!itemId){
    // The 041bf85 direct Worker kept the confirmed key locally, outside Hub.
    const dir=path.join(root,'.mindflow-direct-v1')
    fs.mkdirSync(dir,{mode:0o700})
    const requests={[hash(['direct',original])]:hash(['task','codex','','',workDir,prompt,[]])}
    fs.writeFileSync(receiptFile,JSON.stringify({version:1,sid,agent:'codex',cwd:workDir,
      epoch:randomUUID(),requests,state:'done',entries:[{ordinal:1,role:'user',kind:'message',text:prompt}]}),{mode:0o600})
    // Confirm the old turn before a later heartbeat marks the same session busy.
    const proof=correlation(sid,null,original)
    assert.equal((await verifyDelivery({orcaSessionId:sid,proof})).delivery,'confirmed')
  }
  const authToken=randomUUID()
  async function start(rebind=false){
    await close()
    if (rebind){
      // Restore the upgraded image, changing only the node binding.
      const image=JSON.parse(fs.readFileSync(file,'utf8'))
      task(image).orcaSessionId=replacement
      fs.writeFileSync(file,JSON.stringify(image))
    }
    server=createStandaloneHub({dataDir,authToken,adminToken:''}).server
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    url='http://127.0.0.1:'+server.address().port+'/api/'
  }
  async function api(route,body){
    const res=await fetch(url+route,{method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(4000),
      headers:{authorization:'Bearer '+authToken,'content-type':'application/json',connection:'close'},
      body:JSON.stringify(body)})
    const result=await res.json()
    assert.equal(result.ok,true,result.error)
    return result
  }
  const call=async(name,input)=>(await api('request',{name,input})).output
  const snapshot=async()=>task(await call('mindflow.getSnapshot',{}))
  let time=Date.now()
  async function beat(state,orcaSessionId=sid){
    time=Math.max(time+1,Date.now())
    const {jobs}=await api('worker/heartbeat',{workerId,capabilities:{orcaAvailable:false,directEngines:{codex:true},...(mobileReceiptProbe && {mobileReceiptProbe})},
      agents:[{state,orcaSessionId,runtime:'direct',agent:'codex',updatedAt:time,lastActivityAt:time}]})
    assert.deepEqual(jobs,[])
  }
  async function assertIdle(reason){
    const activity=await api('worker/activity?workerId='+workerId)
    // Settle any unexpected dispatch before failing so Hub timers cannot leak.
    if (activity.unclaimed){
      const {jobs}=await api('worker/poll?workerId='+workerId)
      for (const job of jobs) await api('worker/result',{workerId,jobId:job.jobId,ok:true,
        result:{workerId,orcaSessionId:job.payload.node.orcaSessionId,delivery:'confirmed'}})
    }
    assert.equal(activity.unclaimed,0,reason)
    assert.equal(activity.pendingMutations,0)
  }
  await start()
  await beat('working')
  assert.equal((await snapshot()).orcaSessionId,sid)
  async function claim(type){
    const {jobs}=await api('worker/poll?workerId='+workerId)
    assert.equal(jobs.length,1)
    assert.equal(jobs[0].type,type)
    return jobs[0]
  }
  async function confirm(job,result){
    const response=await api('worker/result',{workerId,jobId:job.jobId,ok:true,result})
    assert.equal(response.matched,true)
  }
  return {start,beat,call,snapshot,assertIdle,receiptFile,claim,confirm,workDir}
}

const mobileId='q_mobile_'+createHash('sha256').update(original).digest('hex').slice(0,40)
for (const [source,id] of [['041bf85 PC','q_loyw3v28_abcdefgh'],['transitional mobile',mobileId]]){
  test(source+' queue must not follow a rebound card after Hub upgrade and restart',async t=>{
    const f=await fixture(t,id)
    assert.equal((await f.snapshot()).messageQueue[0].id,id)
    await f.start(true)
    await f.beat('done',replacement)
    await f.assertIdle('legacy message was dispatched to the replacement session')
    const current=await f.snapshot()
    assert.equal(current.orcaSessionId,replacement)
    assert.deepEqual(current.messageQueue.map(q=>q.id),[id])
  })
}

function send(f,id=requestId){
  const input={pageId:'board',nodeId:'task',expectedSessionId:sid,runtime:'direct',promptOverride:prompt,requestId:id}
  // A reconnect loses the volatile sent set but retains the wire identity.
  return mobileAction({name:'mindflow.runNode',input},'board',f.call,{id:deviceId,sent:new Set()})
}

async function probe(f,id,seen){
  const job=await f.claim('direct:verifyDelivery')
  const proof=correlation(sid,null,'mobile:'+deviceId+':'+id)
  assert.deepEqual(job.payload,{orcaSessionId:sid,proof,mobileProbe:true})
  const result=await verifyDelivery(job.payload)
  assert.deepEqual(result,{orcaSessionId:sid,proofId:proof.id,delivery:'unknown',mobileSeen:seen})
  await f.confirm(job,{workerId,...result})
}

test('a new Worker checks the 041bf85 direct receipt read-only before accepting a busy send',async t=>{
  const f=await fixture(t,undefined,true)
  const session=JSON.parse(fs.readFileSync(f.receiptFile))
  session.state='working'
  fs.writeFileSync(f.receiptFile,JSON.stringify(session))
  const before=fs.readFileSync(f.receiptFile)
  await Promise.all([assert.rejects(send(f),{statusCode:409}),probe(f,requestId,true)])
  assert.deepEqual((await f.snapshot()).messageQueue,[])
  await f.assertIdle('a confirmed turn reached execution')
  // Same text with a new ID must succeed. Refusing every write is not deduplication.
  const fresh=randomUUID()
  const [reply]=await Promise.all([send(f,fresh),probe(f,fresh,false)])
  assert.equal(reply.dispatchQueued,true)
  const queued=(await f.snapshot()).messageQueue
  assert.equal(queued.length,1)
  assert.equal(queued[0].id,'q_mobile_'+createHash('sha256').update('mobile:'+deviceId+':'+fresh).digest('hex').slice(0,40))
  assert.deepEqual(fs.readFileSync(f.receiptFile),before)
})

test('a negative probe for another proof cannot authorize a mobile enqueue',async t=>{
  const f=await fixture(t,undefined,true)
  const other=correlation(sid,null,original+'-other')
  async function wrongProof(){
    const job=await f.claim('direct:verifyDelivery')
    assert.deepEqual(job.payload.proof,correlation(sid,null,original))
    const result=await verifyDelivery({...job.payload,proof:other})
    assert.equal(result.mobileSeen,false)
    await f.confirm(job,{workerId,...result})
  }
  await Promise.all([assert.rejects(send(f),{statusCode:409}),wrongProof()])
  assert.deepEqual((await f.snapshot()).messageQueue,[])
  await f.beat('done')
  await f.assertIdle('a mismatched proof released the replay')
})

test('041bf85 confirmed send cannot execute twice on a Worker without receipt probes',async t=>{
  const f=await fixture(t)
  const before=fs.readFileSync(f.receiptFile)
  // The old Worker owns the only receipt. A temporary queue item must
  // retain the original execution key across the Hub restart.
  assert.equal((await send(f)).dispatchQueued,true)
  assert.deepEqual((await f.snapshot()).messageQueue.map(q=>q.id),[mobileId])
  await f.assertIdle('the busy Worker received an immediate duplicate')
  await f.start()
  await f.beat('done')
  const job=await f.claim('direct:runNode')
  const {node,requestId:wireId,workDir}=job.payload
  assert.equal(node.orcaSessionId,sid)
  assert.equal(node.prompt,prompt)
  assert.equal(wireId,original)
  assert.equal(workDir,f.workDir)
  const result=await directSend({node,prompt:node.prompt,sid,cwd:workDir,requestId:wireId})
  assert.equal(result.orcaSessionId,sid)
  assert.equal(result.state,'done')
  await f.confirm(job,{workerId,orcaSessionId:sid,delivery:'confirmed'})
  await f.beat('working')
  assert.equal((await send(f)).dispatchQueued,false)
  await f.beat('done')
  await f.assertIdle('already confirmed turn was dispatched again after restart')
  assert.deepEqual((await f.snapshot()).messageQueue,[])
  assert.deepEqual(fs.readFileSync(f.receiptFile),before)
})
