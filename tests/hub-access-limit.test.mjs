import test from 'node:test'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {workerJob} from '../mindflow-hub/direct-worker.mjs'

const sid='12345678-1111-8111-8111-111111111111'
const target={pageId:'p',nodeId:'n',expectedSessionId:sid}
const admin={'x-mindflow-admin':'fixture-admin'}
async function fixture(t) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'mf-limits-'))
  const node={id:'n',orcaSessionId:sid,host:'w',launchedHost:'w',runtime:'direct',
    model:'default',agent:'codex',inputs:[],workDir:'/fixture',queuePaused:true,
    messageQueue:[{id:'q_pending',text:'later',expectedSessionId:sid}]}
  fs.writeFileSync(path.join(dataDir,'hub-state.json'),JSON.stringify({pages:[{id:'p',nodes:[node]}]}))
  let server
  async function close(){
    if (!server) return
    server.closeAllConnections()
    await new Promise(resolve=>server.close(resolve))
  }
  async function start(adminToken='fixture-admin'){
    await close()
    server=createStandaloneHub({dataDir,authToken:'fixture',adminToken}).server
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
  }
  t.after(async()=>{await close();fs.rmSync(dataDir,{recursive:true,force:true})})
  await start()
  async function api(route,body,headers) {
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{
      method:body?'POST':'GET',headers:{authorization:'Bearer fixture',...headers},
      body:JSON.stringify(body),signal:AbortSignal.timeout(3000)})
    return res.json()
  }
  const call=(name,input={},headers)=>api('request',{name:'mindflow.'+name,input},headers)
  const limit=(mode,headers=admin)=>call('setAccessLimit',{host:'w',mode},headers)
  const beat=(mode,workerId='w',state='working')=>api('worker/heartbeat',{workerId,
    agents:workerId==='w'?[{orcaSessionId:sid,runtime:'direct',state,agent:'codex'}]:[],
    capabilities:{directEngines:{codex:true},...(mode && {accessMode:mode,accessLimit:true})}})
  const snapshot=async()=> (await call('getSnapshot')).output
  const mode=async(id='w')=>(await snapshot()).catalog.hosts.find(h=>h.id===id)?.accessMode
  return {start,api,call,limit,beat,snapshot,mode,file:path.join(dataDir,'hub-state.json')}
}

test('only distinct admin and Hub credentials can persist a ceiling, never a grant',async t=>{
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const {beat,limit,mode,start}=await fixture(t)
  await beat('full')
  assert.equal(await mode(),'full')
  for (const headers of [{},{'x-mindflow-admin':'fixture'},{...admin,authorization:'',cookie:'mf_token=fixture'}])
    assert.equal((await limit('default',headers)).ok,false)
  assert.equal((await limit('invalid')).ok,false)
  assert.equal(await mode(),'full')
  assert.equal((await limit('default')).ok,true)
  await beat('full','other')
  assert.equal(await mode('other'),'full')
  assert.equal(await mode(),'default')
  await start()
  assert.equal(await mode(),undefined)
  await beat('full')
  assert.equal(await mode(),'default')
  await beat('default')
  assert.equal((await limit('full')).ok,true)
  assert.equal(await mode(),'default')
  await beat('full')
  assert.equal(await mode(),'full')
  now+=16000
  assert.equal(await mode(),undefined)
  for (const legacy of [undefined,'bogus']) {
    await beat(legacy)
    assert.equal(await mode(),undefined)
  }
  await start('')
  assert.equal((await limit('default')).ok,false)
})

test('Hub checks queue binding for every mutation and narrows a pending job before claim',async t=>{
  const {api,call,limit,beat,snapshot}=await fixture(t)
  await beat('full')
  const itemId='q_pending'
  for (const op of ['enqueue','resume','remove','withdraw','reorder','sendNow']) {
    const result=await call('queue',{...target,op,itemId,text:'new',expectedSessionId:'previous'})
    assert.match(result.error,/会话已切换/)
  }
  assert.match((await call('queue',{...target,op:'resume',expectedQueueRevision:1})).error,/队列已变化/)
  const next={...target,op:'enqueue',text:'another',itemId:'q_next123'}
  for (let i=0;i<2;i++) assert.equal((await call('queue',next)).ok,true)
  const queued=(await snapshot()).pages[0].nodes[0]
  assert.equal(queued.queuePaused,true)
  assert.equal(queued.messageQueue.length,2)
  assert.equal((await call('queue',{...target,op:'resume'})).ok,true)
  await beat('full','w','done')
  assert.equal((await api('worker/activity?workerId=w')).unclaimed,1)
  assert.equal((await limit('default')).ok,true)
  const [job]=(await api('worker/poll?workerId=w')).jobs
  assert.equal(job.type,'direct:restricted')
  assert.equal(workerJob(job),'runNode')
  assert.equal(job.payload.accessLimit,'default')
  assert.equal(job.payload.node.messageQueue,undefined)
  assert.equal(job.payload.node.prompt,'later')
  assert.throws(()=>workerJob({...job,payload:{...job.payload,accessLimit:'full'}}))
  await api('worker/result',{workerId:'w',jobId:job.jobId,ok:true,
    result:{workerId:'w',orcaSessionId:sid,delivery:'confirmed'}})
  assert.deepEqual((await snapshot()).pages[0].nodes[0].messageQueue.map(q=>q.id),[next.itemId])
})

test('a restricted Hub refuses to launch on legacy workers despite input overrides',async t=>{
  const {beat,limit,call,api}=await fixture(t)
  await beat(undefined,'w','done')
  assert.equal((await limit('default')).ok,true)
  const result=await call('runNode',{...target,promptOverride:'fixture',accessMode:'full',accessLimit:'full'})
  assert.equal(result.ok,false)
  assert.match(result.error,/权限上限/)
  assert.equal((await api('worker/activity?workerId=w')).unclaimed,0)
})

test('a confirmed mobile run cannot be enqueued after restart, even with a new payload',async t=>{
  const {api,call,start,beat,snapshot}=await fixture(t)
  await beat('default','w','done')
  const requestId='mobile:device:stable'
  const itemId='q_mobile_'+createHash('sha256').update(requestId).digest('hex').slice(0,40)
  const input={...target,op:'enqueue',text:'first',itemId}
  const running=call('runNode',{...target,requestId,promptOverride:input.text})
  const [job]=(await api('worker/poll?workerId=w')).jobs
  assert.equal(job.payload.requestId,requestId)
  const pending=await call('queue',input)
  assert.equal(pending.output.dispatchReplay,'unconfirmed')
  await api('worker/result',{workerId:'w',jobId:job.jobId,ok:true,
    result:{workerId:'w',orcaSessionId:sid,delivery:'confirmed'}})
  assert.equal((await running).ok,true)
  await start()
  await beat('default')
  const replay=await call('queue',input)
  assert.equal(replay.output.dispatchReplay,'sent')
  assert.equal(replay.output.dispatchQueued,false)
  assert.equal((await call('queue',{...input,text:'changed'})).ok,false)
  assert.deepEqual((await snapshot()).pages[0].nodes[0].messageQueue.map(q=>q.id),['q_pending'])
})

test('recheck the saved queue pin when the Worker claims an already scheduled job',async t=>{
  const {file,call,beat,api}=await fixture(t)
  await beat('full')
  await call('queue',{...target,op:'remove',itemId:'q_pending'})
  await call('queue',{...target,op:'enqueue',itemId:'q_pinned',text:'pin'})
  await beat('full','w','done')
  assert.equal((await api('worker/activity?workerId=w')).unclaimed,1)
  const graph=JSON.parse(fs.readFileSync(file))
  const [item]=graph.pages[0].nodes[0].messageQueue
  assert.equal(item.expectedSessionId,sid)
  item.expectedSessionId='another'
  fs.writeFileSync(file,JSON.stringify(graph))
  assert.deepEqual((await beat('full','w','done')).jobs,[])
  assert.equal((await api('worker/activity?workerId=w')).pendingMutations,0)
  assert.match((await call('queue',{...target,op:'sendNow',itemId:item.id})).error,/会话已切换/)
})

test('legacy Worker receives the original mobile identity only at dispatch, not in snapshots or terminal receipts',async t=>{
  const {api,call,start,beat,snapshot,file}=await fixture(t)
  const requestId='mobile:fixture:legacy-identity'
  const itemId='q_mobile_'+createHash('sha256').update(requestId).digest('hex').slice(0,40)
  const input={...target,op:'enqueue',requestId,itemId,text:'legacy turn'}
  await beat('default')
  await call('queue',{...target,op:'remove',itemId:'q_pending'})
  const queued=await call('queue',input)
  assert.equal(queued.output.dispatchQueued,true)
  assert.equal(JSON.stringify(queued).includes(requestId),false)
  assert.equal((await api('worker/activity?workerId=w')).unclaimed,0)
  await start()
  await beat('default','w','done')
  const {jobs}=await api('worker/poll?workerId=w')
  assert.equal(jobs.length,1)
  const [job]=jobs
  assert.equal(job.type,'direct:runNode')
  assert.equal(job.payload.requestId,requestId)
  assert.equal(JSON.stringify(await snapshot()).includes(requestId),false)
  await api('worker/result',{workerId:'w',jobId:job.jobId,ok:true,
    result:{workerId:'w',orcaSessionId:sid,delivery:'confirmed'}})
  assert.equal((await call('queue',input)).output.dispatchReplay,'sent')
  assert.equal(fs.readFileSync(file,'utf8').includes(requestId),false)
  assert.equal((await api('worker/activity?workerId=w')).pendingMutations,0)
})
