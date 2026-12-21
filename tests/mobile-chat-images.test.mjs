import test from 'node:test'
import assert from 'node:assert/strict'
import {mobileAction,mobileImageMutation} from '../context-dock-plugin/src/mobile-actions.mjs'
import {cloudAction} from '../context-dock-plugin/src/mobile-cloud.mjs'
import {png,jpeg} from './photo-fixture.mjs'

const target={pageId:'page',nodeId:'task',expectedSessionId:'sid'}
const read='mindflow.readChat',image='mindflow.readImage',snapshot='mindflow.getSnapshot'
const path='/fixture/attachments/photo.png'
const photo={path,name:'sensitive.png'}
const user={kind:'message',role:'user',text:'',ordinal:1,images:[photo]}
function fixture() {
  const node={id:'task',host:'worker',sessionHost:'worker',orcaSessionId:'sid',runtime:'direct',agent:'codex',liveState:'done'}
  const live={host:'worker',orcaSessionId:'sid',runtime:'direct',state:'done'}
  const snap={hubMode:'standalone',catalog:{hosts:[{id:'worker',online:true}]},
    pages:[{id:'page',nodes:[node]}],orcaSessions:[live]}
  const chat={orcaSessionId:'sid',epoch:'epoch',state:'done',entries:[structuredClone(user)]}
  const device={id:'test-phone',hash:'fixture-secret',sent:new Set()}
  const f={node,live,snap,device,chat,calls:[],result:{...png,path}}
  const call=async(name,input)=>{
    f.calls.push({name,input})
    if (name===snapshot) return structuredClone(snap)
    if (name===read) return structuredClone(input.cursor?f.previous:chat)
    assert.equal(name,image)
    f.change?.()
    return f.result
  }
  f.get=(extra={},name=read)=>mobileAction({name,input:name===snapshot?{}:{...target,...extra}},'page',call,device)
  f.cloud=(extra={})=>cloudAction({device,pageId:'page',allPages:true},{name:read,input:{...target,...extra}},call,{enabled:true,execution:true})
  f.handle=async()=>({imageId:(await f.get()).entries[0].imageIds[0]})
  return f
}

test('LAN and cloud issue device-bound handles for visible photo-only entries and return just one verified image',async()=>{
  const f=fixture()
  f.chat.entries.push({...user,ordinal:2,role:'assistant',kind:'imageView',imageOperation:'view',text:path})
  const view=await f.get()
  assert.deepEqual(await f.cloud(),view)
  assert.equal(view.entries[0].text,'')
  assert.equal(view.entries[1].kind,'message')
  assert.doesNotMatch(JSON.stringify(view),/fixture|photo\.png|sensitive|data:image/)
  for (const row of view.entries) {
    assert.equal(row.imageCount,1)
    const [imageId]=row.imageIds
    assert.match(imageId,/^[a-f0-9]{64}$/)
    assert.deepEqual(mobileImageMutation(f.snap,f.chat,{...target,imageId},f.device),{...target,path})
    f.calls.length=0
    assert.deepEqual(await f.cloud({imageId}),{pageId:'page',nodeId:'task',orcaSessionId:'sid',imageId,dataUrl:png.dataUrl})
    assert.deepEqual(f.calls.map(c=>c.name),[snapshot,read,image,read,snapshot])
    assert.deepEqual(f.calls[2].input,{...target,path})
  }
  assert.notEqual(view.entries[0].imageIds[0],view.entries[1].imageIds[0])
})

test('hidden messages, tool payloads, forged text references and old bindings cannot grant a file',async()=>{
  const f=fixture()
  f.chat.entries=[{...user,text:'message\n\n【附图】\n- [附图 1: sensitive.png] '+path,images:[]},
    ...[{hidden:true},{private:true},{reasoning:true},{subagentRow:true},{channel:'analysis'},
      {role:'assistant',kind:'tool',name:'shell'},{args:{}},{answerQuestion:true},
      {text:'【本节点挂载的输入上下文】secret'},{imageUnavailable:true},{images:[{path:'/bad/../x.jpg'}]},
      {images:[{path:'relative.png'}]},{images:[{path:'/fixture/sample.gif'}]},{images:[{path,size:1048577}]}]
      .map((patch,i)=>({...user,ordinal:i+2,...patch}))]
  f.chat.cursor={previous:1}
  f.previous={readOnly:true,offline:true,orcaSessionId:'sid',entries:[user]}
  const view=await f.cloud()
  assert.equal(view.entries[0].imageCount,1)
  assert.doesNotMatch(JSON.stringify(view),/imageIds|sensitive|fixture|secret|photo\.png/)
  assert.ok(f.calls.every(c=>c.name!==image))
})

test('image retrieval rejects unknown fields, a different device, stale binding and out-of-window references before reading',async()=>{
  const f=fixture(),handle=await f.handle()
  for (const extra of [{path},{filePath:path},{expectedSessionId:''},{imageId:'A'.repeat(64)},{imageId:null},{cursor:{}}])
    await assert.rejects(f.get({...handle,...extra}))
  f.device.id='new'
  await assert.rejects(f.get(handle))
  f.device.id='test-phone'
  f.device.hash='rotated'
  await assert.rejects(f.cloud(handle))
  f.device.hash='fixture-secret'
  f.chat.entries.push(...Array.from({length:100},(_,i)=>({role:'user',text:'later',ordinal:i+2})))
  await assert.rejects(f.get(handle))
  assert.equal(f.calls.filter(c=>c.name===image).length,0)
})

test('a delayed image cannot escape after visibility, epoch, worker or attachment changes',async()=>{
  for (const change of [f=>f.chat.entries[0].hidden=true,f=>f.chat.entries[0].images[0].path='/different.png',
      f=>f.chat.epoch='new',f=>f.live.private=true,f=>f.live.host='other',f=>f.snap.orcaSessions.push({...f.live}),
      f=>f.node.orcaSessionId='other',f=>f.snap.pages=[],f=>f.chat.entries=[]]) {
    const f=fixture(),handle=await f.handle()
    f.change=()=>change(f)
    await assert.rejects(f.cloud(handle),{statusCode:409})
    assert.equal(f.calls.filter(c=>c.name===image).length,1)
  }
})

test('image response limits and metadata checks never return raw bytes or internal errors on failure',async()=>{
  const f=fixture(),handle=await f.handle()
  for (const result of [jpeg(1048577),{...png,workerId:'other'},{...png,orcaSessionId:'wrong'},
      {...png,mimeType:'image/jpeg'},{dataUrl:png.dataUrl+'='},{dataUrl:'data:image/png;base64,AA=='},
      {dataUrl:'data:image/gif;base64,AAAA'},{dataUrl:path}]) {
    f.result=result
    await assert.rejects(f.get(handle),{statusCode:409})
  }
  f.result=jpeg(1048576)
  assert.equal((await f.get(handle)).dataUrl,f.result.dataUrl)
  f.change=()=>{throw Error(path)}
  await assert.rejects(f.get(handle),e=>e.statusCode===409 && !e.message.includes(path))
})

test('maximum four handles per row and safe queue totals without attachment content',async()=>{
  const f=fixture()
  f.chat.entries[0].images=Array.from({length:6},(_,i)=>({path:'/fixture/'+i+'.png'}))
  const [row]=(await f.get()).entries
  assert.equal(row.imageCount,6)
  assert.equal(new Set(row.imageIds).size,4)
  f.node.messageQueue=[{imageMeta:[photo,photo],images:[photo,photo]},{images:[photo]},
    ...[{dispatchedBy:{}},{private:true},{expectedHost:'other'},{expectedSessionId:'other'},
      {id:'q_mcp_fixture'},{workflow:true}].map(p=>({...p,imageMeta:[photo]}))]
  const result=await f.get({},snapshot)
  assert.equal(result.pages[0].nodes[0].queuedImageCount,3)
  assert.doesNotMatch(JSON.stringify(result),/sensitive|fixture|imageIds/)
})

test('legacy footers, missing uploads and offline history retain counts without new authority',async()=>{
  const f=fixture()
  f.chat.entries=[{...user,images:[],text:'说明\n\n【附图】\n- [附图 1: sensitive.png] '+path},
    {...user,ordinal:2,images:[{path,unavailable:true},{path:'/fixture/second.png'}]},
    {...user,ordinal:3,role:'assistant',kind:'imageView',imageUnavailable:true,images:[]}]
  const view=await f.get()
  assert.deepEqual(view.entries.map(e=>e.imageCount),[1,2,1])
  assert.deepEqual(view.entries.map(e=>e.imageIds?.length),[undefined,1,undefined])
  assert.equal(view.entries[0].text,'说明')
  const [imageId]=view.entries[1].imageIds
  assert.equal(mobileImageMutation(f.snap,f.chat,{...target,imageId},f.device).path,'/fixture/second.png')
  f.chat.offline=true
  const offline=await f.cloud()
  assert.deepEqual(offline.entries.map(e=>e.imageCount),[1,2,1])
  assert.doesNotMatch(JSON.stringify(offline),/imageIds|sensitive|fixture/)
  await assert.rejects(f.get({imageId}),{statusCode:409})
  assert.ok(f.calls.every(c=>c.name!==image))
})
