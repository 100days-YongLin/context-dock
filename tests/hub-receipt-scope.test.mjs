import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {correlation} from '../mindflow-hub/direct-delivery-proof.mjs'

for (const wrong of ['send','probe','none']) test('Hub scopes receipt recovery to the original worker, wrong sender: '+wrong,async t=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'mf-receipt-'))
  const sid='fixture-'+wrong
  const node={id:'n',title:'Fixture',agent:'codex',host:'one',launchedHost:'one',orcaSessionId:sid,inputs:[],outputs:[]}
  fs.writeFileSync(path.join(dataDir,'hub-state.json'),JSON.stringify({activePageId:'p',pages:[{id:'p',nodes:[node]}]}))
  const {server,buildSnapshot}=createStandaloneHub({dataDir,authToken:'fixture'})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close();fs.rmSync(dataDir,{recursive:true,force:true})})
  async function call(route,body) {
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{
      method:body?'POST':'GET',headers:{authorization:'Bearer fixture'},body:JSON.stringify(body),signal:AbortSignal.timeout(3000)})
    return res.json()
  }
  const beat=()=>call('worker/heartbeat',{workerId:'one',agents:[{orcaSessionId:sid,agent:'codex',state:'done'}]})
  const snapshot=()=>{
    const result=buildSnapshot()
    assert.doesNotMatch(JSON.stringify(result),/deliveryChecks|deliveryProof|fixture-operation|fixture-epoch/)
    return result.pages[0].nodes[0]
  }
  await beat()
  const run=call('request',{name:'mindflow.runNode',input:{pageId:'p',nodeId:'n',promptOverride:'test'}})
  const {jobs:[job]}=await call('worker/poll?workerId=one')
  const proof=correlation(sid,{sessionId:sid,operationId:'fixture-operation',epoch:'fixture-epoch'})
  await call('worker/result',{workerId:wrong==='send'?'other':'one',jobId:job.jobId,ok:false,
    error:'结果未知',result:{deliveryProof:proof}})
  assert.equal((await run).ok,false)
  assert.equal(snapshot().recovery.state,wrong==='send'?'failed':'checking')
  const {jobs}=await beat()
  if (wrong==='send') return assert.deepEqual(jobs,[])
  assert.equal(jobs.length,1)
  assert.equal(jobs[0].type,'verifyDelivery')
  assert.deepEqual(jobs[0].payload,{orcaSessionId:sid,proof})
  await call('worker/result',{workerId:wrong==='probe'?'other':'one',jobId:jobs[0].jobId,ok:true,
    result:{orcaSessionId:sid,proofId:proof.id,delivery:'confirmed'}})
  for (let i=0;i<50 && snapshot().recovery?.state==='checking';i++) await delay(10)
  assert.equal(!!snapshot().sessionBlocked,wrong==='probe')
  assert.equal(snapshot().recovery?.state,wrong==='probe'?'failed':undefined)
  assert.deepEqual((await beat()).jobs,[])
})
