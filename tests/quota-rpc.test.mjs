import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {safeQuota,quotaHost,hubQuota} from '../mindflow-hub/direct-quota-rpc.mjs'

const name='mindflow.getQuota',token='fixture-only'
const checkedAt=1800000000000
const sample=n=>({codex:{status:'ready',checkedAt,windows:[{label:'5 小时',remainingPercent:n}]},
  antigravity:{status:'ready',checkedAt,windows:[
    {label:'Claude / GPT · 5 小时',remainingCount:n,resetsAt:checkedAt},
    {label:'Gemini · 7 天',remainingPercent:35.5}]}})

test('engine window labels and grouping survive repeated RPC filtering',()=>{
  const data=sample(15)
  data.codex.windows=['主窗口','次窗口'].map(label=>({label,remainingPercent:0}))
  data.antigravity.windows.push({label:'额度组 3 · 每月',remainingPercent:25})
  assert.deepEqual(safeQuota(safeQuota(data)),data)
})

test('quota output permits only known engine fields and window names',()=>{
  const dirty=sample(0)
  dirty.codex.windows.push({label:'Claude / GPT · 7 天',remainingPercent:45.5,resetsAt:checkedAt,account:'private'},
    {label:'private',remainingPercent:100,resetsAt:1234},{remainingPercent:110},{remainingPercent:'10'})
  dirty.antigravity.windows[0].account='private'
  dirty.antigravity.windows.push({remainingCount:4,remainingPercent:75},{remainingCount:0,remainingPercent:null},
    {remainingCount:-1},{remainingCount:0.5},{remainingCount:'2'},{remainingCount:2**53})
  dirty.codex.windows.push({remainingCount:1})
  dirty.codex.identity='private'
  const clean=sample(0)
  clean.codex.windows.push({label:'Claude / GPT · 7 天',remainingPercent:45.5,resetsAt:checkedAt},
    {label:'窗口 3',remainingPercent:100})
  assert.deepEqual(safeQuota({...dirty,token}),clean)
  assert.equal(safeQuota(sample(120)).antigravity.windows[0].remainingCount,120)
  dirty.antigravity.status='signed-out'
  assert.deepEqual(safeQuota(dirty).antigravity,{status:'signed-out',checkedAt,windows:[]})
  assert.equal(safeQuota({codex:{status:'ready',tokens:123}}).codex.status,'error')
  for (const host of ['auto','',null,['one'],'bad\n']) assert.throws(()=>quotaHost({host}))
  assert.throws(()=>quotaHost({host:'mini',token}))
})

test('Hub coalesces exact host, drops late results after capability loss and bounds job lifetime',async()=>{
  const worker={getQuota:true},workers=new Map([['mini',worker]])
  let calls=0
  const query=()=>hubQuota({headers:{authorization:'Bearer '+token}},token,{host:'mini'},workers,()=>true,
    async(...args)=>{
      calls++
      assert.deepEqual(args,['mini','getQuota',{},22000,true])
      return sample(70)
    })
  const [a,b]=await Promise.all([query(),query()])
  assert.equal(calls,1)
  assert.deepEqual(a,b)
  assert.deepEqual(a,{host:'mini',...sample(70)})
  await query()
  assert.equal(calls,2,'only active requests may be shared; the engine owns the cache')
  const pending=query()
  worker.getQuota=false
  assert.equal((await pending).codex.status,'error')
  assert.equal((await query()).codex.status,'unsupported')
})

test('real loopback Dashboard → Hub → standalone and embedded workers, no implicit reads or fallback',async t=>{
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'quota-rpc-')))
  const vaultDir=path.join(home,'vault'),env=process.env
  fs.mkdirSync(vaultDir)
  process.env={HOME:home,TMPDIR:home,PATH:home,CONTEXT_DOCK_VAULT:vaultDir,CONTEXT_DOCK_DISABLE_ORCA_DB:'1',
    MINDFLOW_NATIVE_ONLY:'1',MINDFLOW_DEFAULT_WORKER:'mini',NODE_TEST_CONTEXT:'fixture'}
  const clean=[]
  t.after(async()=>{
    try { for (const fn of clean.reverse()) await fn() }
    finally { process.env=env; fs.rmSync(home,{recursive:true,force:true,maxRetries:3}) }
  })
  function modules(folder,n) {
    const dir=path.join(home,String(n)),src=new URL('../'+folder+'/',import.meta.url)
    fs.mkdirSync(dir)
    for (const file of fs.readdirSync(src)) if (file.endsWith('.mjs') && file!=='mobile-cloud.mjs')
      fs.copyFileSync(new URL(file,src),path.join(dir,file))
    fs.writeFileSync(path.join(dir,'direct-quota.mjs'),`
      export let calls=0,finished=false
      let begin
      export const started=new Promise(resolve=>{begin=resolve})
      export async function readDirectQuota(){
        calls++
        begin()
        if (${n}===80) await new Promise(resolve=>setTimeout(resolve,8000))
        finished=true
        return {...${JSON.stringify(sample(n))},account:'fixture-private'}
      }`)
    return file=>import(pathToFileURL(path.join(dir,file+'.mjs')))
  }
  const desktop=modules('context-dock-plugin/src',20),remote=modules('mindflow-hub',80)
  const {createStandaloneHub}=await remote('server')
  const {server}=createStandaloneHub({dataDir:path.join(home,'data'),authToken:token,adminToken:''})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  clean.push(()=>{server.closeAllConnections();server.close()})
  const hubUrl='http://127.0.0.1:'+server.address().port
  const {ensureDashboardServer,stopDashboardServer}=await desktop('dashboard-server')
  const {url}=await ensureDashboardServer({preferredPort:0,onMountChange(){}})
  clean.push(stopDashboardServer)
  async function post(host,headers={},base=url) {
    const res=await fetch(base+'/api/request',{method:'POST',signal:AbortSignal.timeout(35000),
      headers:{'content-type':'application/json',origin:base,'sec-fetch-site':'same-origin',...headers},
      body:JSON.stringify({name,input:{host}})})
    const data=await res.text()
    assert.doesNotMatch(data,/fixture-private|fixture-only/)
    if (res.ok) assert.equal(res.headers.get('cache-control'),'no-store')
    return {status:res.status,...JSON.parse(data)}
  }
  const {dispatchHubAction}=await desktop('action-router')
  const {mobileAction}=await desktop('mobile-actions')
  for (const extra of [{},{localDashboard:false},{localDashboard:true,clientOnly:true},{localDashboard:true,workerHub:{}}])
    await assert.rejects(dispatchHubAction(name,{host:'local'},extra),{statusCode:403})
  let forwarded=false
  await assert.rejects(mobileAction({name,input:{host:'local'}},'page',()=>{forwarded=true},'device'))
  assert.equal(forwarded,false)
  for (const headers of [{origin:'null'},{via:'proxy'},{authorization:'Bearer fake'},{'sec-fetch-site':'cross-site'}])
    assert.equal((await post('local',headers)).status,403)
  assert.equal((await post('mini',{cookie:'mf_token='+token},hubUrl)).status,403)
  assert.equal((await desktop('direct-quota')).calls,0)
  assert.deepEqual((await post('local')).output,{host:'local',...sample(20)})
  const config={hubUrl,token,workerId:'desk',workerName:'Desktop',enabled:true}
  fs.writeFileSync(path.join(vaultDir,'remote-hub.json'),JSON.stringify(config))
  const bridge=await desktop('remote-hub-bridge')
  await assert.rejects(bridge.callRemoteHubIfEnabled(vaultDir,name,{host:'mini'},
    {clientOnly:true,workerHub:config}),{statusCode:403})
  clean.push(bridge.stopEmbeddedRemoteWorker)
  await bridge.syncEmbeddedRemoteWorker(vaultDir)
  const {startMindflowWorkerConnector}=await remote('worker-agent')
  const worker=startMindflowWorkerConnector({hubUrl,token,workerId:'mini',workerName:'Mini',vaultDir,nativeCodex:true})
  clean.push(()=>worker.stop())
  await worker.triggerHeartbeat()
  assert.equal((await remote('direct-quota')).calls,0)
  assert.equal((await post('local')).ok,false)
  assert.equal((await post('auto')).ok,false)
  assert.equal((await post('absent')).output.codex.status,'error')
  assert.equal((await desktop('direct-quota')).calls,1)
  // An eight-second agy probe must survive the full desktop → Hub → Worker round trip.
  const start=performance.now()
  const probe=await remote('direct-quota')
  const slow=post('mini')
  await Promise.race([probe.started,slow.then(()=>{throw Error('quota did not reach Worker')})])
  const catalog=await fetch(hubUrl+'/api/request',{method:'POST',signal:AbortSignal.timeout(6000),
    headers:{authorization:'Bearer '+token},body:JSON.stringify({name:'mindflow.getSnapshot',
      input:{host:'mini',forceCatalog:true}})})
  assert.equal((await catalog.json()).ok,true)
  assert.equal(probe.finished,false,'same Worker must service catalog requests during a slow quota read')
  assert.deepEqual((await slow).output,{host:'mini',...sample(80)})
  assert.ok(performance.now()-start>=7900)
  assert.deepEqual((await post('desk')).output,{host:'desk',...sample(20)})
  assert.equal((await remote('direct-quota')).calls,1)
  assert.equal((await desktop('direct-quota')).calls,2)

  const api=async(route,body)=>(await fetch(hubUrl+'/api/worker/'+route,{
    method:body?'POST':'GET',headers:{authorization:'Bearer '+token},body:JSON.stringify(body),
    signal:AbortSignal.timeout(3000)})).json()
  const beat=getQuota=>api('heartbeat',{workerId:'legacy',agents:[],
    capabilities:{nativeOnly:true,orcaAvailable:false,getQuota}})
  await beat(false)
  assert.equal((await post('legacy')).output.codex.status,'unsupported')
  await beat(true)
  const pending=post('legacy')
  const {jobs}=await api('poll?workerId=legacy')
  assert.equal(jobs.length,1)
  assert.equal(jobs[0].type,'getQuota')
  assert.deepEqual(jobs[0].payload,{})
  await api('result',{workerId:'mini',jobId:jobs[0].jobId,ok:true,result:sample(90)})
  assert.equal((await pending).output.codex.status,'error')
  assert.equal((await desktop('direct-quota')).calls,2)
})

test('desktop deadline also covers partial JSON after headers even when fetch ignores abort',async t=>{
  const {callRemoteHubIfEnabled}=await import('../context-dock-plugin/src/remote-hub-bridge.mjs')
  const schedule=globalThis.setTimeout
  let cancelled=false,requests=0,deadline
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{
    if (ms===26000) {
      deadline=ms
      return schedule(fn,40,...args)
    }
    return schedule(fn,ms,...args)
  })
  t.mock.method(globalThis,'fetch',async()=>{
    requests++
    return new Response(new ReadableStream({
      start(controller){controller.enqueue(Buffer.from('{"ok":true,'))},
      cancel(){cancelled=true}
    }))
  })
  const workerHub={enabled:true,hubUrl:'https://fixture.invalid',workerId:'desk',token}
  await assert.rejects(callRemoteHubIfEnabled('fixture',name,{host:'mini'},
    {clientOnly:true,localDashboard:true,workerHub}),/额度查询超时/)
  assert.equal(deadline,26000)
  assert.equal(requests,1)
  assert.equal(cancelled,true)
})
