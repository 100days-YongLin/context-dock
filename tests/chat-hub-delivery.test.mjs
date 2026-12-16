import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
process.env.ORCA_CLI_COMMAND='/nonexistent/orca'
process.env.CONTEXT_DOCK_DISABLE_ORCA_DB='1'
const {callRemoteHubIfEnabled}=await import('../context-dock-plugin/src/action-router.mjs')

const run='mindflow.runNode'
const queue='mindflow.queue'
const input={pageId:'p',nodeId:'n',promptOverride:'fixture text'}
const refused=()=>new TypeError('fetch failed',{cause:Object.assign(Error('private-host'),{code:'ECONNREFUSED',syscall:'connect'})})
function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'chat-bridge-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const connect=hubUrl=>fs.writeFileSync(path.join(dir,'remote-hub.json'),JSON.stringify({hubUrl,enabled:true,token:'fixture',workerId:'dashboard',workerName:'fixture'}))
  async function listen(server) {
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    t.after(()=>{ server.closeAllConnections(); server.close() })
    const url='http://127.0.0.1:'+server.address().port
    connect(url)
    return url
  }
  const send=(name=run,data=input)=>callRemoteHubIfEnabled(dir,name,data,{clientOnly:true})
  return {dir,listen,connect,send}
}

function images() {
  return [3,3,2].map(size=>{
    const bytes=Buffer.alloc(size*1024*1024)
    bytes.write('89504e470d0a1a0a',0,'hex')
    return {dataUrl:'data:image/png;base64,'+bytes.toString('base64')}
  })
}

test('Dashboard, bridge and Hub accept three synthetic images at the combined limit', async t=>{
  const {listen,dir}=fixture(t)
  const env=process.env
  process.env={...env,HOME:dir,CONTEXT_DOCK_VAULT:dir,ORCA_USER_DATA_PATH:path.join(dir,'profile')}
  t.after(()=>{process.env=env})
  const {ensureDashboardServer,stopDashboardServer}=await import('../context-dock-plugin/src/dashboard-server.mjs')
  const {stopEmbeddedRemoteWorker}=await import('../context-dock-plugin/src/remote-hub-bridge.mjs')
  const node={id:'n',title:'demo',host:'mock',agent:'codex',inputs:[],outputs:[],orcaSessionId:'demo'}
  fs.writeFileSync(path.join(dir,'hub-state.json'),JSON.stringify({activePageId:'p',pages:[{id:'p',nodes:[node]}]}))
  const {server}=createStandaloneHub({dataDir:dir,authToken:'fixture'})
  const url=await listen(server)
  const api=async(route,body)=>{
    const r=await fetch(url+'/api/worker/'+route,{method:body?'POST':'GET',headers:{Authorization:'Bearer fixture',
      'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(8000)})
    const data=await r.json()
    assert.equal(data.ok,true,data.error)
    return data
  }
  await api('heartbeat',{workerId:'mock',capabilities:{pasteImages:true},agents:[{orcaSessionId:'demo',state:'done'}]})
  const payload={...input,images:images()}
  t.diagnostic('request bytes='+Buffer.byteLength(JSON.stringify({name:run,input:payload})))
  const dashboard=await ensureDashboardServer({preferredPort:0,onMountChange(){}})
  t.after(()=>{stopEmbeddedRemoteWorker();stopDashboardServer()})
  const pending=fetch(dashboard.url+'/api/request',{method:'POST',headers:{origin:dashboard.url,'Content-Type':'application/json'},
    body:JSON.stringify({name:run,input:payload}),signal:AbortSignal.timeout(10000)}).then(res=>res.json())
  const {jobs}=await api('poll?workerId=mock')
  assert.equal(jobs.length,1)
  assert.equal(jobs[0].payload.node.orcaSessionId,'demo')
  assert.equal(jobs[0].payload.images.length,3)
  await api('result',{jobId:jobs[0].jobId,result:{delivery:'confirmed',workerId:'mock',orcaSessionId:'demo'}})
  const receipt=await pending
  assert.equal(receipt.ok,true,receipt.error)
  assert.equal(receipt.output.hubMode,'remote-bridged')
  assert.equal(receipt.output.pages[0].nodes[0].id,'n')
})

test('a lost acknowledgement after the entire upload never replays the POST',async t=>{
  const {listen,send}=fixture(t)
  let posts=0,bytes=0
  await listen(http.createServer(async(req)=>{
    posts++
    for await (const data of req) bytes+=data.length
    req.socket.destroy()
  }))
  const payload={...input,images:images()}
  await assert.rejects(send(run,payload),/结果未确认.*核对.*避免重复/)
  assert.equal(bytes,Buffer.byteLength(JSON.stringify({name:run,input:payload})))
  assert.equal(posts,1)
})

test('only a connection refusal before send permits one reconnect',async t=>{
  const {connect,send}=fixture(t)
  connect('https://fixture.invalid')
  let attempts=0
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(options.redirect,'error')
    assert.equal(JSON.parse(options.body).input.promptOverride,input.promptOverride)
    if (++attempts!==2) throw refused()
    return Response.json({ok:true,output:{pages:[]}})
  })
  assert.deepEqual((await send()).pages,[])
  assert.equal(attempts,2)
  await assert.rejects(send(),/Hub.*拒绝.*未发送/)
  assert.equal(attempts,4)
})

test('ambiguous errors, malformed receipts and explicit rejection never cause fallback or retry',async t=>{
  const {connect,send}=fixture(t)
  connect('https://fixture.invalid')
  let reply,calls=0
  t.mock.method(globalThis,'fetch',async()=>{calls++;return reply()})
  for (const [name,respond,pattern] of [
    [run,()=>{throw new TypeError('fetch failed',{cause:new AggregateError([refused().cause,Error('ambiguous')])})},/结果未确认/],
    [run,()=>{throw Object.assign(Error('private-host'),{cause:{code:'ECONNRESET'}})},/结果未确认/],
    [run,()=>{throw new DOMException('private-host','AbortError')},/超时.*结果未确认/],
    [queue,()=>{throw new TypeError('fetch failed')},/结果未确认.*队列/],
    [queue,()=>Response.json({ok:true,output:null}),/结果未确认/],
    [run,()=>Response.json({ok:true}),/结果未确认/],
    [run,()=>new Response('broken',{status:502}),/502.*结果未确认/],
    [run,()=>new Response('too large',{status:413}),/413.*附件/],
    [run,()=>Response.json({ok:false,error:'图片总大小不能超过 8MB'},{status:400}),/图片总大小/]
  ]) {
    reply=respond
    const before=calls
    await assert.rejects(send(name,name===queue?{op:'enqueue',text:'demo'}:input),err=>
      pattern.test(err.message) && !/private-host|fixture|fetch failed/.test(err.message))
    assert.equal(calls,before+1)
  }
})

test('slow chat receipt outlives the old Hub and Dashboard deadlines with exactly one job',async t=>{
  const {dir,listen,send}=fixture(t)
  const node={id:'n',title:'demo',host:'mock',agent:'codex',inputs:[],outputs:[],orcaSessionId:'demo'}
  fs.writeFileSync(path.join(dir,'hub-state.json'),JSON.stringify({activePageId:'p',pages:[{id:'p',nodes:[node]}]}))
  const {server}=createStandaloneHub({dataDir:dir,authToken:'fixture'})
  const url=await listen(server)
  const api=async(route,body)=>{
    const res=await fetch(url+'/api/worker/'+route,{method:body?'POST':'GET',headers:{Authorization:'Bearer fixture',
      'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(8000)})
    const data=await res.json()
    assert.ok(data.ok,data.error)
    return data
  }
  const beat=()=>api('heartbeat',{workerId:'mock',capabilities:{pasteImages:true},agents:[{orcaSessionId:'demo',state:'done'}]})
  await beat()
  const timeouts=[],signals=[]
  const timeout=globalThis.setTimeout,abort=AbortSignal.timeout.bind(AbortSignal)
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{
    timeouts.push(ms)
    return timeout(fn,ms,...args)
  })
  t.mock.method(AbortSignal,'timeout',ms=>{signals.push(ms);return abort(ms)})
  let posts=0
  server.on('request',req=>{if (req.url==='/api/request') posts++})
  const pending=send(run,{...input,images:images()})
  pending.catch(()=>{})
  const {jobs}=await api('poll?workerId=mock')
  assert.equal(jobs.length,1)
  assert.equal(jobs[0].type,'runNode')
  assert.equal(jobs[0].payload.images.length,3)
  assert.ok(timeouts.includes(65000))
  assert.ok(signals.includes(105000))
  const started=Date.now()
  if (process.env.MINDFLOW_SLOW_RECEIPT_TEST==='1') {
    for (let i=0;i<4;i++) {
      await new Promise(resolve=>timeout(resolve,9000))
      assert.equal((await beat()).jobs.length,0)
    }
  }
  await api('result',{jobId:jobs[0].jobId,result:{delivery:'confirmed',workerId:'mock',orcaSessionId:'demo'}})
  assert.equal((await pending).pages[0].nodes[0].id,'n')
  assert.equal(posts,1)
  assert.equal((await beat()).jobs.length,0)
  t.diagnostic('Worker receipt delay '+(Date.now()-started)+' ms, '+posts+' chat POST')
})

test('a timeout while reading a partial receipt never resubmits a chat or queue operation',async t=>{
  const {connect,send}=fixture(t)
  connect('https://fixture.invalid')
  let posts=0
  t.mock.method(AbortSignal,'timeout',ms=>{
    assert.equal(ms,105000)
    return AbortSignal.abort()
  })
  t.mock.method(globalThis,'fetch',async()=>{
    posts++
    return new Response('{"ok":true,"output":')
  })
  await assert.rejects(send(),/超时.*未确认.*避免重复/)
  await assert.rejects(send(queue,{...input,op:'sendNow',itemId:'q_sample'}),/超时.*未确认.*队列/)
  assert.equal(posts,2)
})

test('plain HTTP refusals are actionable, do not replay requests, and exclude timeouts',async t=>{
  const {connect,send}=fixture(t)
  connect('https://fixture.invalid')
  let posts=0,status
  t.mock.method(globalThis,'fetch',async()=>{
    posts++
    return new Response('<html>private upstream diagnostic</html>',{status})
  })
  for (status of [401,403,404,405,413,415,422,429,400,408,502,504]) {
    const before=posts
    await assert.rejects(send(),error=>{
      assert.match(error.message,new RegExp('HTTP '+status))
      assert.doesNotMatch(error.message,/private/)
      if (status===408 || status>=500) assert.match(error.message,/结果未确认/)
      else assert.match(error.message,/消息未发送/)
      return true
    })
    assert.equal(posts,before+1)
  }
})

test('an authenticated open poll keeps a slow upload routable without extending stale queue evidence',async t=>{
  const {dir,listen,send}=fixture(t)
  const node={id:'n',title:'demo',host:'mock',agent:'codex',inputs:[],outputs:[],orcaSessionId:'demo'}
  fs.writeFileSync(path.join(dir,'hub-state.json'),JSON.stringify({activePageId:'p',pages:[{id:'p',nodes:[node]}]}))
  const {server,buildSnapshot}=createStandaloneHub({dataDir:dir,authToken:'fixture'})
  const url=await listen(server)
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const api=async(route,body)=>{
    const res=await fetch(url+'/api/worker/'+route,{method:body?'POST':'GET',headers:{Authorization:'Bearer fixture',
      'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(3000)})
    return res.json()
  }
  const online=()=>buildSnapshot().catalog.hosts.find(w=>w.id==='mock').online
  await api('heartbeat',{workerId:'mock',agents:[{orcaSessionId:'demo',state:'done'}]})
  now+=18000
  const requested=once(server,'request')
  const polling=api('poll?workerId=mock')
  polling.catch(()=>{})
  await requested
  assert.ok(online(),'live poll after 18 seconds')
  now+=40000
  assert.ok(online(),'open socket after heartbeat expiry')
  await send(queue,{...input,op:'enqueue',text:'wait for fresh idle evidence'})
  const pending=send()
  pending.catch(()=>{})
  const {jobs}=await polling
  assert.equal(jobs.length,1)
  assert.equal(jobs[0].payload.node.prompt,input.promptOverride)
  await api('result',{workerId:'mock',jobId:jobs[0].jobId,result:{delivery:'confirmed',workerId:'mock',orcaSessionId:'demo'}})
  assert.ok((await pending).pages)
  assert.equal(buildSnapshot().pages[0].nodes[0].messageQueue.length,1)
  now+=31000
  assert.ok(online(),'acknowledged job is recent transport activity')
  now+=10000
  assert.ok(!online(),'no live socket or recent transport activity')
  await api('result',{workerId:'mock',jobId:'not-a-job',result:{}})
  assert.ok(!online(),'unmatched result cannot revive a worker')
})

for (const embedded of [true,false]) test((embedded?'embedded':'standalone')+' retries only a lost Worker result with the same job ID',async t=>{
  const {dir,connect}=fixture(t)
  const bin=path.join(dir,'fake-orca'), hubUrl='https://fixture.invalid'
  const env=process.env
  process.env={...env,HOME:dir,CONTEXT_DOCK_VAULT:dir,ORCA_CLI_COMMAND:bin,ORCA_USER_DATA_PATH:dir}
  t.after(()=>{process.env=env})
  connect(hubUrl)
  fs.writeFileSync(bin,`#!/bin/sh
if [ "$1 $2" = "agent send" ]; then
  echo sent >> "$HOME/calls"
  echo '{"delivery":"confirmed"}'
else echo '{}'; fi`,{mode:0o700})
  const jobs=[{jobId:'job_test',type:'runNode',payload:{workDir:dir,node:{id:'n',orcaSessionId:'demo',prompt:'test',inputs:[]}}}]
  const results=[]
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    if (url.endsWith('/heartbeat')) return Response.json({jobs:jobs.splice(0)})
    if (url.includes('/poll?')) return new Promise((_,reject)=>opts.signal.addEventListener('abort',()=>reject(Error('stop'))))
    if (!url.endsWith('/result')) throw Error('unexpected endpoint')
    results.push(opts.body)
    if (results.length===1) throw TypeError('lost receipt')
    return Response.json({ok:true})
  })
  if (embedded) {
    const bridge=await import('../context-dock-plugin/src/remote-hub-bridge.mjs?receipt')
    t.after(bridge.stopEmbeddedRemoteWorker)
    await bridge.syncEmbeddedRemoteWorker(dir)
  } else {
    const {startMindflowWorkerConnector}=await import('../mindflow-hub/worker-agent.mjs')
    const worker=startMindflowWorkerConnector({hubUrl,vaultDir:dir,orcaBin:bin,workerId:'mock'})
    t.after(()=>worker.stop())
    await worker.triggerHeartbeat()
  }
  for (let i=0;i<100 && results.length<2;i++) await new Promise(r=>setTimeout(r,25))
  assert.equal(fs.readFileSync(path.join(dir,'calls'),'utf8'),'sent\n')
  assert.equal(results.length,2)
  assert.equal(results[0],results[1])
  assert.equal(JSON.parse(results[1]).jobId,'job_test')
  assert.equal(JSON.parse(results[1]).ok,true)
})
