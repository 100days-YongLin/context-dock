import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import {once} from 'node:events'
import {createHash} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {brotliCompressSync,constants} from 'node:zlib'
import {fixtureCatalog} from './direct-device-fixture.mjs'

async function fixture(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'mf-pc-snapshot-'))
  const src=path.join(home,'src'),vault=path.join(home,'vault')
  const env=process.env
  process.env={...env,HOME:home,CONTEXT_DOCK_VAULT:vault,ORCA_CLI_COMMAND:home+'/mock',
    ORCA_USER_DATA_PATH:home,CONTEXT_DOCK_DISABLE_ORCA_DB:'1'}
  fs.writeFileSync(home+'/mock',"#!/bin/sh\necho '{}'\n",{mode:0o700})
  fs.mkdirSync(src)
  fs.mkdirSync(vault)
  const original=new URL('../context-dock-plugin/src/',import.meta.url)
  for (const name of fs.readdirSync(original).filter(n=>n.endsWith('.mjs')))
    fs.copyFileSync(new URL(name,original),path.join(src,name))
  fixtureCatalog(src)
  fs.appendFileSync(src+'/direct-catalog.mjs',"\nexport * from './direct-catalog-original.mjs'\n")
  fs.writeFileSync(src+'/mobile-cloud.mjs','export function createMobileCloud(){return {stop(){}}}')
  const bridge=await import(pathToFileURL(src+'/remote-hub-bridge.mjs'))
  const dashboard=await import(pathToFileURL(src+'/dashboard-server.mjs'))
  t.after(()=>{
    bridge.stopEmbeddedRemoteWorker()
    dashboard.stopDashboardServer()
    process.env=env
    fs.rmSync(home,{recursive:true,force:true})
  })
  const connect=(hubUrl,token='test')=>fs.writeFileSync(vault+'/remote-hub.json',
    JSON.stringify({enabled:true,hubUrl,workerId:'pc',token}))
  return {bridge,dashboard,vault,connect}
}

test('concurrent desktop snapshots share a compressed response only while in flight and within one binding',async t=>{
  const {connect,dashboard,bridge,vault}=await fixture(t)
  const sample=Array.from({length:24000},(_,i)=>({id:'n'+i,state:i%2?'working':'done',
    summary:createHash('sha256').update(String(i)).digest('hex')}))
  const payload=JSON.stringify({ok:true,output:{pages:[{id:'sample',nodes:[]}],sample}})
  const bytes=brotliCompressSync(payload,{params:{[constants.BROTLI_PARAM_QUALITY]:4}})
  const reads=[],beats=[]
  let refuse=false,malformed=false
  const hub=http.createServer(async(req,res)=>{
    if (req.url.startsWith('/api/worker/poll')) return
    let data=''
    for await (const chunk of req) data+=chunk
    const body=JSON.parse(data)
    if (req.url.endsWith('/heartbeat')) {
      beats.push({body,size:Buffer.byteLength(data)})
      res.end(JSON.stringify({ok:!refuse,jobs:[]}))
      return
    }
    reads.push({body,encoding:req.headers['accept-encoding']})
    if (malformed) return res.end(JSON.stringify({ok:true,output:null}))
    setTimeout(()=>{
      res.writeHead(200,{'Content-Encoding':'br'})
      res.end(bytes)
    },120)
  })
  hub.listen(0,'127.0.0.1')
  await once(hub,'listening')
  t.after(()=>{hub.closeAllConnections();hub.close()})
  const remote='http://127.0.0.1:'+hub.address().port
  connect(remote)
  const file=vault+'/_global/context/sample.md'
  fs.mkdirSync(path.dirname(file),{recursive:true})
  fs.writeFileSync(file,'a'.repeat(15000))
  await bridge.syncEmbeddedRemoteWorker(vault)
  const beat=()=>bridge.triggerEmbeddedHeartbeat(vault)
  await beat()
  assert.ok(beats[0].body.shelf.length)
  assert.equal(beats.at(-1).body.shelf,undefined)
  assert.ok(beats[0].size-beats.at(-1).size>14000)
  t.diagnostic('heartbeat bytes '+beats[0].size+' -> '+beats.at(-1).size)
  fs.writeFileSync(file,'b'.repeat(15000))
  refuse=true
  await beat()
  assert.ok(beats.at(-1).body.shelf[0].content.startsWith('b'))
  refuse=false
  await beat()
  assert.ok(beats.at(-1).body.shelf)
  fs.unlinkSync(file)
  await beat()
  assert.deepEqual(beats.at(-1).body.shelf,[])
  assert.equal(beats.at(-1).body.shelfAuthoritative,true)
  const {url}=await dashboard.ensureDashboardServer({preferredPort:0,onMountChange(){}})
  const call=async(input={})=>(await fetch(url+'/api/request',{method:'POST',
    headers:{origin:url,'content-type':'application/json'},signal:AbortSignal.timeout(4000),
    body:JSON.stringify({name:'mindflow.getSnapshot',input})})).json()
  const results=await Promise.all([call(),call(),call()])
  assert.equal(reads.length,1)
  assert.ok(results.every(r=>r.output?.hubConfig?.localChatHistory===true && r.output.hubConfig.workerId==='pc'))
  assert.match(reads[0].encoding,/br/)
  assert.ok(results.every(r=>r.output?.sample.length===sample.length && r.output.hubMode==='remote-bridged'))
  t.diagnostic('concurrent reads 3 -> '+reads.length+', raw bytes '+payload.length+', br bytes '+bytes.length)
  await Promise.all([call(),call({forceCatalog:true})])
  assert.equal(reads.length,3)
  const old=call()
  for (let i=0;i<100 && reads.length===3;i++) await new Promise(resolve=>setTimeout(resolve,5))
  assert.equal(reads.length,4)
  connect(remote,'rotated')
  const fresh=await call()
  assert.equal((await old).ok,false)
  assert.ok(fresh.ok)
  assert.equal(reads.length,5)
  const graph=vault+'/mindflow.json'
  const local=JSON.stringify({pages:[{id:'local-only',nodes:[]}]})
  fs.writeFileSync(graph,local)
  malformed=true
  const offline=await call()
  assert.equal(offline.output.remoteUnavailable,true)
  assert.equal(offline.output.hubConfig.localChatHistory,true)
  assert.equal(offline.output.hubConfig.workerId,'pc')
  assert.deepEqual(offline.output.pages,[])
  assert.equal(fs.readFileSync(graph,'utf8'),local)
  assert.equal((await call({refreshDirect:true})).ok,false)
  malformed=false
  assert.equal((await call()).output.pages[0].id,'sample')
})

test('a stalled body after headers is cancelled within the ordinary snapshot budget',async t=>{
  const {bridge,vault,connect}=await fixture(t)
  connect('http://example.invalid')
  const timeout=globalThis.setTimeout
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>timeout(fn,ms===15000?10:ms,...args))
  t.mock.method(globalThis,'fetch',async(_,opts)=>({ok:true,json:()=>new Promise((_,reject)=>
    opts.signal.addEventListener('abort',()=>reject(Error('aborted'))))}))
  await assert.rejects(bridge.callRemoteHubIfEnabled(vault,'mindflow.getSnapshot',{},{clientOnly:true}),/快照响应超时/)
})
