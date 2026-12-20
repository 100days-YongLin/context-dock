import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {createAuth} from './auth.mjs'
import {createServer} from './server.mjs'

test('one Ubuntu page remains usable with no Mac poll or share, and never retries against a Mac',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ubuntu-page-'))
  const servers=[]
  t.after(async()=>{
    for (const s of servers) {
      s.closeAllConnections()
      await new Promise(resolve=>s.close(resolve))
    }
    fs.rmSync(dir,{recursive:true,force:true})
  })
  async function listen(s) {
    servers.push(s)
    s.listen(0,'127.0.0.1')
    await once(s,'listening')
    return 'http://127.0.0.1:'+s.address().port
  }
  const auth=createAuth({dir})
  const phone=(await auth.register('phone','fixture-pass')).token
  const other=(await auth.register('other','fixture-pass')).token
  const key=randomUUID(),calls=[]
  let offline=false
  const node={id:'task',host:'mini',sessionHost:'mini',orcaSessionId:'bound',
    runtime:'direct',agent:'codex',liveState:'done'}
  const snap={pages:[{id:'board',nodes:[node]},{id:'other',nodes:[node]}],
    catalog:{hosts:[{id:'mini',online:true,label:'Fixture'}]}}
  const url=await listen(http.createServer(async(req,res)=>{
    assert.equal(req.url,'/api/request')
    assert.ok(req.headers.authorization==='Bearer '+key)
    let text=''
    for await(const chunk of req)text+=chunk
    const {name,input}=JSON.parse(text)
    calls.push({name,input})
    if(offline){res.writeHead(503);res.end();return}
    const output=name==='mindflow.readChat'
      ? {orcaSessionId:'bound',state:'done',entries:[{role:'assistant',ordinal:1,text:'fixture reply'}]}
      : snap
    res.end(JSON.stringify({ok:true,output}))
  }))
  const hubConfig=path.join(dir,'grant')
  fs.writeFileSync(hubConfig,JSON.stringify({url,token:key,
    accounts:[{username:'phone',pageId:'board',allPages:false}]}),{mode:0o400})
  const base=await listen(createServer({dir,hubConfig,pollMs:100}))
  async function post(route,body,token=phone) {
    const r=await fetch(base+'/'+route,{method:'POST',signal:AbortSignal.timeout(4000),
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)})
    const s=await r.text()
    assert.ok(!s.includes(key)&&!s.includes(phone))
    return {...JSON.parse(s),status:r.status}
  }
  const {devices,initialSnapshot}=await post('devices',{initialSnapshot:true})
  const [device]=devices
  assert.equal(devices.length,1)
  assert.deepEqual(initialSnapshot.output.pages.map(p=>p.id),['board'])
  assert.equal(initialSnapshot.output.canvasIndex,undefined)
  assert.deepEqual((await post('devices',{},other)).devices,[])
  const target={pageId:'board',nodeId:'task',expectedSessionId:'bound'}
  const request=(name,input,deviceId=device.id)=>post('request',{deviceId,body:{name:'mindflow.'+name,input}})
  assert.equal((await request('readChat',target)).output.entries[0].text,'fixture reply')
  const input={...target,runtime:'direct',requestId:randomUUID(),promptOverride:'test'}
  assert.equal((await request('runNode',input)).status,200)
  assert.equal(calls.at(-1).input.expectedSessionId,'bound')
  assert.equal(calls.at(-1).input.host,undefined)
  const count=calls.length
  assert.equal((await request('runNode',{...input,pageId:'other'})).status,403)
  assert.equal((await request('runNode',{...input,host:'other'})).status,403)
  assert.equal(calls.length,count)
  const poll=post('poll',{shareId:randomUUID(),name:'Fixture',label:'Other'})
  const stale=await request('runNode',input,'b'.repeat(32))
  assert.equal(stale.status,404)
  assert.match(stale.error,/刷新设备列表/)
  offline=true
  assert.equal((await request('runNode',{...input,requestId:randomUUID()})).status,504)
  assert.equal((await poll).job,null)
  assert.equal(calls.filter(x=>x.name==='mindflow.runNode').length,1)
})
