import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {setTimeout as wait} from 'node:timers/promises'
import {createMessageQueue} from '../mindflow-hub/queue.mjs'
import {dispatchQueueInput} from '../mindflow-hub/parents.mjs'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {callTeamTool} from '../context-dock-plugin/src/team-tools.mjs'

const target={pageId:'p',nodeId:'child',expectedSessionId:'child-session'}
const sender={nodeId:'parent',sessionId:'parent-session'}
const idle={orcaSessionId:target.expectedSessionId,state:'done'}
const entry=(requestId,supersedesRequestId)=>dispatchQueueInput({...target,requestId,supersedesRequestId,
  promptOverride:'same fixture'},sender)
function fixture(send=async()=>assert.fail('unexpected send')) {
  const parent={id:sender.nodeId,orcaSessionId:sender.sessionId}
  const child={id:target.nodeId,title:'writer',parentId:parent.id,host:'worker',launchedHost:'worker',
    orcaSessionId:target.expectedSessionId,agent:'codex',model:'default',inputs:[],outputs:[]}
  const state={pages:[{id:'p',nodes:[parent,child]}]}
  const queue=createMessageQueue({hub:true,read:()=>state,save:fn=>fn(state),send})
  return {state,child,parent,queue}
}

test('MCP pins both busy and idle target sessions and rejects a rebind before enqueue',async()=>{
  for (const liveState of ['working','done']) {
    const {child,state,queue}=fixture()
    child.liveState=liveState
    const dispatch=async(name,input)=>{
      if (name==='mindflow.getSnapshot') return structuredClone(state)
      assert.equal(input.expectedSessionId,target.expectedSessionId)
      child.orcaSessionId='different'
      if (name==='mindflow.queue') return queue.mutateHub(input)
      return queue.claimDelegation(input,input.dispatchedBy)
    }
    await assert.rejects(callTeamTool(dispatch,'dispatch_to_child_agent',
      {role:'writer',requestId:'unique',prompt:'fixture'},{nodeId:'parent'}),/会话已切换/)
    assert.equal(child.messageQueue,undefined)
    assert.equal(state.queueReceipts,undefined)
  }
})

test('only an explicit replacement retires a proven unsent item and recovery is draft-only',async()=>{
  const {queue,state,child}=fixture(async()=>{throw Object.assign(Error('fixture'),{notSent:true})})
  const old=entry('old')
  await queue.mutate(old)
  await assert.rejects(queue.deliver(old))
  assert.equal(child.messageQueue[0].deliveryState,'notSent')
  await queue.mutate(entry('independent'))
  assert.equal(queue.reconcile(target,idle),false)
  await queue.mutate(entry('replacement','old'))
  assert.equal(queue.reconcile(target,idle),true)
  assert.deepEqual(child.messageQueue.map(i=>i.id),[entry('independent').itemId,entry('replacement').itemId])
  const revision=child.queueRevision
  assert.equal(queue.reconcile(target,idle),false)
  assert.equal((await queue.mutateHub(old)).dispatchReplay,'archived')
  assert.equal(Object.values(state.queueReceipts).find(r=>r.archive).archive.reason,'superseded')
  const recover={...target,itemId:old.itemId,op:'recoverArchived'}
  assert.equal((await queue.mutate(recover)).text,old.text)
  await assert.rejects(queue.mutate({...recover,expectedSessionId:'other'}))
  assert.equal(child.queueRevision,revision)
  assert.equal(child.messageQueue.length,2)
})

test('ambiguous delivery, legacy failures, question, pause, attachments, users and cross-session remain intact',async()=>{
  for (const patch of [
    {live:{hasPendingQuestion:true}},{live:{pendingApproval:true}},{live:{state:'working'}},
    {node:{queuePaused:true}},{node:{sessionBlocked:true}},{node:{queueFailure:'manual'}},
    {node:{recovery:{}}},{node:{orcaSessionId:'other'}},{item:{expectedHost:'other'}},
    {item:{imageMeta:[{}]}},{item:{fileMeta:[{}]}},{item:{questionId:'q'}},
    {item:{expectedSessionId:undefined}},{item:{sendError:'fixture'}},{unknown:true},
    {item:{deliveryState:'sending'}},{item:{dispatchedBy:undefined}},{item:{id:'q_user123'}}
  ]) {
    const {queue,state,child,parent}=fixture(async()=>{throw Error('uncertain')})
    const old=entry('old')
    await queue.mutate(old)
    if (patch.unknown) await assert.rejects(queue.deliver(old))
    Object.assign(child,patch.node)
    Object.assign(child.messageQueue[0],patch.item)
    parent.orcaSessionId='changed'
    const before=structuredClone(state)
    assert.equal(queue.reconcile(target,{...idle,...patch.live}),false)
    assert.deepEqual(state,before)
  }
})

test('Hub archives a stale sender on a verified idle heartbeat without delivering or exposing the archive',async t=>{
  const {queue,state,parent}=fixture()
  const old=entry('stale')
  await queue.mutate(old)
  parent.orcaSessionId='new-parent'
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'delegation-'))
  const file=path.join(dir,'hub-state.json')
  fs.writeFileSync(file,JSON.stringify(state))
  const {server,buildSnapshot}=createStandaloneHub({dataDir:dir,authToken:'fixture'})
  t.after(()=>{server.closeAllConnections();server.close();fs.rmSync(dir,{recursive:true,force:true})})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const beat=async agent=>{
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/worker/heartbeat',{
      method:'POST',headers:{authorization:'Bearer fixture'},body:JSON.stringify({workerId:'worker',agents:[agent]})})
    const out=await res.json()
    assert.ok(out.ok)
    assert.deepEqual(out.jobs,[])
  }
  const read=()=>JSON.parse(fs.readFileSync(file))
  await beat({...idle,hasPendingQuestion:true})
  assert.equal(read().pages[0].nodes[1].messageQueue.length,1)
  await beat(idle)
  for(let i=0;i<60 && read().pages[0].nodes[1].messageQueue.length;i++) await wait(50)
  assert.equal(read().pages[0].nodes[1].messageQueue.length,0)
  const record=Object.values(read().queueReceipts)[0]
  assert.equal(record.archive.item.id,old.itemId)
  assert.equal(record.archive.reason,'sourceChanged')
  assert.doesNotMatch(JSON.stringify(buildSnapshot()),/same fixture/)
  await beat(idle)
})

test('changing the parent before Worker claim prevents delivery and leaves a recoverable archive',async t=>{
  const {queue,state}=fixture()
  const old=entry('late')
  await queue.mutate(old)
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'delegation-claim-'))
  const file=path.join(dir,'hub-state.json')
  fs.writeFileSync(file,JSON.stringify(state))
  const {server}=createStandaloneHub({dataDir:dir,authToken:'fixture'})
  t.after(()=>{server.closeAllConnections();server.close();fs.rmSync(dir,{recursive:true,force:true})})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const api=async(route,body)=>{
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/worker/'+route,{
      method:body?'POST':'GET',headers:{authorization:'Bearer fixture'},body:JSON.stringify(body),
      signal:AbortSignal.timeout(3000)})
    const result=await res.json()
    assert.ok(result.ok)
    return result
  }
  const read=()=>JSON.parse(fs.readFileSync(file))
  const beat=()=>api('heartbeat',{workerId:'worker',agents:[idle]})
  assert.deepEqual((await beat()).jobs,[])
  assert.equal((await api('activity?workerId=worker')).unclaimed,1)
  const changed=read()
  changed.pages[0].nodes[0].orcaSessionId='changed-before-claim'
  fs.writeFileSync(file,JSON.stringify(changed))
  assert.deepEqual((await beat()).jobs,[])
  for (let i=0;i<50 && read().pages[0].nodes[1].messageQueue.length;i++) {
    await wait(15)
    assert.deepEqual((await beat()).jobs,[])
  }
  const record=Object.values(read().queueReceipts)[0]
  assert.equal(record.status,'archived')
  assert.equal(record.archive.item.deliveryState,'notSent')
  assert.equal((await api('activity?workerId=worker')).pendingMutations,0)
})

test('a concurrent rebind rejects both reservation and insertion inside the write transaction',async()=>{
  for (const immediate of [true,false]) {
    const {state,child}=fixture()
    const queue=createMessageQueue({hub:true,read:()=>structuredClone(state),save:fn=>{
      child.orcaSessionId='changed-before-write'
      fn(state)
    }})
    if (immediate) assert.throws(()=>queue.claimDelegation({...target,promptOverride:'x',requestId:'x'},sender),/会话已切换/)
    else await assert.rejects(queue.mutateHub(entry('old')),/会话已切换/)
    assert.equal(child.messageQueue,undefined)
    assert.equal(state.queueReceipts,undefined)
  }
})

test('MCP supplies a reusable id to legacy callers and preserves explicit replacement intent',async()=>{
  const {state,queue,child}=fixture()
  child.liveState='working'
  const dispatch=async(name,input)=>{
    if (name==='mindflow.getSnapshot') return structuredClone(state)
    assert.equal(name,'mindflow.queue')
    return {...await queue.mutateHub(input),snapshot:structuredClone(state)}
  }
  const submit=options=>callTeamTool(dispatch,'dispatch_to_child_agent',
    {role:'writer',prompt:'fixture',...options},{nodeId:'parent'})
  const first=await submit()
  assert.ok(first.requestId)
  await submit({requestId:first.requestId})
  assert.equal(child.messageQueue.length,1)
  await submit({requestId:'changed',supersedesRequestId:first.requestId})
  assert.equal(child.messageQueue.length,2)
  assert.equal(queue.reconcile(target,idle),true)
  assert.equal((await submit({requestId:first.requestId})).dispatchReplay,'archived')
  assert.equal(child.messageQueue.length,1)
  child.orcaSessionId='other'
  await assert.rejects(submit({requestId:'changed',supersedesRequestId:first.requestId}),/其他会话/)
})
