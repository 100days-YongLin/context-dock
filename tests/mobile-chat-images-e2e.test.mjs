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
import {png,jpeg,gif,webp} from './photo-fixture.mjs'

const pageId='board',workerId='mini'
const red={name:'image-2.png',mimeType:'image/png',
  dataUrl:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'}
const digest=image=>createHash('sha256').update(Buffer.from(image.dataUrl.split(',')[1],'base64')).digest('hex')

// Only the app-server is simulated. Verify bytes from actual Worker-local
// files and hold one turn open so the second send must enter the Hub FIFO.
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
    const finish=()=>{
      send({method:'item/completed',params:{threadId,turnId,item:{id:'reply',type:'agentMessage',text:'fixture done'}}})
      send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed'}}})
    }
    if (!prompt.includes('hold-for-queue')) return finish()
    const timer=setInterval(()=>{
      if (!fs.existsSync(home+'/release')) return
      clearInterval(timer)
      finish()
    },30)
    timer.unref()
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
  const store=new URL('../mindflow-hub/direct-store.mjs',import.meta.url)
  const module=new URL('../mindflow-hub/worker-agent.mjs',import.meta.url)
  const child=spawn(process.execPath,['--input-type=module','-e',`
    import fs from 'node:fs'
    import {startMindflowWorkerConnector} from ${JSON.stringify(module.href)}
    import {transaction,append} from ${JSON.stringify(store.href)}
    process.once('message',async config=>{
      // A historical photo may have no fallback text, or its file may be gone.
      process.once('message',({sid,missingSid})=>{
        transaction(sid,(data,save)=>{
          if (data.state!=='done') throw Error('fixture session is not idle')
          const images=data.entries.find(e=>e.role==='user' && e.images?.length).images
          if (missingSid) append(data,{kind:'message',role:'user',text:'',images})
          else for(let i=0;i<205;i++) append(data,{kind:'message',role:'assistant',text:'filler '+i})
          save(data)
        })
        if (missingSid) transaction(missingSid,data=>{
          if (data.state!=='done') throw Error('fixture session is not idle')
          const file=data.entries.find(e=>e.role==='user' && e.images?.length).images[0].path
          if (!fs.realpathSync(file).startsWith(process.env.HOME+'/')) throw Error('outside fixture')
          fs.renameSync(file,process.env.HOME+'/missing.png')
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
  return async (sid,missingSid)=>{
    const seeded=once(child,'message',{signal:AbortSignal.timeout(5000)})
    child.send({sid,missingSid})
    assert.equal((await seeded)[0],'seeded')
  }
}

async function fixture(t,root,nativeCodex) {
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
  await createAuth({dir:relayDir}).register(username,password)
  const hubConfig=path.join(root,'mapping.json')
  fs.writeFileSync(hubConfig,JSON.stringify({url,token,accounts:[{username,pageId}]}),{mode:0o600})
  const relay=await listen(t,createServer({dir:relayDir,hubConfig}))
  const login=await post(relay+'/login',{username,password})
  assert.ok(login.token)
  const {devices}=await post(relay+'/devices',{},login.token)
  const deviceId=devices[0].id
  const guest=await post(relay+'/register',{username:'visitor',password:randomUUID()})
  assert.ok(guest.token && guest.token!==login.token)
  async function phone(op,input={},account=login.token) {
    const r=await post(relay+'/request',{deviceId,body:{name:'mindflow.'+op,input}},account)
    const json=JSON.stringify(r)
    for (const key of [root,encodeURIComponent(root),token,login.token,guest.token,'.mindflow-','file://','missing.png'])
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
  async function send(target,promptOverride,images,queued=false) {
    const r=await phone('runNode',{...target,runtime:'direct',promptOverride,requestId:randomUUID(),...(images && {images})})
    assert.equal(r.status,200,'mobile send')
    assert.equal(r.output.dispatchQueued,queued)
  }
  async function completed(nodeId,turns) {
    const n=await until('completed turn on '+nodeId,async()=>{
      const row=await card(nodeId)
      return events().length===turns && row.liveState==='done' && !row.queueCount && row.orcaSessionId && row
    })
    return {pageId,nodeId,expectedSessionId:n.orcaSessionId}
  }
  async function history(target) {
    const r=await phone('readChat',target)
    assert.equal(r.status,200,'mobile history')
    return r.output.entries.filter(e=>e.role==='user')
  }
  async function photo(target,imageId,image) {
    assert.match(imageId,/^[a-f0-9]{64}$/)
    const r=await phone('readChat',{...target,imageId})
    assert.equal(r.status,200,'single image')
    assert.deepEqual(r.output,{pageId,nodeId:target.nodeId,orcaSessionId:target.expectedSessionId,
      imageId,dataUrl:image.dataUrl})
  }
  const desktop=(name,input)=>post(url+'/api/request',{name:'mindflow.'+name,input},token)
  return {desktop,phone,guest,send,history,photo,completed,card,events,seed,release:()=>fs.writeFileSync(path.join(home,'release'),'')}
}

const empty=nodeId=>({pageId,nodeId,expectedSessionId:''})
function check(name,run,nativeCodex=true) {
  test(name,{timeout:45000},async t=>{
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf-chat-images-')))
    try {await run(await fixture(t,root,nativeCodex))}
    finally {t.after(()=>fs.rmSync(root,{recursive:true,force:true}))}
  })
}

async function sendPair(f) {
  const sessions=[]
  for (const nodeId of ['first','second']) {
    await f.send(empty(nodeId),'',[png])
    const target=await f.completed(nodeId,sessions.length+1)
    assert.deepEqual(f.events().at(-1).hashes,[digest(png)])
    const rows=await f.history(target)
    assert.equal(rows.length,1)
    const [entry]=rows
    assert.equal(entry.imageCount,1)
    assert.equal(entry.imageIds.length,1)
    const [imageId]=entry.imageIds
    assert.match(imageId,/^[a-f0-9]{64}$/)
    sessions.push({target,imageId})
  }
  const [a,b]=sessions
  assert.notEqual(a.target.expectedSessionId,b.target.expectedSessionId)
  assert.notEqual(a.imageId,b.imageId)
  return sessions
}

// Both connectors run with Orca disabled. The project-scoped connector also
// checks every read against the Worker’s declared project roots.
for (const native of [true,false]) check((native?'project-scoped':'standard')+
  ' Worker binds identical mobile PNG bytes to separate sessions',async f=>{
  const [a,b]=await sendPair(f)
  await f.photo(a.target,a.imageId,png)
  await f.photo(b.target,b.imageId,png)
  const original={...a.target,imageId:a.imageId}
  for (const input of [{...b.target,imageId:a.imageId},{...original,expectedSessionId:b.target.expectedSessionId},
    {...original,nodeId:b.target.nodeId},{...original,pageId:'hidden'},{...original,imageId:'bad'},
    {...original,imageId:'0'.repeat(64)},{...original,path:'untrusted.png'}]) {
    const r=await f.phone('readChat',input)
    assert.ok(r.status>=400 && !r.ok && !r.output,'invalid image request accepted')
  }
  const foreign=await f.phone('readChat',original,f.guest.token)
  assert.ok([403,404].includes(foreign.status))
  await f.photo(a.target,a.imageId,png)
  assert.equal(f.events().length,2,'reads must not start turns')
},native)

check('textless history keeps photos but a missing file no longer grants a handle',async f=>{
  const [a,b]=await sendPair(f)
  // Empty mobile prompts get a fallback. Also exercise genuinely textless
  // stored messages through the same Worker, Hub, relay and phone reader.
  await f.seed(a.target.expectedSessionId,b.target.expectedSessionId)
  const rows=await f.history(a.target)
  assert.equal(rows.length,2)
  const [,pure]=rows
  assert.equal(pure.imageCount,1)
  assert.equal(pure.imageIds.length,1)
  const [missing]=await f.history(b.target)
  assert.equal(missing.imageCount,1)
  const expired=await f.phone('readChat',{...b.target,imageId:b.imageId})
  assert.ok(expired.status>=400 && !expired.output)
  assert.ok(!missing.imageIds?.length,'missing file must not get a handle')
  await f.photo(a.target,pure.imageIds[0],png)
  assert.equal(f.events().length,2,'reads must not start turns')
})

check('mobile queue counts photos separately from messages and serves each delivered PNG in order',async f=>{
  await f.send(empty('first'),'hold-for-queue')
  const active=await until('busy session',async()=>{
    const n=await f.card('first')
    return n.canQueue && n.orcaSessionId && f.events().length===1 && n
  })
  const target={...empty('first'),expectedSessionId:active.orcaSessionId}
  await f.send(target,'queued photos',[png,red],true)
  const pending=await f.card('first')
  assert.equal(pending.queueCount,1)
  assert.equal(pending.queuedImageCount,2)
  assert.equal(f.events().length,1)
  f.release()
  assert.deepEqual(await f.completed('first',2),target)
  assert.equal((await f.card('first')).queuedImageCount ?? 0,0)
  const rows=await f.history(target)
  assert.equal(rows.length,2)
  assert.equal(rows[0].imageCount ?? 0,0)
  const entry=rows[1]
  assert.equal(entry.imageCount,2)
  assert.equal(entry.imageIds.length,2)
  assert.notEqual(entry.imageIds[0],entry.imageIds[1])
  await f.photo(target,entry.imageIds[0],png)
  await f.photo(target,entry.imageIds[1],red)
  const desktop=await f.desktop('readChat',target)
  assert.equal(desktop.status,200)
  const pictures=desktop.output.entries.find(e=>e.role==='user' && e.images?.length)?.images
  assert.equal(pictures?.length,2)
  for (const [index,picture] of pictures.entries()) {
    const preview=await f.desktop('readImage',{...target,path:picture.path})
    assert.equal(preview.status,200)
    assert.ok(preview.output.dataUrl===[png,red][index].dataUrl)
  }
  const events=f.events()
  assert.equal(events.length,2)
  assert.equal(events[0].threadId,events[1].threadId)
  assert.deepEqual(events.map(e=>e.hashes),[[],[digest(png),digest(red)]])
})

check('desktop ten-image turn reaches phone through Worker, Hub and relay with a 5 MiB final JPEG',async f=>{
  const images=[png,red,gif,webp,...Array.from({length:5},(_,i)=>jpeg(32+i)),jpeg(5*1024*1024)]
  const sent=await f.desktop('runNode',{...empty('first'),runtime:'direct',promptOverride:'desktop photos',
    requestId:randomUUID(),images})
  assert.equal(sent.status,200,'desktop send')
  const target=await f.completed('first',1)
  assert.deepEqual(f.events()[0].hashes,images.map(digest))
  const [row]=await f.history(target)
  assert.equal(row.imageCount,10)
  assert.equal(row.imageIds?.length,10)
  for (const [i,id] of row.imageIds.entries()) await f.photo(target,id,images[i])
  assert.equal(f.events().length,1)
})


check('relay pages through 205 newer entries and binds a desktop photo to the original direct page',async f=>{
  const sent=await f.desktop('runNode',{...empty('first'),runtime:'direct',promptOverride:'older photo',
    requestId:randomUUID(),images:[png]})
  assert.equal(sent.status,200)
  const target=await f.completed('first',1)
  await f.seed(target.expectedSessionId)
  const read=async extra=>{
    const r=await f.phone('readChat',{...target,...extra})
    assert.equal(r.status,200)
    return r.output
  }
  const head=await read({})
  assert.match(head.olderToken,/^[a-zA-Z0-9_-]{16,256}$/)
  assert.equal(head.entries.length,100)
  const middle=await read({historyToken:head.olderToken})
  assert.deepEqual(Object.keys(middle).sort(),['entries','olderToken','orcaSessionId'])
  assert.equal(middle.entries.length,100)
  assert.notEqual(middle.olderToken,head.olderToken)
  const historyToken=middle.olderToken
  const first=await read({historyToken})
  assert.deepEqual(Object.keys(first).sort(),['entries','orcaSessionId'])
  const all=[...first.entries,...middle.entries,...head.entries]
  assert.deepEqual(all.filter(e=>e.text.startsWith('filler ')).map(e=>e.text),Array.from({length:205},(_,i)=>'filler '+i))
  const [imageId]=first.entries.find(e=>e.role==='user').imageIds
  assert.equal((await read({historyToken,imageId})).dataUrl,png.dataUrl)
  for(const extra of [{imageId},{imageId,historyToken:head.olderToken},{historyToken:'Z'.repeat(54)},
    {historyToken,cursor:{previous:0}},{historyToken,imageId,path:'untrusted.png'}]){
    const r=await f.phone('readChat',{...target,...extra})
    assert.ok(r.status>=400 && !r.output)
  }
  assert.equal(f.events().length,1)
})
