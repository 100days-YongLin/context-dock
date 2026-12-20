import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import {once} from 'node:events'
import {png,jpeg} from './photo-fixture.mjs'
import {hubDevices} from '../mindflow-relay/hub-device.mjs'
import {mobileAction} from '../context-dock-plugin/src/mobile-actions.mjs'

const MiB=1024*1024
const target={pageId:'board',nodeId:'task',expectedSessionId:'old'}
const send={...target,requestId:'one',promptOverride:'  ',runtime:'direct'}
async function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mf-photo-'))
  const config=path.join(dir,'config.json')
  const node={id:'task',agent:'codex',host:'source',sessionHost:'source',runtime:'direct',liveState:'done',orcaSessionId:'old'}
  const snapshot={pages:[{id:'board',nodes:[node]}],catalog:{hosts:[{id:'source',online:true},{id:'mini',online:true}]},
    orcaSessions:[{host:'source',orcaSessionId:'old'}]}
  const calls=[]
  const server=http.createServer(async(req,res)=>{
    const chunks=[]
    for await (const part of req) chunks.push(part)
    const {name,input}=JSON.parse(Buffer.concat(chunks))
    calls.push({name,input})
    let output=snapshot
    if (name==='mindflow.queue') {
      node.messageQueue=[{id:input.itemId,text:input.text,imageMeta:input.images?.map(({name})=>({name}))}]
      output={snapshot,dispatchQueued:true}
    }
    if (name==='mindflow.runNode' && node.executionPending)
      Object.assign(node,{executionPending:false,host:'mini',sessionHost:'mini',runtime:'direct',orcaSessionId:'new'})
    res.end(JSON.stringify({ok:true,output}))
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{
    server.closeAllConnections()
    await new Promise(done=>server.close(done))
    fs.rmSync(dir,{recursive:true,force:true})
  })
  fs.writeFileSync(config,JSON.stringify({url:'http://127.0.0.1:'+server.address().port,token:'fixture-token',
    accounts:[{username:'owner',pageId:'board'}]}),{mode:0o600})
  const device=hubDevices(config,{hasAccount:()=>true,verify:()=>({username:'owner'})}).get('owner')
  const request=async input=>{
    const {output}=await device.request({name:'mindflow.runNode',input},'test-ticket',AbortSignal.timeout(5000))
    assert.doesNotMatch(JSON.stringify(output),/data:image|base64|image-\d|imageMeta|dataUrl/)
    return output
  }
  return {request,node,calls,snapshot}
}

for (const mode of ['immediate','queued','handoff']) {
  test('relay preserves every photo, order and binding for '+mode,async t=>{
    const {request,node,calls}=await fixture(t)
    if (mode==='queued') node.liveState='working'
    if (mode==='handoff') Object.assign(node,{runtime:'orca',liveState:'offline',executionPending:true,executionWorkerId:'mini'})
    const images=mode==='immediate'?[jpeg(MiB),jpeg(MiB)]:[png,jpeg(256),png,png]
    const input={...send,images}
    if (mode==='handoff') input.promptOverride='  continue  '
    const receipt=await request(input)
    assert.equal(receipt.dispatchQueued,mode==='queued')
    assert.equal(calls.length,2)
    const write=calls[1]
    assert.equal(write.name,mode==='queued'?'mindflow.queue':'mindflow.runNode')
    assert.equal(write.input.expectedSessionId,'old')
    assert.equal(write.input.text ?? write.input.promptOverride,mode==='handoff'?'continue':'请查看图片')
    assert.equal(write.input.images.length,images.length)
    for (const [i,image] of images.entries()) {
      const sent=write.input.images[i]
      assert.ok(sent.dataUrl===image.dataUrl && sent.name===image.name && sent.mimeType===image.mimeType)
    }
    if (mode==='queued') assert.deepEqual(receipt.pages[0].nodes[0].queuePreview,[])
    if (mode==='handoff') assert.equal(receipt.pages[0].nodes[0].orcaSessionId,'new')
    await assert.rejects(request(input))
    assert.equal(calls.filter(c=>c.name!=='mindflow.getSnapshot').length,1)
  })
}

test('invalid photo payloads fail before snapshot or dispatch and never echo private data',async()=>{
  const device={id:'phone',sent:new Set()}
  const attempt=patch=>mobileAction({name:'mindflow.runNode',input:{...send,images:[png],...patch}},
    'board',()=>assert.fail('unexpected RPC'),device)
  const bad=[null,{},[null],[png.dataUrl],[png,png,png,png,png],[jpeg(MiB+1)],[jpeg(MiB),jpeg(MiB),png],
    ...[{name:'../private.png'},{name:'C:\\private.png'},{name:'image-1.jpg'},{name:'bad\n.png'},
      {mimeType:'image/webp'},{path:'/private'},{localPath:'/private'},{dataUrl:'file:///private'},
      {dataUrl:png.dataUrl+'\n'},{dataUrl:'data:image/png;base64,YWJj'},{dataUrl:'data:image/png;base64,'},
      {dataUrl:jpeg(64).dataUrl}].map(patch=>[{...png,...patch}])]
  for (const patch of [...bad.map(images=>({images})),{answerQuestion:true},{questionId:'id'},{steer:true},
      {promptOverride:'/clear'},{promptOverride:'【后台浏览器 · 仅本轮】'},{files:[]},{promptOverride:42}])
    await assert.rejects(attempt(patch),e=>e.mobileSafe && !/private|base64|data:image|image-1/.test(e.message))
  assert.equal(device.sent.size,0)
})

test('photo requests cannot override share, session, authority or worker',async t=>{
  const {node,request,calls,snapshot}=await fixture(t)
  for (const extra of [{pageId:'elsewhere'},{expectedSessionId:'different'},{workerId:'mini'},{accessMode:'full'},
      {images:[{...png,path:'/private'}]},{files:[]},{images:[{...png,dataUrl:'file:///private'}]}])
    await assert.rejects(request({...send,images:[png],...extra}))
  node.canSendImages=false
  await assert.rejects(request({...send,images:[png]}))
  delete node.canSendImages
  node.runtime='orca'
  await assert.rejects(request({...send,runtime:'orca',images:[png]}))
  node.runtime='direct'
  node.readOnly=true
  await assert.rejects(request({...send,images:[png]}))
  node.readOnly=false
  snapshot.orcaSessions[0].host='different'
  await assert.rejects(request({...send,images:[png]}))
  assert.ok(calls.every(c=>c.name==='mindflow.getSnapshot'))
})

test('missing photo metadata on the acknowledged queue item is not a text-only success',async()=>{
  const node={id:'task',runtime:'direct',agent:'codex',liveState:'working',orcaSessionId:'old',host:'source'}
  const snapshot={pages:[{id:'board',nodes:[node]}]}
  const writes=[]
  const call=async(name,input)=>{
    if (name==='mindflow.getSnapshot') return snapshot
    writes.push(name)
    node.messageQueue=[{id:input.itemId,text:input.text,imageMeta:[]}]
    return {snapshot,dispatchQueued:true}
  }
  const device={id:'phone',sent:new Set()}
  const body={name:'mindflow.runNode',input:{...send,images:[png]}}
  await assert.rejects(mobileAction(body,'board',call,device),{statusCode:409})
  await assert.rejects(mobileAction(body,'board',call,device),{statusCode:409})
  assert.deepEqual(writes,['mindflow.queue'])
})
