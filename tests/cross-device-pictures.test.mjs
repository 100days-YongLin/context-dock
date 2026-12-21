import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {createHash,randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {createAuth} from '../mindflow-relay/auth.mjs'
import {createServer} from '../mindflow-relay/server.mjs'
import {png} from './photo-fixture.mjs'

const pageId='board',workerId='mini'
const digest=image=>createHash('sha256').update(Buffer.from(image.dataUrl.split(',')[1],'base64')).digest('hex')

// Use the Codex app-server protocol over stdio. Only the
// engine is fake. Hash files after the real Worker has materialized them.
function appServer() {
  const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto')
  const assert=require('node:assert/strict')
  if (process.argv[2]==='login' && process.argv[3]==='status') return
  assert.equal(process.argv[2],'app-server')
  const home=fs.realpathSync(process.env.HOME)
  const send=data=>console.log(JSON.stringify({jsonrpc:'2.0',...data}))
  const model='fixture'
  let threadId
  require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const {method,id,params}=JSON.parse(line)
    if (id==null) return
    const reply=result=>send({id,result})
    if (method==='initialize') return reply({})
    if (method==='model/list') return reply({data:[{id:model,model,isDefault:true,
      defaultReasoningEffort:'medium',supportedReasoningEfforts:[{reasoningEffort:'medium'}]}]})
    if (method==='thread/start' || method==='thread/resume') {
      threadId=method==='thread/start'?crypto.randomUUID():params.threadId
      return reply({thread:{id:threadId},model,reasoningEffort:'medium'})
    }
    assert.equal(method,'turn/start')
    assert.equal(params.threadId,threadId)
    const turnId=crypto.randomUUID()
    const prompt=params.input.filter(i=>i.type==='text').map(i=>i.text).join('\n')
    assert.ok(!prompt.includes('data:image/'))
    const hashes=params.input.filter(i=>i.type==='localImage').map(({path:file})=>{
      assert.ok(fs.realpathSync(file).startsWith(home+path.sep))
      return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
    })
    fs.appendFileSync(home+'/events',JSON.stringify({threadId,hashes})+'\n')
    reply({turn:{id:turnId,status:'inProgress'}})
    send({method:'item/completed',params:{threadId,turnId,item:{id:turnId,type:'agentMessage',text:'fixture done'}}})
    send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed'}}})
  })
}

async function until(label,probe) {
  const deadline=Date.now()+10000
  do {
    const value=await probe()
    if (value) return value
    await delay(80)
  } while (Date.now()<deadline)
  assert.fail('Timed out waiting for '+label)
}

async function listen(t,server) {
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{
    const closed=once(server,'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  return 'http://127.0.0.1:'+server.address().port
}

async function post(url,body,token) {
  const res=await fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{'Content-Type':'application/json',...(token && {Authorization:'Bearer '+token})},
    body:JSON.stringify(body)})
  return {...await res.json(),status:res.status}
}

async function worker(t,home,config) {
  const exe=path.join(home,'codex')
  fs.writeFileSync(exe,'#!'+process.execPath+'\n('+appServer.toString()+')()\n',{mode:0o700})
  const module=new URL('../mindflow-hub/worker-agent.mjs',import.meta.url)
  const store=new URL('../mindflow-hub/direct-store.mjs',import.meta.url)
  const child=spawn(process.execPath,['--input-type=module','-e',`
    import {startMindflowWorkerConnector} from ${JSON.stringify(module.href)}
    import {append,transaction} from ${JSON.stringify(store.href)}
    import {randomUUID} from 'node:crypto'
    process.once('message',async config=>{
      // Insert only filler text. Every photo must originate in an actual send.
      process.on('message',({sid,offset,rotate})=>{
        transaction(sid,(data,save)=>{
          if (data.state!=='done') throw Error('expected idle fixture')
          if (rotate) data.epoch=randomUUID()
          else for(let i=0;i<105;i++)
            append(data,{kind:'message',role:'assistant',text:'filler-'+(offset+i)})
          save(data)
        })
        process.send('seeded')
      })
      const w=startMindflowWorkerConnector(config)
      process.once('disconnect',()=>{w.stop();process.exit(0)})
      await w.triggerHeartbeat()
      process.send('ready')
    })`],{cwd:home,stdio:['ignore','ignore','ignore','ipc'],env:{
      HOME:home,TMPDIR:path.dirname(home),PATH:home,CODEX_BIN:exe,MINDFLOW_NATIVE_ONLY:'1',
      MINDFLOW_TEST_CODEX:'1',MINDFLOW_TEST_DIRECT_CATALOG:'1',NODE_TEST_CONTEXT:'child-v8',
      CONTEXT_DOCK_DISABLE_ORCA_DB:'1',CONTEXT_DOCK_VAULT:config.vaultDir
    }})
  const exited=once(child,'exit')
  t.after(async()=>{
    if (child.connected) child.disconnect()
    const timer=setTimeout(()=>child.kill(),1500)
    try {await exited} finally {clearTimeout(timer)}
  })
  const ready=once(child,'message',{signal:AbortSignal.timeout(10000)})
  child.send({...config,workerId,heartbeatIntervalMs:250})
  assert.equal((await ready)[0],'ready')
  return async ({expectedSessionId:sid},change)=>{
    const ack=once(child,'message',{signal:AbortSignal.timeout(5000)})
    child.send({sid,...change})
    assert.equal((await ack)[0],'seeded')
  }
}

async function fixture(t,{nativeCodex=false,secondDevice=false}={}) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf-pictures-')))
  try {return await connect(t,root,nativeCodex,secondDevice)}
  finally {t.after(()=>fs.rmSync(root,{recursive:true,force:true}))}
}

async function connect(t,root,nativeCodex,secondDevice) {
  function dir(name) {
    const p=path.join(root,name)
    fs.mkdirSync(p,{mode:0o700})
    return p
  }
  const dataDir=dir('hub'),home=dir('worker'),workDir=dir('project'),token=randomUUID()
  const node={id:'first',title:'Task',agent:'codex',runtime:'direct',model:'default',host:workerId,
    workDir,workDirHost:workerId,orcaSessionId:'',inputs:[],outputs:[],messageQueue:[]}
  const page={id:pageId,title:'Board',projectId:'demo',projectHost:workerId,workDir,nodes:[node,{...node,id:'second'}]}
  fs.writeFileSync(path.join(dataDir,'hub-state.json'),JSON.stringify({activePageId:pageId,pages:[page]}))
  fs.writeFileSync(path.join(home,'events'),'')
  const {server}=createStandaloneHub({dataDir,authToken:token,adminToken:''})
  const url=await listen(t,server)
  const seed=await worker(t,home,{hubUrl:url,token,nativeCodex,projectDirs:{demo:workDir},vaultDir:dir('worker/vault')})
  const relayDir=path.join(root,'relay'),username='tester',password=randomUUID()
  const auth=createAuth({dir:relayDir}),accounts=[{username,pageId}]
  await auth.register(username,password)
  if(secondDevice){
    await auth.register('peer',password)
    accounts.push({username:'peer',pageId})
  }
  const hubConfig=path.join(root,'mapping.json')
  fs.writeFileSync(hubConfig,JSON.stringify({url,token,accounts}),{mode:0o600})
  const relay=await listen(t,createServer({dir:relayDir,hubConfig}))
  const login=await post(relay+'/login',{username,password})
  assert.ok(login.token)
  const {devices}=await post(relay+'/devices',{},login.token)
  const deviceId=devices[0].id
  const guest=await post(relay+'/register',{username:'visitor',password:randomUUID()})
  assert.ok(guest.token && guest.token!==login.token)
  let peerRead
  if(secondDevice){
    const peer=await post(relay+'/login',{username:'peer',password})
    const remote=await post(relay+'/devices',{},peer.token)
    const id=remote.devices[0].id
    assert.notEqual(id,deviceId)
    peerRead=input=>phone('readChat',input,peer.token,id)
  }
  async function phone(op,input={},account=login.token,id=deviceId) {
    const r=await post(relay+'/request',{deviceId:id,body:{name:'mindflow.'+op,input}},account)
    const json=JSON.stringify(r)
    for (const key of [root,encodeURIComponent(root),token,account,login.token,guest.token,'.mindflow-','file://'])
      assert.ok(!json.includes(key),'private metadata in mobile response')
    assert.ok(!/"(?:path|localPath|filePath|workDir|cwd|images)"\s*:/.test(json),'raw attachment metadata')
    if (op!=='readChat' || !input.imageId || r.status!==200)
      assert.ok(!/data:image\/|;base64,|iVBORw0KGgo/.test(json),'unsolicited image bytes')
    return r
  }
  const events=()=>fs.readFileSync(path.join(home,'events'),'utf8').split('\n').filter(Boolean).map(JSON.parse)
  const card=async nodeId=>{
    const r=await phone('getSnapshot')
    assert.equal(r.status,200)
    return r.output.pages[0].nodes.find(n=>n.id===nodeId)
  }
  const pc=(op,input)=>post(url+'/api/request',{name:'mindflow.'+op,input},token)
  async function send(from,nodeId,images,promptOverride='fixture',expectedSessionId='') {
    const before=events().length
    const r=await from('runNode',{pageId,nodeId,runtime:'direct',expectedSessionId,
      requestId:randomUUID(),promptOverride,images})
    assert.equal(r.status,200,from.name+' send')
    const n=await until('finished '+nodeId,async()=>{
      const row=await card(nodeId)
      return row.liveState==='done' && row.orcaSessionId && row
    })
    assert.equal(events().length,before+1)
    assert.deepEqual(events().at(-1).hashes,images.map(digest))
    return {pageId,nodeId,expectedSessionId:n.orcaSessionId}
  }
  async function history(from,target){
    const r=await from('readChat',target)
    assert.equal(r.status,200,from.name+' readChat')
    const users=r.output.entries.filter(e=>e.role==='user')
    assert.equal(users.length,1)
    return users[0]
  }
  function swapSessions(){
    // Both turns are idle. Change only the local fixture's persisted bindings.
    const file=path.join(dataDir,'hub-state.json')
    const graph=JSON.parse(fs.readFileSync(file,'utf8'))
    const [a,b]=graph.pages.find(p=>p.id===pageId).nodes
    const first=a.orcaSessionId
    a.orcaSessionId=b.orcaSessionId
    b.orcaSessionId=first
    fs.writeFileSync(file,JSON.stringify(graph))
  }
  return {pc,phone,guest,events,send,history,seed,peerRead,swapSessions}
}

const MiB=1024*1024
// One grayscale block, a zero DC difference and end-of-block. JPEG comment
// segments fill the requested boundary without corrupting the coded image.
function jpeg(size=0) {
  const frame=Buffer.from('ffdb004300'+'01'.repeat(64)+'ffc0000b080001000101011100'+
    'ffc4002600'+'01'+'00'.repeat(16)+'10'+'01'+'00'.repeat(16)+
    'ffda0008010100003f003fffd9','hex')
  const parts=[Buffer.from([255,216])]
  let rest=size-frame.length-2
  while(rest>0){
    const length=Math.min(65536,rest)
    const comment=Buffer.alloc(length)
    comment.writeUInt16BE(0xfffe)
    comment.writeUInt16BE(length-2,2)
    parts.push(comment)
    rest-=length
  }
  const bytes=Buffer.concat([...parts,frame])
  if(size)assert.equal(bytes.length,size)
  return {name:'dot.jpg',mimeType:'image/jpeg',dataUrl:'data:image/jpeg;base64,'+bytes.toString('base64')}
}
const gif={name:'dot.gif',mimeType:'image/gif',dataUrl:'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='}
const webp={name:'dot.webp',mimeType:'image/webp',dataUrl:'data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA'}
function samePhoto(response,image){
  assert.equal(response.status,200,'image response')
  assert.ok(response.output.dataUrl.startsWith('data:'+image.mimeType+';base64,'))
  assert.equal(digest(response.output),digest(image))
}

test('PC direct attachment survives phone history refresh through the account gateway',async t=>{
  const f=await fixture(t)
  const images=[png,gif,webp,jpeg(),png,gif,webp,jpeg(512),png,gif]
  const target=await f.send(f.pc,'first',images)
  const entry=await f.history(f.phone,target)
  assert.equal(entry.imageCount,10)
  assert.equal(entry.imageIds?.length,10)
  assert.equal(new Set(entry.imageIds).size,10)
  for(const [index,imageId] of entry.imageIds.entries()){
    assert.match(imageId,/^[a-f0-9]{64}$/)
    samePhoto(await f.phone('readChat',{...target,imageId}),images[index])
  }
  const fresh=await f.history(f.phone,target)
  assert.equal(fresh.imageIds?.length,10)
  samePhoto(await f.phone('readChat',{...target,imageId:fresh.imageIds[9]}),images[9])
  assert.equal(f.events().length,1)
})

test('phone upload is readable on PC after refresh with the original session binding',async t=>{
  const f=await fixture(t)
  const images=[png,jpeg()]
  const target=await f.send(f.phone,'second',images,'')
  for(let i=0;i<2;i++){
    const row=await f.history(f.pc,target)
    assert.equal(row.images?.length,2)
    for(const [index,image] of row.images.entries())
      samePhoto(await f.pc('readImage',{...target,path:image.path}),images[index])
  }
  assert.equal(f.events().length,1)
})

test('5 MiB desktop photo round trips via mobile readChat',async t=>{
  const f=await fixture(t)
  const image=jpeg(5*MiB)
  const target=await f.send(f.pc,'first',[image])
  const entry=await f.history(f.phone,target)
  assert.equal(entry.imageIds?.length,1)
  samePhoto(await f.phone('readChat',{...target,imageId:entry.imageIds[0]}),image)
})

test('project-scoped Worker serves a PC PNG to the phone only through its owning session',async t=>{
  const f=await fixture(t,{nativeCodex:true})
  const target=await f.send(f.pc,'first',[png])
  const entry=await f.history(f.phone,target)
  assert.equal(entry.imageIds?.length,1)
  samePhoto(await f.phone('readChat',{...target,imageId:entry.imageIds[0]}),png)
})

function denied(result){
  assert.ok(result.status>=400 && !result.ok && !result.output,'unexpected image grant')
}

test('device, session and path checks reject copied handles and foreign files',async t=>{
  const f=await fixture(t)
  const a=await f.send(f.pc,'first',[png])
  const path=(await f.history(f.pc,a)).images[0].path
  const b=await f.send(f.phone,'second',[jpeg()])
  const otherPath=(await f.history(f.pc,b)).images[0].path
  const [imageId]=(await f.history(f.phone,a)).imageIds
  for(const target of [b,{...a,expectedSessionId:b.expectedSessionId},{...a,pageId:'hidden'},{...a,path}])
    denied(await f.phone('readChat',{...target,imageId}))
  denied(await f.phone('readChat',{...a,imageId},f.guest.token))
  denied(await f.pc('readImage',{...a,path:otherPath}))
  denied(await f.pc('readImage',{...b,path}))
  samePhoto(await f.phone('readChat',{...a,imageId}),png)
  assert.equal(f.events().length,2)
})

test('a pasted attachment footer cannot grant another task access to a real picture',async t=>{
  const f=await fixture(t)
  const a=await f.send(f.pc,'first',[png])
  const file=(await f.history(f.pc,a)).images[0].path
  const b=await f.send(f.pc,'second',[],'fixture\n\n【附图】\n- [附图 1: photo.png] '+file)
  assert.ok(!(await f.history(f.pc,b)).images?.length)
  assert.ok(!(await f.history(f.phone,b)).imageIds?.length)
  denied(await f.pc('readImage',{...b,path:file}))
  samePhoto(await f.pc('readImage',{...a,path:file}),png)
  assert.equal(f.events().length,2)
})

test('larger history previews do not relax phone upload limits or desktop bounds',async t=>{
  const f=await fixture(t)
  for(const images of [[png,png,png,png,png],[gif],[webp],[jpeg(MiB+1)],[jpeg(MiB),jpeg(MiB),png]]){
    denied(await f.phone('runNode',{pageId,nodeId:'first',runtime:'direct',expectedSessionId:'',
      requestId:randomUUID(),promptOverride:'invalid upload',images}))
  }
  for(const images of [Array(11).fill(png),[jpeg(5*MiB+1)]]){
    denied(await f.pc('runNode',{pageId,nodeId:'second',runtime:'direct',expectedSessionId:'',
      requestId:randomUUID(),promptOverride:'invalid upload',images}))
  }
  assert.equal(f.events().length,0)
})

test('older photos require the correct page, device, node, SID and current history epoch',async t=>{
  const f=await fixture(t,{nativeCodex:true,secondDevice:true})
  const target=await f.send(f.pc,'first',[webp],'oldest')
  const sid=target.expectedSessionId
  await f.seed(target,{offset:0})
  assert.deepEqual(await f.send(f.phone,'first',[png],'middle',sid),target)
  await f.seed(target,{offset:105})
  assert.deepEqual(await f.send(f.pc,'first',[gif],'latest',sid),target)
  const other=await f.send(f.pc,'second',[png])
  const read=input=>f.phone('readChat',{...target,...input})
  async function page(historyToken){
    const {status,output}=await read({historyToken})
    assert.equal(status,200,'history page')
    assert.equal(output.orcaSessionId,sid)
    if(historyToken)assert.deepEqual(Object.keys(output).sort(),
      output.olderToken?['entries','olderToken','orcaSessionId']:['entries','orcaSessionId'])
    assert.ok(output.entries.length>0 && output.entries.length<=100)
    return output
  }
  function picture(chat,text){
    const users=chat.entries.filter(e=>e.role==='user')
    assert.equal(users.length,1)
    assert.ok(users[0].text.includes(text))
    assert.equal(users[0].imageIds?.length,1)
    const [id]=users[0].imageIds
    assert.match(id,/^[a-f0-9]{64}$/)
    return id
  }
  async function preview(input,image){
    const {status,output}=await read(input)
    assert.equal(status,200,'photo on its own page')
    const {dataUrl,...binding}=output
    assert.deepEqual(binding,{pageId,nodeId:target.nodeId,orcaSessionId:sid,imageId:input.imageId})
    assert.ok(dataUrl.startsWith('data:'+image.mimeType+';base64,'))
    assert.deepEqual(Buffer.from(dataUrl.split(',')[1],'base64'),Buffer.from(image.dataUrl.split(',')[1],'base64'))
  }
  const top=await page()
  const latest=picture(top,'latest')
  const token=/^[a-zA-Z0-9_-]{16,256}$/
  assert.match(top.olderToken,token)
  const middle=await page(top.olderToken)
  assert.match(middle.olderToken,token)
  assert.notEqual(middle.olderToken,top.olderToken)
  const oldest=await page(middle.olderToken)
  assert.ok(!Object.hasOwn(oldest,'olderToken'))
  const markers=[oldest,middle,top].flatMap(p=>p.entries.map(e=>e.text).filter(s=>s.startsWith('filler-')))
  assert.deepEqual(markers,Array.from({length:210},(_,i)=>'filler-'+i))
  const mid={historyToken:top.olderToken,imageId:picture(middle,'middle')}
  const old={historyToken:middle.olderToken,imageId:picture(oldest,'oldest')}
  await preview({imageId:latest},gif)
  await preview(mid,png)
  await preview(old,webp)
  for(const input of [
    {imageId:old.imageId},{...mid,imageId:old.imageId},{...old,imageId:mid.imageId},
    {...old,imageId:latest},{...old,path:'/fixture/untrusted.png'},
    {historyToken:old.historyToken,cursor:{previous:0}},
    {historyToken:old.historyToken.slice(0,-1)+'!'},
    {historyToken:'a'.repeat(old.historyToken.length)}
  ])denied(await read(input))
  const peer=await f.peerRead(target)
  assert.equal(peer.status,200)
  assert.match(peer.output.olderToken,token)
  assert.notEqual(peer.output.olderToken,top.olderToken)
  assert.equal((await f.peerRead({...target,historyToken:peer.output.olderToken})).status,200)
  for(const request of [{historyToken:old.historyToken},old]){
    denied(await f.peerRead({...target,...request}))
    denied(await read({...request,...other}))
    denied(await read({...request,expectedSessionId:other.expectedSessionId}))
    denied(await read({...request,pageId:'hidden'}))
    denied(await f.phone('readChat',{...target,...request},f.guest.token))
  }
  await preview(old,webp)
  await f.seed(target,{rotate:true})
  denied(await read({historyToken:old.historyToken}))
  denied(await read(old))
  const fresh=await page()
  assert.match(fresh.olderToken,token)
  assert.notEqual(fresh.olderToken,top.olderToken)
  const freshMiddle=await page(fresh.olderToken)
  const bound={historyToken:fresh.olderToken,imageId:picture(freshMiddle,'middle')}
  await preview(bound,png)
  f.swapSessions()
  const switched={...target,expectedSessionId:other.expectedSessionId}
  assert.equal((await f.phone('readChat',switched)).output?.orcaSessionId,other.expectedSessionId)
  for(const request of [{historyToken:bound.historyToken},bound]){
    denied(await read(request))
    denied(await f.phone('readChat',{...switched,...request}))
    denied(await f.phone('readChat',{...target,nodeId:other.nodeId,...request}))
  }
  assert.equal(f.events().length,4,'history reads must never start a turn')
})
