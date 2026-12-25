import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {png} from './photo-fixture.mjs'
const pageId='board',nodeId='task',workerId='mini'
const threadId=randomUUID(),turnId=randomUUID()

// This program runs in a separate process. Only the test can end the open turn.
function appServer(threadId,turnId) {
  if (process.argv[2]==='login' && process.argv[3]==='status') return
  if (process.argv[2]!=='app-server') process.exit(1)
  const fs=require('node:fs'),home=process.env.HOME
  const send=data=>console.log(JSON.stringify({jsonrpc:'2.0',...data}))
  const event=(method,params)=>send({method,params:{threadId,turnId,...params}})
  const model='fixture'
  let running=false
  require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const {method,id,params}=JSON.parse(line)
    if (id==null) return
    const reply=result=>send({id,result})
    if (method==='initialize') return reply({})
    if (method==='model/list') return reply({data:[{id:model,model,isDefault:true,
      defaultReasoningEffort:'medium',supportedReasoningEfforts:[{reasoningEffort:'medium'}]}]})
    const text=params.input?.filter(i=>i.type==='text').map(i=>i.text).join('\n')
    // Record only fixture bytes that reached the real app-server boundary.
    const bytes=file=>{
      const actual=fs.realpathSync(file)
      if(!actual.startsWith(home+'/'))throw Error('unexpected attachment location')
      return fs.readFileSync(actual).toString('base64')
    }
    const images=(params.input || []).filter(i=>i.type==='localImage').map(i=>bytes(i.path))
    const files=Array.from((text || '').matchAll(/^- \[附件 \d+: [^\]]+\] (.+)$/gm),m=>bytes(m[1]))
    const row={images,files,method,pid:process.pid,thread:params.threadId,expected:params.expectedTurnId,text}
    fs.appendFileSync(home+'/events',JSON.stringify(row)+'\n')
    if (method==='thread/start') return reply({thread:{id:threadId},model,reasoningEffort:'medium'})
    if (method==='turn/start' && !running && params.threadId===threadId) {
      running=true
      const turn={id:turnId,status:'inProgress'}
      reply({turn})
      event('turn/started',{turn})
      for(let i=1;i<=14;i++)
        event('item/completed',{item:{type:'commandExecution',id:'step-'+i,status:'completed'}})
      let asked=false
      const timer=setInterval(()=>{
        if(!asked && fs.existsSync(home+'/ask')){
          asked=true
          send({id:99,method:'item/tool/requestUserInput',params:{threadId,turnId,
            questions:[{id:'q',question:'Choose',options:[{label:'Blue'},{label:'Red'}]}]}})
        }
        if (!fs.existsSync(home+'/finish')) return
        clearInterval(timer)
        running=false
        event('item/completed',{item:{type:'agentMessage',id:'reply',text:'fixture complete'}})
        event('turn/completed',{turn:{id:turnId,status:'completed'}})
      },25)
      timer.unref()
      return
    }
    if (method==='turn/steer' && running && params.threadId===threadId && params.expectedTurnId===turnId)
      return setInterval(function(){
        if(!fs.existsSync(home+'/ack'))return
        clearInterval(this)
        reply({turnId})
      },15).unref()
    send({id,error:{code:-32602,message:'unexpected thread, turn or method'}})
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

// Emulate the two ACP events independently. A yielded first prompt alone
// must not authorize the Hub to remove a queued instruction.
function acp(sessionId,{version='1.6.2',image=false,reject=false}) {
  if (process.argv[2]==='models') return console.log('gemini-4-carbon\tGemini 4 Carbon')
  if (process.argv[2]!=='acp') process.exit(1)
  const fs=require('node:fs'),home=process.env.HOME
  const send=value=>console.log(JSON.stringify({jsonrpc:'2.0',...value}))
  const progress=()=>send({method:'session/update',params:{sessionId,update:{
    sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'working'}}}})
  let first
  require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const {method,id,params}=JSON.parse(line)
    if (method==='initialize') return send({id,result:{agentInfo:{name:'Antigravity ACP Server',version},
      agentCapabilities:{promptCapabilities:{image}}}})
    if (method==='session/new') return send({id,result:{sessionId,models:{currentModelId:'gemini-4-carbon'}}})
    if (method!=='session/prompt' || params.sessionId!==sessionId) process.exit(1)
    const images=params.prompt.filter(block=>block.type==='image')
    fs.appendFileSync(home+'/events',JSON.stringify({pid:process.pid,sessionId,text:params.prompt[0].text,images})+'\n')
    if (first===undefined) {first=id;return progress()}
    if (reject) return send({id,error:{code:-32602,message:'fixture refused'}})
    send({id:first,result:{stopReason:'end_turn'}})
    const timer=setInterval(()=>{
      if (!fs.existsSync(home+'/progress')) return
      clearInterval(timer)
      progress()
    },20)
  })
}

async function worker(t,home,config,agent,embedded,acpOptions) {
  const exe=path.join(home,agent==='antigravity'?'agy':'codex')
  const second=agent==='antigravity'?acpOptions:turnId
  fs.writeFileSync(exe,'#!'+process.execPath+'\n('+(agent==='antigravity'?acp:appServer).toString()+')('+JSON.stringify(threadId)+','+JSON.stringify(second)+')\n',{mode:0o700})
  const module=new URL('../mindflow-hub/worker-agent.mjs',import.meta.url)
  const bridge=new URL('../context-dock-plugin/src/remote-hub-bridge.mjs',import.meta.url)
  // Exercise the Dashboard's own heartbeat and job decoder, not a synthetic
  // capability declaration or the standalone Worker on both sides.
  const child=spawn(process.execPath,['--input-type=module','-e',embedded?`
    import {syncEmbeddedRemoteWorker,stopEmbeddedRemoteWorker,triggerEmbeddedHeartbeat} from ${JSON.stringify(bridge.href)}
    import fs from 'node:fs'
    process.once('message',async ({hubUrl,token,workerId,vaultDir})=>{
      fs.writeFileSync(vaultDir+'/remote-hub.json',JSON.stringify({enabled:true,hubUrl,token,workerId}))
      process.once('disconnect',()=>{stopEmbeddedRemoteWorker();process.exit(0)})
      await syncEmbeddedRemoteWorker(vaultDir)
      setInterval(()=>triggerEmbeddedHeartbeat(vaultDir),250).unref()
      process.send('ready')
    })`:`
    import {startMindflowWorkerConnector} from ${JSON.stringify(module.href)}
    process.once('message',async config=>{
      const w=startMindflowWorkerConnector(config)
      process.once('disconnect',()=>{w.stop();process.exit(0)})
      await w.triggerHeartbeat()
      process.send('ready')
    })`],{cwd:home,stdio:['ignore','ignore','ignore','ipc'],env:{
      HOME:home,TMPDIR:path.dirname(home),PATH:home,CODEX_BIN:path.join(home,'codex'),MINDFLOW_NATIVE_ONLY:'1',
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
  child.send({...config,workerId,nativeCodex:false,heartbeatIntervalMs:250})
  assert.equal((await ready)[0],'ready')
}

async function fixture(t,root,agent='codex',embedded=false,acpOptions={}) {
  function dir(name) {
    const p=path.join(root,name)
    fs.mkdirSync(p,{mode:0o700})
    return p
  }
  const dataDir=dir('hub'),home=dir('worker'),workDir=dir('project'),token=randomUUID()
  const node={id:nodeId,title:'Task',agent,runtime:'direct',model:agent==='antigravity'?'gemini-4-carbon':'default',host:workerId,
    workDir,workDirHost:workerId,orcaSessionId:'',inputs:[],outputs:[],messageQueue:[]}
  const page={id:pageId,title:'Board',projectId:'demo',projectHost:workerId,workDir,nodes:[node]}
  fs.writeFileSync(path.join(dataDir,'hub-state.json'),JSON.stringify({activePageId:pageId,pages:[page]}))
  fs.writeFileSync(path.join(home,'events'),'')
  const {server}=createStandaloneHub({dataDir,authToken:token,adminToken:'',nativeOnly:true,defaultWorker:workerId})
  const url=await listen(t,server)
  await worker(t,home,{hubUrl:url,token,projectDirs:{demo:workDir},vaultDir:dir('worker/vault')},agent,embedded,acpOptions)
  const pc=(op,input)=>post(url+'/api/request',{name:'mindflow.'+op,input},token)
  const card=async()=>{
    const res=await pc('getSnapshot',{})
    assert.equal(res.status,200)
    return res.output.pages[0].nodes[0]
  }
  const events=()=>fs.readFileSync(path.join(home,'events'),'utf8').split('\n').filter(Boolean).map(JSON.parse)
  const opened=await pc('runNode',{pageId,nodeId,expectedSessionId:'',runtime:'direct',promptOverride:'hold-open'})
  assert.equal(opened.status,200,opened.error)
  const active=await until('live Worker turn with steerTurnId ('+agent+' '+(acpOptions.version || 'default')+')',async()=>{
    const n=await card()
    return n.steerTurnId && n.liveState==='working' && n
  })
  assert.notEqual(active.steerTurnId,turnId)
  const target={pageId,nodeId,expectedSessionId:active.orcaSessionId}
  const history=async()=>(await pc('readChat',target)).output
  const queue=input=>pc('queue',{pageId,nodeId,...input})
  async function enqueue(text,attachments={}){
    const itemId='q_'+randomUUID()
    const res=await queue({op:'enqueue',itemId,text,...attachments})
    assert.equal(res.status,200,res.error)
    const queued=await card()
    assert.equal(queued.steerTurnId,active.steerTurnId)
    assert.equal(queued.messageQueue.at(-1).id,itemId)
    return itemId
  }
  const signal=name=>fs.writeFileSync(path.join(home,name),'')
  return {card,queue,active,events,history,enqueue,signal}
}

const red={name:'red.png',mimeType:'image/png',dataUrl:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'}
const file=text=>({name:text+'.txt',mimeType:'text/plain',size:text.length,
  dataUrl:'data:text/plain;base64,'+Buffer.from(text).toString('base64')})
const payloads=[
  ['text control',[],[]],
  ['two images (legacy PC)',[red,png],[],true],
  ['two images without text',[png,red],[],false,''],
  ['two images with pinned turn',[red,png],[]],
  ['embedded Mac Worker receives pinned image',[red],[],false,'fixture image',true],
  ['PNG uploads in files',[],[red,png]],
  ['two files',[],[file('second'),file('first')]],
  ['two files without text',[],[file('left'),file('right')],false,''],
  ['one image and one file',[png],[file('notes')]],
  ['two images and two files',[png,red],[file('z'),file('a')]]
]
function check(title,run,embedded=false){
  test('PC queued steer: '+title,{timeout:30000},async t=>{
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'pc-queue-steer-')))
    try{await run(await fixture(t,root,'codex',embedded))}
    finally{t.after(()=>fs.rmSync(root,{recursive:true,force:true}))}
  })
}

function pinned(card,itemId){
  return {op:'sendNow',itemId,expectedSessionId:card.orcaSessionId,
    expectedQueueRevision:card.queueRevision,expectedTurnId:card.steerTurnId}
}

for(const [name,images,files,legacy,message='fixture insert',embedded] of payloads)check(name,async f=>{
  const text=message || (files.length?'请查看并处理所附文件。':'请查看附图。')
  const itemId=await f.enqueue(message,{images,files})
  const before=await f.card()
  if (images.length || files.length) assert.equal(before.steerAttachments,true)
  const [queued]=before.messageQueue
  assert.deepEqual(queued.imageMeta.map(i=>i.name),images.map(i=>i.name))
  assert.deepEqual(queued.fileMeta.map(i=>i.name),files.map(i=>i.name))
  assert.deepEqual(f.events().map(e=>e.method),['thread/start','turn/start'])
  // The old PC sends just the ID. The new button also pins the displayed state.
  const input=legacy?{op:'sendNow',itemId}:pinned(before,itemId)
  const now=()=>f.queue(input)
  const bytes=item=>item.dataUrl.split(',')[1]
  let settled=false
  const first=now().then(r=>{settled=true;return r})
  await until('Worker steer or early refusal',()=>settled || f.events().length>2)
  const early=settled
  const held=await f.card()
  const second=now()
  await delay(40)
  f.signal('ack')
  const results=await Promise.all([first,second])
  const done=results.filter(r=>r.ok)
  if(!done.length){
    const queue=(await f.card()).messageQueue
    assert.equal(f.events().length,2,'unacknowledged delivery reached the provider')
    assert.deepEqual(queue,[queued],results[0].error+' / '+queue[0]?.sendError)
    assert.fail('live turn, item retained, zero steer calls: '+results[0].error)
  }
  // Hub marks delivery uncertain until the matching provider acknowledgement.
  assert.deepEqual(held.messageQueue,[{...queued,sendError:'投递结果待核对，请检查原会话'}])
  assert.equal(early,false)
  assert.equal(done.length,1)
  assert.equal((await now()).ok,false)
  const after=await f.card()
  assert.equal(after.messageQueue.length,0)
  assert.ok(after.queueRevision>before.queueRevision)
  assert.equal(after.orcaSessionId,f.active.orcaSessionId)
  // A mutation can temporarily hide the lease until the next Worker heartbeat.
  const lease=after.steerTurnId || await until('same live lease after acknowledgement',
    async()=>(await f.card()).steerTurnId)
  assert.equal(lease,f.active.steerTurnId)
  const events=f.events()
  assert.deepEqual(events.map(e=>e.method),['thread/start','turn/start','turn/steer'])
  const steer=events[2]
  assert.equal(steer.pid,events[1].pid)
  assert.equal(steer.thread,threadId)
  assert.equal(steer.expected,turnId)
  assert.ok(steer.text.startsWith(text))
  const pictures=files.filter(i=>i.mimeType==='image/png')
  assert.deepEqual(steer.images,[...images,...pictures].map(bytes))
  assert.deepEqual(steer.files,files.filter(i=>i.mimeType==='text/plain').map(bytes))
  f.signal('finish')
  await until('original turn finished',async()=>(await f.card()).liveState==='done')
  const rows=(await f.history()).entries.filter(e=>e.role==='user')
  assert.equal(rows.length,2)
  assert.match(rows[0].text,/hold-open/)
  assert.ok(rows[1].text.startsWith(text))
  assert.deepEqual(f.events(),events)
},embedded)

check('wrong turn and pending question retain both attachments',async f=>{
  const images=[red,png]
  const itemId=await f.enqueue('wait for answer',{images})
  const before=await f.card()
  const input=pinned(before,itemId)
  for(const change of [{expectedTurnId:randomUUID()},{expectedSessionId:randomUUID()},
    {expectedQueueRevision:before.queueRevision+1},{images:[png]},{files:[file('extra')]}]){
    const stale=await f.queue({...input,...change})
    assert.equal(stale.ok,false,Object.keys(change)[0])
    assert.deepEqual((await f.card()).messageQueue,before.messageQueue)
    assert.equal(f.events().length,2)
  }
  f.signal('ask')
  const pending=await until('pending question',async()=>(await f.history()).pendingQuestion)
  assert.equal((await f.queue(input)).ok,false)
  assert.equal((await f.history()).pendingQuestion.id,pending.id)
  assert.deepEqual((await f.card()).messageQueue,before.messageQueue)
  const withdrawn=await f.queue({op:'withdraw',itemId})
  assert.deepEqual(withdrawn.output.withdrawn.images.map(i=>i.dataUrl),images.map(i=>i.dataUrl))
  assert.equal(f.events().length,2)
})

check('local and foreign path references block the whole mixed item',async f=>{
  for(const host of [workerId,'other']){
    const images=[red]
    const files=[{localPath:'/fixture/note.txt',host,size:1}]
    const itemId=await f.enqueue('do not send partially',{images,files})
    const before=await f.card()
    const result=await f.queue(pinned(before,itemId))
    assert.equal(result.ok,false)
    assert.match(result.error,/路径引用不能插队/)
    const after=await f.card()
    assert.equal(after.queueRevision,before.queueRevision)
    assert.deepEqual(after.messageQueue,before.messageQueue)
    assert.equal(f.events().length,2)
    const {output}=await f.queue({op:'withdraw',itemId})
    assert.deepEqual(output.withdrawn.files,files)
    assert.deepEqual(output.withdrawn.images.map(i=>i.dataUrl),images.map(i=>i.dataUrl))
  }
  f.signal('finish')
  await until('original turn finished',async()=>(await f.card()).liveState==='done')
  assert.deepEqual(f.events().map(e=>e.method),['thread/start','turn/start'])
})

test('Carbon PC sendNow waits for successor progress on the original ACP stream',{timeout:30000},async t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'pc-carbon-')))
  try {
    const f=await fixture(t,root,'antigravity')
    const id=await f.enqueue('adjust carbon')
    const input=pinned(await f.card(),id)
    let settled=false
    const pending=f.queue(input).finally(()=>{settled=true})
    await until('second ACP prompt',()=>f.events().length===2 || settled)
    assert.equal(settled,false)
    assert.equal((await f.card()).messageQueue[0].id,id)
    assert.equal((await f.queue(input)).ok,false)
    f.signal('progress')
    const result=await pending
    assert.ok(result.ok,result.error)
    const after=await f.card()
    assert.equal(after.orcaSessionId,f.active.orcaSessionId)
    assert.equal(after.messageQueue.length,0)
    const events=f.events()
    assert.equal(events.length,2)
    assert.equal(events[1].sessionId,events[0].sessionId)
    assert.equal(events[1].pid,events[0].pid)
    assert.equal(events[1].text,'adjust carbon')
  } finally {t.after(()=>fs.rmSync(root,{recursive:true,force:true}))}
})

for(const {label,images,version='1.6.4',embedded=false,reject=false,text='adjust once'} of [
  {label:'text',images:[]},
  {label:'image without text',images:[red],text:''},
  {label:'ordered images on standalone Worker',version:'1.6.2',images:[png,red]},
  {label:'two ordered images on embedded Mac Worker',images:[red,png],embedded:true},
  {label:'rejected image prompt stays protected',images:[png],reject:true}
])test('Carbon ACP '+version+' queued steer: '+label,{timeout:30000},async t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'pc-carbon-live-')))
  try {
    const f=await fixture(t,root,'antigravity',embedded,{version,image:true,reject})
    const itemId=await f.enqueue(text,{images})
    const before=await f.card()
    const input=pinned(before,itemId)
    const [original]=before.messageQueue
    assert.deepEqual(original.imageMeta.map(i=>i.name),images.map(i=>i.name))
    assert.equal((await f.queue({...input,expectedTurnId:randomUUID()})).ok,false)
    assert.deepEqual((await f.card()).messageQueue,[original])
    assert.equal(f.events().length,1)
    let settled=false
    const pending=f.queue(input).finally(()=>{settled=true})
    await until('second prompt or refusal',()=>f.events().length===2 || settled)
    if(!reject){
      assert.equal(settled,false)
      assert.equal((await f.card()).messageQueue[0].id,itemId)
      assert.equal((await f.queue(input)).ok,false)
      f.signal('progress')
    }
    const result=await pending
    assert.equal(result.ok,!reject,result.error)
    const after=await f.card()
    assert.equal(after.orcaSessionId,before.orcaSessionId)
    if(reject){
      assert.equal(after.messageQueue.length,1)
      const [kept]=after.messageQueue
      assert.equal(kept.id,itemId)
      assert.equal(kept.text,original.text)
      assert.deepEqual(kept.imageMeta,original.imageMeta)
      assert.ok(kept.sendError)
      assert.equal((await f.queue(pinned(after,itemId))).ok,false)
    }else assert.deepEqual(after.messageQueue,[])
    assert.equal((await f.queue(input)).ok,false)
    const events=f.events()
    assert.equal(events.length,2)
    assert.equal(events[1].pid,events[0].pid)
    assert.equal(events[1].sessionId,events[0].sessionId)
    assert.equal(events[1].text.split('\n')[0],text || '请查看附图。')
    assert.deepEqual(Array.from(events[1].text.matchAll(/^- \[附图 \d+: ([^\]]+)\]/gm),m=>m[1]),images.map(i=>i.name))
    assert.deepEqual(events[1].images,images.map(i=>({type:'image',mimeType:i.mimeType,data:i.dataUrl.split(',')[1]})))
    if(images.length)assert.equal(before.steerImages,true)
  } finally {t.after(()=>fs.rmSync(root,{recursive:true,force:true}))}
})

for(const version of ['1.6.2','1.6.4'])for(const {reason,image,files} of [
  {reason:'no image capability',image:false,files:[]},
  {reason:'mixed uploads',image:true,files:[file('notes')]},
  {reason:'PNG in the files field',image:true,files:[red]}
]){
  test('Carbon ACP '+version+' keeps all attachments: '+reason,{timeout:30000},async t=>{
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'pc-carbon-retain-')))
    try {
      const f=await fixture(t,root,'antigravity',version==='1.6.2',{version,image})
      const images=[red,png]
      const text='keep the whole item'
      const itemId=await f.enqueue(text,{images,files})
      const before=await f.card()
      assert.equal(before.liveState,'working')
      assert.ok(before.steerTurnId)
      // Even an erroneous partial handoff would receive progress and be observable.
      f.signal('progress')
      const input=pinned(before,itemId)
      for(let click=0;click<2;click++){
        assert.equal((await f.queue(input)).ok,false)
        const after=await f.card()
        assert.deepEqual(after.messageQueue,before.messageQueue)
        assert.equal(after.queueRevision,before.queueRevision)
        assert.equal(after.steerTurnId,before.steerTurnId)
        assert.equal(f.events().length,1)
      }
      const {output}=await f.queue({op:'withdraw',itemId})
      assert.equal(output.withdrawn.text,text)
      assert.deepEqual(output.withdrawn.images.map(i=>i.dataUrl),images.map(i=>i.dataUrl))
      assert.deepEqual(output.withdrawn.files.map(({name,mimeType,dataUrl})=>({name,mimeType,dataUrl})),
        files.map(({name,mimeType,dataUrl})=>({name,mimeType,dataUrl})))
      assert.equal(f.events().length,1)
      assert.equal(before.steerImages===true,image)
    } finally {t.after(()=>fs.rmSync(root,{recursive:true,force:true}))}
  })
}
