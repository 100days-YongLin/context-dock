import test from 'node:test'
import {randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {createServer} from '../mindflow-relay/server.mjs'

const MiB=1024*1024
const share={name:'Test Mac',label:'Fixture board',shareId:randomUUID()}
const next={...share,shareId:randomUUID()}
const password='  test-password  '
const snap={name:'mindflow.getSnapshot',input:{}}
const write={name:'mindflow.runNode',input:{pageId:'p',nodeId:'n',expectedSessionId:'s',requestId:'fixture-id',promptOverride:'private prompt'}}
const success={ok:true,output:{message:'private result'}}

async function fixture(t,limits={}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mf-relay-'))
  const server=createServer({dir,pollMs:60,requestMs:3000,...limits})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{
    server.closeAllConnections()
    await new Promise(resolve=>server.close(resolve))
    fs.rmSync(dir,{recursive:true,force:true})
  })
  const url='http://127.0.0.1:'+server.address().port
  async function call(route,token,body={},headers={},signal=AbortSignal.timeout(6000)) {
    const response=await fetch(url+'/'+route,{method:'POST',redirect:'error',signal,
      headers:{'Content-Type':'application/json',...(token && {Authorization:'Bearer '+token}),...headers},
      body:typeof body==='string'?body:JSON.stringify(body)})
    assert.equal(response.headers.get('cache-control'),'no-store')
    const data=await response.json()
    assert.equal(data.ok,response.ok)
    return {...data,status:response.status}
  }
  const login=async (username,route='register')=>{
    const session=await call(route,null,{username,password})
    assert.ok(session.ok,session.error)
    assert.equal(session.username,username.toLowerCase())
    assert.ok(session.expiresAt>Date.now()+29*86400000)
    return session.token
  }
  async function online(mac,phone=mac,options=share) {
    const first=await call('poll',mac,options)
    assert.equal(first.job,null)
    const {devices}=await call('devices',phone)
    const device=devices.find(d=>d.label===share.label)
    assert.match(device.id,/^[a-f0-9]{32}$/)
    assert.deepEqual(device,{id:device.id,name:share.name,label:share.label})
    return device.id
  }
  return {dir,url,call,login,online,server}
}

test('relay keeps device lists, dispatched jobs and replies scoped to account and sharing token',async t=>{
  const {call,login,online,dir}=await fixture(t)
  const mac=await login('Alice'),phone=await login('ALICE','login'),other=await login('Bob')
  const deviceId=await online(mac,phone)
  assert.deepEqual((await call('devices',other)).devices,[])
  assert.equal((await call('request',other,{deviceId,body:write})).status,404)
  await call('unshare',other,{shareId:share.shareId})
  const polling=call('poll',mac,share)
  const pending=call('request',phone,{deviceId,body:write})
  const {job}=await polling
  assert.deepEqual(job.body,write)
  const reply={id:job.id,response:success}
  for (const token of [other,phone]) assert.equal((await call('result',token,reply)).status,404)
  assert.equal((await call('poll',mac,share)).job,null)
  assert.equal((await call('result',mac,reply)).ok,true)
  assert.deepEqual(await pending,{...success,status:200})
  assert.equal((await call('result',mac,reply)).status,404)
  await call('unshare',mac,{shareId:share.shareId})
  assert.deepEqual((await call('devices',phone)).devices,[])
  assert.notEqual(await online(mac,mac,next),deviceId)
  assert.equal((await call('logout',mac)).ok,true)
  assert.equal((await call('devices',mac)).status,401)
  assert.deepEqual((await call('devices',phone)).devices,[])
  for (const file of fs.readdirSync(dir,{recursive:true})) {
    const full=path.join(dir,file)
    if (fs.statSync(full).isFile()) {
      const text=fs.readFileSync(full,'utf8')
      for (const value of [mac,phone,password,share.label,write.input.promptOverride,success.output.message]) assert.ok(!text.includes(value))
    }
  }
})

test('only mobile operations reach the Mac, with bounded file and error responses',async t=>{
  const {call,login,online}=await fixture(t)
  const mac=await login('files'),deviceId=await online(mac)
  for (const body of [{name:'mindflow.mutate',input:{}},{name:'mindflow.mobile',input:{}},
    {...snap,input:{host:'other'}},{...write,input:{files:[]}},null])
    assert.equal((await call('request',mac,{deviceId,body})).status,403)
  const base64=Buffer.alloc(MiB,1).toString('base64')
  for (const [name,response] of [['mindflow.claimDelivery',{ok:true,base64}],
    ['mindflow.readChat',{ok:false,error:'会话已切换，请刷新'}],['mindflow.stopNode',success]]) {
    const pending=call('request',mac,{deviceId,body:{name,input:{}}})
    const {job}=await call('poll',mac,share)
    assert.equal(job.body.name,name)
    assert.equal((await call('result',mac,{id:job.id,response:{ok:true,token:'secret'}})).status,400)
    assert.ok((await call('result',mac,{id:job.id,response})).ok)
    assert.deepEqual(await pending,{...response,status:response.ok?200:409})
  }
})

test('claimed and unclaimed deadlines do not requeue writes or accept late results',async t=>{
  const {call,login,online}=await fixture(t,{requestMs:180})
  const mac=await login('timed'),deviceId=await online(mac)
  const send=()=>call('request',mac,{deviceId,body:write})
  assert.equal((await send()).status,504)
  assert.equal((await call('poll',mac,share)).job,null)
  const pending=send()
  const {job}=await call('poll',mac,share)
  const timeout=await pending
  assert.equal(timeout.status,504)
  assert.match(timeout.error,/核对/)
  assert.equal((await call('result',mac,{id:job.id,response:success})).status,404)
  assert.equal((await call('poll',mac,share)).job,null)
})

test('unshare, requester logout and liveness expiry immediately cut off outstanding work',async t=>{
  const {call,login,online}=await fixture(t,{offlineMs:320})
  const mac=await login('offline'),phone=await login('offline','login')
  const deviceId=await online(mac)
  for (const [op,token] of [['logout',phone],['unshare',mac]]) {
    const pending=call('request',token,{deviceId,body:snap})
    const {job}=await call('poll',mac,share)
    assert.ok((await call(op,token,op==='unshare'?{shareId:share.shareId}:{})).ok)
    assert.equal((await pending).ok,false)
    assert.equal((await call('result',mac,{id:job.id,response:success})).status,404)
  }
  assert.equal((await call('request',mac,{deviceId,body:snap})).status,404)
  await online(mac,mac,next)
  await delay(350)
  assert.deepEqual((await call('devices',mac)).devices,[])
  assert.equal((await call('request',mac,{deviceId,body:snap})).status,404)
})

test('disconnected phone drops unclaimed work and excess requests leave control capacity',async t=>{
  const {call,login,online,server}=await fixture(t)
  const mac=await login('capacity'),deviceId=await online(mac)
  const controller=new AbortController()
  const received=once(server,'request')
  const pending=call('request',mac,{deviceId,body:write},{},controller.signal)
  await received
  controller.abort()
  await assert.rejects(pending,{name:'AbortError'})
  await delay(30)
  assert.equal((await call('poll',mac,share)).job,null)
  const sent=Array.from({length:9},()=>call('request',mac,{deviceId,body:snap}))
  assert.equal((await Promise.race(sent)).status,429)
  await call('unshare',mac,{shareId:share.shareId})
  assert.deepEqual((await Promise.all(sent)).map(r=>r.status).sort(),[429,...Array(8).fill(503)])
})

test('no forwarded header bypass, no prefix or redirect and no unverified uploads',async t=>{
  const {call,url}=await fixture(t)
  const health=await fetch(url+'/health')
  assert.equal(health.headers.get('cache-control'),'no-store')
  assert.deepEqual(await health.json(),{ok:true})
  assert.equal((await call('mindflow/login')).status,404)
  assert.equal((await call('result','invalid','{')).status,401)
  assert.equal((await call('login',null,'{')).status,400)
  assert.equal((await call('login',null,{}, {'Content-Type':'text/plain'})).status,415)
  for (let i=0;i<11;i++) {
    const result=await call('login',null,{username:i%2?'Case':'CASE',password:'x'},{'X-Forwarded-For':'192.0.2.'+i})
    assert.equal(result.status,i===10?429:400)
  }
  for (let i=0;i<21;i++) {
    const result=await call('register',null,{username:'name'+i,password:'x'},{'X-Real-IP':'192.0.2.'+i})
    assert.equal(result.status,i===20?429:400)
  }
})

test('body ceilings reject oversized declared and chunked inputs and concurrent large uploads',async t=>{
  const {call,login,url}=await fixture(t)
  const mac=await login('limits')
  function begin(route,length) {
    const req=http.request(url+'/'+route,{method:'POST',agent:false,headers:{'Content-Type':'application/json',
      Authorization:'Bearer '+mac,...(length && {'Content-Length':length})}})
    req.flushHeaders()
    return req
  }
  async function status(req) {
    const [res]=await once(req,'response',{signal:AbortSignal.timeout(3000)})
    res.resume()
    return res.statusCode
  }
  assert.equal(await status(begin('request',MiB+1)),413)
  assert.equal(await status(begin('result',48*MiB+1)),413)
  const chunked=begin('request')
  const reply=status(chunked)
  chunked.end(Buffer.alloc(MiB+1))
  assert.equal(await reply,413)
  const slow=begin('result',2*MiB)
  slow.on('error',()=>{})
  try {
    await delay(30)
    assert.equal(await status(begin('result',2*MiB)),429)
    assert.ok((await call('devices',mac)).ok)
  } finally { slow.destroy() }
  await delay(30)
  assert.equal((await call('result',mac,{id:'unknown',response:{ok:true,base64:'a'.repeat(MiB)}})).status,404)
})

test('a late poll cannot re-open sharing and an old upload cannot enter a new share',async t=>{
  const {server,url,login,online,call}=await fixture(t)
  const mac=await login('switchboard'),deviceId=await online(mac)
  async function hold(route,data) {
    const started=once(server,'request')
    const req=http.request(url+'/'+route,{method:'POST',agent:false,headers:{'Content-Type':'application/json',
      Authorization:'Bearer '+mac}})
    const body=JSON.stringify(data)
    req.write(body.slice(0,1))
    await started
    return async()=>{
      const received=once(req,'response',{signal:AbortSignal.timeout(3000)})
      req.end(body.slice(1))
      const [res]=await received
      res.resume()
      return res.statusCode
    }
  }
  const poll=await hold('poll',share)
  const writeUpload=await hold('request',{deviceId,body:write})
  await call('unshare',mac,{shareId:share.shareId})
  assert.equal(await poll(),409)
  assert.deepEqual((await call('devices',mac)).devices,[])
  assert.notEqual(await online(mac,mac,next),deviceId)
  assert.equal(await writeUpload(),404)
  assert.equal((await call('poll',mac,next)).job,null)
})

test('same-name reshare fences both claimed and queued work, delayed unshare and replayed poll',async t=>{
  const {call,login,online,server}=await fixture(t)
  const mac=await login('rotation'),deviceId=await online(mac)
  assert.equal((await call('poll',mac,{name:share.name,label:share.label})).status,400)
  assert.equal((await call('unshare',mac)).status,400)
  const claimed=call('request',mac,{deviceId,body:write})
  const {job}=await call('poll',mac,share)
  const arrived=once(server,'request')
  const queued=call('request',mac,{deviceId,body:snap})
  await arrived
  const fresh=await online(mac,mac,next)
  assert.notEqual(fresh,deviceId)
  assert.equal((await claimed).ok,false)
  assert.equal((await queued).ok,false)
  assert.equal((await call('result',mac,{id:job.id,response:success})).status,404)
  assert.equal((await call('request',mac,{deviceId,body:write})).status,404)
  assert.ok((await call('unshare',mac,{shareId:share.shareId})).ok)
  assert.equal((await call('poll',mac,share)).status,409)
  assert.equal(await online(mac,mac,next),fresh)
  assert.ok((await call('unshare',mac,{shareId:next.shareId})).ok)
  assert.equal((await call('poll',mac,next)).status,409)
  assert.deepEqual((await call('devices',mac)).devices,[])
})
