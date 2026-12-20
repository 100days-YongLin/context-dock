import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {createHash} from 'node:crypto'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'

const message=i=>Array.from({length:42},(_,j)=>`模拟记录 ${i} 第 ${j} 行，保留换行和完整文本。\n`).join('')
async function fixture(t,benchmark=false) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'mf-response-'))
  const htmlPath=path.join(dataDir,'index.html')
  fs.writeFileSync(htmlPath,message(1).repeat(8))
  const nodes=Array.from({length:benchmark?120:4},(_,i)=>({
    id:'n'+i,host:'mock',launchedHost:'mock',orcaSessionId:'s'+i,agent:'codex',
    inputs:[],outputs:[],title:'Example '+i,prompt:message(i)
  }))
  fs.writeFileSync(path.join(dataDir,'hub-state.json'),JSON.stringify({activePageId:'p',pages:[{id:'p',nodes}]}))
  const {server,buildSnapshot}=createStandaloneHub({dataDir,authToken:'fixture',...(!benchmark && {htmlPath})})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close();fs.rmSync(dataDir,{recursive:true,force:true})})
  const call=(route,body,encoding='gzip, br',auth=true,version)=>fetch('http://127.0.0.1:'+server.address().port+route,{
    method:body?'POST':'GET',headers:{...(auth && {authorization:'Bearer fixture'}),'accept-encoding':encoding,
      ...(version && {'X-MindFlow-Snapshot':version})},
    body:JSON.stringify(body),signal:AbortSignal.timeout(5000)
  })
  const worker=async(route,body)=>(await call('/api/worker/'+route,body)).json()
  const beat=(text,state='done')=>worker('heartbeat',{workerId:'mock',agents:Array.from({length:benchmark?500:4},(_,i)=>({
    orcaSessionId:'s'+i,state,lastAssistantMessage:i?message(i):text
  }))})
  const snapshot=(enc,auth,version,input)=>call('/api/request',{name:'mindflow.getSnapshot',input},enc,auth,version)
  async function history(text,enc) {
    const poll=worker('poll?workerId=mock')
    const response=call('/api/request',{name:'mindflow.readChat',input:{pageId:'p',nodeId:'n0',expectedSessionId:'s0'}},enc)
    const [job]=(await poll).jobs
    assert.equal(job.type,'readChat')
    await worker('result',{workerId:'mock',jobId:job.jobId,ok:true,result:{
      orcaSessionId:'s0',state:'done',entries:[{ordinal:1,role:'assistant',text}]
    }})
    return response
  }
  return {htmlPath,call,beat,snapshot,history,buildSnapshot,stateFile:path.join(dataDir,'hub-state.json')}
}

test('snapshot revisions cover all visible state, authenticate every request and never suppress forced reads',async t=>{
  const {snapshot,beat,stateFile,call}=await fixture(t)
  const header='x-mindflow-snapshot'
  await beat('first')
  const first=await snapshot('br',true,'v1')
  const version=first.headers.get(header)
  const bytes=Buffer.from(await first.arrayBuffer())
  assert.equal(version,createHash('sha256').update(bytes).digest('hex'))
  const same=await snapshot('gzip',true,version)
  assert.equal(same.status,204)
  assert.equal(same.headers.get(header),version)
  assert.equal(same.headers.get('cache-control'),'no-store')
  assert.equal(await same.text(),'')
  const denied=await snapshot('gzip',false,version)
  assert.equal(denied.status,401)
  assert.equal(denied.headers.get(header),null)
  for (const [tag,input] of [[undefined,{}],['bad',{}],[version,{forceCatalog:true}],[version,{refreshDirect:true}]]) {
    const r=await snapshot('gzip',true,tag,input)
    assert.equal(r.status,200)
    assert.equal(r.headers.get(header),null)
    assert.ok((await r.json()).output.pages.length)
  }
  const state=JSON.parse(fs.readFileSync(stateFile,'utf8'))
  state.pages[0].nodes[0].title='Changed'
  fs.writeFileSync(stateFile,JSON.stringify(state))
  const changed=await snapshot('identity',true,version)
  assert.equal((await changed.json()).output.pages[0].nodes[0].title,'Changed')
  const second=changed.headers.get(header)
  assert.notEqual(second,version)
  await beat('first','working')
  const live=await snapshot('gzip',true,second)
  assert.equal((await live.json()).output.orcaSessions[0].state,'working')
  assert.notEqual(live.headers.get(header),second)
  const other=await call('/api/request',{name:'mindflow.readChat',input:{}},'gzip',true,'v1')
  assert.equal(other.status,200)
  assert.equal(other.headers.get(header),null)
})

test('Hub shell authenticates every load, negotiates codecs and invalidates same-size edits',async t=>{
  const {call,htmlPath}=await fixture(t)
  const read=async (enc,expected)=>{
    const r=await call('/',undefined,enc)
    assert.equal(r.headers.get('content-encoding'),expected)
    assert.equal(r.headers.get('vary'),'Accept-Encoding')
    assert.equal(r.headers.get('cache-control'),'no-store')
    assert.equal(await r.text(),fs.readFileSync(htmlPath,'utf8'))
  }
  await Promise.all([read('gzip, br','br'),read('br','br')])
  assert.equal((await call('/',undefined,'br',false)).status,401)
  await read('gzip;q=0.8, br;q=0.1','gzip')
  await read('br;q=0, gzip;q=0',null)
  const time=fs.statSync(htmlPath).mtime
  fs.writeFileSync(htmlPath,message(2).repeat(8))
  fs.utimesSync(htmlPath,time,time)
  await read('br','br')
  fs.unlinkSync(htmlPath)
  assert.equal((await call('/')).status,503)
})

test('Hub snapshots and history use fresh heartbeats and independent worker reads',async t=>{
  const {beat,snapshot,history}=await fixture(t)
  assert.ok((await beat('first  message')).ok)
  const first=await snapshot()
  assert.equal(first.headers.get('content-encoding'),'br')
  const previous=(await first.json()).output.orcaSessions[0]
  assert.equal(previous.lastPreview,'first message')
  assert.equal((await snapshot('br',false)).status,401)
  assert.ok((await beat('other  message','working')).ok)
  const next=await snapshot('gzip')
  assert.equal(next.headers.get('content-encoding'),'gzip')
  const current=(await next.json()).output.orcaSessions[0]
  assert.notEqual(current.messageVersion,previous.messageVersion)
  assert.equal(current.lastPreview,'other message')
  assert.equal(current.state,'working')
  for (const enc of ['br','gzip']) {
    const text=enc+message(5).repeat(12)
    const r=await history(text,enc)
    assert.equal(r.headers.get('cache-control'),'no-store')
    assert.equal(r.headers.get('content-encoding'),enc)
    assert.equal((await r.json()).output.entries[0].text,text)
  }
})

if (process.env.MF_RESPONSE_BENCH==='1') test('Hub response benchmark',async t=>{
  const {beat,call,snapshot,history,buildSnapshot}=await fixture(t,true)
  assert.ok((await beat(message(0))).ok)
  const text=Array.from({length:120},(_,i)=>message(i)).join('')
  const enc=process.env.MF_BENCH_ENCODING || 'gzip, br'
  const first=await snapshot(enc,true,'v1')
  const version=first.headers.get('x-mindflow-snapshot')
  await first.arrayBuffer()
  for (const [label,run] of Object.entries({
    shell:()=>call('/',undefined,enc),snapshot:()=>snapshot(enc),unchanged:()=>snapshot(enc,true,version),
    history:()=>history(text,enc),build:()=>{buildSnapshot()}
  })) {
    const times=[]
    let bytes,codec
    for (let i=0;i<16;i++) {
      const start=performance.now()
      const response=await run()
      if (response) {
        assert.equal(response.status,label==='unchanged'?204:200)
        bytes=response.headers.get('content-length') ?? 0
        codec=response.headers.get('content-encoding')
        await response.arrayBuffer()
      }
      times.push(performance.now()-start)
    }
    console.log(label,codec,bytes,'first',times[0].toFixed(2),'medianMs',times.slice(1).sort((a,b)=>a-b)[7].toFixed(2))
  }
})
