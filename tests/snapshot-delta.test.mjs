import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import {once} from 'node:events'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {hubResponses} from '../mindflow-hub/hub-response.mjs'
import {encodeDelta,snapshotDeltas} from '../mindflow-hub/snapshot-delta.mjs'
import {digest,deltaHeader,deltaFormat,restoreSnapshot,packetLimit} from '../context-dock-plugin/src/snapshot-delta.mjs'
import {callRemoteHubIfEnabled} from '../context-dock-plugin/src/remote-hub-bridge.mjs'

const header='X-MindFlow-Snapshot'
const token='test-only'
const action='mindflow.getSnapshot'
const wire=output=>Buffer.from(JSON.stringify({ok:true,output}))
const memo=bytes=>({bytes,version:digest(bytes)})
const sample=title=>({pages:[{id:'p',nodes:[{id:'n',title,prompt:'长文本🌍'.repeat(15000)}]}]})
const base=memo(wire(sample('旧')))
const next=memo(wire(sample('新名称')))
const packet=encodeDelta(base.bytes,base.version,next.bytes)
function temp(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mf-delta-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}
async function listen(t,server) {
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  return 'http://127.0.0.1:'+server.address().port
}

test('bounded binary records round-trip insertion, deletion and Unicode without property mutation',()=>{
  const altered=Buffer.from(next.bytes.toString().replace('"pages":','"__proto__":{"polluted":1},"pages":'))
  for (const [a,b] of [[base,next],[next,base],[base,memo(altered)]]) {
    const delta=encodeDelta(a.bytes,a.version,b.bytes)
    assert.ok(delta.length<2048)
    const restored=restoreSnapshot(delta,a,b.version)
    assert.deepEqual(restored,b.bytes)
    assert.equal(JSON.parse(restored).output.polluted,undefined)
    assert.equal({}.polluted,undefined)
  }
  assert.equal(encodeDelta(base.bytes,base.version,Buffer.alloc(150000,77)),undefined)
  assert.equal(encodeDelta(base.bytes,base.version,Buffer.alloc(8*1024*1024+1)),undefined)
  const select=snapshotDeltas()
  assert.equal(select('a',base.version,'v1',base.bytes),undefined)
  assert.equal(select('b',next.version,base.version,next.bytes),undefined)
  assert.ok(select('b',base.version,next.version,base.bytes))
})

test('reject corrupt base, target, oversized or truncated records and trailing data',()=>{
  for (const bad of [Buffer.alloc(packetLimit+1),packet.subarray(0,-1),Buffer.concat([packet,Buffer.of(1)]),
      ...[32,36,40,44].map(i=>{const copy=Buffer.from(packet);copy.writeUInt32BE(0xffffffff,i);return copy})])
    assert.throws(()=>restoreSnapshot(bad,base,next.version))
  assert.throws(()=>restoreSnapshot(packet,{...base,bytes:next.bytes},next.version))
  assert.throws(()=>restoreSnapshot(packet,next,next.version))
  assert.throws(()=>restoreSnapshot(packet,base,'0'.repeat(64)))
})

test('only authenticated bearer empty RPC with explicit negotiation can seed and receive a patch',async t=>{
  const dataDir=temp(t)
  const save=title=>fs.writeFileSync(path.join(dataDir,'hub-state.json'),JSON.stringify({activePageId:'p',...sample(title)}))
  save('first')
  const url=await listen(t,createStandaloneHub({dataDir,authToken:token}).server)
  const call=(version,input={},extra={})=>fetch(url+'/api/request',{method:'POST',
    headers:{authorization:'Bearer '+token,[header]:version,[deltaHeader]:deltaFormat,...extra},
    body:JSON.stringify({name:action,input})})
  const first=await call('v1')
  const prior=memo(Buffer.from(await first.arrayBuffer()))
  assert.equal(prior.version,first.headers.get(header))
  assert.equal((await call(prior.version)).status,204)
  save('updated')
  const denied=await call(prior.version,{}, {authorization:'Bearer wrong'})
  assert.equal(denied.status,401)
  assert.equal(denied.headers.get(deltaHeader),null)
  for(const [input,extra] of [[{host:'other'},{}],[null,{}],[[],{}],[{}, {[deltaHeader]:'future'}],
      [{},{authorization:'',cookie:'mf_token='+token}]]) {
    const full=await call(prior.version,input,extra)
    assert.equal(full.headers.get(deltaHeader),null)
    assert.ok((await full.json()).ok)
  }
  const patch=await call(prior.version)
  assert.equal(patch.headers.get(deltaHeader),deltaFormat)
  assert.equal(patch.headers.get('cache-control'),'no-store')
  const decoded=restoreSnapshot(Buffer.from(await patch.arrayBuffer()),prior,patch.headers.get(header))
  assert.equal(JSON.parse(decoded).output.pages[0].nodes[0].title,'updated')
  const miss=await call(prior.version)
  assert.equal(miss.headers.get(deltaHeader),null)
  assert.deepEqual(Buffer.from(await miss.arrayBuffer()),decoded)
})

test('real Hub and bridge use full, delta and 204 in sequence',async t=>{
  const dataDir=temp(t),dir=temp(t)
  const {server}=createStandaloneHub({dataDir,authToken:token})
  const hubUrl=await listen(t,server)
  const replies=[]
  server.on('request',(_,res)=>res.once('finish',()=>replies.push([res.statusCode,res.getHeader(deltaHeader)])))
  fs.writeFileSync(path.join(dir,'remote-hub.json'),JSON.stringify({enabled:true,workerId:'sample',token,hubUrl}))
  for(const title of ['first','修订','修订']){
    fs.writeFileSync(path.join(dataDir,'hub-state.json'),JSON.stringify({activePageId:'p',...sample(title)}))
    const result=await callRemoteHubIfEnabled(dir,action,{}, {clientOnly:true})
    assert.equal(result.pages[0].nodes[0].title,title)
    result.pages.length=0
  }
  assert.deepEqual(replies,[[200,undefined],[200,deltaFormat],[204,undefined]])
})

test('bridge validates before memoizing, retries corrupt delta once without negotiation, never retries denial',async t=>{
  const dir=temp(t)
  fs.writeFileSync(path.join(dir,'remote-hub.json'),JSON.stringify({enabled:true,workerId:'sample',token,hubUrl:'https://fixture.invalid'}))
  const read=()=>callRemoteHubIfEnabled(dir,action,{}, {clientOnly:true})
  const seen=[]
  const full=()=>new Response(base.bytes,{headers:{[header]:base.version}})
  const patch=(value=packet,version=next.version)=>new Response(value,{headers:{[header]:version,[deltaHeader]:deltaFormat}})
  const responses=[full(),patch(),new Response(null,{status:204,headers:{[header]:next.version}}),
    patch(),full(),patch(Buffer.alloc(packetLimit+1)),full(),patch(packet,'f'.repeat(64)),patch(),new Response(null,{status:403})]
  t.mock.method(globalThis,'fetch',async(_,options)=>{
    seen.push([options.headers[header],options.headers[deltaHeader]])
    return responses.shift()
  })
  await read()
  const changed=await read()
  assert.equal(changed.pages[0].nodes[0].title,'新名称')
  changed.pages.length=0
  assert.equal((await read()).pages.length,1)
  for(let i=0;i<2;i++){
    assert.equal((await read()).pages[0].nodes[0].title,'旧')
    assert.deepEqual(seen.at(-1),['v1',undefined])
  }
  await assert.rejects(read())
  assert.equal(seen.length,9)
  await assert.rejects(read(),/403/)
  assert.equal(seen.length,10)
  assert.deepEqual(seen[1],[base.version,deltaFormat])
})

// Isolate wire costs: same object pair, serialize + HTTP loopback + decode +
// integrity checks + JSON parse. No project/worker probes or buildSnapshot.
if(process.env.MF_DELTA_BENCH==='1') test('2.8 MB sparse change round trip',async t=>{
  const nodes=Array.from({length:4000},(_,i)=>({
    id:'node-'+i,title:'Sample task '+i,liveState:'working',host:'fixture',
    text:Array.from({length:6},(_,j)=>'Sample history '+digest(i+'-'+j)).join(' '),
    detail:(digest('detail'+i)+digest('suffix'+i)).slice(0,70)
  }))
  const a={pages:[{id:'sample',nodes}],padding:''}
  a.padding=' '.repeat(2800000-wire(a).length)
  const b=structuredClone(a)
  for(let i=0;i<12;i++){
    const row=b.pages[0].nodes[100+i*300]
    row.detail=row.detail.replace(/./g,c=>((parseInt(c,16)+1)%16).toString(16))
  }
  const outputs=[a,b]
  const versions=outputs.map(o=>digest(wire(o)))
  const responses=hubResponses()
  let index=0
  const url=await listen(t,http.createServer((req,res)=>{
    if(req.headers.authorization!=='Bearer '+token) return res.writeHead(401).end()
    req.resume()
    responses.result(req,res,outputs[index],true,'benchmark')
  }))
  for(const codec of ['br','gzip']) for(const enabled of [false,true]){
    let prior,wireSize,coding
    const times=[]
    for(let i=0;i<13;i++){
      index=i%2
      const start=performance.now()
      const res=await fetch(url,{method:'POST',headers:{authorization:'Bearer '+token,
        'accept-encoding':codec,[header]:prior?.version || 'v1',...(enabled?{[deltaHeader]:deltaFormat}:{})},
        body:JSON.stringify({name:action,input:{}})})
      const payload=Buffer.from(await res.arrayBuffer())
      const version=res.headers.get(header)
      const patch=res.headers.get(deltaHeader)
      const bytes=patch?restoreSnapshot(payload,prior,version):payload
      if(!patch) assert.equal(digest(bytes),version)
      const parsed=JSON.parse(bytes)
      const elapsed=performance.now()-start
      assert.equal(version,versions[index])
      assert.equal(bytes.length,2800000)
      assert.equal(parsed.output.pages[0].nodes.length,4000)
      assert.equal(Boolean(patch),enabled && i>0)
      prior={version,bytes}
      if(i>2) times.push(elapsed)
      wireSize=Number(res.headers.get('content-length'))
      coding=res.headers.get('content-encoding') || 'identity'
    }
    times.sort((a,b)=>a-b)
    console.log({codec,enabled,coding,wireSize,medianMs:((times[4]+times[5])/2).toFixed(2)})
  }
})
