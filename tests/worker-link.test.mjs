import test from 'node:test'
import assert from 'node:assert/strict'
import {workerLink} from '../mindflow-hub/direct-worker-link.mjs'
import {workerTransport} from '../mindflow-hub/direct-worker-transport.mjs'

const ok=data=>({ok:true,json:async()=>({ok:true,...data})})
const hang=signal=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('private')),{once:true}))
function fixture(t,respond) {
  const hubUrl='https://private.invalid',workerId='private',headers=()=>({authorization:'private'})
  const lines=[],errors=[],calls=[],runs=[]
  let revision=0
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:1800000000000})
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const route=new URL(url).pathname.split('/').pop()
    calls.push({route,...options})
    if (route==='result') return ok({matched:true})
    return respond(route,options)
  })
  const transport=workerTransport({hubUrl,workerId,headers,stopped:()=>false,execute:async job=>{
    runs.push(job.jobId)
    await transport.reply(job,{ok:true})
  }})
  const link=workerLink({hubUrl,workerId,headers,transport,failed:r=>errors.push(r),log:l=>lines.push(l),
    async heartbeat(receive) {
      const data=await receive({method:'POST',headers:headers(),body:String(++revision)})
      for (const job of data.jobs || []) void transport.accept(job)
    }})
  t.after(()=>link.stop())
  const tick=async ms=>{
    while (ms>1000) { t.mock.timers.tick(1000); ms-=1000 }
    t.mock.timers.tick(ms)
    await new Promise(r=>setImmediate(r))
  }
  const requests=route=>calls.filter(c=>c.route===route)
  return {tick,link,lines,errors,runs,requests}
}

test('502/503 backoff is bounded, resamples state and never repeats a mutation',async t=>{
  const jobs=[{jobId:'private',type:'direct:runNode'}]
  let faults=6,polls=0
  const f=fixture(t,(route,{signal})=>{
    if (route==='poll') return ++polls===1?ok({jobs}):hang(signal)
    if (faults-->0) return {ok:false,status:faults%2?502:503}
    return ok({jobs})
  })
  await f.link.start()
  await f.tick(0)
  for (const delay of [500,1000,2000,4000,5000,5000]) {
    const count=f.requests('heartbeat').length
    await f.tick(delay-1)
    assert.equal(f.requests('heartbeat').length,count)
    await f.tick(1)
    assert.equal(f.requests('heartbeat').length,count+1)
  }
  assert.deepEqual(f.requests('heartbeat').map(c=>c.body),['1','2','3','4','5','6','7'])
  assert.deepEqual(f.runs,['private'])
  assert.match(f.lines.join(' '),/502.*503.*recovered/)
  for (const line of f.lines) {
    assert.match(line,/^\d{4}-.*Z \[MindFlow Worker\]/)
    assert.doesNotMatch(line,/private/)
  }
})

test('poll outages cannot block heartbeats, stop cancels retries and error details stay local',async t=>{
  let polls=0
  const f=fixture(t,route=>{
    if (route==='heartbeat') return ok()
    if (++polls===1) throw Error('private')
    return {ok:false,status:503}
  })
  await f.link.start()
  for (const ms of [0,500,1000,2000,1000]) await f.tick(ms)
  assert.equal(f.requests('heartbeat').length,2)
  assert.equal(polls,4)
  assert.doesNotMatch(f.lines.join(' '),/private/)
  f.link.stop()
  await f.tick(30000)
  assert.equal(polls,4)
  assert.equal(f.requests('heartbeat').length,2)
})

test('wake expires stale headers, coalesces heartbeat and preserves live body download',async t=>{
  const f=fixture(t,(route,{signal})=>route==='poll'?{ok:true,json:()=>hang(signal)}:hang(signal))
  const first=f.link.start()
  assert.equal(f.link.send(),first)
  await f.tick(7000)
  await first
  assert.deepEqual(f.errors,['headers-timeout'])
  await f.tick(500)
  t.mock.timers.setTime(Date.now()+10000)
  await f.tick(1000)
  assert.equal(f.errors.length,2)
  assert.equal(f.requests('poll')[0].signal.aborted,false)
  assert.match(f.lines.join(' '),/clock-gap/)
  t.mock.timers.setTime(Date.now()+60000)
  await f.tick(1000)
  assert.equal(f.requests('poll')[0].signal.aborted,true)
  assert.match(f.lines.join(' '),/body-timeout/)
  await f.tick(500)
  assert.equal(f.requests('poll').length,2)
})

test('lost registration requests a fresh heartbeat without bypassing an existing retry',async t=>{
  let beats=0
  const f=fixture(t,(route,{signal})=>{
    if (route==='poll') return beats<4?ok({unregistered:true}):ok()
    beats++
    return beats===2?{ok:false,status:503}:ok()
  })
  await f.link.start()
  await f.tick(0)
  assert.equal(beats,2)
  await f.tick(499)
  assert.equal(beats,2)
  await f.tick(1)
  assert.equal(beats,3)
  await f.tick(1000)
  assert.equal(beats,4)
  await f.tick(2000)
  assert.equal(f.requests('poll').length,4)
  assert.match(f.lines.join(' '),/poll recovered/)
})
