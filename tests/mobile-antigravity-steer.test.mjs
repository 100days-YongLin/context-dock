import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mobileAction,mobileSteerMutation,mobileQueueMutation} from '../context-dock-plugin/src/mobile-actions.mjs'
import {cloudAction} from '../context-dock-plugin/src/mobile-cloud.mjs'
import {checkBody} from '../mindflow-relay/broker.mjs'
import {hubSteer} from '../mindflow-hub/hub-steer.mjs'
import {png} from './photo-fixture.mjs'

const sid='11111111-1111-8111-8111-111111111111',host='worker-fixture',agent='antigravity'
const target={pageId:'board',nodeId:'task',expectedSessionId:sid}
const card=s=>s.pages[0].nodes[0]
const send=n=>({...target,requestId:'once',runtime:'direct',promptOverride:'adjust',steer:true,steerToken:n.steerToken})
const queue=n=>({...target,op:'sendNow',expectedQueueRevision:n.queueRevision,itemId:n.queueItems[0].itemId})

function fixture(){
  const device={id:'phone',hash:'test-device',sent:new Set()}
  const worker={id:host,online:true,directEngines:{antigravity:true}}
  const session={orcaSessionId:sid,agent,runtime:'direct',host,state:'working'}
  const item={id:'q_example',text:'adjust',expectedSessionId:sid,expectedHost:host}
  const node={id:'task',agent,runtime:'direct',host,sessionHost:host,launchedAgent:agent,
    orcaSessionId:sid,liveState:'working',steerTurnId:randomUUID(),messageQueue:[item],queueRevision:7}
  const snap={hubMode:'remote-bridged',catalog:{hosts:[worker]},orcaSessions:[session],pages:[{id:'board',nodes:[node]}]}
  const writes=[]
  const f={snap,session,worker,node,item,device,writes}
  async function call(name,input){
    if(name==='mindflow.getSnapshot')return structuredClone(snap)
    writes.push({name,input})
    const result=structuredClone(snap)
    const after=card(result)
    if(name==='mindflow.queue'){
      after.messageQueue=[]
      after.queueRevision++
    }
    f.receipt?.(after)
    return name==='mindflow.queue'?{snapshot:result}:result
  }
  f.phone=(name='getSnapshot',input={})=>mobileAction({name:'mindflow.'+name,input},'board',call,device)
  f.cloud=(name,input)=>cloudAction({pageId:'board',device},{name:'mindflow.'+name,input},call,{enabled:true})
  f.current=async()=>card(await f.phone())
  return f
}

for(const op of ['runNode','queue']) test('Antigravity '+op+' pins the live Hub lease and only accepts the original engine',async()=>{
  const f=fixture(),n=await f.current()
  assert.equal(n.canSteer,true)
  assert.equal(n.queueItems[0].canSteer,true)
  assert.doesNotMatch(JSON.stringify(n),new RegExp(f.node.steerTurnId+'|q_example|worker-fixture'))
  const input=op==='queue'?queue(n):send(n)
  checkBody({name:'mindflow.'+op,input})
  const resolved=(op==='queue'?mobileQueueMutation:mobileSteerMutation)(f.snap,input,f.device)
  assert.equal(resolved.expectedTurnId,f.node.steerTurnId)
  assert.equal(resolved.expectedSessionId,sid)
  if(op==='queue')assert.equal(resolved.expectedQueueRevision,7)
  else assert.equal(resolved.steer,true)
  await f.cloud(op,input)
  assert.deepEqual(f.writes,[{name:'mindflow.'+op,input:resolved}])
  if(op==='runNode'){
    await assert.rejects(f.phone(op,input))
    assert.equal(f.writes.length,1)
  }
  const g=fixture(),other=await g.current()
  g.receipt=after=>{after.agent='codex'}
  await assert.rejects(g.phone(op,op==='queue'?queue(other):send(other)))
  assert.equal(g.writes.length,1)
})

test('Hub accepts both mobile pins only while the same Worker lease is fresh',async()=>{
  const f=fixture()
  const live={...f.session,steerTurnId:f.node.steerTurnId}
  const worker={...f.worker,agents:[live],queueRows:new Map([[sid,{live,state:'working'}]])}
  let fresh=true
  const hub=hubSteer({workers:new Map([[host,worker]]),fresh:()=>fresh,owner:()=>host,read:()=>f.snap})
  const n=await f.current()
  const direct=mobileSteerMutation(f.snap,send(n),f.device)
  const queued=mobileQueueMutation(f.snap,queue(n),f.device)
  const prepare=()=>hub.prepare(f.node,direct)
  const sendNow=()=>hub.queueTurn(f.node,f.item,queued)
  assert.equal(prepare().turn,live.steerTurnId)
  assert.equal(sendNow(),live.steerTurnId)
  fresh=false
  for(const op of [prepare,sendNow])assert.throws(op,{notSent:true})
  fresh=true
  live.steerTurnId=randomUUID()
  for(const op of [prepare,sendNow])assert.throws(op,{notSent:true})
})

test('Antigravity requires a fresh matching steerable owner, not just working state',async()=>{
  for(const change of [
    f=>delete f.node.steerTurnId,f=>f.node.steerTurnId='provider-id',f=>f.session.steerTurnId=randomUUID(),
    f=>f.worker.directEngines.antigravity=false,f=>f.worker.online=false,f=>f.snap.hubMode='local',
    f=>f.snap.orcaSessions.push({...f.session}),f=>f.session.host='elsewhere',f=>f.session.agent='codex',
    f=>f.node.launchedAgent='codex',f=>f.session.state='done',f=>f.node.hasPendingQuestion=true,
    f=>f.session.hasPendingApproval=true,f=>f.node.queuePaused=true,f=>f.node.executionPending=true,
    f=>f.node.sessionBlocked=true,f=>f.node.private=true,f=>f.item.sendError='failed'
  ]){
    const f=fixture(),n=await f.current()
    change(f)
    const current=await f.current()
    assert.ok(!current?.canSteer && !current?.queueItems?.[0]?.canSteer,String(change))
    await assert.rejects(f.phone('runNode',send(n)))
    await assert.rejects(f.phone('queue',queue(n)))
    assert.equal(f.writes.length,0)
  }
})

test('expired turns, different devices, wrong canvas, changed engine and attachments cannot reuse a grant',async()=>{
  for(const change of [f=>f.node.steerTurnId=randomUUID(),f=>f.device.hash='other',f=>f.device.id='other',
    f=>{f.node.agent=f.node.launchedAgent=f.session.agent='codex'}]){
    const f=fixture(),n=await f.current()
    change(f)
    assert.notEqual((await f.current()).steerToken,n.steerToken)
    await assert.rejects(f.phone('runNode',send(n)))
    await assert.rejects(f.phone('queue',queue(n)))
    assert.equal(f.writes.length,0)
  }
  const f=fixture(),n=await f.current()
  for(const patch of [{pageId:'other'},{expectedSessionId:'other'},{images:[]},{files:[]},{promptOverride:'/command'},
    {expectedTurnId:f.node.steerTurnId}])await assert.rejects(f.phone('runNode',{...send(n),...patch}))
  await assert.rejects(f.phone('queue',{...queue(n),expectedQueueRevision:6}))
  for(const key of ['imageMeta','fileMeta']){
    f.item[key]=[{name:'fixture'}]
    assert.equal((await f.current()).queueItems,undefined)
    await assert.rejects(f.phone('queue',queue(n)))
    delete f.item[key]
  }
  assert.equal(f.writes.length,0)
})

test('a desktop image lease cannot turn a phone text grant into an upload or strip attachments',async()=>{
  for(const steerImages of [undefined,false,true]){
    const f=fixture()
    Object.assign(f.node,{steerImages,steerAttachments:true})
    f.worker.pasteImages=true
    const n=await f.current()
    assert.equal(n.canSteer,true)
    assert.equal(n.steerImages,undefined)
    const files=[{name:'fixture.txt',dataUrl:'data:text/plain;base64,YQ=='}]
    for(const fields of [{images:[png]},{images:[png],files},{files},{imageMeta:[{name:png.name}]},{fileMeta:[{name:'fixture.txt'}]}]){
      const input={...send(n),...fields}
      const original=structuredClone(input)
      assert.throws(()=>checkBody({name:'mindflow.runNode',input}))
      assert.throws(()=>mobileSteerMutation(f.snap,input,f.device))
      await assert.rejects(f.phone('runNode',input))
      await assert.rejects(f.cloud('runNode',input))
      assert.deepEqual(input,original)
    }
    assert.equal(f.device.sent.size,0)
    assert.deepEqual(f.writes,[])
  }
})

test('stale phone handles cannot send a queued photo or mixed files as plain text',async()=>{
  for(const steerImages of [undefined,false,true]){
    const f=fixture()
    Object.assign(f.node,{steerImages,steerAttachments:true})
    f.worker.pasteImages=true
    f.item.id='q_mobile_'+'a'.repeat(40)
    const input=queue(await f.current())
    f.item.imageMeta=[{name:png.name}]
    for(const fileMeta of [[],[{name:'fixture.txt',size:1}]]){
      f.item.fileMeta=fileMeta
      const before=structuredClone(f.node)
      const current=await f.current()
      assert.equal(current.queueItems,undefined)
      assert.doesNotMatch(JSON.stringify(current),/image-1\.png|fixture\.txt/)
      await assert.rejects(f.cloud('queue',input))
      await assert.rejects(f.phone('queue',input))
      assert.deepEqual(f.node,before)
      assert.deepEqual(f.writes,[])
    }
  }
})
