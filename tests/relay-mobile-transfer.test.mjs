import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {createHash} from 'node:crypto'
import {gunzipSync} from 'node:zlib'
import fs from 'node:fs'
import os from 'node:os'
import http from 'node:http'
import path from 'node:path'
import {createServer} from '../mindflow-relay/server.mjs'
import {createMobileCloud} from '../context-dock-plugin/src/mobile-cloud.mjs'

const snapshot='mindflow.getSnapshot',history='mindflow.readChat'
const target={pageId:'p',nodeId:'n0',expectedSessionId:'s0'}
const sample=i=>Array.from({length:12},(_,j)=>
  `检查任务 ${i} 的第 ${j} 个步骤，记录时间与结果 ${createHash('sha256').update(i+'/'+j).digest('hex')}`).join('\n')

async function setup(t,lag=0) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'mf-transfer-'))
  const old=process.env.HOME
  process.env.HOME=home
  const server=createServer({dir:path.join(home,'relay')})
  const nativeFetch=globalThis.fetch
  let mac
  t.after(async()=>{
    await mac?.stop()
    server.closeAllConnections()
    await new Promise(done=>server.close(done))
    if (old===undefined) delete process.env.HOME
    else process.env.HOME=old
    fs.rmSync(home,{recursive:true,force:true})
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const root='http://127.0.0.1:'+server.address().port+'/'
  // No external calls. Exercise the Mac's actual polling, projection and result.
  t.mock.method(globalThis,'fetch',(url,opts)=>nativeFetch(root+new URL(url).pathname.split('/').at(-1),opts))
  const nodes=Array.from({length:100},(_,i)=>({id:'n'+i,orcaSessionId:'s'+i,liveState:'done',
    title:'Task '+i,lastAssistantMessage:sample(i),prompt:'not-for-phone'}))
  const entries=nodes.map((n,i)=>({ordinal:i+1,role:'assistant',text:n.lastAssistantMessage}))
  const calls=[]
  mac=createMobileCloud({scope:()=>({enabled:true,vault:home,workerId:'mock'}),dispatch:async name=>{
    calls.push(name)
    if (lag) await delay(lag)
    if (name===snapshot) return {pages:[{id:'p',title:'Test',nodes}]}
    assert.equal(name,history)
    return {orcaSessionId:'s0',state:'done',entries}
  }})
  const credentials={username:'fixture',password:'test-only-pass'}
  await mac.manage({op:'cloudRegister',...credentials})
  await mac.manage({op:'cloudStart',pageId:'p'})
  const post=async(route,body,token)=> (await nativeFetch(root+route,{method:'POST',
    headers:{'Content-Type':'application/json',...(token && {Authorization:'Bearer '+token})},
    body:JSON.stringify(body)})).json()
  const {token}=await post('login',credentials)
  let device
  for (let i=0;i<100 && !device;i++) {
    device=(await post('devices',{},token)).devices[0]
    if (!device) await delay(10)
  }
  assert.ok(device)
  calls.length=0
  async function read(name,encoding,rate=0) {
    const start=performance.now()
    const req=http.request(root+'request',{method:'POST',headers:{Authorization:'Bearer '+token,
      'Content-Type':'application/json','Accept-Encoding':encoding},signal:AbortSignal.timeout(8000)})
    req.end(JSON.stringify({deviceId:device.id,body:{name,input:name===snapshot?{}:target}}))
    const [res]=await once(req,'response')
    const headers=res.headers,chunks=[]
    assert.equal(res.statusCode,200)
    assert.equal(headers['cache-control'],'no-store')
    const first=performance.now()
    let bytes=0
    for await (const part of res) {
      bytes+=part.length
      chunks.push(part)
      const remaining=rate && first+bytes*1000/rate-performance.now()
      if (remaining>0) await delay(remaining)
    }
    assert.equal(Number(headers['content-length']),bytes)
    const raw=Buffer.concat(chunks),codec=headers['content-encoding']
    const data=JSON.parse(codec==='gzip'?gunzipSync(raw):raw)
    assert.ok(data.ok)
    assert.doesNotMatch(JSON.stringify(data),/not-for-phone/)
    return {data,bytes,codec,first:first-start,total:performance.now()-start}
  }
  const initial=()=>post('devices',{initialSnapshot:true},token)
  return {read,nodes,calls,post,initial,deviceId:device.id}
}

test('one cold devices POST returns the same projected Mac output as a separate snapshot request',async t=>{
  const {initial,read,calls,deviceId}=await setup(t)
  const directory=await initial()
  assert.deepEqual(calls,[snapshot])
  assert.deepEqual(directory.devices.map(d=>d.id),[deviceId])
  const separate=await read(snapshot,'gzip')
  assert.deepEqual(directory.initialSnapshot,{deviceId,output:separate.data.output})
  assert.deepEqual(calls,[snapshot,snapshot])
})

test('a compressed read does not expose the device to a second account',async t=>{
  const {read,post,deviceId,calls}=await setup(t)
  assert.equal((await read(snapshot,'gzip')).codec,'gzip')
  const other=await post('register',{username:'other',password:'another-test-password'})
  assert.ok(other.token)
  const denied=await post('request',{deviceId,body:{name:snapshot,input:{}}},other.token)
  assert.equal(denied.ok,false)
  assert.ok(!('output' in denied))
  assert.deepEqual(calls,[snapshot])
})

if (process.env.MF_TRANSFER_BENCH==='1') test('paced mobile benchmark',async t=>{
  const {read}=await setup(t,25)
  for (const name of [snapshot,history]) {
    await read(name,'gzip')
    const runs=[]
    for (let i=0;i<5;i++) runs.push(await read(name,'gzip',500000))
    const median=k=>runs.map(r=>r[k]).sort((a,b)=>a-b)[2].toFixed(1)
    console.log(name,runs[0].codec || 'identity',runs[0].bytes,'headersMs',median('first'),'totalMs',median('total'))
  }
})

test('negotiated gzip preserves current projected reads and never reuses a prior response',async t=>{
  const {read,nodes,calls}=await setup(t)
  for (const name of [snapshot,history]) {
    const plain=await read(name,'identity')
    assert.equal(plain.codec,undefined)
    const packed=await read(name,'br, GZip;q=0.9')
    assert.equal(packed.codec,'gzip')
    assert.ok(packed.bytes<plain.bytes)
    assert.deepEqual(packed.data,plain.data)
    for (const encoding of ['gzip;q=0, *;q=1','identity;q=1, gzip;q=0.1']) {
      const raw=await read(name,encoding)
      assert.equal(raw.codec,undefined)
      assert.deepEqual(raw.data,plain.data)
    }
  }
  assert.deepEqual(calls,[snapshot,snapshot,snapshot,snapshot,...Array(4).fill([snapshot,history]).flat()])
  nodes[0].title='updated'
  const fresh=await read(snapshot,'gzip')
  assert.equal(fresh.data.output.pages[0].nodes[0].title,'updated')
  nodes.splice(1)
  nodes[0].lastAssistantMessage=''
  assert.equal((await read(snapshot,'gzip')).codec,undefined)
})

test('managed ingress forwards compression negotiation without forwarding arbitrary headers',()=>{
  const config=fs.readFileSync(new URL('../mindflow-relay/gateway.conf',import.meta.url),'utf8')
  assert.match(config,/proxy_pass_request_headers off;/)
  assert.match(config,/proxy_set_header Accept-Encoding \$http_accept_encoding;/)
})
