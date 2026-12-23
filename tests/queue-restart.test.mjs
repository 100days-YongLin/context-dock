import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createMessageQueue} from '../mindflow-hub/queue.mjs'
import {dashboardProcess} from './isolated-dashboard.mjs'

const ids={pageId:'p',nodeId:'n'}
const input={...ids,op:'enqueue',itemId:'q_client_00001',text:'once'}
function temp(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'queue-restart-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}
function fixture(t) {
  const dir=temp(t)
  let state={pages:[{id:'p',nodes:[{id:'n'},{id:'other'}]}]}
  const read=()=>structuredClone(state)
  const save=fn=>state=fn(read())
  const calls=[]
  const open=overrides=>createMessageQueue({dir,read,save,send:async(_,id)=>calls.push(id),...overrides})
  return {open,read,save,calls,node:()=>read().pages[0].nodes[0]}
}

for (const action of ['sendNow','withdraw','remove']) test('delayed enqueue cannot resurrect an item after '+action+' and restart',async t=>{
  const {open,node,calls,read}=fixture(t)
  const queue=open()
  await queue.mutate(input)
  await queue.mutate({...input,op:action})
  const restarted=open()
  await restarted.mutate(input)
  await restarted.deliver(input)
  assert.deepEqual(calls,action==='sendNow'?[input.itemId]:[])
  assert.equal(node().messageQueue.length,0)
  assert.doesNotMatch(JSON.stringify(read()),/once/)
  await assert.rejects(restarted.mutate({...input,nodeId:'other'}),/占用/)
})

test('two writers observing the same old graph cannot append duplicate IDs',async t=>{
  const {open,node,read}=fixture(t)
  const old=read()
  const other=open({read:()=>structuredClone(old)})
  await open().mutate(input)
  await other.mutate(input)
  assert.equal(node().messageQueue.length,1)
  assert.equal(node().queueRevision,1)
})

test('a delayed retry of the previous message cannot release a stopped queue',async t=>{
  const {open,node,calls}=fixture(t)
  const q=open()
  const later={...input,itemId:'q_client_00002',text:'later'}
  await q.mutate(input)
  await q.deliver(input)
  calls.length=0
  await q.mutate(later)
  q.setPaused(ids,true)
  const next=open()
  await next.mutate(input)
  await next.deliver(later)
  assert.equal(node().queuePaused,true)
  assert.deepEqual(calls,[])
  await next.mutate({...ids,op:'resume'})
  await next.deliver(later)
  assert.deepEqual(calls,[later.itemId])
})

test('overlapping consumers and a lost receipt leave one protected attempt',async t=>{
  const {open,node,calls}=fixture(t)
  const gate=Promise.withResolvers()
  const first=open({send:async()=>{calls.push('attempt');await gate.promise;throw Error('timeout')}})
  await first.mutate(input)
  const sending=assert.rejects(first.deliver(input),/timeout/)
  await assert.rejects(open().deliver(input),/正在发送/)
  gate.resolve()
  await sending
  const restarted=open()
  await restarted.mutate({...ids,op:'resume'})
  await restarted.deliver(input)
  assert.ok(node().messageQueue[0].sendError)
  assert.deepEqual(calls,['attempt'])
})

test('local Dashboard drains a restored root queue without an open tab or bot',async t=>{
  await dashboardProcess(t,'queue')
})

test('enqueue and withdraw while paused cannot release the older head, even after restart',async t=>{
  const {open,node,calls}=fixture(t)
  const later={...input,itemId:'q_client_00002',text:'later'}
  const queue=open()
  await queue.mutate(input)
  queue.setPaused(ids,true)
  await queue.mutate(later)
  assert.equal((await queue.mutate({...later,op:'withdraw'})).text,'later')
  await open().deliver(input)
  assert.equal(node().queuePaused,true)
  assert.deepEqual(calls,[])
  await open().mutate({...ids,op:'resume'})
  await open().deliver(input)
  assert.deepEqual(calls,[input.itemId])
})

test('an automatic local drain never sends a same-length changed attachment even with a warm cache',async t=>{
  const {png,gif}=await import('./photo-fixture.mjs')
  const {open,node,calls}=fixture(t)
  const dir=temp(t)
  const q=open({dir})
  await q.mutate({...input,images:[png,gif]})
  const file=path.join(dir,input.itemId+'.json')
  const stored=JSON.parse(fs.readFileSync(file))
  stored.images[0]={...gif,name:png.name}
  fs.writeFileSync(file,JSON.stringify(stored))
  await assert.rejects(q.deliver(input),/附件缺失或损坏/)
  await assert.rejects(q.mutate({...input,op:'withdraw'}),/附件缺失或损坏/)
  assert.deepEqual(calls,[])
  assert.equal(node().messageQueue[0].id,input.itemId)
  assert.ok(fs.existsSync(file))
})
