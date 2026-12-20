import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID,createHash} from 'node:crypto'
import {once} from 'node:events'
import {spawn,execFileSync} from 'node:child_process'
import {setTimeout as delay} from 'node:timers/promises'
// node --test runs this file in its own process. Configure before Hub imports.
const policy={MINDFLOW_NATIVE_ONLY:'1',MINDFLOW_DEFAULT_WORKER:'macbook-pro'}
const prior=Object.fromEntries(Object.keys(policy).map(k=>[k,process.env[k]]))
Object.assign(process.env,policy)
test.after(()=>{
  for (const [k,v] of Object.entries(prior)) {
    if (v===undefined) delete process.env[k]
    else process.env[k]=v
  }
})
const {createStandaloneHub}=await import('../mindflow-hub/server.mjs')
const {hubProjects}=await import('../mindflow-hub/hub-projects.mjs')
const {createServer}=await import('../mindflow-relay/server.mjs')
const {createAuth}=await import('../mindflow-relay/auth.mjs')
const mac=policy.MINDFLOW_DEFAULT_WORKER
const old='11111111-1111-4111-8111-111111111111'
const pageId='board',nodeId='task'
const marker='synthetic-history-723'
const steps=['native-first','hold-turn','queued-once','resume-archive','switch-mini']

const write=(dir,name,data)=>fs.writeFileSync(path.join(dir,name),data)
const read=(dir,name)=>fs.readFileSync(path.join(dir,name),'utf8')
function mkdir(dir) {
  fs.mkdirSync(dir,{recursive:true,mode:0o700})
  return dir
}

// Codex app-server double. Record only fixture labels and protocol invariants.
function engine(steps,marker) {
  const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
  if (process.argv[2]==='login' && process.argv[3]==='status') process.exit(0)
  assert.equal(process.argv[2],'app-server')
  const home=fs.realpathSync(process.env.HOME)
  const log=entry=>fs.appendFileSync(path.join(home,'events'),JSON.stringify(entry)+'\n')
  let threadId=require('node:crypto').randomUUID(),turnId='fixture-turn'
  const send=value=>console.log(JSON.stringify(value))
  const event=(method,params)=>send({method,params:{threadId,turnId,...params}})
  const model='fixture-code'
  let start,cwd
  require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const {id,method,params}=JSON.parse(line)
    const reply=result=>send({id,result})
    if (method==='initialize') return reply({})
    if (method==='model/list') return reply({data:[{id:model,model,isDefault:true,
      defaultReasoningEffort:'medium',supportedReasoningEfforts:[{reasoningEffort:'medium'}]}]})
    if (method==='thread/start' || method==='thread/resume') {
      start=method
      cwd=params.cwd
      assert.equal(params.approvalPolicy,'on-request')
      assert.notEqual(params.sandbox,'danger-full-access')
      if (method==='thread/resume') threadId=params.threadId
      return reply({thread:{id:threadId},model,reasoningEffort:'medium'})
    }
    if (method!=='turn/start') return
    assert.ok(start && params.threadId===threadId)
    const prompt=params.input.filter(i=>i.type==='text').map(i=>i.text).join('\n')
    const label=steps.find(k=>prompt.includes(k))
    const context=prompt.includes(marker)
    assert.ok(fs.realpathSync(cwd).startsWith(home+path.sep),'project outside Worker')
    const project=fs.readFileSync(path.join(cwd,'data/id.txt'),'utf8')
    const text='receipt-'+require('node:crypto').randomUUID()
    log({start,threadId,label,context,project,text})
    reply({turn:{id:turnId,status:'inProgress'}})
    const finish=()=>{
      event('item/completed',{item:{id:'result',type:'agentMessage',text}})
      event('turn/completed',{turn:{id:turnId,status:'completed'}})
    }
    if (label!=='hold-turn') return finish()
    const timer=setInterval(()=>{
      if (fs.existsSync(path.join(home,'release'))) {clearInterval(timer);finish()}
    },30)
    timer.unref()
  })
}

async function startWorker(t,{workerId,home,url,token}) {
  const vaultDir=mkdir(path.join(home,'vault'))
  const bin=mkdir(path.join(home,'bin'))
  const options=JSON.stringify(steps)+','+JSON.stringify(marker)
  const trap=path.join(bin,'orca')
  fs.writeFileSync(trap,'#!'+process.execPath+'\nrequire("node:fs").appendFileSync('+JSON.stringify(path.join(home,'orca-invoked'))+',"x");process.exit(1)\n',{mode:0o700})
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
      ...policy,HOME:home,PATH:bin,TMPDIR:path.dirname(home),CONTEXT_DOCK_VAULT:vaultDir,
      CONTEXT_DOCK_DISABLE_ORCA_DB:'1',ORCA_CLI_COMMAND:trap,
      NODE_TEST_CONTEXT:'child-v8',MINDFLOW_TEST_DIRECT_CATALOG:'1',CODEX_BIN:exe
    }})
  const closed=once(child,'exit')
  const stop=async()=>{
    if (child.connected) child.send('stop')
    const timer=setTimeout(()=>child.kill(),1500)
    try {await closed} finally {clearTimeout(timer)}
  }
  t.after(async()=>{
    await stop()
    assert.ok(!fs.existsSync(path.join(home,'orca-invoked')),'Worker attempted Orca')
  })
  const ready=once(child,'message',{signal:AbortSignal.timeout(10000)})
  const projectDirs={counts:mkdir(path.join(home,'project'))}
  child.send({hubUrl:url,token,projectDirs,workerId,orcaBin:trap,workerName:workerId==='mini'?'Mini':'MacBook Pro',vaultDir})
  assert.equal((await ready)[0],'ready')
  const events=()=>read(home,'events').trim().split('\n').filter(Boolean).map(s=>JSON.parse(s))
  return {events,home}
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

// Build pre-upgrade archives through the normal storage API. No legacy process
// or network endpoint is used to populate these records.
async function archive(dataDir,state,node,status) {
  const row={orcaSessionId:node.orcaSessionId,agent:'codex',state:status,updatedAt:100,cwd:node.workDir}
  const worker={id:node.host,agents:[row],queueRows:new Map([[row.orcaSessionId,{live:row}]]),
    projects:[{id:'counts',workDir:node.workDir}],snapshotProjects:['counts']}
  const store=hubProjects({nativeOnly:false,dataDir,secrets:[],workers:new Map([[worker.id,worker]]),fresh:w=>w===worker,
    read:()=>state,save:f=>f(state),changed:()=>{}})
  const files=[{path:'data/id.txt',executable:false,base64:Buffer.from('project-bytes').toString('base64')}]
  const snapshot={version:1,files,id:createHash('sha256').update(JSON.stringify({version:1,files})).digest('hex')}
  await store.sync({workerId:worker.id,projectId:'counts',pageId,nodeId:node.id,orcaSessionId:row.orcaSessionId,
    snapshot,chat:{orcaSessionId:row.orcaSessionId,state:status,updatedAt:100,epoch:'fixture',snapshotId:snapshot.id,
      entries:[{kind:'message',role:'user',ordinal:1,text:marker}]}})
}

async function setup(t,mode) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'native-only-')))
  try { return await fixture(t,root,mode) }
  finally { t.after(()=>fs.rmSync(root,{recursive:true,force:true})) }
}

async function fixture(t,root,mode) {
  const dataDir=mkdir(path.join(root,'hub')),dir=path.join(root,'relay'),token=randomUUID()
  const laptop=mkdir(path.join(root,'mac')),miniHome=mkdir(path.join(root,'mini'))
  const ownerId=mode==='from-mini'?'mini':mac
  const source=path.join(ownerId===mac?laptop:miniHome,'project')
  project(source,'project-bytes')
  const archived=['archive','from-mini','offline','protected'].includes(mode)
  const node={id:nodeId,title:'fixture',agent:'codex',runtime:'orca',host:archived?ownerId:'auto',
    orcaSessionId:archived?old:'',workDir:source,workDirHost:ownerId,inputs:[],outputs:[],messageQueue:[]}
  if (archived) node.launchedHost=ownerId
  if (mode==='direct') Object.assign(node,{host:mac,runtime:'direct',model:'default'})
  const page={id:pageId,title:'fixture',workDir:source,projectId:'counts',projectHost:ownerId,nodes:[node]}
  const state={activePageId:pageId,pages:[page]}
  if (mode==='protected') {
    for (const [id,extra] of Object.entries({
      pending:{hasPendingQuestion:true,pendingQuestionKey:'fixture-question'},
      backlog:{queuePaused:true,messageQueue:[{id:'q_fixture1',text:'do-not-replay'}]}
    })) page.nodes.push({...node,...extra,id,orcaSessionId:randomUUID()})
  }
  if (archived) for (const n of page.nodes)
    await archive(dataDir,state,n,mode==='protected' && n.id===nodeId?'working':'done')
  write(dataDir,'hub-state.json',JSON.stringify(state))
  const saved=()=>JSON.parse(read(dataDir,'hub-state.json')).pages[0].nodes
  const url=await listen(t,createStandaloneHub({dataDir,authToken:token,adminToken:''}).server)
  const hub=async(op,input)=>http(url+'/api/request',token,{name:'mindflow.'+op,input})
  // Mini registers first so that first-online selection cannot pass as default.
  const mini=await startWorker(t,{workerId:'mini',home:miniHome,url,token})
  const origin=mode.endsWith('offline')?null:await startWorker(t,{workerId:mac,home:laptop,url,token})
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
    for (const value of [token,owner,visitor,root,'executionWorkerId','projectSnapshot']) assert.ok(!text.includes(value),'private data in mobile response')
    return reply
  }
  const target={pageId,nodeId,expectedSessionId:node.orcaSessionId}
  // A connected Worker can still be warming its Codex model catalog.
  async function readyCatalog() {
    return until('authorized models',async()=>{
      const r=await phone('executionCatalog',target)
      const ready=label=>r.output?.workers.some(w=>w.label===label && w.ready && w.online && w.models.length)
      return ready('Mini') && (!origin || ready('MacBook Pro')) && r.output
    })
  }
  async function card(id=target.nodeId) {
    const r=await phone('getSnapshot')
    assert.equal(r.status,200,'phone snapshot')
    return r.output.pages[0].nodes.find(n=>n.id===id)
  }
  const request=promptOverride=>({...target,promptOverride,runtime:'direct',requestId:randomUUID()})
  async function send(text,queued=false) {
    const req=request(text)
    const r=await phone('runNode',req)
    assert.equal(r.status,200,text+' HTTP '+r.status)
    assert.equal(r.output.dispatchQueued,queued)
    return req
  }
  async function complete(worker,label) {
    const event=await until(label,()=>worker.events().find(e=>e.label===label))
    assert.equal(event.project,'project-bytes')
    const n=await until('done '+label,async()=>{
      const c=await card()
      return c.liveState==='done' && !c.queueCount && c.orcaSessionId && c
    })
    target.expectedSessionId=n.orcaSessionId
    const chat=await phone('readChat',target)
    assert.equal(chat.status,200)
    const texts=chat.output.entries.map(e=>e.text)
    assert.equal(texts.filter(x=>x===event.text).length,1,'receipt in mobile history')
    return {event,texts}
  }
  return {hub,phone,readyCatalog,origin,mini,card,request,send,complete,target,saved,visitor}
}

const check=(name,fn)=>test(name,{timeout:40000},fn)
check('native only: existing empty legacy card runs on MacBook, never first-online Mini',async t=>{
  const f=await setup(t,'empty')
  const card=await f.card()
  assert.equal(card.runtime,'direct')
  assert.equal(card.agent,'codex')
  await f.send('native-first')
  await f.complete(f.origin,'native-first')
  assert.equal(f.origin.events().length,1)
  assert.equal(f.mini.events().length,0)
})

check('native only: new unpinned task defaults to MacBook and uses a native thread',async t=>{
  const f=await setup(t,'empty')
  f.target.nodeId='node_native01'
  const r=await f.hub('mutate',{pageId,op:'addNode',nodeId:f.target.nodeId,title:'new task'})
  assert.equal(r.ok,true,'create task')
  const task=f.saved().find(n=>n.id===f.target.nodeId)
  assert.equal(task.host,mac)
  assert.equal(task.runtime,'direct')
  await f.send('native-first')
  await f.complete(f.origin,'native-first')
  assert.equal(f.mini.events().length,0)
})

check('native only: 1.5.9 queues once, rejects stale binding and never reroutes',async t=>{
  const f=await setup(t,'direct')
  await f.send('native-first')
  const first=await f.complete(f.origin,'native-first')
  const wrong={...f.request('queued-once'),expectedSessionId:old}
  assert.ok([403,404].includes((await f.phone('runNode',f.request('hold-turn'),f.visitor)).status))
  await f.send('hold-turn')
  await until('busy',async()=>f.origin.events().length===2 && (await f.card()).canQueue)
  for (const bad of [wrong,{...f.request('queued-once'),runtime:'orca'},
    {...f.request('queued-once'),pageId:'other'}]) assert.ok([400,403,409].includes((await f.phone('runNode',bad)).status))
  const req=await f.send('queued-once',true)
  assert.equal((await f.phone('runNode',req)).status,409)
  assert.equal((await f.card()).queueCount,1)
  assert.equal(f.origin.events().length,2)
  write(f.origin.home,'release','')
  await f.complete(f.origin,'queued-once')
  assert.deepEqual(f.origin.events().map(e=>[e.label,e.threadId]),steps.slice(0,3).map(label=>[label,first.event.threadId]))
  assert.equal(f.mini.events().length,0)
})

for (const [mode,chooseMini] of [['archive',false],['archive',true],['from-mini',false]])
check('native only: '+mode+' to '+(chooseMini?'explicit Mini':'default MacBook'),async t=>{
  const f=await setup(t,mode)
  const catalog=await f.readyCatalog()
  const c=await f.card()
  assert.equal(c.canConfigureExecution,true)
  assert.equal(c.executionPending,true,'1.5.9 must see the default pending handoff')
  assert.equal(c.runtime,'direct')
  assert.equal(c.canQueue,false)
  assert.equal(c.workerId,catalog.workerId)
  assert.equal(catalog.workers.find(w=>w.workerId===c.workerId)?.label,'MacBook Pro')
  const history=await f.phone('readChat',f.target)
  assert.ok(history.output?.entries.some(e=>e.text===marker),'prior history missing')
  if (chooseMini) {
    const choice=catalog.workers.find(w=>w.label==='Mini' && w.ready)
    assert.ok(choice,'authorized Mini missing')
    const option=choice.models.find(m=>m.isDefault)
    const input={...f.target,workerId:choice.workerId,model:option.model,effort:option.defaultEffort,
      backgroundBrowser:false,includeChildren:false}
    for (const invalid of [{workerId:'mini'},{expectedSessionId:randomUUID()},{workDir:'/invalid'}])
      assert.ok([400,403,409].includes((await f.phone('configureExecution',{...input,...invalid})).status))
    assert.equal((await f.phone('configureExecution',input)).status,200)
    assert.equal((await f.card()).workerId,choice.workerId)
    assert.equal((await f.readyCatalog()).workerId,choice.workerId)
  } else assert.ok(!f.saved()[0].executionTarget,'preview wrote a target')
  assert.equal(f.saved()[0].orcaSessionId,old)
  assert.equal(f.origin.events().length+f.mini.events().length,0)
  const label=chooseMini?'switch-mini':'resume-archive'
  const req=await f.send(label)
  const {event,texts}=await f.complete(chooseMini?f.mini:f.origin,label)
  assert.equal(event.start,'thread/start')
  assert.equal(event.label,label)
  assert.equal(f.saved()[0].host,chooseMini?'mini':mac)
  assert.equal(f.saved()[0].executionHistory[0].orcaSessionId,old)
  assert.equal(event.context,true,'Codex did not receive historical context')
  assert.ok(texts.includes(marker),'new card dropped prior history')
  assert.notEqual(f.target.expectedSessionId,old)
  assert.ok([403,409].includes((await f.phone('runNode',req)).status))
  assert.equal(f.origin.events().length+f.mini.events().length,1)
  if (chooseMini) {
    const sid=f.target.expectedSessionId
    await f.send('native-first')
    const next=await f.complete(f.mini,'native-first')
    assert.equal(next.event.start,'thread/resume')
    assert.equal(next.event.threadId,event.threadId)
    assert.equal(f.target.expectedSessionId,sid)
    assert.ok(next.texts.includes(marker))
    assert.equal(f.origin.events().length,0)
    assert.equal(f.mini.events().length,2)
  }
})

check('native only: default offline preserves archive without fallback to Mini',async t=>{
  const f=await setup(t,'offline')
  const history=await f.phone('readChat',f.target)
  assert.ok(history.output?.entries.some(e=>e.text===marker))
  const options=await f.readyCatalog()
  assert.ok(!options.workers.some(w=>w.label==='MacBook Pro' && w.ready))
  assert.ok(!(await f.card()).executionPending)
  assert.ok([403,409].includes((await f.phone('runNode',f.request('resume-archive'))).status))
  assert.equal(f.mini.events().length,0)
  assert.equal(f.saved()[0].orcaSessionId,old)
})

check('native only: active controller, open question and paused queue cannot be taken over',async t=>{
  const f=await setup(t,'protected')
  const before=f.saved()
  assert.equal(before[1].pendingQuestionKey,'fixture-question')
  assert.equal(before[2].messageQueue[0].text,'do-not-replay')
  for (const n of before) {
    assert.ok(!(await f.card(n.id)).executionPending)
    const binding={pageId,nodeId:n.id,expectedSessionId:n.orcaSessionId}
    assert.ok([403,409].includes((await f.phone('stopNode',binding)).status))
    const req={...f.request('resume-archive'),nodeId:n.id,expectedSessionId:n.orcaSessionId}
    assert.ok([403,409].includes((await f.phone('runNode',req)).status))
    if (n.id==='pending') {
      const answer={...req,answerQuestion:true,steer:true,questionId:n.pendingQuestionKey}
      assert.ok([400,403,409].includes((await f.phone('runNode',answer)).status))
    }
  }
  const protectedState=nodes=>nodes.map(n=>[n.id,n.orcaSessionId,n.pendingQuestionKey,n.queuePaused,n.messageQueue])
  assert.deepEqual(protectedState(f.saved()),protectedState(before))
  assert.equal(f.origin.events().length+f.mini.events().length,0)
})

check('native only: empty task with MacBook offline never silently runs on Mini',async t=>{
  const f=await setup(t,'empty-offline')
  const req=f.request('native-first')
  const result=await f.phone('runNode',req)
  assert.ok(!result.ok && result.status>=400 && result.status<600)
  assert.equal(f.mini.events().length,0)
  assert.equal(f.saved()[0].orcaSessionId,'')
  assert.equal(f.saved()[0].messageQueue.length,0)
})
