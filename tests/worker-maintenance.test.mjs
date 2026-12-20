import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {workerTransport} from '../mindflow-hub/direct-worker-transport.mjs'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'

test('graceful stop refuses new work and retries only the original mutation receipt',async t=>{
  const posts=[]
  let stopped=false,runs=0
  t.mock.method(globalThis,'fetch',async(url,{body})=>{
    posts.push(body)
    if (posts.length===1) {
      stopped=true
      transport.drain()
      throw Error('lost response')
    }
    return Response.json({ok:true})
  })
  const transport=workerTransport({hubUrl:'https://fixture.invalid',workerId:'mock',headers:()=>({}),
    stopped:()=>stopped,execute:async job=>{
      runs++
      assert.deepEqual(transport.activity(),{executing:1,unacknowledged:0})
      await transport.reply(job,{ok:true,result:{delivery:'confirmed'}})
    }})
  const job={type:'runNode',jobId:'fixture'}
  const result=transport.accept(job)
  assert.equal(transport.activity().unacknowledged,1)
  await transport.accept({...job,jobId:'other'})
  await result
  assert.equal(runs,1)
  assert.equal(posts.length,2)
  assert.equal(posts[0],posts[1])
  assert.deepEqual(transport.activity(),{executing:0,unacknowledged:0})
})

test('a late unmatched receipt is not counted as confirmed and cannot retrigger execution',async t=>{
  let runs=0
  t.mock.method(globalThis,'fetch',async()=>Response.json({ok:true,matched:false}))
  const transport=workerTransport({hubUrl:'https://fixture.invalid',workerId:'mock',headers:()=>({}),
    stopped:()=>false,execute:async job=>{
      runs++
      await transport.reply(job,{ok:true})
    }})
  const job={jobId:'expired',type:'direct:runNode'}
  await transport.accept(job)
  await transport.accept(job)
  assert.equal(runs,1)
  assert.deepEqual(transport.activity(),{executing:0,unacknowledged:1})
})

test('maintenance inspection is authenticated and distinguishes queued, claimed and acknowledged jobs',async t=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'worker-maint-'))
  const file=path.join(dataDir,'hub-state.json')
  fs.writeFileSync(file,JSON.stringify({version:2,activePageId:'p',pages:[{id:'p',nodes:[
    {id:'a',host:'one',launchedHost:'one',agent:'codex',model:'default',orcaSessionId:'private-sid'},
    {id:'b',host:'one',launchedHost:'one',agent:'codex',model:'default',orcaSessionId:'paused',
      queuePaused:true,sessionBlocked:true,messageQueue:[{id:'item',text:'private-body'}]}
  ]}]}))
  const {server}=createStandaloneHub({dataDir,authToken:'fixture'})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close();fs.rmSync(dataDir,{recursive:true,force:true})})
  const call=(url,body,auth=true)=>fetch('http://127.0.0.1:'+server.address().port+'/api/'+url,{
    method:body?'POST':'GET',body:JSON.stringify(body),headers:auth?{authorization:'Bearer fixture'}:{},
    signal:AbortSignal.timeout(3000)})
  const pathName='worker/activity?workerId=one'
  const inspect=async()=>{
    const before=fs.readFileSync(file)
    const res=await call(pathName)
    const data=await res.json()
    assert.equal(res.status,200)
    assert.equal(res.headers.get('cache-control'),'no-store')
    assert.doesNotMatch(JSON.stringify(data),/private-|jobId|fixture|prompt|sessionId/)
    assert.deepEqual(before,fs.readFileSync(file))
    return data
  }
  const beat=async(workerId,activity)=> (await call('worker/heartbeat',{workerId,activity,agents:
    workerId==='one'?[{orcaSessionId:'private-sid',state:'done'},{orcaSessionId:'paused',state:'failed'}]:[]})).json()
  assert.equal((await call(pathName,undefined,false)).status,401)
  assert.equal((await call(pathName)).status,404)
  await beat('one')
  await beat('other',{executing:4,unacknowledged:5})
  const first=await inspect()
  assert.equal(first.worker,null)
  assert.equal(first.paused,1)
  assert.equal(first.blocked,1)
  assert.equal(first.messages,1)
  assert.equal(first.awaitingResult,0)
  const run=call('request',{name:'mindflow.runNode',input:{pageId:'p',nodeId:'a',promptOverride:'private-body'}})
  let queued
  for (let n=0;n<30;n++) {
    queued=await inspect()
    if (queued.unclaimed) break
  }
  assert.equal(queued.unclaimed,1)
  assert.equal(queued.awaitingResult,0)
  const [job]=(await beat('one',{executing:1,unacknowledged:2,prompt:'private-body'})).jobs
  const sent=await inspect()
  assert.equal(sent.unclaimed,0)
  assert.equal(sent.awaitingResult,1)
  assert.equal(sent.pendingMutations,1)
  assert.deepEqual(sent.worker,{executing:1,unacknowledged:2})
  const reply=async(workerId,jobId)=>(await (await call('worker/result',{workerId,jobId,ok:true,
    result:{orcaSessionId:'private-sid',delivery:'confirmed',workerId}})).json()).matched
  assert.equal(await reply('one',job.jobId),true)
  assert.equal((await (await run).json()).ok,true)
  assert.equal(await reply('one',job.jobId),true)
  assert.equal(await reply('other',job.jobId),false)
  assert.equal(await reply('one','expired'),false)
  const finished=await inspect()
  assert.equal(finished.awaitingResult,0)
  assert.equal(finished.pendingMutations,0)
  assert.equal(finished.activeAgents,1)
  await beat('one',{executing:-1,unacknowledged:0})
  assert.equal((await inspect()).worker,null)
  await beat('one',{executing:0,unacknowledged:0})
  assert.deepEqual((await inspect()).worker,{executing:0,unacknowledged:0})
  await beat('one')
  assert.equal((await inspect()).worker,null)
})
