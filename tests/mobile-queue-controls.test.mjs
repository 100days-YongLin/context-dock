import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {mobileAction} from '../context-dock-plugin/src/mobile-actions.mjs'
import {cloudAction} from '../context-dock-plugin/src/mobile-cloud.mjs'
import {hubDevices} from '../mindflow-relay/hub-device.mjs'
import {checkBody} from '../mindflow-relay/broker.mjs'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {createMessageQueue} from '../mindflow-hub/queue.mjs'

const sid='11111111-1111-8111-8111-111111111111',host='internal-worker'
const target={pageId:'board',nodeId:'card',expectedSessionId:sid}
const read='mindflow.getSnapshot',queue='mindflow.queue'
const card=s=>s.pages[0].nodes[0]
const input=(n,op,index,dir)=>({...target,expectedQueueRevision:n.queueRevision,op,
  ...(index!==undefined && {itemId:n.queueItems[index].itemId}),...(dir && {dir})})
function graph() {
  const node={id:'card',runtime:'direct',agent:'codex',host,sessionHost:host,launchedHost:host,
    model:'default',orcaSessionId:sid,inputs:[],outputs:[],queueRevision:7,queuePaused:true,
    liveState:'done',messageQueue:['first','second','third'].map((text,i)=>({
      text,id:'q_fixture_'+i,expectedHost:host,expectedSessionId:sid,imageMeta:[],fileMeta:[],createdAt:1+i}))}
  return {pages:[{id:'board',nodes:[node]}],hubMode:'remote-bridged',catalog:{hosts:[{id:host,online:true}]},
    orcaSessions:[{host,orcaSessionId:sid,runtime:'direct',agent:'codex',state:'done'}]}
}
function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'queue-test-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const graphState=graph(),writes=[],sends=[],device={id:'one',hash:'fixture-one',sent:new Set()}
  const q=createMessageQueue({hub:true,dir,read:()=>graphState,save:fn=>fn(graphState),send:async x=>sends.push(x)})
  const f={graphState,node:card(graphState),writes,sends}
  const call=async(name,args)=>{
    if (name===read) return structuredClone(graphState)
    assert.equal(name,queue)
    writes.push(args)
    await f.before?.()
    await q.mutateHub(args)
    if (f.lost) throw Error('receipt lost')
    return {snapshot:structuredClone(graphState),withdrawn:{text:'private'}}
  }
  f.phone=(args,d=device)=>mobileAction(args?{name:queue,input:args}:{name:read,input:{}},'board',call,d)
  f.cloud=args=>cloudAction({allPages:true,pageId:'board',device},{name:queue,input:args},call,{enabled:true})
  return f
}

test('LAN and cloud use Hub CAS and fresh scoped handles for adjacent moves, removal and resume',async t=>{
  const f=fixture(t)
  let n=card(await f.phone())
  assert.equal(n.canResumeQueue,true)
  assert.deepEqual(n.queueItems.map(q=>q.text),['first','second','third'])
  assert.doesNotMatch(JSON.stringify(n),/q_fixture_|internal-worker|expectedHost/)
  assert.equal(n.queueItems[0].canMoveUp,false)
  assert.equal(n.queueItems[2].canMoveDown,false)
  const move=input(n,'reorder',1,'up')
  checkBody({name:queue,input:move})
  await assert.rejects(f.phone(move,{hash:'fixture-two'}))
  n=card((await f.cloud(move)).snapshot)
  assert.deepEqual(f.writes[0],{...move,itemId:'q_fixture_1'})
  assert.deepEqual(n.queuePreview,['second','first','third'])
  await assert.rejects(f.phone(move))
  n=card((await f.phone(input(n,'reorder',0,'down'))).snapshot)
  assert.deepEqual(n.queuePreview,['first','second','third'])
  const removed=await f.phone(input(n,'remove',0))
  assert.deepEqual(Object.keys(removed),['snapshot'])
  n=card(removed.snapshot)
  assert.deepEqual(n.queuePreview,['second','third'])
  n=card((await f.cloud(input(n,'resume'))).snapshot)
  assert.equal(n.queuePaused,false)
  assert.equal(n.canResumeQueue,false)
  assert.equal(f.writes.length,4)
  assert.equal(f.sends.length,0)
})

test('protected items, legacy sessions, worker conflicts and ambiguous delivery never enter queue controls',async t=>{
  const f=fixture(t)
  const n=card(await f.phone())
  for (const patch of [{dispatchedBy:{nodeId:'private'}},{expectedHost:'changed'},{expectedSessionId:'another'},
      {sendError:'unknown'},{targetWorkDir:'/private'},{workflow:true},{imageMeta:[{name:'private'}]},
      {text:'【内部】private'},{text:'token=private'},{id:'q_mcp_fixture',text:'private delegation'},{questionRelay:true}]) {
    const old=f.node.messageQueue[1]
    f.node.messageQueue[1]={...old,...patch}
    const view=card(await f.phone())
    assert.equal(view.queueItems,undefined)
    assert.doesNotMatch(JSON.stringify(view),/private|q_mcp_fixture/)
    await assert.rejects(f.cloud(input(n,'resume')))
    await assert.rejects(f.phone(input(n,'sendNow',0)))
    f.node.messageQueue[1]=old
  }
  for (const patch of [{runtime:'orca'},{executionPending:true},{hasPendingQuestion:true},{queueFailure:'failure'},
      {sessionBlocked:true},{recovery:{}},{launchedHost:'changed'},{planId:'plan'},{queueRevision:undefined}]) {
    const old={...f.node}
    Object.assign(f.node,patch)
    assert.equal(card(await f.phone()).queueItems,undefined)
    await assert.rejects(f.cloud(input(n,'remove',0)))
    for (const key of Object.keys(patch)) delete f.node[key]
    Object.assign(f.node,old)
  }
  f.graphState.hubMode='local'
  await assert.rejects(f.phone(input(n,'resume')))
  f.graphState.hubMode='standalone'
  f.graphState.orcaSessions.push({...f.graphState.orcaSessions[0]})
  await assert.rejects(f.phone(input(n,'remove',0)))
  assert.equal(f.writes.length,0)
})

test('invalid payloads and racing revisions cannot write, busy sessions cannot sendNow',async t=>{
  const f=fixture(t)
  const n=card(await f.phone())
  for (const patch of [{op:'enqueue'},{op:'withdraw',dir:'up'},{op:'recoverArchived'},{dir:'up'},{text:'x'},
      {reviewed:true},{expectedQueueRevision:'7'},{itemId:'q_fixture_0'},{op:'reorder',dir:'anything'}]) {
    const args={...input(n,'remove',0),...patch}
    assert.throws(()=>checkBody({name:queue,input:args}))
    await assert.rejects(f.cloud(args))
  }
  for (const patch of [{expectedSessionId:'another'},{pageId:'other'},{nodeId:'another'},
      {expectedQueueRevision:8},{op:'reorder',dir:'up'}]) await assert.rejects(f.phone({...input(n,'remove',0),...patch}))
  f.node.liveState='working'
  f.graphState.orcaSessions[0].state='working'
  const busy=card(await f.phone())
  assert.equal(busy.queueRevision,n.queueRevision)
  assert.notEqual(busy.queueItems[0].itemId,n.queueItems[0].itemId)
  await assert.rejects(f.cloud(input(n,'remove',0)),{statusCode:409})
  assert.equal(busy.queueItems[0].canSendNow,false)
  await assert.rejects(f.phone(input(busy,'sendNow',0)))
  assert.equal(f.writes.length,0)
  const gate=Promise.withResolvers(),entered=Promise.withResolvers()
  f.before=async()=>{entered.resolve();await gate.promise}
  const racing=f.cloud(input(busy,'remove',0))
  try {
    // Surface an early preflight rejection instead of waiting forever for the gate.
    await Promise.race([entered.promise,racing.then(()=>assert.fail('remove bypassed the write gate'))])
    assert.equal(f.writes[0].itemId,f.node.messageQueue[0].id)
    await assert.rejects(f.phone(input(busy,'resume')),{statusCode:429})
    f.node.queueRevision++
  } finally {
    gate.resolve()
  }
  await assert.rejects(racing,/待发队列已变化/)
  assert.equal(f.node.messageQueue.length,3)
  assert.equal(f.writes.length,1)
})

test('same queue revision across Codex turns invalidates every previous item handle',async t=>{
  const f=fixture(t)
  Object.assign(f.node,{liveState:'working',queuePaused:false,steerTurnId:'turn-one'})
  f.graphState.orcaSessions[0].state='working'
  const first=card(await f.phone())
  f.node.steerTurnId='turn-two'
  const second=card(await f.phone())
  assert.equal(second.queueRevision,first.queueRevision)
  for (const [i,row] of second.queueItems.entries()) {
    assert.equal(row.canSteer,true)
    assert.equal(row.canSendNow,true)
    assert.equal(row.canWithdraw,true)
    assert.notEqual(row.itemId,first.queueItems[i].itemId)
  }
  for (const op of ['sendNow','withdraw','remove','reorder']) {
    const stale=input(first,op,0,op==='reorder'?'down':undefined)
    await assert.rejects(f.cloud(stale),{statusCode:409})
    await assert.rejects(f.phone(stale),{statusCode:409})
  }
  assert.equal(f.writes.length,0)
  assert.equal(f.sends.length,0)
  const result=await f.cloud(input(second,'remove',0))
  assert.deepEqual(card(result.snapshot).queuePreview,['second','third'])
  assert.equal(f.writes.length,1)
})

test('authenticated relay sends one idle item through the real Hub, leaves the rest paused and rejects replay',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'queue-relay-'))
  const state=graph()
  card(state).workDir=dir
  fs.writeFileSync(path.join(dir,'hub-state.json'),JSON.stringify({pages:state.pages}))
  const token='fixture-queue-token'
  const server=createStandaloneHub({dataDir:dir,authToken:token}).server
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{
    server.closeAllConnections()
    await new Promise(resolve=>server.close(resolve))
    fs.rmSync(dir,{recursive:true,force:true})
  })
  const url='http://127.0.0.1:'+server.address().port
  const worker=async(route,body)=>{
    const res=await fetch(url+'/api/worker/'+route,{method:body?'POST':'GET',signal:AbortSignal.timeout(4000),
      headers:{authorization:'Bearer '+token},body:JSON.stringify(body)})
    const answer=await res.json()
    assert.equal(answer.ok,true)
    return answer
  }
  const beat=state=>worker('heartbeat',{workerId:host,agents:[{...graph().orcaSessions[0],state,updatedAt:Date.now()}],
    capabilities:{directEngines:{codex:true},accessLimit:true}})
  await beat('done')
  const file=path.join(dir,'map.json')
  fs.writeFileSync(file,JSON.stringify({url,token,accounts:['one','two'].map(username=>({username,pageId:'board'}))}),{mode:0o600})
  const hubs=hubDevices(file,{hasAccount:()=>true,verify:username=>({username})})
  const phone=async(input,user='one')=>{
    const result=await hubs.get(user).request(input?{name:queue,input}:{name:read,input:{}},user,AbortSignal.timeout(4000))
    assert.doesNotMatch(JSON.stringify(result),/q_fixture_|internal-worker|expectedHost|withdrawn/)
    return result.output
  }
  const first=card(await phone())
  const move=input(first,'reorder',0,'down')
  await assert.rejects(phone(move,'two'))
  await assert.rejects(phone({...move,pageId:'elsewhere'}))
  const n=card((await phone(move)).snapshot)
  assert.deepEqual(n.queuePreview,['second','first','third'])
  assert.equal(n.queueItems[1].canSendNow,true)
  const now=input(n,'sendNow',1)
  const send=phone(now)
  const {jobs}=await Promise.race([worker('poll?workerId='+host),send])
  assert.equal(jobs.length,1)
  const [{type,jobId,payload}]=jobs
  assert.match(type,/^direct:(runNode|restricted)$/)
  assert.equal(payload.node.orcaSessionId,sid)
  assert.equal(payload.node.prompt,'first')
  await worker('result',{workerId:host,jobId,ok:true,result:{workerId:host,orcaSessionId:sid,delivery:'confirmed'}})
  const after=card((await send).snapshot)
  assert.equal(after.queuePaused,true)
  assert.deepEqual(after.queuePreview,['second','third'])
  await assert.rejects(phone(now))
  await beat('working')
  const busy=card(await phone())
  assert.equal(busy.queueItems[0].canSendNow,false)
  const removed=card((await phone(input(busy,'remove',0))).snapshot)
  assert.deepEqual(removed.queuePreview,['third'])
  const resumed=card((await phone(input(removed,'resume'))).snapshot)
  assert.equal(resumed.queuePaused,false)
  assert.deepEqual(resumed.queuePreview,['third'])
})

test('a lost sendNow receipt never retries or sends the next queued prompt',async t=>{
  const f=fixture(t)
  const n=card(await f.phone())
  const send=input(n,'sendNow',1)
  f.lost=true
  await assert.rejects(f.cloud(send),/receipt lost/)
  await assert.rejects(f.cloud(send),{statusCode:409})
  assert.equal(f.writes.length,1)
  assert.deepEqual(f.sends.map(a=>a.promptOverride),['second'])
  assert.deepEqual(card(await f.phone()).queuePreview,['first','third'])
  assert.equal(f.node.queuePaused,true)
})
