import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {checkBody,createBroker} from './broker.mjs'
import {hubDevices} from './hub-device.mjs'
import {createMobileGateway} from '../context-dock-plugin/src/mobile-gateway.mjs'
import {png,jpeg,gif,webp} from '../tests/photo-fixture.mjs'

const target={pageId:'board',nodeId:'task',expectedSessionId:'session'}
const read=input=>({name:'mindflow.readChat',input:{...target,...input}})
const imageId='ab'.repeat(32)
const binding={pageId:'board',nodeId:'task',orcaSessionId:'session',imageId}
const file='/fixture/photo.png'

test('relay accepts only pinned readChat handles and checks paired Mac receipts',async t=>{
  for (const extra of [{imageId:null},{imageId:imageId.toUpperCase()},{imageId:imageId.slice(1)},
    {imageId,path:file},{imageId,expectedSessionId:''},{imageId,cursor:1}])
    assert.throws(()=>checkBody(read(extra)))
  for (const name of ['mindflow.readImage','mindflow.stopNode','mindflow.runNode'])
    assert.throws(()=>checkBody({...read({imageId}),name}))
  const broker=createBroker()
  t.after(broker.close)
  const owner={key:'mac',username:'fixture',expiresAt:Date.now()+60000}
  const share={name:'Mac',label:'fixture',shareId:randomUUID()}
  const signal=AbortSignal.timeout(5000)
  for (const [extra,ok] of [[{dataUrl:jpeg(1024*1024).dataUrl},true],[{dataUrl:png.dataUrl},true],
    [{dataUrl:gif.dataUrl},true],[{dataUrl:webp.dataUrl},true],[{dataUrl:jpeg(5*1024*1024).dataUrl},true],
    [{dataUrl:gif.dataUrl.replace('image/gif','image/webp')}],[{dataUrl:webp.dataUrl+'='}],
    [{dataUrl:jpeg(5*1024*1024+1).dataUrl}],[{orcaSessionId:'old'}],[{imageId:'c'.repeat(64)}],
    [{dataUrl:'data:image/png;base64,AAAA'}],[{path:file}]]) {
    const poll=broker.poll(owner,share,signal,1)
    const deviceId=broker.devices(owner).devices[0].id
    const response=broker.request(owner,{deviceId,body:read({imageId})},signal,null,2)
    const {job}=await poll
    const output={...binding,dataUrl:png.dataUrl,...extra}
    const finish=()=>broker.result(owner,{id:job.id,response:{ok:true,output}})
    if (ok) {
      finish()
      assert.deepEqual((await response).output,output)
    } else {
      assert.throws(finish)
      await assert.rejects(response)
    }
  }
})

function fixture() {
  const calls=[]
  const node={id:'task',orcaSessionId:'session',agent:'codex',runtime:'direct'}
  const large=jpeg(5*1024*1024)
  const chat={orcaSessionId:'session',entries:[{kind:'message',role:'user',text:'',images:[{path:file}]}]}
  function dispatch(name,input) {
    calls.push({name,input})
    if (name==='mindflow.getSnapshot') return {pages:[{id:'board',nodes:[node]}]}
    if (name==='mindflow.readChat' && input.cursor) {
      assert.deepEqual(input.cursor,{epoch:'first',before:2})
      return {orcaSessionId:'session',epoch:'first',cursor:{previous:0},pendingQuestion:{text:'old'},
        entries:[{role:'user',kind:'message',text:'',images:[{path:file}]}]}
    }
    if (name==='mindflow.readChat') return chat
    if (name==='mindflow.readImage') return {dataUrl:input.path===file?png.dataUrl:large.dataUrl}
    assert.fail('unexpected dispatch')
  }
  return {chat,calls,dispatch,large}
}

async function verify(request,{calls,chat,large}) {
  const history=await request(read())
  assert.equal(history.output.entries[0].imageCount,1)
  const [id]=history.output.entries[0].imageIds
  assert.match(id,/^[a-f0-9]{64}$/)
  assert.ok(!JSON.stringify(history).includes(file))
  const body=read({imageId:id})
  assert.deepEqual((await request(body)).output,{...binding,imageId:id,dataUrl:png.dataUrl})
  for (const bad of [read({imageId}),read({imageId:id,path:file}),read({imageId:id,expectedSessionId:'old'}),
    {name:'mindflow.readImage',input:{...target,path:file}}]) assert.equal((await request(bad)).ok,false)
  chat.entries[0].images[0].path='/fixture/other.png'
  assert.equal((await request(body)).ok,false)
  assert.deepEqual(calls.filter(c=>c.name==='mindflow.readImage'),[
    {name:'mindflow.readImage',input:{...target,path:file}}])
  chat.entries[0].images=Array.from({length:10},(_,i)=>({path:'/fixture/'+i+'.jpg',mimeType:'image/jpeg',size:5*1024*1024}))
  const history10=await request(read())
  const row=history10.output.entries[0]
  assert.equal(row.imageCount,10)
  assert.equal(new Set(row.imageIds).size,10)
  assert.doesNotMatch(JSON.stringify(row),/fixture|data:image/)
  const tenth=row.imageIds[9]
  const preview=await request(read({imageId:tenth}))
  assert.equal(preview.output.imageId,tenth)
  assert.ok(preview.output.dataUrl===large.dataUrl)
  assert.deepEqual(calls.filter(c=>c.name==='mindflow.readImage').at(-1).input,{...target,path:'/fixture/9.jpg'})
  Object.assign(chat,{epoch:'first',cursor:{epoch:'first',before:2}})
  const historyToken=(await request(read())).output.olderToken
  assert.match(historyToken,/^[a-zA-Z0-9_-]{16,256}$/)
  const prior=(await request(read({historyToken}))).output
  assert.deepEqual(Object.keys(prior).sort(),['entries','orcaSessionId'])
  const [olderId]=prior.entries[0].imageIds
  assert.deepEqual((await request(read({historyToken,imageId:olderId}))).output,{...binding,imageId:olderId,dataUrl:png.dataUrl})
  chat.epoch='second'
  assert.equal((await request(read({historyToken,imageId:olderId}))).ok,false)
  assert.equal(calls.filter(c=>c.input.cursor).length,3)
  assert.ok(calls.every(c=>['mindflow.getSnapshot','mindflow.readChat','mindflow.readImage'].includes(c.name)))
}

test('mapped Hub resolves only the current visible image and never forwards a phone path',async t=>{
  const f=fixture()
  const server=http.createServer(async(req,res)=>{
    let text=''
    for await (const part of req) text+=part
    const {name,input}=JSON.parse(text)
    res.end(JSON.stringify({ok:true,output:f.dispatch(name,input)}))
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.close();server.closeAllConnections()})
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'image-grant-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const fileName=path.join(dir,'grant')
  const account={username:'fixture',pageId:'board'}
  fs.writeFileSync(fileName,JSON.stringify({url:'http://127.0.0.1:'+server.address().port,
    token:randomUUID(),accounts:[account]}),{mode:0o600})
  const client=hubDevices(fileName,{hasAccount:()=>true,verify:()=>account}).get(account.username)
  const token=randomUUID()
  await verify(body=>client.request(body,token,AbortSignal.timeout(4000)).catch(e=>{
    assert.ok([403,409].includes(e.statusCode))
    return {ok:false}
  }),f)
})

test('paired LAN grants read-only preview without a write notification',async t=>{
  const f=fixture()
  let changes=0
  const gateway=createMobileGateway({scope:()=>({vault:'fixture',enabled:false}),tls:()=>null,
    addresses:()=>[{address:'192.168.17.12',label:'en0'}],listen:s=>s.listen(0,'127.0.0.1'),
    dispatch:f.dispatch,changed:()=>changes++})
  t.after(gateway.stop)
  const url=new URL((await gateway.manage({op:'start',trustedLan:true,pageId:'board'})).url)
  let cookie=''
  function post(route,body) {
    return new Promise((resolve,reject)=>{
      const req=http.request({hostname:'127.0.0.1',port:url.port,path:route,method:'POST',
        headers:{host:url.host,origin:url.origin,cookie,'content-type':'application/json'},
        signal:AbortSignal.timeout(4000)},res=>{
        let raw=''
        res.on('data',part=>raw+=part)
        res.on('end',()=>{
          for (const header of res.headers['set-cookie'] || []) cookie=header.split(';')[0]
          resolve(JSON.parse(raw))
        })
      })
      req.on('error',reject)
      req.end(JSON.stringify(body))
    })
  }
  const {id}=await post('/pair',{op:'claim',ticket:url.hash.slice(1)})
  await gateway.manage({op:'approve',id})
  assert.equal((await post('/pair',{op:'poll',id})).state,'approved')
  const before=changes
  await verify(body=>post('/api/request',body),f)
  assert.equal(changes,before)
})

test('paired relay rejects raw cursors and active or mismatched responses to historical reads',async t=>{
  const historyToken='x'.repeat(54)
  for(const patch of [{cursor:{before:2}},{historyToken:null},{historyToken:'short'},{historyToken:'x'.repeat(257)},
    {path:file},{expectedSessionId:''},{historyToken:'a/b'.repeat(10)}])
    assert.throws(()=>checkBody(read({historyToken,...patch})))
  const broker=createBroker()
  t.after(broker.close)
  const owner={key:'mac',username:'fixture',expiresAt:Date.now()+60000}
  const share={name:'Mac',label:'fixture',shareId:randomUUID()}
  const signal=AbortSignal.timeout(5000)
  for (const patch of [{pendingQuestion:{}},{orcaSessionId:'other'},{olderToken:historyToken},{cursor:{}},null]) {
    const poll=broker.poll(owner,share,signal,1)
    const deviceId=broker.devices(owner).devices[0].id
    const response=broker.request(owner,{deviceId,body:read({historyToken})},signal,null,2)
    const {job}=await poll
    const output={orcaSessionId:'session',entries:[],olderToken:'z'.repeat(54),...patch}
    const finish=()=>broker.result(owner,{id:job.id,response:{ok:true,output}})
    if (patch) {
      assert.throws(finish)
      await assert.rejects(response)
    } else {
      finish()
      assert.deepEqual((await response).output,output)
    }
  }
})
