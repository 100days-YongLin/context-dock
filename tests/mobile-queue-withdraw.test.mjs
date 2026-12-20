import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {mobileAction} from '../context-dock-plugin/src/mobile-actions.mjs'
import {cloudAction} from '../context-dock-plugin/src/mobile-cloud.mjs'
import {checkBody} from '../mindflow-relay/broker.mjs'
import {hubDevices} from '../mindflow-relay/hub-device.mjs'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'

const sid='11111111-1111-8111-8111-111111111111',host='fixture-worker'
const target={pageId:'board',nodeId:'card',expectedSessionId:sid}
const read='mindflow.getSnapshot',queue='mindflow.queue'
const full='  第一行\r\n\t'+('段落  🙂'.repeat(250))+'\n原文结尾  '
const card=s=>s.pages[0].nodes[0]
const body=input=>input?{name:queue,input}:{name:read,input:{}}
const withdraw=n=>({...target,op:'withdraw',expectedQueueRevision:n.queueRevision,itemId:n.queueItems[0].itemId})
function graph() {
  const session={host,agent:'codex',runtime:'direct',orcaSessionId:sid,state:'working'}
  const node={...session,id:'card',sessionHost:host,launchedHost:host,liveState:'working',
    queueRevision:7,queuePaused:true,inputs:[],outputs:[],messageQueue:[full,'保留消息'].map((text,i)=>({
      text,id:'q_fixture_'+i,expectedHost:host,expectedSessionId:sid,imageMeta:[],fileMeta:[],createdAt:i+1}))}
  return {hubMode:'standalone',pages:[{id:'board',nodes:[node]}],orcaSessions:[session],catalog:{hosts:[{id:host,online:true}]}}
}

function fixture() {
  const state=graph(),device={hash:'fixture-device',id:'phone',sent:new Set()},writes=[]
  const f={node:card(state),session:state.orcaSessions[0],writes}
  const call=async(name,input)=>{
    if (name===read) return structuredClone(state)
    assert.equal(name,queue)
    writes.push(input)
    const withdrawn={...f.node.messageQueue.shift(),images:[],files:[]}
    f.node.queueRevision++
    const result={snapshot:structuredClone(state),withdrawn}
    f.change?.(result)
    return result
  }
  f.phone=input=>mobileAction(body(input),'board',call,device)
  f.cloud=input=>cloudAction({pageId:'board',allPages:true,device},body(input),call,{enabled:true})
  return f
}

test('withdraw preserves the full original, never a folded preview or Hub metadata',async()=>{
  const f=fixture()
  const n=card(await f.phone())
  assert.equal(n.queueItems[0].canWithdraw,true)
  assert.equal([...n.queueItems[0].text].length,80)
  assert.doesNotMatch(JSON.stringify(n),/原文结尾|q_fixture_|fixture-worker/)
  const input=withdraw(n)
  checkBody(body(input))
  const result=await f.cloud(input)
  assert.deepEqual(Object.keys(result).sort(),['snapshot','withdrawnText'])
  assert.equal(result.withdrawnText,full)
  assert.deepEqual(f.writes,[{...input,itemId:'q_fixture_0'}])
  assert.deepEqual(card(result.snapshot).queuePreview,['保留消息'])
  assert.doesNotMatch(JSON.stringify(result.snapshot),/原文结尾|q_fixture_|expectedHost/)
  await assert.rejects(f.phone(input))
  assert.equal(f.writes.length,1)
})

test('a fresh projection blocks hidden, failed, delegated and non-text items before mutation',async()=>{
  for (const patch of [{private:true},{hidden:true},{role:'assistant'},{kind:'tool'},{sendError:'failed'},
    {id:'q_mcp_example'},{dispatchedBy:{}},{workflow:true},{supersedesItemId:'old'},
    {imageMeta:[{}]},{fileMeta:[{}]},{files:[{}]},{images:[{}]},{text:full+' token=hidden'},
    {text:full+'\u0000'},{text:full+'\u202e'},{expectedSessionId:'changed'},{expectedHost:'other'}]) {
    const f=fixture(),input=withdraw(card(await f.phone()))
    Object.assign(f.node.messageQueue[0],patch)
    assert.notEqual(card(await f.phone()).queueItems?.[0]?.canWithdraw,true)
    await assert.rejects(f.cloud(input))
    assert.equal(f.writes.length,0)
  }
  const f=fixture(),input=withdraw(card(await f.phone()))
  for (const patch of [{dir:'up'},{text:full},{itemId:'q_fixture_0'},{expectedQueueRevision:'7'},{steer:true}]) {
    assert.throws(()=>checkBody(body({...input,...patch})))
    await assert.rejects(f.phone({...input,...patch}))
  }
  assert.equal(f.writes.length,0)
})

test('withdraw cannot be replayed after a lost reply and never forwards a steering target',async()=>{
  const f=fixture()
  f.node.steerTurnId='fixture-turn'
  const input=withdraw(card(await f.phone()))
  f.change=()=>{ throw Error('lost response') }
  await assert.rejects(f.phone(input),/lost response/)
  await assert.rejects(f.cloud(input),{statusCode:409})
  assert.deepEqual(f.writes,[{...input,itemId:'q_fixture_0'}])
  assert.deepEqual(card(await f.phone()).queuePreview,['保留消息'])
})

test('unconfirmed withdrawals never substitute a preview, another message or a private payload',async()=>{
  for (const change of [r=>delete r.withdrawn,r=>r.withdrawn.id='other',r=>r.withdrawn.text=full.slice(0,80),
    r=>r.withdrawn.private=true,r=>r.withdrawn.files=[{}],r=>r.withdrawn.expectedSessionId='other',
    r=>card(r.snapshot).queueRevision--,r=>card(r.snapshot).messageQueue.push(r.withdrawn)]) {
    const f=fixture(),input=withdraw(card(await f.phone()))
    f.change=change
    await assert.rejects(f.phone(input),{statusCode:409})
    await assert.rejects(f.phone(input))
    assert.equal(f.writes.length,1)
  }
})

test('authenticated relay and real Hub withdraw one working-session item, preserving the paused remainder',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'withdraw-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const state=graph(),token='fixture-hub-auth'
  card(state).workDir=dir
  fs.writeFileSync(path.join(dir,'hub-state.json'),JSON.stringify({pages:state.pages}))
  const {server}=createStandaloneHub({dataDir:dir,authToken:token})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
  const url='http://127.0.0.1:'+server.address().port
  const beat=await fetch(url+'/api/worker/heartbeat',{method:'POST',headers:{authorization:'Bearer '+token},
    body:JSON.stringify({workerId:host,agents:[{...state.orcaSessions[0],updatedAt:Date.now()}],
      capabilities:{nativeOnly:true,orcaAvailable:false,directEngines:{codex:true},accessLimit:true}})})
  assert.equal((await beat.json()).ok,true)
  const file=path.join(dir,'map.json')
  fs.writeFileSync(file,JSON.stringify({url,token,accounts:['alice','bob'].map(username=>({username,pageId:'board'}))}),{mode:0o600})
  const hubs=hubDevices(file,{hasAccount:()=>true,verify:username=>({username})})
  const request=async(input,user='alice')=>(await hubs.get(user).request(body(input),user,AbortSignal.timeout(4000))).output
  const input=withdraw(card(await request()))
  await assert.rejects(request(input,'bob'))
  const result=await request(input)
  assert.deepEqual(Object.keys(result).sort(),['snapshot','withdrawnText'])
  assert.equal(result.withdrawnText,full)
  assert.equal(card(result.snapshot).queuePaused,true)
  assert.deepEqual(card(result.snapshot).queuePreview,['保留消息'])
  await assert.rejects(request(input))
  const stored=JSON.parse(fs.readFileSync(path.join(dir,'hub-state.json')))
  assert.deepEqual(card(stored).messageQueue.map(row=>row.text),['保留消息'])
})

test('a changed queue host hides stale text and fences steering and withdrawal',async()=>{
  const f=fixture()
  Object.assign(f.node,{queuePaused:false,steerTurnId:'fixture-turn'})
  const initial=card(await f.phone())
  assert.equal(initial.canSteer,true)
  f.node.messageQueue[0].expectedHost='previous-worker'
  const current=card(await f.phone())
  assert.deepEqual(current.queuePreview,['保留消息'])
  assert.equal(current.queueFailed,true)
  assert.equal(current.canSteer,undefined)
  assert.equal(current.canQueue,false)
  await assert.rejects(f.cloud(withdraw(initial)),{statusCode:409})
  assert.equal(f.writes.length,0)
})

test('a restricted session cannot expose previews or authorize queue edits',async()=>{
  for (const patch of [{private:true},{hidden:true},{archived:true},{repoHidden:true},{readOnly:true}]) {
    const f=fixture()
    const original=withdraw(card(await f.phone()))
    Object.assign(f.session,patch)
    const current=card(await f.phone())
    assert.deepEqual(current.queuePreview,[])
    assert.equal(current.queueItems,undefined)
    await assert.rejects(f.cloud(original),{statusCode:409})
    await assert.rejects(f.phone({...original,op:'remove'}),{statusCode:409})
    assert.equal(f.writes.length,0)
  }
})

test('withdrawal rechecks the returned node and unique live owner before releasing text',async()=>{
  for (const change of [s=>card(s).private=true,s=>s.orcaSessions[0].hidden=true,
      s=>s.orcaSessions[0].host='other',s=>s.orcaSessions.push({...s.orcaSessions[0]}),
      s=>s.catalog.hosts[0].online=false,s=>card(s).executionPending=true]) {
    const f=fixture()
    const original=withdraw(card(await f.phone()))
    f.change=r=>change(r.snapshot)
    await assert.rejects(f.cloud(original),{statusCode:409})
    await assert.rejects(f.phone(original))
    assert.equal(f.writes.length,1)
  }
})

test('only the Hub may pin a default permission ceiling on a plain queue item',async()=>{
  const f=fixture()
  const row=f.node.messageQueue[0]
  row.accessLimit='default'
  const current=card(await f.phone())
  assert.equal(current.queueItems?.[0].canWithdraw,true)
  assert.doesNotMatch(JSON.stringify(current.queueItems),/accessLimit/)
  const input=withdraw(current)
  for (const accessLimit of ['default','full']) {
    assert.throws(()=>checkBody(body({...input,accessLimit})))
    await assert.rejects(f.cloud({...input,accessLimit}))
  }
  delete row.accessLimit
  await assert.rejects(f.cloud(input))
  row.accessLimit='full'
  assert.equal(card(await f.phone()).queueItems,undefined)
  await assert.rejects(f.cloud(input))
  assert.equal(f.writes.length,0)
  row.accessLimit='default'
  assert.equal((await f.cloud(input)).withdrawnText,full)
  assert.deepEqual(f.writes,[{...input,itemId:row.id}])
})
