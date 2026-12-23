import {png,gif} from './photo-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {workerJob} from '../mindflow-hub/direct-worker.mjs'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {queueControls} from '../context-dock-plugin/src/mobile-queue.mjs'

const sid='12345678-1111-8111-8111-111111111111'
const target={pageId:'p',nodeId:'n',expectedSessionId:sid}
const turn='11111111-1111-4111-8111-111111111111'
const run={...target,promptOverride:'adjust now',runtime:'direct',requestId:'mobile:test:one',steer:true,expectedTurnId:turn}
const now={...target,op:'sendNow',itemId:'q_second',expectedTurnId:turn,expectedQueueRevision:3}
const agent={orcaSessionId:sid,runtime:'direct',agent:'codex',state:'working',steerTurnId:turn,updatedAt:200}
async function fixture(t,patch={},extraPages=[],pageId='p',siblings=[]) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'mf-steer-'))
  const file=path.join(dataDir,'hub-state.json')
  const node={id:'n',agent:'codex',runtime:'direct',host:'book',launchedHost:'book',model:'default',
    orcaSessionId:sid,prompt:'original',inputs:[],queueRevision:3,
    messageQueue:['first','second'].map(text=>({text,id:'q_'+text,expectedSessionId:sid,expectedHost:'book'})),...patch}
  fs.writeFileSync(file,JSON.stringify({activePageId:pageId,pages:[{id:pageId,nodes:[node,...siblings]},...extraPages]}))
  let server
  async function stop() {
    if (!server) return
    server.closeAllConnections()
    await new Promise(resolve=>server.close(resolve))
  }
  t.after(async()=>{await stop();fs.rmSync(dataDir,{recursive:true,force:true})})
  async function start() {
    await stop()
    const before=process.env.MINDFLOW_DISABLE_QUEUE_DRAIN
    process.env.MINDFLOW_DISABLE_QUEUE_DRAIN='1'
    try {server=createStandaloneHub({dataDir,nativeOnly:true,authToken:'fixture',adminToken:'fixture-admin',defaultWorker:'book'}).server}
    finally {
      if (before===undefined) delete process.env.MINDFLOW_DISABLE_QUEUE_DRAIN
      else process.env.MINDFLOW_DISABLE_QUEUE_DRAIN=before
    }
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
  }
  await start()
  async function api(route,body,headers={}) {
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{
      method:body?'POST':'GET',headers:{authorization:'Bearer fixture',...headers},body:JSON.stringify(body),
      signal:AbortSignal.timeout(4000)})
    return res.json()
  }
  const beat=(row=agent,workerId='book',accessMode='full',caps={})=>api('worker/heartbeat',{workerId,
    agents:Array.isArray(row)?row:[row],capabilities:{orcaAvailable:false,accessLimit:true,accessMode,directEngines:{codex:true},...caps}})
  const limit=async mode=>assert.equal((await api('request',{name:'mindflow.setAccessLimit',
    input:{host:'book',mode}},{'x-mindflow-admin':'fixture-admin'})).ok,true)
  const call=input=>api('request',{name:input.op?'mindflow.queue':'mindflow.runNode',input})
  const read=()=>JSON.parse(fs.readFileSync(file)).pages[0].nodes[0]
  const snapshot=async()=> (await api('request',{name:'mindflow.getSnapshot',input:{}})).output.pages[0].nodes[0]
  async function unclaimed(count=1) {
    for (let i=0;i<60;i++) {
      if ((await api('worker/activity?workerId=book')).unclaimed===count) return
      await delay(10)
    }
    assert.fail('unexpected pending job count')
  }
  async function take(pending) {
    await Promise.race([unclaimed(),pending.then(r=>assert.fail(r.error || 'unexpected early success'))])
    const {jobs}=await api('worker/poll?workerId=book')
    assert.equal(jobs.length,1)
    return jobs[0]
  }
  const finish=(job,patch={})=>api('worker/result',{workerId:'book',jobId:job.jobId,ok:true,
    result:{workerId:'book',orcaSessionId:sid,delivery:'confirmed',mode:'steered'},...patch})
  await beat()
  return {dataDir,start,api,call,beat,limit,read,snapshot,unclaimed,take,finish}
}

test('only a fresh, unique working Codex heartbeat advertises a turn',async t=>{
  const {beat,snapshot,call,api,read}=await fixture(t,{steerTurnId:'stale'})
  assert.equal((await snapshot()).steerTurnId,turn)
  for (const row of [[],[agent,agent],...[{state:'done'},{state:'waiting'},{hasPendingQuestion:true},
    {pendingApproval:true},{steerTurnId:''},{steerTurnId:'provider-turn-id'},{steerTurnId:123},{agent:'antigravity'},{updatedAt:100}].map(p=>({...agent,...p}))]) {
    await beat(row)
    assert.equal((await snapshot()).steerTurnId,undefined)
    assert.equal((await call(run)).ok,false)
    assert.equal((await call(now)).ok,false)
  }
  await beat()
  await beat(agent,'other')
  assert.equal((await snapshot()).steerTurnId,undefined)
  assert.equal((await call(run)).ok,false)
  assert.equal(read().queueRevision,3)
  assert.equal((await api('worker/activity?workerId=book')).pendingMutations,0)
})

test('composer pins a pure text turn, preserves task settings and shares durable phone deduplication',async t=>{
  const {beat,call,take,finish,read,start,snapshot}=await fixture(t,{accessLimit:'default',workDir:'/fixture',sessionReviewed:'fixture-review'})
  const pending=call(run)
  const job=await take(pending)
  assert.equal(job.type,'direct:steer')
  assert.equal(workerJob(job),'runNode')
  assert.deepEqual(job.payload,{steer:true,expectedTurnId:turn,requestId:run.requestId,accessLimit:'default',
    node:{id:'n',orcaSessionId:sid,agent:'codex',runtime:'direct',prompt:run.promptOverride}})
  assert.equal(job.payload.steer,true)
  assert.equal(job.payload.expectedTurnId,turn)
  assert.equal(job.payload.requestId,run.requestId)
  assert.equal(job.payload.node.prompt,run.promptOverride)
  assert.equal(job.payload.node.messageQueue,undefined)
  assert.equal((await call(run)).ok,false)
  await finish(job)
  assert.equal((await pending).ok,true)
  assert.equal(read().prompt,'original')
  assert.equal(read().queueRevision,3)
  await start()
  assert.equal((await snapshot()).steerTurnId,undefined)
  await beat()
  assert.equal((await call(run)).output.dispatchReplay,'sent')
  assert.equal((await call({...run,promptOverride:'different'})).ok,false)
})

test('even the bound parent cannot steer a direct delegation or a delegated queue item',async t=>{
  const parent={id:'parent',orcaSessionId:'12345678-1111-8111-8111-111111111112',agent:'codex',runtime:'direct',host:'book'}
  const dispatchedBy={nodeId:parent.id,sessionId:parent.orcaSessionId}
  const {call,read,api}=await fixture(t,{parentId:parent.id,dispatchedBy,
    messageQueue:[{id:now.itemId,text:'delegated',expectedSessionId:sid,expectedHost:'book',dispatchedBy}]},[],'p',[parent])
  const before=read()
  for (const expectedTurnId of [undefined,turn]) {
    const res=await call({...run,expectedTurnId,requestId:'parent-request',dispatchedBy})
    assert.match(res.error,/无法确认当前 Codex 轮次/)
  }
  assert.match((await call(now)).error,/无法确认当前 Codex 轮次/)
  assert.deepEqual(read(),before)
  assert.equal((await api('worker/activity?workerId=book')).pendingMutations,0)
})

const caps={pasteImages:true,steerAttachments:true}
const attachments={images:[gif,png]}
const enqueue={...target,op:'enqueue',itemId:'q_desktop',text:'review',...attachments}
const desktop={pageId:'p',nodeId:'n',op:'sendNow',itemId:enqueue.itemId}

test('desktop attachment steer excludes mobile and delegated request namespaces',async t=>{
  const {call,beat,read}=await fixture(t,{messageQueue:['q_mobile_'+'a'.repeat(40),'q_mcp_'+'b'.repeat(44)]
    .map(id=>({id,text:'review',imageMeta:[{name:png.name}],expectedHost:'book',expectedSessionId:sid}))})
  await beat(agent,'book','full',caps)
  const before=read()
  for (const {id} of before.messageQueue)
    assert.match((await call({...now,itemId:id})).error,/仅限桌面/)
  assert.deepEqual(read(),before)
})

test('desktop sendNow steers only the stored attachments and removes them only on confirmation',async t=>{
  const {call,beat,take,finish,read}=await fixture(t)
  await beat(agent,'book','full',caps)
  assert.equal((await call(enqueue)).ok,true)
  const pending=call(desktop)
  const job=await take(pending)
  assert.equal(job.type,'direct:steer')
  assert.equal(workerJob(job),'runNode')
  assert.equal(job.payload.expectedTurnId,turn)
  assert.equal(job.payload.requestId,desktop.itemId)
  assert.deepEqual(job.payload.images,attachments.images)
  assert.equal(job.payload.files,undefined)
  assert.equal(job.payload.node.prompt,enqueue.text)
  assert.equal(read().messageQueue.length,3)
  assert.equal((await call(desktop)).ok,false)
  await finish(job)
  assert.equal((await pending).ok,true)
  assert.deepEqual(read().messageQueue.map(q=>q.id),['q_first','q_second'])
  assert.equal((await call(desktop)).ok,false)
})

test('desktop attachment steer fails closed on stale turn, waiting, missing capability and corrupt sidecar',async t=>{
  const {call,beat,read,api,dataDir}=await fixture(t)
  assert.equal((await call(enqueue)).ok,true)
  const revision=read().queueRevision
  await beat(agent,'book','full',{pasteFiles:true})
  assert.equal((await call(desktop)).ok,false)
  await beat({...agent,hasPendingQuestion:true},'book','full',caps)
  assert.equal((await call(desktop)).ok,false)
  await beat(agent,'book','full',caps)
  assert.equal((await call({...now,itemId:desktop.itemId,expectedTurnId:'stale',expectedQueueRevision:revision})).ok,false)
  assert.equal((await call({...desktop,images:[png]})).ok,false)
  assert.equal(read().queueRevision,revision)
  const file=path.join(dataDir,'queue-payloads',desktop.itemId+'.json')
  fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace(png.dataUrl,gif.dataUrl))
  assert.match((await call(desktop)).error,/附件缺失或损坏/)
  assert.equal(read().messageQueue.at(-1).imageMeta.length,2)
  assert.equal((await api('worker/activity?workerId=book')).pendingMutations,0)
})

test('pinned desktop attachment-only sendNow restores bytes after restart without reusing the task prompt',async t=>{
  const {call,beat,take,finish,read,start}=await fixture(t)
  assert.equal((await call({...enqueue,text:''})).ok,true)
  const pinned={...now,itemId:desktop.itemId,expectedQueueRevision:read().queueRevision}
  await start()
  await beat(agent,'book','full',caps)
  const pending=call(pinned)
  const job=await take(pending)
  assert.equal(job.type,'direct:steer')
  assert.equal(job.payload.node.prompt,'请查看附图。')
  assert.deepEqual(job.payload.images,[gif,png])
  assert.equal(job.payload.files,undefined)
  await finish(job)
  assert.equal((await pending).ok,true)
})

test('attachment-only steer never reuses the original task and rechecks questions at pickup',async t=>{
  const {call,beat,unclaimed,read}=await fixture(t)
  await beat(agent,'book','full',caps)
  assert.equal((await call({...enqueue,text:''})).ok,true)
  const pending=call(desktop)
  await unclaimed()
  assert.deepEqual((await beat({...agent,hasPendingQuestion:true,updatedAt:300},'book','full',caps)).jobs,[])
  assert.equal((await pending).ok,false)
  assert.ok(read().messageQueue.at(-1).sendError)
  assert.equal(read().prompt,'original')
})

test('pinned desktop steer preserves uploaded files and mixed attachments in order',async t=>{
  const {call,beat,read,take,finish}=await fixture(t)
  const files=[{name:'a.txt',dataUrl:'data:text/plain;base64,QQ=='},{name:'b.txt',dataUrl:'data:text/plain;base64,Qg=='}]
  for (const [i,images] of [[],[gif,png]].entries()) {
    const itemId='q_document_'+i,text=i?'review':''
    await beat(agent,'book','full',caps)
    assert.equal((await call({...enqueue,itemId,images,files,text})).ok,true)
    const before=read()
    const send={...now,itemId,expectedQueueRevision:before.queueRevision}
    assert.match((await call(send)).error,/未确认支持文件附件/)
    assert.deepEqual(read(),before)
    await beat(agent,'book','full',{...caps,pasteFiles:true})
    const pending=call(send)
    const job=await take(pending)
    assert.equal(job.type,'direct:steer')
    assert.equal(job.payload.requestId,itemId)
    assert.equal(job.payload.expectedTurnId,turn)
    assert.equal(job.payload.node.prompt,text || '请查看并处理所附文件。')
    assert.deepEqual(job.payload.files,files)
    assert.deepEqual(job.payload.images || [],images)
    assert.equal(read().messageQueue.length,3)
    await finish(job)
    assert.equal((await pending).ok,true)
    assert.equal(read().messageQueue.length,2)
  }
})

test('desktop mixed steer refuses path references before marking or claiming the queue item',async t=>{
  const {call,beat,read,api}=await fixture(t)
  await beat(agent,'book','full',{...caps,pasteFiles:true})
  for (const host of ['book','other']) {
    const itemId='q_reference_'+host
    const files=[{localPath:'/fixture/note.txt',host,size:1}]
    assert.equal((await call({...enqueue,itemId,files})).ok,true)
    const before=read()
    assert.match((await call({...desktop,itemId})).error,/路径引用不能插队/)
    assert.deepEqual(read(),before)
    assert.equal((await api('worker/activity?workerId=book')).pendingMutations,0)
    const {withdrawn}= (await call({...desktop,op:'withdraw',itemId})).output
    assert.deepEqual(withdrawn.files,files)
    assert.deepEqual(withdrawn.images,enqueue.images)
  }
})

test('sendNow confirms only the selected item and never starts the next turn',async t=>{
  const {call,take,finish,read}=await fixture(t)
  const pending=call(now)
  const job=await take(pending)
  assert.equal(job.type,'direct:steer')
  assert.equal(job.payload.expectedTurnId,turn)
  assert.equal(job.payload.node.prompt,'second')
  assert.equal(job.payload.requestId,now.itemId)
  assert.equal(read().messageQueue.length,2)
  await finish(job)
  assert.equal((await pending).ok,true)
  assert.deepEqual(read().messageQueue.map(i=>i.text),['first'])
  assert.equal((await call(now)).ok,false)
})

test('missing, malformed or expired turn pins cannot degrade into a launch or an answer',async t=>{
  const {call,read,api}=await fixture(t)
  for (const patch of [{expectedTurnId:'old'},{expectedTurnId:null},{expectedTurnId:undefined},
    {expectedSessionId:'other'},{expectedSessionId:undefined},{steer:false},{requestId:''},
    {requestId:undefined},{forceNewLaunch:true},{targetWorkDir:'/fixture'},{answerQuestion:true},
    {questionId:'question'},{promptOverride:'/goal pause'},{promptOverride:' '},{workflow:true}])
    assert.equal((await call({...run,...patch})).ok,false)
  for (const patch of [{expectedTurnId:'old'},{expectedTurnId:undefined},{expectedSessionId:'other'},
    {expectedQueueRevision:2},{op:'resume'},{op:'enqueue'}])
    assert.equal((await call({...now,...patch})).ok,false)
  assert.equal(read().queueRevision,3)
  assert.equal((await api('worker/activity?workerId=book')).pendingMutations,0)
})

test('a paused queue disables both busy actions without writing an error on its items',async t=>{
  const {call,read,snapshot}=await fixture(t,{queuePaused:true})
  assert.equal((await snapshot()).steerTurnId,undefined)
  assert.equal((await call(now)).ok,false)
  assert.equal((await call(run)).ok,false)
  assert.equal(read().queueRevision,3)
  assert.ok(read().queuePaused)
})

for (const input of [now,run]) test((input.op || 'composer')+' validates the turn again on heartbeat claim',async t=>{
  const {call,beat,unclaimed,read}=await fixture(t)
  const pending=call(input)
  await unclaimed()
  const changed={...agent,steerTurnId:'22222222-2222-4222-8222-222222222222',updatedAt:300}
  assert.deepEqual((await beat(changed)).jobs,[])
  assert.equal((await pending).ok,false)
  assert.equal(read().messageQueue.length,2)
  if (input.op) assert.ok(read().messageQueue[1].sendError)
  assert.deepEqual((await beat({...changed,state:'idle'})).jobs,[])
  assert.equal((await call(input)).ok,false)
})

for (const [reason,receipt] of Object.entries({
  refused:{ok:false,result:{notSent:true}},
  unknown:{ok:false,error:'fixture unconfirmed'},
  launched:{result:{workerId:'book',mode:'launched',delivery:'confirmed',orcaSessionId:sid}},
  wrongEngine:{result:{workerId:'book',mode:'steered',delivery:'confirmed',orcaSessionId:sid,agent:'antigravity'}},
  wrongTurn:{result:{workerId:'book',mode:'steered',delivery:'confirmed',orcaSessionId:sid,expectedTurnId:'stale'}},
  otherSession:{result:{workerId:'book',mode:'steered',delivery:'confirmed',orcaSessionId:'22222222-2222-8222-8222-222222222222'}}
})) test('sendNow preserves the item and original session on '+reason,async t=>{
  const {call,take,finish,read,start,beat}=await fixture(t)
  const pending=call(now)
  const job=await take(pending)
  await finish(job,receipt)
  assert.equal((await pending).ok,false)
  assert.equal(read().orcaSessionId,sid)
  assert.deepEqual(read().messageQueue.map(q=>q.text),['first','second'])
  assert.ok(read().messageQueue[1].sendError)
  await start()
  assert.deepEqual((await beat()).jobs,[])
  assert.equal((await call({...now,expectedQueueRevision:read().queueRevision})).ok,false)
})

test('desktop busy actions pin the current turn, idle sendNow keeps its original non-steering path',async t=>{
  const {call,take,finish,beat,read}=await fixture(t)
  for (const input of [{...run,requestId:'desktop-request',expectedSessionId:undefined},
    {...now,expectedQueueRevision:undefined,expectedSessionId:undefined}]) {
    const pending=call({...input,expectedTurnId:undefined})
    const job=await take(pending)
    assert.equal(job.type,'direct:steer')
    assert.equal(job.payload.expectedTurnId,turn)
    await finish(job)
    assert.equal((await pending).ok,true)
  }
  await beat({...agent,state:'done',steerTurnId:undefined,updatedAt:300})
  const pending=call({...target,op:'sendNow',itemId:'q_first'})
  const job=await take(pending)
  assert.equal(job.type,'direct:runNode')
  assert.equal(job.payload.steer,false)
  assert.equal(job.payload.expectedTurnId,undefined)
  await finish(job,{result:{workerId:'book',orcaSessionId:sid,mode:'sent',delivery:'confirmed'}})
  assert.equal((await pending).ok,true)
  assert.equal(read().messageQueue.length,0)
})

test('an idle sendNow cannot turn into a busy dispatch while awaiting Worker pickup',async t=>{
  const {beat,read,call,unclaimed}=await fixture(t)
  await beat({...agent,state:'done',steerTurnId:undefined,updatedAt:300})
  const pending=call({...now,expectedTurnId:undefined})
  await unclaimed()
  assert.deepEqual((await beat({...agent,updatedAt:400})).jobs,[])
  assert.equal((await pending).ok,false)
  assert.equal(read().messageQueue.length,2)
  assert.ok(read().messageQueue[1].sendError)
})

test('a question arriving during pickup stops a steer, and an answer still uses the answer channel',async t=>{
  const {beat,call,unclaimed,take,finish}=await fixture(t)
  const pending=call(run)
  await unclaimed()
  const question={...agent,hasPendingQuestion:true,pendingQuestionKey:sid+':1',updatedAt:300}
  assert.deepEqual((await beat(question)).jobs,[])
  assert.equal((await pending).ok,false)
  const answer=call({...run,expectedTurnId:undefined,answerQuestion:true,questionId:'question',requestId:'mobile:test:answer'})
  const job=await take(answer)
  assert.equal(job.type,'direct:runNode')
  assert.equal(job.payload.answerQuestion,true)
  assert.equal(job.payload.expectedTurnId,undefined)
  await finish(job)
  assert.equal((await answer).ok,true)
})

for (const input of [now,run]) test((input.op || 'composer')+' keeps direct:steer when the Hub tightens permissions before pickup',async t=>{
  const {call,limit,unclaimed,beat,read,finish}=await fixture(t)
  const pending=call(input)
  await unclaimed()
  await limit('default')
  const {jobs}=await beat()
  assert.equal(jobs.length,1)
  const [job]=jobs
  assert.equal(job.type,'direct:steer')
  assert.equal(workerJob(job),'runNode')
  assert.equal(job.payload.accessLimit,'default')
  assert.equal(job.payload.expectedTurnId,turn)
  await finish(job,{ok:false,result:{notSent:true}})
  assert.equal((await pending).ok,false)
  assert.equal(read().messageQueue.length,2)
  if (input.op) assert.ok(read().messageQueue[1].sendError)
  assert.deepEqual((await beat()).jobs,[])
})

for (const [before,after] of [['default','full'],['full','default']]) test('Worker mode '+before+' to '+after+' retains the narrower steer limit',async t=>{
  const {call,unclaimed,beat,finish}=await fixture(t)
  await beat(agent,'book',before)
  const pending=call(run)
  await unclaimed()
  const {jobs}=await beat(agent,'book',after)
  assert.equal(jobs.length,1)
  assert.equal(jobs[0].type,'direct:steer')
  assert.equal(jobs[0].payload.accessLimit,'default')
  await finish(jobs[0])
  assert.equal((await pending).ok,true)
})

test('Hub checks the displayed stop lease before pausing and again at Worker pickup',async t=>{
  const {api,read,beat,snapshot,unclaimed,take,finish}=await fixture(t)
  const first='a'.repeat(64),next='b'.repeat(64)
  const stop=input=>api('request',{name:'mindflow.stopNode',input:{...target,...input}})
  await beat({...agent,stopTurnId:first})
  assert.equal((await snapshot()).stopTurnId,first)
  const before=read()
  for(const expectedStopTurnId of [null,'',next]){
    assert.equal((await stop({expectedStopTurnId})).ok,false)
    assert.deepEqual(read(),before)
  }
  const pending=stop({expectedStopTurnId:first})
  await unclaimed()
  assert.deepEqual((await beat({...agent,stopTurnId:next,updatedAt:300})).jobs,[])
  assert.equal((await pending).ok,false)
  const legacy=stop({stopSource:'untrusted source'})
  const job=await take(legacy)
  assert.equal(job.type,'direct:stopTurn')
  assert.equal(job.payload.expectedStopTurnId,next)
  assert.equal(job.payload.stopSource,'unknown')
  await finish(job,{result:{workerId:'book',mode:'requested',orcaSessionId:sid}})
  assert.equal((await legacy).ok,true)
})

test('stop cancels a queued steer before pickup and only interrupts the original session',async t=>{
  const {call,api,unclaimed,take,finish,read,beat}=await fixture(t)
  const pending=call(now)
  await unclaimed()
  const stop=api('request',{name:'mindflow.stopNode',input:target})
  assert.equal((await pending).ok,false)
  const job=await take(stop)
  assert.equal(job.type,'direct:stopNode')
  assert.equal(job.payload.orcaSessionId,sid)
  await finish(job,{result:{workerId:'book',mode:'interrupt',orcaSessionId:sid}})
  assert.equal((await stop).ok,true)
  assert.equal(read().messageQueue.length,2)
  assert.ok(read().queuePaused)
  assert.deepEqual((await beat()).jobs,[])
})

test('stopping one canvas does not cancel a same-ID steer on another canvas',async t=>{
  const otherSid='33333333-3333-8333-8333-333333333333'
  const otherTurn='44444444-4444-4444-8444-444444444444'
  const other={...agent,orcaSessionId:otherSid,steerTurnId:otherTurn}
  const sibling={id:'n',host:'book',agent:'codex',runtime:'direct',model:'default',orcaSessionId:otherSid,inputs:[]}
  const {beat,api,call,unclaimed,finish}=await fixture(t,{},[{id:'other',nodes:[sibling]}])
  await beat([agent,other])
  const first=call(run)
  await unclaimed()
  const second=call({...run,pageId:'other',expectedSessionId:otherSid,expectedTurnId:otherTurn,requestId:'mobile:test:other'})
  await unclaimed(2)
  const stop=api('request',{name:'mindflow.stopNode',input:{...target,pageId:'other',expectedSessionId:otherSid}})
  assert.equal((await second).ok,false)
  const {jobs}=await beat([agent,other])
  assert.deepEqual(jobs.map(j=>j.type),['direct:steer','direct:stopNode'])
  assert.equal(jobs[0].payload.expectedTurnId,turn)
  assert.equal(jobs[1].payload.orcaSessionId,otherSid)
  await finish(jobs[0])
  await finish(jobs[1],{result:{workerId:'book',mode:'interrupt',orcaSessionId:otherSid}})
  assert.ok((await first).ok && (await stop).ok)
})

for (const patch of [{ok:null},{result:{workerId:'book',orcaSessionId:sid,mode:'steered',delivery:'confirmed',notSent:true}}])
  test('a contradictory or incomplete acknowledgement must not consume the selected item / '+JSON.stringify(patch),async t=>{
    const {call,take,finish,read}=await fixture(t)
    const pending=call(now)
    const job=await take(pending)
    await finish(job,patch)
    assert.equal((await pending).ok,false)
    assert.deepEqual(read().messageQueue.map(x=>x.id),['q_first','q_second'])
    assert.ok(read().messageQueue[1].sendError)
  })

test('a receipt for an earlier turn cannot confirm the same request on a later turn',async t=>{
  const {call,take,finish,beat,unclaimed,start}=await fixture(t)
  const pending=call(run)
  await finish(await take(pending))
  assert.equal((await pending).ok,true)
  await start()
  const next='22222222-2222-4222-8222-222222222222'
  await beat({...agent,steerTurnId:next,updatedAt:300})
  assert.equal((await call({...run,expectedTurnId:next})).ok,false)
  await unclaimed(0)
})

for (const active of [true,false]) test('queued text retains the ceiling in force at enqueue / '+(active?'steer':'idle'),async t=>{
  const {call,take,finish,limit,beat,start,api,read}=await fixture(t,{messageQueue:[]})
  await limit('default')
  const itemId='q_policy123'
  const receipt=await call({...target,op:'enqueue',itemId,text:'under ceiling'})
  assert.equal(receipt.ok,true)
  const page=receipt.output.snapshot.pages[0],node=page.nodes[0]
  const stored=read()
  assert.equal(stored.messageQueue[0].accessLimit,'default')
  const {accessLimit,...plain}=stored.messageQueue[0]
  assert.deepEqual(node.messageQueue,[plain])
  const controls=queueControls(node,{hub:true,host:'book',session:agent},page.id,{hash:'fixture'},(_,q)=>q.text)
  assert.equal(controls.queueItems[0].text,'under ceiling')
  assert.equal(controls.queueRevision,stored.queueRevision)
  // A legacy client posts the full page, including its public queue copy.
  const saved=await api('request',{name:'mindflow.mutate',input:{op:'updatePageMeta',
    payload:{...page,pageId:page.id,title:'legacy save'}}})
  assert.equal(saved.ok,true)
  assert.equal(saved.output.pages[0].title,'legacy save')
  assert.deepEqual(saved.output.pages[0].nodes[0].messageQueue,[plain])
  assert.deepEqual(read().messageQueue,stored.messageQueue)
  assert.equal(read().queueRevision,stored.queueRevision)
  await limit('full')
  await start()
  await beat(active?agent:{...agent,state:'done',steerTurnId:undefined,updatedAt:300})
  const pending=call({...target,op:'sendNow',itemId,...(active && {expectedTurnId:turn})})
  const job=await take(pending)
  await finish(job,{ok:false,result:{notSent:true}})
  assert.equal((await pending).ok,false)
  assert.equal(job.payload.accessLimit,'default')
  assert.equal(job.type,active?'direct:steer':'direct:restricted')
  assert.equal(job.payload.node.messageQueue?.[0]?.accessLimit,undefined)
})

test('legacy worker seed cannot replace a queued default page with its public copy',async t=>{
  const item={id:'q_legacy123',text:'legacy',accessLimit:'default'}
  const {api,read}=await fixture(t,{orcaSessionId:'',runtime:undefined,queuePaused:true,
    messageQueue:[item]},[],'page_default')
  const {output}=await api('request',{name:'mindflow.getSnapshot',input:{}})
  const page=output.pages[0]
  assert.equal(page.nodes[0].messageQueue[0].accessLimit,undefined)
  const result=await api('worker/heartbeat',{workerId:'legacy',agents:[],seedPages:[page]})
  assert.equal(result.ok,true)
  assert.deepEqual(read().messageQueue,[item])
  assert.equal(read().queuePaused,true)
  assert.equal(read().queueRevision,3)
})

test('legacy resource rows cannot leak queue limits through a full snapshot',async t=>{
  const item={id:'q_legacy123',text:'legacy'}
  const {api}=await fixture(t,{},[{id:'other',nodes:[{id:'r',kind:'resource',
    messageQueue:[{...item,accessLimit:'default'}]}]}])
  const {output}=await api('request',{name:'mindflow.getSnapshot',input:{}})
  assert.deepEqual(output.pages[1].nodes[0].messageQueue,[item])
})

test('queue restrictions stay private on snapshots and withdrawal',async t=>{
  const {call,limit,snapshot,read}=await fixture(t,{messageQueue:[]})
  await limit('default')
  const itemId='q_withdraw123'
  assert.equal((await call({...target,op:'enqueue',itemId,text:'private ceiling'})).ok,true)
  assert.equal(read().messageQueue[0].accessLimit,'default')
  assert.ok(!Object.hasOwn((await snapshot()).messageQueue[0],'accessLimit'))
  const result=await call({...target,op:'withdraw',itemId})
  assert.equal(result.output.withdrawn.text,'private ceiling')
  assert.ok(!Object.hasOwn(result.output.withdrawn,'accessLimit'))
})

const carbon={...agent,agent:'antigravity',model:'gemini-4-carbon',updatedAt:300}
const agyCaps={directEngines:{antigravity:true},pasteImages:true,pasteFiles:true}
const agyNode={agent:'antigravity',launchedAgent:'antigravity',model:carbon.model}
test('Carbon composer and sendNow require a live same-engine turn, preserving identity and access',async t=>{
  const {beat,snapshot,call,take,finish,read,api}=await fixture(t,{...agyNode,accessLimit:'default'})
  const pc={...run,requestId:'pc:carbon'}
  for(const [row,cap] of [[carbon,{}],[agent,agyCaps],[{...carbon,steerTurnId:undefined},agyCaps],
    [{...carbon,hasPendingQuestion:true},agyCaps],[{...carbon,state:'waiting'},agyCaps]]){
    await beat(row,'book','full',cap)
    assert.equal((await snapshot()).steerTurnId,undefined)
    assert.equal((await call(pc)).ok,false)
    assert.equal((await call(now)).ok,false)
    assert.equal(read().queueRevision,3)
    assert.equal((await api('worker/activity?workerId=book')).unclaimed,0)
  }
  await beat(carbon,'book','full',agyCaps)
  assert.equal((await snapshot()).steerTurnId,turn)
  for(const input of [pc,now]){
    const keys=['expectedSessionId','expectedTurnId',...(input.op?['expectedQueueRevision']:[])]
    for(const key of keys) for(const value of [undefined,key==='expectedQueueRevision'?2:'stale'])
      assert.equal((await call({...input,[key]:value})).ok,false)
  }
  assert.equal((await api('worker/activity?workerId=book')).unclaimed,0)
  assert.equal(read().queueRevision,3)
  assert.ok(read().messageQueue.every(q=>!q.sendError))
  for(const input of [pc,now]){
    const pending=call(input)
    const job=await take(pending)
    assert.equal(job.type,'direct:steer')
    assert.equal(workerJob(job),'runNode')
    assert.equal(job.payload.node.agent,'antigravity')
    assert.equal(job.payload.node.orcaSessionId,sid)
    assert.equal(job.payload.expectedTurnId,turn)
    assert.equal(job.payload.requestId,input.requestId || input.itemId)
    assert.equal(job.payload.accessLimit,'default')
    assert.equal(read().messageQueue.length,2)
    assert.equal((await call(input)).ok,false)
    await finish(job)
    assert.equal((await pending).ok,true)
    if(input===pc) assert.equal((await call(pc)).output.dispatchReplay,'sent')
  }
  assert.equal(read().model,carbon.model)
  assert.equal(read().prompt,'original')
  assert.deepEqual(read().messageQueue.map(q=>q.text),['first'])
})

test('Carbon queue retains the original message on an ambiguous provider result or changed lease',async t=>{
  for(const changed of [false,true]){
    const {beat,call,take,finish,unclaimed,read}=await fixture(t,agyNode)
    await beat(carbon,'book','full',agyCaps)
    const pending=call(now)
    if(changed){
      await unclaimed()
      assert.deepEqual((await beat({...carbon,updatedAt:400,steerTurnId:undefined},'book','full',agyCaps)).jobs,[])
    }else{
      const job=await take(pending)
      await finish(job,{ok:false,error:'Antigravity 插队结果未确认'})
    }
    assert.equal((await pending).ok,false)
    assert.equal(read().orcaSessionId,sid)
    assert.deepEqual(read().messageQueue.map(q=>q.text),['first','second'])
    assert.ok(read().messageQueue[1].sendError)
  }
})

const oldWorker={pasteImages:true,pasteFiles:true}
test('pasteImages alone never authorizes attachment steering, but text steer and ordinary images still work',async t=>{
  const {beat,call,read,snapshot,unclaimed,take,finish}=await fixture(t)
  await beat(agent,'book','full',oldWorker)
  assert.equal((await call(enqueue)).ok,true)
  const before=read()
  for (const steerAttachments of [undefined,false,'true']) {
    await beat(agent,'book','full',{...oldWorker,steerAttachments})
    assert.equal((await snapshot()).steerAttachments,false)
    const result=await call({...now,itemId:desktop.itemId,expectedQueueRevision:before.queueRevision})
    assert.match(result.error,/附件插队.*保留.*更新/)
    await unclaimed(0)
    assert.deepEqual(read(),before)
  }
  const text=call({...now,expectedQueueRevision:before.queueRevision})
  const first=await take(text)
  assert.equal(first.type,'direct:steer')
  await finish(first)
  assert.equal((await text).ok,true)
  await beat({...agent,state:'done',steerTurnId:undefined,updatedAt:500},'book','full',oldWorker)
  const normal=call({...desktop,expectedSessionId:sid,expectedQueueRevision:read().queueRevision})
  const second=await take(normal)
  assert.equal(second.type,'direct:runNode')
  assert.deepEqual(second.payload.images,attachments.images)
  await finish(second,{result:{workerId:'book',orcaSessionId:sid,delivery:'confirmed'}})
  assert.equal((await normal).ok,true)
})

test('downgrade before pickup releases the reservation without losing bytes or retrying',async t=>{
  const {call,beat,read,snapshot,unclaimed,take,finish}=await fixture(t)
  await beat(agent,'book','full',caps)
  assert.equal((await snapshot()).steerAttachments,true)
  assert.equal((await call(enqueue)).ok,true)
  const before=read()
  const pending=call(desktop)
  await unclaimed()
  assert.deepEqual((await beat(agent,'book','full',oldWorker)).jobs,[])
  assert.match((await pending).error,/附件插队.*保留/)
  assert.deepEqual(read().messageQueue,before.messageQueue)
  assert.equal((await snapshot()).steerAttachments,false)
  await beat(agent,'book','full',caps)
  await unclaimed(0)
  const retry=call(desktop)
  const job=await take(retry)
  assert.deepEqual(job.payload.images,attachments.images)
  await finish(job,{ok:false,error:'执行设备未声明支持附件插队'})
  assert.equal((await retry).ok,false)
  assert.match(read().messageQueue.at(-1).sendError,/未确认.*勿重复发送/)
  assert.equal((await call(desktop)).ok,false)
  await unclaimed(0)
})

const idle={...agent,state:'done',steerTurnId:undefined,updatedAt:600}
const idleSend={...desktop,expectedSessionId:sid}
const wrongSid='12345678-1111-8111-8111-222222222222'
async function refuseWithoutPickup(f,input) {
  const pending=f.call(input)
  const early=await Promise.race([pending,f.unclaimed().then(()=>null)])
  if (!early) {
    const [job]=(await f.api('worker/poll?workerId=book')).jobs
    await f.finish(job,{ok:false,error:'unexpected dispatch'})
    await pending
    assert.fail('unexpected dispatch')
  }
  assert.equal(early.ok,false)
  return early.error
}

for (const patch of [{orcaSessionId:wrongSid},{delivery:undefined},{delivery:'unknown'},{notSent:true},{mode:'launched'},{agent:'antigravity'},{ok:false}])
  test('ordinary queue never consumes an invalid continuation receipt '+JSON.stringify(patch),async t=>{
    const f=await fixture(t)
    await f.beat(idle,'book','full',oldWorker)
    await f.call(enqueue)
    const pending=f.call(idleSend)
    const job=await f.take(pending)
    await f.finish(job,{result:{workerId:'book',orcaSessionId:sid,delivery:'confirmed',...patch}})
    assert.equal((await pending).ok,false)
    assert.equal(f.read().orcaSessionId,sid)
    assert.match(f.read().messageQueue.at(-1).sendError,/未确认|结果未知/)
    assert.deepEqual((await f.call({...idleSend,op:'withdraw'})).output.withdrawn.images,attachments.images)
  })

test('unknown steer cannot be replayed as idle sendNow after restart',async t=>{
  const f=await fixture(t)
  await f.beat(agent,'book','full',caps)
  await f.call(enqueue)
  const pending=f.call(desktop)
  await f.finish(await f.take(pending),{ok:false,error:'lost receipt'})
  assert.equal((await pending).ok,false)
  await f.start()
  await f.beat(idle,'book','full',oldWorker)
  const before=f.read()
  assert.match(await refuseWithoutPickup(f,idleSend),/核对/)
  assert.deepEqual(f.read(),before)
})

test('ordinary queued delivery rejects same-count substituted image after restart',async t=>{
  const f=await fixture(t)
  await f.call(enqueue)
  await f.start()
  await f.beat(idle,'book','full',oldWorker)
  const file=path.join(f.dataDir,'queue-payloads',desktop.itemId+'.json')
  const data=JSON.parse(fs.readFileSync(file))
  data.images[0]={...png,name:gif.name}
  fs.writeFileSync(file,JSON.stringify(data))
  assert.match(await refuseWithoutPickup(f,idleSend),/附件/)
  assert.equal(f.read().messageQueue.at(-1).imageMeta.length,2)
  assert.ok(fs.existsSync(file))
})

test('explicit non-delivery permits only a manual retry and a second ambiguous result stays protected',async t=>{
  const f=await fixture(t)
  await f.beat(idle,'book','full',oldWorker)
  await f.call(enqueue)
  const refused=f.call(idleSend)
  await f.finish(await f.take(refused),{ok:false,result:{notSent:true}})
  assert.equal((await refused).ok,false)
  assert.equal(f.read().messageQueue.at(-1).deliveryState,'notSent')
  await f.unclaimed(0)
  const next=f.call(idleSend)
  const job=await f.take(next)
  assert.deepEqual(job.payload.images,attachments.images)
  assert.equal(f.read().messageQueue.at(-1).deliveryState,undefined)
  await f.finish(job,{ok:false,error:'unknown',result:{}})
  assert.equal((await next).ok,false)
  assert.equal(f.read().messageQueue.at(-1).deliveryState,'unknown')
  assert.match(await refuseWithoutPickup(f,idleSend),/核对/)
})

test('ordinary legacy queue without a digest accepts validated attachments and an older confirmed Worker receipt',async t=>{
  const f=await fixture(t,{messageQueue:[{id:desktop.itemId,expectedSessionId:sid,expectedHost:'book',
    text:'legacy',imageMeta:[{name:png.name}],fileMeta:[]}]})
  const dir=path.join(f.dataDir,'queue-payloads')
  fs.mkdirSync(dir,{recursive:true})
  fs.writeFileSync(path.join(dir,desktop.itemId+'.json'),JSON.stringify({images:[png],files:[]}))
  await f.beat(idle,'book','full',oldWorker)
  const pending=f.call(idleSend)
  const job=await f.take(pending)
  assert.deepEqual(job.payload.images,[png])
  await f.finish(job,{result:{orcaSessionId:sid,delivery:'confirmed'}})
  assert.equal((await pending).ok,true)
  assert.equal(f.read().messageQueue.length,0)
})

test('a valid late ordinary receipt cannot overwrite a changed session binding',async t=>{
  const f=await fixture(t)
  await f.beat(idle,'book','full',oldWorker)
  await f.call(enqueue)
  const pending=f.call(idleSend)
  const job=await f.take(pending)
  const file=path.join(f.dataDir,'hub-state.json')
  const state=JSON.parse(fs.readFileSync(file))
  state.pages[0].nodes[0].orcaSessionId=wrongSid
  fs.writeFileSync(file,JSON.stringify(state))
  await f.finish(job,{result:{workerId:'book',orcaSessionId:sid,delivery:'confirmed',mode:'sent'}})
  assert.equal((await pending).ok,false)
  assert.equal(f.read().orcaSessionId,wrongSid)
  assert.equal(f.read().messageQueue.at(-1).expectedSessionId,sid)
  assert.equal(f.read().messageQueue.at(-1).deliveryState,'unknown')
})
