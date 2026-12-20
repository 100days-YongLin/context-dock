import test from 'node:test'
import assert from 'node:assert/strict'
import {setTimeout as wait} from 'node:timers/promises'
import {hubDispatch,sendVerified} from '../mindflow-hub/delivery.mjs'
import {hubRouting,settleWorkerResult} from '../mindflow-hub/hub-worker-routing.mjs'
import {transientUnsent} from '../mindflow-hub/direct-delivery-proof.mjs'

const sid='fixture'
const args=['agent','send','orca_session_id:'+sid,'new instruction','--environment','fixture']
const offline=()=>Object.assign(Error('temporary'),{notSent:true,code:'ECONNRESET'})
const idle=()=>({state:'done',epoch:'original',entries:[]})
const success={orcaSessionId:sid,delivery:'confirmed'}
test('only proven transient non-delivery can enter retry',()=>{
  assert.equal(transientUnsent(offline()),true)
  for (const extra of [{notSent:false},{receipt:{}},{queued:true},{accepted:true},{deliveryProof:{}},
    {sessionBusy:true},{requestSent:true},{orchestrationRequestId:'id'},{pendingQuestion:true},
    {message:'permission denied'},{message:'operation unknown'},{message:'active writer'},
    {code:'EACCES'},{code:'HUB_CLAIM_TIMEOUT'}])
    assert.equal(transientUnsent(Object.assign(offline(),extra)),false)
})

test('local retries in the original call and deduplicates independently of text',async()=>{
  let count=0
  const run=async a=>{
    if (a[1]==='read') return idle()
    if (++count===1) throw offline()
    return success
  }
  const send=requestId=>sendVerified(run,args,{requestId})
  const first=send('one')
  await assert.rejects(send('one'),/重复/)
  await first
  await assert.rejects(send('one'),/重复/)
  await send('two')
  assert.equal(count,3)
})

test('no retry across pause, stop, occupied, new epoch, history progress or a pending approval',async()=>{
  await Promise.all(['pause','abort','working','occupied','epoch','new','approval','question','queue','unreadable','now'].map(async kind=>{
    const controller=new AbortController()
    let count=0
    const run=async a=>{
      if (a[1]==='read') {
        if (!count) return idle()
        if (kind==='unreadable') throw Error('offline')
        return {...idle(),...({working:{state:'working'},occupied:{sessionOccupied:true},epoch:{epoch:'changed'},
          new:{entries:[{role:'user',text:'other'}]},approval:{hasPendingApproval:true},
          question:{pendingQuestion:{id:'q'}},queue:{hasPendingQueue:true}})[kind]}
      }
      count++
      if (kind==='abort') setTimeout(()=>controller.abort(),10)
      throw offline()
    }
    await assert.rejects(sendVerified(run,kind==='now'?[...args,'--now']:args,{
      signal:controller.signal,canRetry:()=>kind!=='pause'}))
    assert.equal(count,1,kind)
  }))
})

function fixture(kind) {
  const node={id:'n',host:'worker',orcaSessionId:sid,agent:'codex'}
  const state={pages:[{id:'p',nodes:[node]}]}
  const target={id:'worker',agents:[{orcaSessionId:sid,state:'done'}]}
  const workers=new Map([[target.id,target]]),pendingJobs=new Map()
  const read=()=>state
  const routing=hubRouting({workers,read,pendingJobs,online:()=>true,freshHeartbeat:()=>true})
  routing.observeQueue(target,target.agents)
  let attempts=0,sends=0
  const run=async a=>{
    if (a[1]==='read') return {...idle(),epoch:kind==='epoch' && sends?'changed':'original'}
    sends++
    if (kind==='unknown') throw Object.assign(Error('timeout'),{code:'ETIMEDOUT'})
    if (sends===1 || kind==='bounded') throw offline()
    return success
  }
  const send=hubDispatch({read,save:fn=>fn(state),changed(){},guardRetry:routing.guardRetry,
    dispatch:async(host,type,payload)=>{
      routing.checkQueue(payload,target)
      attempts++
      assert.equal(payload.requestId,'same')
      let body
      try {
        await sendVerified(run,args,{requestId:payload.requestId,forwardRetry:true,retryStamp:payload.retryStamp})
        body={ok:true,result:success}
      } catch(e) {
        body={ok:false,error:e.message,result:{notSent:e.notSent,retryStamp:e.retryStamp,sessionBusy:e.sessionBusy}}
      }
      if (kind==='pause') node.queuePaused=true
      if (kind==='answer') target.agents[0].hasPendingQuestion=true
      if (kind==='stop') setTimeout(()=>send.cancelRetry(sid),10)
      if (kind==='missing') routing.observeQueue(target,[])
      return new Promise((resolve,reject)=>{
        pendingJobs.set('job',{type,target,resolve,reject})
        settleWorkerResult(pendingJobs,{...body,jobId:'job',workerId:host})
      })
    }})
  return {submit:()=>send('worker','runNode',{node,requestId:'same'}),counts:()=>[attempts,sends]}
}
test('Hub owns a single budget across Worker results; no duplicate request replay',async()=>{
  const f=fixture('ok')
  await f.submit()
  await assert.rejects(f.submit(),/重复/)
  assert.deepEqual(f.counts(),[2,2])
})
test('Hub and Worker stop at three attempts total and reject changed or uncertain evidence',async()=>{
  await Promise.all(['pause','answer','stop','unknown','missing','epoch','bounded'].map(async kind=>{
    const f=fixture(kind)
    await assert.rejects(f.submit())
    await wait(15)
    assert.deepEqual(f.counts(),kind==='bounded'?[3,3]:kind==='epoch'?[2,1]:[1,1],kind)
  }))
})

test('a receipt, a conflicting acknowledgement or missing worker identity cannot authorize transport retry',async()=>{
  for (const extra of [{deliveryProof:{}},{receipt:{}},{delivered:true},{accepted:true},{orchestrationRequestId:'id'},{}]) {
    const pending=new Map()
    const result=new Promise((resolve,reject)=>pending.set('j',{label:'mock',target:{id:'worker'},type:'runNode',resolve,reject}))
    settleWorkerResult(pending,{jobId:'j',workerId:Object.keys(extra).length?'worker':undefined,ok:false,
      result:{notSent:true,retryStamp:'a'.repeat(64),...extra}})
    await assert.rejects(result,e=>!transientUnsent(e))
  }
})

test('unknown delivery remains guarded even across repeated requests and identical input',async()=>{
  let count=0
  const run=async a=>{
    if (a[1]==='read') return idle()
    count++
    throw Object.assign(Error('operation_unknown'),{code:'operation_unknown'})
  }
  const send=()=>sendVerified(run,args,{requestId:'uncertain'})
  await assert.rejects(send(),/未知/)
  await assert.rejects(send(),/重复/)
  assert.equal(count,1)
})
