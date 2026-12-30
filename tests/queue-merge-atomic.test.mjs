import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {createHash} from 'node:crypto'
import {createMessageQueue} from '../mindflow-hub/queue.mjs'
import {claimDispatch} from '../mindflow-hub/mindflow-lock.mjs'
import {png} from './photo-fixture.mjs'

const sid='11111111-1111-8111-8111-111111111111'
const target={pageId:'p',nodeId:'n',expectedSessionId:sid}
const merge={...target,op:'merge',expectedQueueRevision:2}
const item=(n,extra={})=>({...target,op:'enqueue',itemId:'q_client_000'+n,text:'text '+n,...extra})
const photo=n=>({...png,name:'image-'+n+'.png'})
const file=n=>({name:n+'.txt',dataUrl:'data:text/plain;base64,'+Buffer.from(String(n)).toString('base64')})
function mobile(n,extra={}) {
  const requestId='mobile:fixture:'+n
  return item(n,{requestId,itemId:'q_mobile_'+createHash('sha256').update(requestId).digest('hex').slice(0,40),...extra})
}
function fixture(t,hub=true) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'merge-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  let state={pages:[{id:'p',nodes:[{id:'n',host:'book',runtime:'direct',agent:'codex',orcaSessionId:sid,prompt:'draft'}]}]}
  const read=()=>structuredClone(state)
  const node=()=>state.pages[0].nodes[0]
  const save=fn=>state=fn(read())
  const sent=[]
  const open=opts=>createMessageQueue({hub,read,save,dir,send:async(...a)=>sent.push(a),...opts})
  const disk=()=>Object.fromEntries(fs.readdirSync(dir).map(n=>[n,fs.readFileSync(path.join(dir,n),'utf8')]))
  return {dir,read,node,open,save,sent,disk}
}

for (const hub of [false,true]) test('atomic merge preserves displayed order, attachments, pause and draft / '+hub,async t=>{
  const {node,open,sent,disk}=fixture(t,hub)
  let narrow=false
  const q=open({queueLimited:()=>narrow})
  const inputs=[1,2].map(n=>item(n,{images:[photo(n)],files:[file(n)]}))
  await q.mutate(inputs[0])
  narrow=hub
  await q.mutate(inputs[1])
  narrow=false
  await q.mutate({...target,op:'reorder',itemId:inputs[1].itemId,toIndex:0})
  q.setPaused(target,true)
  node().queueFailure='failure-key'
  const request={...merge,expectedQueueRevision:4}
  await q.mutate(request)
  assert.equal(node().queueRevision,5)
  assert.equal(node().prompt,'draft')
  assert.equal(node().queuePaused,true)
  assert.equal(node().queueFailure,'failure-key')
  const [result]=node().messageQueue
  assert.equal(result.text,'text 2\n\ntext 1')
  assert.ok(!inputs.some(x=>x.itemId===result.id))
  assert.equal(result.accessLimit,hub?'default':undefined)
  assert.deepEqual(Object.keys(disk()),[result.id+'.json'])
  await assert.rejects(open().mutate(request))
  for (const input of inputs) await open().mutate(input)
  assert.equal(node().messageQueue.length,1)
  assert.equal(node().queueRevision,5)
  assert.deepEqual(sent,[])
  const withdrawn=await open().mutate({...target,op:'withdraw',itemId:result.id})
  assert.deepEqual(withdrawn.images,[photo(2),photo(1)])
  assert.deepEqual(withdrawn.files,[file(2),file(1)])
  assert.deepEqual(disk(),{})
})

test('mobile retries after merge never enqueue or dispatch again and image delivery uses a fresh identity',async t=>{
  const {node,open,sent}=fixture(t)
  const originals=[mobile(1,{images:[png]}),mobile(2)]
  for (const entry of originals) await open().mutateHub(entry)
  await open().mutateHub(merge)
  const [merged]=node().messageQueue
  assert.equal(merged.expectedSessionId,sid)
  assert.equal(merged.expectedHost,'book')
  for (const entry of originals) {
    const r=await open().mutateHub(entry)
    assert.equal(r.dispatchQueued,false)
    assert.equal(r.dispatchReplay,'withdrawn')
    assert.equal(open().claimDelegation({...entry,promptOverride:entry.text}).replay,'withdrawn')
    await assert.rejects(open().mutateHub({...entry,text:'changed'}))
  }
  assert.equal(sent.length,0)
  await open().deliver({...target,itemId:merged.id})
  assert.equal(sent.length,1)
  assert.equal(sent[0][0].promptOverride,'text 1\n\ntext 2')
  assert.deepEqual(sent[0][0].images,[png])
  assert.match(sent[0][0].requestId,/^mobile:/)
  assert.ok(!originals.some(x=>x.requestId===sent[0][0].requestId))
  assert.equal(node().messageQueue.length,0)
})

test('failed graph commit or locked second item leaves originals and receipts intact',async t=>{
  const {open,node,dir,read,disk}=fixture(t)
  const q=open()
  await q.mutate(item(1,{images:[png]}))
  await q.mutate(item(2,{files:[file(2)]}))
  const before=read(),files=disk()
  const release=claimDispatch(dir,null,node().messageQueue[1].id)
  try {await assert.rejects(q.mutate(merge),/正在发送/)} finally {release()}
  assert.deepEqual(read(),before)
  assert.deepEqual(disk(),files)
  const failed=open({save:fn=>{fn(before);throw Error('disk full')}})
  await assert.rejects(failed.mutate(merge),/disk full/)
  assert.deepEqual(read(),before)
  assert.deepEqual(disk(),files)
  await q.mutate(merge)
  assert.equal(node().messageQueue.length,1)
})

test('rejects stale transaction, changed binding, non-user content and unresolved dispatches',async t=>{
  const {open,node,read,save}=fixture(t)
  const q=open()
  await q.mutate(item(1))
  await q.mutate(item(2))
  const before=read()
  for (const patch of [{itemId:item(1).itemId},{expectedSessionId:''},{expectedQueueRevision:'2'},
    {expectedQueueRevision:undefined},{expectedQueueRevision:1},{images:[]},{answerQuestion:true}]) {
    await assert.rejects(q.mutate({...merge,...patch}))
    assert.deepEqual(read(),before)
  }
  for (const patch of [{expectedHost:'other'},{expectedSessionId:undefined},{expectedSessionId:'other'},
    {id:item(1).itemId},{sendError:'uncertain'},{deliveryState:'sending'},{role:'assistant'},
    {kind:'question'},{questionId:'question'},{answerQuestion:true},{workflow:true},{questionRelay:true},
    {subagentLaunch:true},{targetWorkDir:'elsewhere'},{dispatchedBy:{}},{id:'q_mcp_test'},
    {accessLimit:'full'},{text:'/goal pause'},{text:'【后台浏览器 · 仅本轮】'},{text:'x'.repeat(12000)}]) {
    save(()=>structuredClone(before))
    Object.assign(node().messageQueue[1],patch)
    const unchanged=read()
    await assert.rejects(q.mutate(merge))
    assert.deepEqual(read(),unchanged)
  }
  save(()=>structuredClone(before))
  const racing=open({read:()=>structuredClone(before)})
  node().queueRevision++
  await assert.rejects(racing.mutateHub(merge),/变化/)
  assert.equal(node().messageQueue.length,2)
})

test('attachments cannot disappear, change bytes or overflow while the cache is warm or after restart',async t=>{
  const {open,dir,node,read,disk}=fixture(t)
  const q=open()
  const second=item(2,{files:[file(2)]})
  await q.mutate(item(1))
  await q.mutate(second)
  const path2=path.join(dir,second.itemId+'.json')
  const original=fs.readFileSync(path2)
  const before=read()
  for (const data of [null,'broken',JSON.stringify({images:[],files:[{...file(3),name:'2.txt'}]})]) {
    if (data===null) fs.unlinkSync(path2)
    else fs.writeFileSync(path2,data)
    const files=disk()
    await assert.rejects(q.mutate(merge),/附件/)
    await assert.rejects(open().mutate(merge),/附件/)
    assert.deepEqual(read(),before)
    assert.deepEqual(disk(),files)
  }
  fs.writeFileSync(path2,original)
  await q.mutate(item(3,{files:Array(8).fill(file(3))}))
  const files=disk()
  await assert.rejects(q.mutate({...merge,expectedQueueRevision:3}),/附件/)
  assert.equal(node().messageQueue.length,3)
  assert.deepEqual(disk(),files)
})

test('attachment-only rows retain separators and aggregate image limits are enforced',async t=>{
  const {open,node,read}=fixture(t)
  const q=open()
  await q.mutate(item(1,{text:'',images:[png]}))
  await q.mutate(item(2,{images:Array(10).fill(png)}))
  const before=read()
  await assert.rejects(q.mutate(merge),/图片/)
  assert.deepEqual(read(),before)
  await q.mutate({...target,op:'remove',itemId:item(2).itemId})
  await q.mutate(item(3))
  await q.mutate({...merge,expectedQueueRevision:4})
  assert.equal(node().messageQueue[0].text,'\n\ntext 3')
})

test('repeated merges retire every old ID, including server IDs, and keep the strictest limit',async t=>{
  const {node,open,sent,disk}=fixture(t)
  const first=item(1,{itemId:undefined,images:[png]})
  await open({queueLimited:()=>true}).mutate(first)
  first.itemId=node().messageQueue[0].id
  await open().mutate(item(2))
  await open().mutateHub(merge)
  const old=node().messageQueue[0]
  await open().mutate(item(3))
  await open().mutateHub({...merge,expectedQueueRevision:4})
  await open().mutate(first)
  await open().mutate(item(2))
  await open().mutate(item(4,{itemId:old.id}))
  await open().deliver({...target,itemId:old.id})
  assert.deepEqual(sent,[])
  assert.equal(node().queueRevision,5)
  assert.equal(node().messageQueue.length,1)
  const [latest]=node().messageQueue
  assert.equal(latest.text,'text 1\n\ntext 2\n\ntext 3')
  assert.equal(latest.accessLimit,'default')
  assert.deepEqual(Object.keys(disk()),[latest.id+'.json'])
})

test('a real in-flight queue send excludes merge in both local handles',async t=>{
  const {open,read}=fixture(t)
  const started=Promise.withResolvers(),finished=Promise.withResolvers()
  const q=open({send:()=>{started.resolve();return finished.promise}})
  await q.mutate(item(1))
  await q.mutate(item(2))
  const pending=q.deliver(item(1))
  await started.promise
  try {
    const before=read()
    for (const handle of [q,open()]) await assert.rejects(handle.mutate({...merge,expectedQueueRevision:3}))
    assert.deepEqual(read(),before)
  } finally {
    finished.resolve()
    await pending
  }
})

test('incompatible phone and desktop attachments fail closed without altering privileges or sidecars',async t=>{
  const {open,read,disk}=fixture(t)
  await open().mutateHub(mobile(1,{images:[png]}))
  await open().mutateHub(item(2,{files:[file(2)]}))
  const before=read(),sidecars=disk()
  await assert.rejects(open().mutateHub(merge))
  assert.deepEqual(read(),before)
  assert.deepEqual(disk(),sidecars)
})

for(const hub of [true,false]) test('failure hold belongs to the observed backlog / '+hub,async t=>{
  const {node,open,sent,read}=fixture(t,hub)
  const q=open(),failed={state:'failed',failureKey:'old'}
  await q.mutate(item(1))
  const stale=read().pages[0].nodes[0]
  await q.mutate(item(2))
  q.guardFailure(target,stale,failed)
  assert.ok(!node().queuePaused)
  q.guardFailure(target,node(),failed)
  assert.ok(node().queuePaused)
  await q.mutate({...target,op:'remove',itemId:item(1).itemId})
  assert.ok(node().queuePaused)
  await q.mutate({...target,op:'withdraw',itemId:item(2).itemId})
  assert.ok(!node().queuePaused && !node().queueFailure && !node().queueResumeKey)
  await q.mutate(item(3))
  assert.ok(!node().queuePaused)
  assert.ok(q.guardFailure(target,node(),failed))
  assert.ok(node().queuePaused)
  assert.equal(sent.length,0)
})
