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
import {png,jpeg} from '../tests/photo-fixture.mjs'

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
    [{dataUrl:jpeg(1024*1024+1).dataUrl}],[{orcaSessionId:'old'}],[{imageId:'c'.repeat(64)}],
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
  const chat={orcaSessionId:'session',entries:[{kind:'message',role:'user',text:'',images:[{path:file}]}]}
  function dispatch(name,input) {
    calls.push({name,input})
    if (name==='mindflow.getSnapshot') return {pages:[{id:'board',nodes:[node]}]}
    if (name==='mindflow.readChat') return chat
    if (name==='mindflow.readImage') return {dataUrl:png.dataUrl}
    assert.fail('unexpected dispatch')
  }
  return {chat,calls,dispatch}
}

async function verify(request,{calls,chat}) {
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
