import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {hubDispatch,recheckSessions,verifyDelivery} from '../mindflow-hub/delivery.mjs'
import {wireJob,workerJob} from '../mindflow-hub/direct-worker.mjs'
import {settleWorkerResult} from '../mindflow-hub/hub-worker-routing.mjs'

const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
async function incident(t,overrides={},nodeChanges={}) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'direct-claim-'))
  const old=process.env.HOME
  process.env.HOME=home
  t.after(()=>{
    if (old===undefined) delete process.env.HOME
    else process.env.HOME=old
    fs.rmSync(home,{recursive:true,force:true})
  })
  const sid=randomUUID().replace(/^(.{14})./,(_,prefix)=>prefix+'8')
  const requestId='opt_'+randomUUID()
  const key=hash(['direct',requestId])
  const dir=path.join(home,'.mindflow-direct-v1')
  fs.mkdirSync(dir,{mode:0o700})
  const file=path.join(dir,sid+'.json')
  const data={sid,version:1,state:'done',entries:[{kind:'message',role:'user',text:'private'}],
    requests:{[key]:hash(['fixture'])}}
  const write=()=>fs.writeFileSync(file,JSON.stringify(data),{mode:0o600})
  write()
  const node={id:'n',host:'mac',runtime:'direct',orcaSessionId:sid,...nodeChanges}
  let state={pages:[{nodes:[node]}]},runs=0
  const live={orcaSessionId:sid,state:'done',_workerId:'mac',runtime:'direct'}
  const options={read:()=>state,save:fn=>fn(state),agents:new Map([[sid,live]]),changed(){}}
  const send=hubDispatch({...options,dispatch:async()=>{
    runs++
    throw Object.assign(Error('timeout'),{code:'HUB_CLAIM_TIMEOUT'})
  }})
  await assert.rejects(send('mac','runNode',{node,requestId,...overrides}),/^Error: 直连投递结果未知/)
  assert.doesNotMatch(JSON.stringify(state),/Orca|private|opt_/)
  state=JSON.parse(JSON.stringify(state))
  const current=state.pages[0].nodes[0]
  assert.equal(current.sessionBlockCause,'hub_claim_timeout')
  t.after(()=>assert.equal(runs,1))
  const check=probe=>recheckSessions({...options,probe})
  return {state,current,live,check,file,data,write,key,sid}
}

test('direct timeout survives restart and offline heartbeat, then verifies exactly once via direct wire job',async t=>{
  const {current,live,check,state}=await incident(t)
  assert.equal(current.recovery.state,'checking')
  live._workerId='other'
  let wrongHostProbes=0
  await check(()=>wrongHostProbes++)
  assert.equal(wrongHostProbes,0)
  assert.ok(current.sessionBlocked)
  live._workerId='mac'
  let calls=0
  const probe=async(host,payload)=>{
    calls++
    const job=wireJob({type:'verifyDelivery',payload},{directEngines:{codex:true}})
    assert.equal(job.type,'direct:verifyDelivery')
    assert.equal(workerJob(job),'verifyDelivery')
    const result=await verifyDelivery(job.payload)
    return new Promise((resolve,reject)=>settleWorkerResult(new Map([['job',{
      resolve,reject,target:{id:host},expectedWorker:host
    }]]),{jobId:'job',workerId:'mac',ok:true,result}))
  }
  await Promise.all([check(probe),check(probe)])
  assert.equal(calls,1)
  assert.ok(!current.queuePaused && !current.sessionBlocked && !current.recovery && !state.deliveryChecks)
})

for (const kind of ['other request','bad fingerprint','other session','active','failed','missing','wrong worker',
  'wrong proof','wrong reply session','changed binding','manual pause','queue edit']) {
  test('direct timeout keeps protection for '+kind,async t=>{
    const {check,current,data,file,key,write}=await incident(t)
    if (kind==='other request') data.requests={[hash(['direct','later'])]:data.requests[key]}
    if (kind==='bad fingerprint') data.requests[key]=true
    if (kind==='other session') data.sid=randomUUID()
    if (kind==='active') data.active={pid:0}
    if (kind==='failed') data.state='failed'
    write()
    if (kind==='missing') fs.unlinkSync(file)
    let probes=0
    await check(async(host,payload)=>{
      probes++
      const result=await verifyDelivery(payload)
      if (kind==='wrong worker') result.workerId='other'
      if (kind==='wrong proof') result.proofId='wrong'
      if (kind==='wrong reply session') result.orcaSessionId=randomUUID()
      if (kind==='changed binding') current.sessionHost='other'
      if (kind==='manual pause') current.queueRevision++
      if (kind==='queue edit') current.messageQueue=[{id:'later'}]
      return result
    })
    assert.equal(probes,1)
    assert.ok(current.queuePaused && current.sessionBlocked)
    if (kind!=='missing') assert.deepEqual(JSON.parse(fs.readFileSync(file)),data)
  })
}

for (const [name,payload,node] of [
  ['no request',{requestId:undefined}],['answer',{answerQuestion:true}],['new session',{forceNewLaunch:true}],
  ['changed model',{modelChanged:true}],['different device',{}, {launchedHost:'other'}],
  ['queued copy',{}, {messageQueue:[{id:'q'}]}]
]) test('no direct receipt lookup for '+name,async t=>{
  const {state,current}=await incident(t,payload,node)
  assert.equal(current.recovery.state,'failed')
  assert.ok(current.sessionBlocked && current.queuePaused && !state.deliveryChecks)
})
