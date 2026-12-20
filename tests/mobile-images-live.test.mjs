import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID,createHash} from 'node:crypto'
import {once} from 'node:events'
import {spawn,execFileSync} from 'node:child_process'
import {setTimeout as delay} from 'node:timers/promises'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {createServer} from '../mindflow-relay/server.mjs'
import {createAuth} from '../mindflow-relay/auth.mjs'

const write=(dir,name,data)=>fs.writeFileSync(path.join(dir,name),data)
const read=(dir,name)=>fs.readFileSync(path.join(dir,name),'utf8')
function mkdir(dir) {
  fs.mkdirSync(dir,{recursive:true,mode:0o700})
  return dir
}

const MiB=1024*1024
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')

// A 1x1 grayscale JPEG with one zero DC coefficient and an end-of-block.
// Legal COM segments give distinct byte streams and exact limit fixtures.
function jpeg(tag,size=256) {
  const segment=(id,bytes)=>Buffer.from([255,id,(bytes.length+2)>>8,(bytes.length+2)&255,...bytes])
  const one=[1,...Array(16).fill(0)]
  const body=Buffer.concat([
    segment(219,[0,...Array(64).fill(1)]),segment(192,[8,0,1,0,1,1,1,17,0]),
    segment(196,[0,...one,16,...one]),segment(218,[1,1,0,0,63,0]),Buffer.from([63,255,217])])
  const chunks=[Buffer.from([255,216])]
  for (let left=size-body.length-2;left>0;) {
    const n=left>60004?60000:left
    chunks.push(segment(254,Buffer.alloc(n-4,tag)))
    left-=n
  }
  return Buffer.concat([...chunks,body])
}

function images(...files) {
  return files.map((bytes,i)=>{
    const mimeType=bytes[0]===137?'image/png':'image/jpeg'
    return {name:'image-'+(i+1)+(mimeType==='image/png'?'.png':'.jpg'),mimeType,
      dataUrl:'data:'+mimeType+';base64,'+bytes.toString('base64')}
  })
}
const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
const limit='边界图片',direct='请查看图片',queued='核对排队的图片',transfer='接手后核对图片',legacy='旧版纯文字'
// Only the CLI is a double. Read each Worker-local file at turn/start.
// returning success with text alone must never satisfy a photo assertion.
function engine({limit,direct,queued,transfer,legacy}) {
  const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
  if (process.argv[2]==='login' && process.argv[3]==='status') process.exit(0)
  assert.equal(process.argv[2],'app-server')
  const home=fs.realpathSync(process.env.HOME)
  const log=entry=>fs.appendFileSync(path.join(home,'events'),JSON.stringify(entry)+'\n')
  let threadId=require('node:crypto').randomUUID(),turnId='fixture-turn'
  const send=value=>console.log(JSON.stringify(value))
  const event=(method,params)=>send({method,params:{threadId,turnId,...params}})
  const model='fixture-code'
  let start
  require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const {id,method,params}=JSON.parse(line)
    const reply=result=>send({id,result})
    if (method==='initialize') return reply({})
    if (method==='model/list') return reply({data:[{id:model,model,isDefault:true,
      defaultReasoningEffort:'medium',supportedReasoningEfforts:[{reasoningEffort:'medium'}]}]})
    if (method==='thread/start' || method==='thread/resume') {
      start=method
      if (method==='thread/resume') threadId=params.threadId
      return reply({thread:{id:threadId},model,reasoningEffort:'medium'})
    }
    if (method!=='turn/start') return
    assert.ok(start && params.threadId===threadId)
    const prompt=params.input.filter(i=>i.type==='text').map(i=>i.text).join('\n')
    const label=[limit,direct,queued,transfer,legacy].find(k=>prompt.includes(k))
    assert.ok(!prompt.includes('data:image/'))
    const hashes=params.input.filter(i=>i.type==='localImage').map(({path:file})=>{
      assert.ok(path.isAbsolute(file) && fs.realpathSync(file).startsWith(home+path.sep))
      return require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex')
    })
    const text='核对完成 '+require('node:crypto').randomUUID().slice(0,8)
    log({start,threadId,label,hashes,text})
    reply({turn:{id:turnId,status:'inProgress'}})
    const finish=()=>{
      event('item/completed',{item:{id:'result',type:'agentMessage',text}})
      event('turn/completed',{turn:{id:turnId,status:'completed'}})
    }
    if (label!==direct) return finish()
    const timer=setInterval(()=>{
      if (fs.existsSync(path.join(home,'release'))) {clearInterval(timer);finish()}
    },30)
    timer.unref()
  })
}

async function startWorker(t,{workerId,home,url,token,nativeCodex=true}) {
  const vaultDir=mkdir(path.join(home,'vault'))
  const bin=mkdir(path.join(home,'bin'))
  const options=JSON.stringify({limit,direct,queued,transfer,legacy})
  const exe=path.join(bin,'codex')
  fs.writeFileSync(exe,'#!'+process.execPath+'\n('+engine.toString()+')('+options+')\n',{mode:0o700})
  write(home,'events','')
  const worker=new URL('../mindflow-hub/worker-agent.mjs',import.meta.url)
  const script=`
    import {startMindflowWorkerConnector} from ${JSON.stringify(worker.href)}
    process.once('message',config=>{
      const w=startMindflowWorkerConnector({...config,heartbeatIntervalMs:500})
      process.once('message',()=>{w.stop();process.exit(0)})
      process.once('disconnect',()=>process.exit(0))
      w.triggerHeartbeat().then(()=>process.send('ready'))
    })`
  const child=spawn(process.execPath,['--input-type=module','-e',script],{
    cwd:home,stdio:['ignore','ignore','ignore','ipc'],env:{
      HOME:home,PATH:bin,TMPDIR:os.tmpdir(),CONTEXT_DOCK_VAULT:vaultDir,
      CONTEXT_DOCK_DISABLE_ORCA_DB:'1',ORCA_CLI_COMMAND:path.join(bin,'absent'),
      NODE_TEST_CONTEXT:'child-v8',MINDFLOW_TEST_DIRECT_CATALOG:'1',CODEX_BIN:exe
    }})
  const closed=once(child,'exit')
  const stop=async()=>{
    if (child.connected) child.send('stop')
    const timer=setTimeout(()=>child.kill(),1500)
    try {await closed} finally {clearTimeout(timer)}
  }
  t.after(stop)
  const ready=once(child,'message',{signal:AbortSignal.timeout(10000)})
  const projectDirs={counts:mkdir(path.join(home,'project'))}
  child.send({hubUrl:url,token,nativeCodex,projectDirs,workerId,workerName:workerId==='mini'?'Mini':'Laptop',vaultDir})
  assert.equal((await ready)[0],'ready')
  const events=()=>read(home,'events').trim().split('\n').filter(Boolean).map(s=>JSON.parse(s))
  return {events,stop}
}

async function listen(t,server) {
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{
    const done=once(server,'close')
    server.close()
    server.closeAllConnections()
    await done
  })
  return 'http://127.0.0.1:'+server.address().port
}

async function http(url,token,body) {
  const response=await fetch(url,{method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{'Content-Type':'application/json',...(token && {Authorization:'Bearer '+token})},
    body:JSON.stringify(body)})
  return {...await response.json(),status:response.status}
}

async function until(label,probe) {
  for (let i=0;i<100;i++) {
    const value=await probe()
    if (value) return value
    await delay(100)
  }
  assert.fail('timeout: '+label)
}

function project(dir,marker) {
  mkdir(path.join(dir,'data'))
  write(dir,'data/id.txt',marker)
  const git=(...args)=>execFileSync('/usr/bin/git',args,{cwd:dir,env:{HOME:dir,PATH:'/usr/bin:/bin',
    GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}})
  git('init','-q','--template=')
  git('add','.')
}

async function setup(t,nativeCodex=true) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mobile-images-')))
  try {
    return await fixture(t,root,nativeCodex)
  } finally {
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  }
}

async function fixture(t,root,nativeCodex) {
  const home=mkdir(path.join(root,'mini')),laptop=mkdir(path.join(root,'laptop')),source=path.join(laptop,'project')
  project(source,randomUUID())
  const dataDir=mkdir(path.join(root,'hub')),dir=path.join(root,'relay')
  const token=randomUUID()
  const target={pageId:'board',nodeId:'count',expectedSessionId:''}
  const node={id:target.nodeId,title:'汇总',runtime:'direct',agent:'codex',host:'laptop',
    model:'default',orcaSessionId:'',workDir:source,workDirHost:'laptop',
    inputs:[],outputs:[],messageQueue:[]}
  const page={id:target.pageId,projectId:'counts',title:'统计',projectHost:'laptop',workDir:source,nodes:[node]}
  const hidden={id:'hidden',title:'private-board',nodes:[{...node,title:'private-board'}]}
  write(dataDir,'hub-state.json',JSON.stringify({activePageId:page.id,pages:[page,hidden]}))
  const {server}=createStandaloneHub({dataDir,authToken:token,adminToken:''})
  const url=await listen(t,server)
  async function api(route,body) {
    const reply=await http(url+'/api/'+route,token,body)
    assert.ok(reply.ok,'Hub '+route+' HTTP '+reply.status)
    return reply
  }
  const hub=async(name,input={})=>(await api('request',{name:'mindflow.'+name,input})).output
  const origin=await startWorker(t,{workerId:'laptop',home:laptop,url,token,nativeCodex})
  const startMini=()=>startWorker(t,{workerId:'mini',home,url,token})
  const password=randomUUID()
  await createAuth({dir}).register('owner',password)
  const hubConfig=path.join(root,'mapping.json')
  fs.writeFileSync(hubConfig,JSON.stringify({url,token,accounts:[{username:'owner',pageId:page.id}]}),{mode:0o600})
  const relay=await listen(t,createServer({dir,hubConfig}))
  const owner=(await http(relay+'/login',null,{username:'owner',password})).token
  const visitor=(await http(relay+'/register',null,{username:'visitor',password:randomUUID()})).token
  assert.ok(owner && visitor && owner!==visitor)
  const directory=await http(relay+'/devices',owner,{})
  assert.equal(directory.devices.length,1)
  const deviceId=directory.devices[0].id
  async function phone(name,input={},account=owner) {
    const reply=await http(relay+'/request',account,{deviceId,body:{name:'mindflow.'+name,input}})
    const text=JSON.stringify(reply)
    for (const value of [token,owner,visitor,root,'private-board','data:image/',';base64,']) assert.ok(!text.includes(value),'private data in mobile response')
    return reply
  }
  const snapshot=async()=>{
    const reply=await phone('getSnapshot')
    assert.equal(reply.status,200)
    assert.deepEqual(reply.output.pages.map(p=>p.id),[page.id])
    return reply.output.pages[0].nodes.find(n=>n.id===node.id)
  }
  const input=(promptOverride,photos)=>({...target,promptOverride,requestId:randomUUID(),
    ...(photos && {images:photos})})
  async function send(prompt,photos,busy=false) {
    const req=input(prompt,photos)
    const res=await phone('runNode',req)
    assert.equal(res.status,200,prompt+' HTTP '+res.status)
    assert.equal(res.output.dispatchQueued,busy)
    return req
  }
  async function completed(worker,label,files) {
    const event=await until('turn '+label,()=>worker.events().find(e=>e.label===label))
    assert.deepEqual(event.hashes,files.map(digest),'localImage bytes and order')
    const task=await until('completed '+label,async()=>{
      const n=await snapshot()
      return n.liveState==='done' && !n.queueCount && n.orcaSessionId && n
    })
    target.expectedSessionId=task.orcaSessionId
    const chat=await phone('readChat',target)
    assert.equal(chat.status,200)
    assert.equal(chat.output.entries.filter(e=>e.text===event.text).length,1)
    return event
  }
  return {laptop,source,origin,startMini,target,phone,input,send,completed,visitor,snapshot,hub}
}

// Native-only Workers also scope the queue's receipt probe to a local project.
for (const native of [true,false]) test((native?'native':'mixed')+
  ' Worker delivers legacy text, direct and queued photos to one thread exactly once',{timeout:45000},async t=>{
  const {origin,laptop,phone,send,completed,snapshot}=await setup(t,native)
  await send(legacy)
  const old=await completed(origin,legacy,[])
  const first=[jpeg(1),png],later=[png,jpeg(2),jpeg(3),jpeg(4)]
  await send(native?direct:'',images(...first))
  await until('busy',async()=>origin.events().length===2 && (await snapshot()).canQueue)
  assert.deepEqual(origin.events()[1].hashes,first.map(digest))
  const req=await send(queued,images(...later),true)
  const pending=await snapshot()
  assert.equal(pending.queueCount,1)
  assert.equal(pending.queueFailed,false)
  assert.equal((await phone('runNode',req)).status,409)
  assert.equal(origin.events().length,2)
  write(laptop,'release','')
  await completed(origin,queued,later)
  assert.equal((await snapshot()).queueCount,0)
  assert.deepEqual(origin.events().map(e=>[e.label,e.threadId]),[legacy,direct,queued].map(k=>[k,old.threadId]))
})

test('mobile photo requests reject foreign, stale, malformed and oversized inputs before dispatch',{timeout:30000},async t=>{
  const {origin,phone,input,send,completed,visitor,snapshot}=await setup(t)
  await send(legacy)
  await completed(origin,legacy,[])
  const req=input('不可发送',images(png))
  assert.ok([403,404].includes((await phone('runNode',req,visitor)).status))
  for (const patch of [{pageId:'hidden'},{nodeId:'unknown'},{expectedSessionId:randomUUID()},
    {images:[{...images(png)[0],localPath:'not-a-phone-path'}]},
    {images:[{...images(png)[0],mimeType:'image/jpeg'}]},
    {images:images(png,png,png,png,png)},{images:images(jpeg(5,MiB+1))},
    {images:images(jpeg(6,MiB),jpeg(7,MiB),png)},
    {images:[...images(png),{...images(jpeg(8))[0],dataUrl:'data:image/jpeg;base64,AAAA'}]}]) {
    const response=await phone('runNode',{...req,requestId:randomUUID(),...patch})
    assert.ok([400,403,404,409,413,422].includes(response.status),'image rejection HTTP '+response.status)
  }
  assert.equal((await snapshot()).queueCount,0)
  assert.equal(origin.events().length,1)
})

test('two one-MiB JPEGs survive the encoded relay body and first thread launch',{timeout:30000},async t=>{
  const {origin,send,completed}=await setup(t)
  const files=[jpeg(11,MiB),jpeg(12,MiB)]
  assert.deepEqual(files.map(f=>f.length),[MiB,MiB])
  await send(limit,images(...files))
  const first=await completed(origin,limit,files)
  assert.equal(first.start,'thread/start')
  assert.equal(origin.events().length,1)
})

test('first mobile photo on a cross-device handoff is delivered to the new worker only',{timeout:45000},async t=>{
  const {origin,startMini,target,phone,source,send,completed,snapshot,hub}=await setup(t)
  const mini=await startMini()
  await send(legacy)
  const old=await completed(origin,legacy,[])
  const sid=target.expectedSessionId
  await until('authorized Mini',async()=> (await hub('executionCatalog',target)).workers.some(w=>w.workerId==='mini' && w.ready))
  const catalog=await phone('executionCatalog',target)
  const worker=catalog.output.workers.find(w=>w.label==='Mini' && w.ready)
  const option=worker.models.find(m=>m.isDefault)
  const selected=await phone('configureExecution',{...target,workerId:worker.workerId,model:option.model,
    effort:option.defaultEffort,backgroundBrowser:false,includeChildren:false})
  assert.equal(selected.status,200)
  assert.equal((await snapshot()).orcaSessionId,sid)
  await origin.stop()
  fs.renameSync(source,source+'-unmounted')
  // The source has exited. Only advance the test Hub clock past its heartbeat TTL.
  const now=Date.now
  t.mock.method(Date,'now',()=>now()+40000)
  await until('offline source and fresh Mini',async()=>{
    const {workers}=await hub('executionCatalog',target)
    return workers.some(w=>w.workerId==='mini' && w.ready) && workers.some(w=>w.workerId==='laptop' && !w.online)
  })
  const batch=[jpeg(9),png]
  await send(transfer,images(...batch))
  const active=await completed(mini,transfer,batch)
  assert.equal(active.start,'thread/start')
  assert.equal((await phone('runNode',{...target,expectedSessionId:sid,promptOverride:transfer,
    images:images(png),requestId:randomUUID()})).status,403)
  assert.notEqual(active.threadId,old.threadId)
  assert.notEqual(target.expectedSessionId,sid)
  assert.equal(origin.events().length,1)
  assert.equal(mini.events().length,1)
})
