import test from 'node:test'
import assert from 'node:assert/strict'
import {workerLink,heartbeatTelemetry,heartbeatAfterJob} from '../mindflow-hub/direct-worker-link.mjs'
import {workerTransport} from '../mindflow-hub/direct-worker-transport.mjs'

const ok=data=>({ok:true,json:async()=>({ok:true,...data})})
const hang=signal=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('private')),{once:true}))
function fixture(t,respond,telemetry) {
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
  const link=workerLink({hubUrl,workerId,headers,transport,failed:r=>{errors.push(r);telemetry?.reset(r)},log:l=>lines.push(l),
    async heartbeat(receive) {
      const sample=telemetry?.sample({shelf:[{content:'private'.repeat(2500)}],
        outputsBySession:{one:[{summary:'private'.repeat(1500)}]}},true)
      revision++
      const body=sample?JSON.stringify({agents:[{revision}],selectionAck:[revision],...sample.fields}):String(revision)
      const data=await receive({method:'POST',headers:headers(),body})
      sample?.ack()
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

test('history and attachment reads cannot fan out into new heartbeats',()=>{
  for (const type of ['readChat','readTaskFile','downloadTaskFile','listWorkspaceFiles','readImage'])
    assert.equal(heartbeatAfterJob(type),false)
  for (const type of ['runNode','renameOrca','saveCanvasFile']) assert.equal(heartbeatAfterJob(type),true)
})

test('telemetry acknowledges only successful samples and refreshes retained lists',t=>{
  t.mock.timers.enable({apis:['Date'],now:1800000000000})
  const tel=heartbeatTelemetry()
  const vault={shelf:[{content:'a'.repeat(16000)}],outputsBySession:{one:[{id:'1',title:'old'}],two:[{id:'2'}]}}
  const sample=()=>tel.sample(vault,true)
  const first=sample()
  assert.equal(first.fields.shelfAuthoritative,true)
  assert.deepEqual(Object.keys(first.fields.outputsBySession),['one','two'])
  assert.deepEqual(sample().fields,first.fields)
  first.ack()
  assert.deepEqual(sample().fields,{})
  vault.outputsBySession.one[0].title='changed'
  const delta=sample()
  assert.equal(delta.fields.shelf,undefined)
  assert.deepEqual(Object.keys(delta.fields.outputsBySession),['one'])
  delta.ack()
  assert.deepEqual(sample().fields,{})
  t.mock.timers.tick(60000)
  const periodic=sample()
  assert.deepEqual(Object.keys(periodic.fields.outputsBySession),['one','two'])
  assert.equal(periodic.fields.shelf,vault.shelf)
  tel.reset()
  periodic.ack()
  assert.equal(sample().fields.shelf,vault.shelf)
  assert.equal(tel.sample({shelf:[],shelfAuthoritative:false},true).fields.shelf,undefined)
  assert.deepEqual(tel.sample({shelf:[]},true).fields.shelf,[])
})

test('timeout recovery defers only optional data, preserves bootstrap and resamples after backoff',t=>{
  t.mock.timers.enable({apis:['Date'],now:1800000000000})
  const tel=heartbeatTelemetry()
  const vault={shelf:[{key:'old'}],outputsBySession:{a:[{id:'first'}]}}
  const first=tel.sample(vault,true)
  tel.reset('headers-timeout')
  first.ack()
  assert.equal(tel.deferred(),true)
  assert.deepEqual(tel.sample(vault,false).fields.shelf,vault.shelf)
  const light=tel.sample(vault,true)
  assert.deepEqual(light.fields,{})
  light.ack()
  vault.shelf=[{key:'new'}]
  vault.outputsBySession.a=[{id:'second'}]
  t.mock.timers.tick(10000)
  const next=tel.sample(vault,true)
  assert.deepEqual(next.fields.shelf,[{key:'new'}])
  assert.deepEqual(next.fields.outputsBySession.a,[{id:'second'}])
  next.ack()
  assert.deepEqual(tel.sample(vault,true).fields,{})
})

test('header timeout retries a fresh live sample and restores optional telemetry without replay',async t=>{
  let beats=0
  const f=fixture(t,(route,{signal})=>{
    if (route==='poll' || ++beats===1) return hang(signal)
    return ok({jobs:[{jobId:'private',type:'direct:runNode'}]})
  },heartbeatTelemetry())
  const initial=f.link.start()
  await f.tick(7000)
  await initial
  assert.deepEqual(f.errors,['headers-timeout'])
  await f.tick(500)
  const requests=()=>f.requests('heartbeat').map(r=>JSON.parse(r.body))
  const [large,light]=requests()
  assert.ok(large.shelf && large.outputsBySession)
  assert.deepEqual(light,{agents:[{revision:2}],selectionAck:[2]})
  assert.match(f.lines[0],/bytes=\d+ prepareMs=\d+/)
  assert.doesNotMatch(f.lines.join(' '),/private/)
  await f.tick(10500)
  await f.link.send()
  const restored=requests().at(-1)
  assert.deepEqual(restored.shelf,large.shelf)
  assert.deepEqual(restored.outputsBySession,large.outputsBySession)
  assert.deepEqual(f.runs,['private'])
  t.diagnostic('sample bytes '+JSON.stringify(large).length+' -> '+JSON.stringify(light).length)
})
