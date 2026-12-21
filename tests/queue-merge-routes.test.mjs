import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {pathToFileURL} from 'node:url'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'

const sid='11111111-1111-8111-8111-111111111111'
const merge={op:'merge',pageId:'p',nodeId:'n',expectedSessionId:sid,expectedQueueRevision:9}
const target=s=>s.pages[0].nodes[0]
function graph(host='local',paused=true){
  const messageQueue=['first','second'].map((text,i)=>({id:'q_fixture_000'+i,text,createdAt:10+i,
    imageMeta:[],fileMeta:[],...(host!=='local' && {expectedSessionId:sid,expectedHost:host})}))
  const node={id:'n',host,launchedHost:host,runtime:'direct',agent:'codex',model:'default',prompt:'draft',
    inputs:[],outputs:[],orcaSessionId:sid,queueRevision:9,queuePaused:paused,messageQueue}
  return {activePageId:'p',selectedNodeId:'n',pages:[{id:'p',selectedNodeId:'n',nodes:[node]}]}
}
function temp(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'queue-routes-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}
async function listen(t,server){
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  return 'http://127.0.0.1:'+server.address().port
}
async function post(url,input){
  const response=await fetch(url+'/api/request',{method:'POST',headers:{origin:url,'sec-fetch-site':'same-origin',
    'content-type':'application/json'},body:JSON.stringify({name:'mindflow.queue',input}),signal:AbortSignal.timeout(3000)})
  return response.json()
}
async function dashboard(t,hubUrl){
  const root=temp(t),vault=path.join(root,'vault')
  fs.mkdirSync(vault)
  const prior={...process.env}
  Object.assign(process.env,{HOME:root,PATH:root,CONTEXT_DOCK_VAULT:vault,MINDFLOW_NATIVE_ONLY:'1',
    MINDFLOW_TEST_CODEX:'1',MINDFLOW_TEST_DIRECT_CATALOG:'0',CODEX_BIN:path.join(root,'missing')})
  t.after(()=>{
    for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k]
    Object.assign(process.env,prior)
  })
  const src=new URL('../context-dock-plugin/src/',import.meta.url)
  for (const name of fs.readdirSync(src)) if (name.endsWith('.mjs') && name!=='mobile-cloud.mjs')
    fs.copyFileSync(new URL(name,src),path.join(root,name))
  if (hubUrl) fs.writeFileSync(path.join(vault,'remote-hub.json'),JSON.stringify({enabled:true,workerId:'fixture',hubUrl,token:'fixture'}))
  const file=path.join(vault,'mindflow.json')
  fs.writeFileSync(file,JSON.stringify(graph()))
  const dashboard=await import(pathToFileURL(path.join(root,'dashboard-server.mjs')))
  const {url}=await dashboard.ensureDashboardServer({preferredPort:0,onMountChange(){}})
  t.after(dashboard.stopDashboardServer)
  return {file,call:input=>post(url,input)}
}
function check(snapshot,paused){
  const node=target(snapshot)
  assert.equal(node.orcaSessionId,sid)
  assert.equal(node.queueRevision,10)
  assert.equal(Boolean(node.queuePaused),paused)
  assert.equal(node.prompt,'draft')
  assert.deepEqual(node.messageQueue.map(q=>q.text),['first\n\nsecond'])
}

test('Dashboard bridge forwards the exact merge pin once, without starting a Worker or falling back after a lost reply',async t=>{
  const calls=[]
  const url=await listen(t,http.createServer(async(req,res)=>{
    let text=''
    for await (const chunk of req) text+=chunk
    calls.push([req.url,req.headers.authorization,JSON.parse(text)])
    if (calls.length===2) return res.destroy()
    const snapshot=graph('fixture')
    Object.assign(target(snapshot),{messageQueue:[{id:'merged',text:'first\n\nsecond'}],queueRevision:10})
    res.end(JSON.stringify({ok:true,output:{snapshot,withdrawn:null}}))
  }))
  const {file,call}=await dashboard(t,url)
  const before=fs.readFileSync(file,'utf8')
  const result=await call(merge)
  assert.equal(result.ok,true,result.error)
  assert.equal(result.output.snapshot.hubMode,'remote-bridged')
  check(result.output.snapshot,true)
  assert.deepEqual(calls,[['/api/request','Bearer fixture',{name:'mindflow.queue',input:merge}]])
  const lost=await call(merge)
  assert.equal(lost.ok,false)
  assert.match(lost.error,/合并结果未确认/)
  assert.equal(calls.length,2)
  assert.equal(fs.readFileSync(file,'utf8'),before)
})

test('local Dashboard merges on the current revision only and returns a passive snapshot',async t=>{
  const {call,file}=await dashboard(t)
  const before=fs.readFileSync(file,'utf8')
  for (const patch of [{expectedQueueRevision:undefined},{expectedQueueRevision:'9'},{expectedQueueRevision:8},
    {expectedSessionId:'other'},{itemId:'q_fixture_0000'}]) {
    assert.equal((await call({...merge,...patch})).ok,false)
    assert.equal(fs.readFileSync(file,'utf8'),before)
  }
  const microtask=globalThis.queueMicrotask,drains=[]
  t.mock.method(globalThis,'queueMicrotask',fn=>{
    if (String(fn).includes('drainLocalMessageQueues')) drains.push(fn)
    return microtask(fn)
  })
  const result=await call(merge)
  assert.equal(result.ok,true,result.error)
  check(result.output.snapshot,true)
  check(JSON.parse(fs.readFileSync(file)),true)
  assert.equal(drains.length,0)
  assert.equal((await call(merge)).ok,false)
})

test('Dashboard accepts revision zero without a bound SID only once under contention',async t=>{
  const {call,file}=await dashboard(t)
  const state=graph()
  delete target(state).orcaSessionId
  delete target(state).queueRevision
  fs.writeFileSync(file,JSON.stringify(state))
  const input={op:'merge',pageId:'p',nodeId:'n',expectedQueueRevision:0}
  const results=await Promise.all([call(input),call(input)])
  assert.deepEqual(results.map(r=>r.ok).sort(),[false,true])
  const node=target(JSON.parse(fs.readFileSync(file)))
  assert.equal(node.queueRevision,1)
  assert.equal(node.queuePaused,true)
  assert.deepEqual(node.messageQueue.map(q=>q.text),['first\n\nsecond'])
})

test('Hub merge does not wake an idle Worker and rejects stale retries',async t=>{
  const dataDir=temp(t),file=path.join(dataDir,'hub-state.json')
  const state=graph('fixture',false)
  const items=target(state).messageQueue
  target(state).messageQueue=[]
  fs.writeFileSync(file,JSON.stringify(state))
  const {server}=createStandaloneHub({dataDir,nativeOnly:true,authToken:'fixture',defaultWorker:'fixture'})
  const url=await listen(t,server)
  async function api(route,body){
    const r=await fetch(url+'/api/'+route,{method:body?'POST':'GET',headers:{authorization:'Bearer fixture'},
      body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(3000)})
    return r.json()
  }
  const beat=await api('worker/heartbeat',{workerId:'fixture',agents:[{orcaSessionId:sid,state:'done',runtime:'direct',agent:'codex'}],
    capabilities:{nativeOnly:true,orcaAvailable:false,directEngines:{codex:true},accessLimit:true,accessMode:'default'}})
  assert.deepEqual(beat.jobs,[])
  const saved=JSON.parse(fs.readFileSync(file))
  target(saved).messageQueue=items
  fs.writeFileSync(file,JSON.stringify(saved))
  const call=input=>api('request',{name:'mindflow.queue',input})
  for (const patch of [{expectedQueueRevision:undefined},{expectedQueueRevision:'9'},{expectedSessionId:'other'},{expectedQueueRevision:8}])
    assert.equal((await call({...merge,...patch})).ok,false)
  const result=await call(merge)
  assert.equal(result.ok,true,result.error)
  check(result.output.snapshot,false)
  assert.equal((await call(merge)).ok,false)
  assert.equal((await api('worker/activity?workerId=fixture')).unclaimed,0)
  check(JSON.parse(fs.readFileSync(file)),false)
})
