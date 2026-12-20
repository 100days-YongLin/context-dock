import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {spawn,execFileSync} from 'node:child_process'
import {setTimeout as delay} from 'node:timers/promises'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {createServer} from '../mindflow-relay/server.mjs'
import {createAuth} from '../mindflow-relay/auth.mjs'

const original='export const total=(a,b)=>a-b\n'
const fixed='export const total=(a,b)=>a+b\n'
const specification=`import test from 'node:test'
import assert from 'node:assert/strict'
import {total} from './total.mjs'
test('combine both counts',()=>assert.equal(total(8,3),11))
`
const instruction='修复计数并运行项目测试'
const write=(dir,name,data)=>fs.writeFileSync(path.join(dir,name),data)
const read=(dir,name)=>fs.readFileSync(path.join(dir,name),'utf8')
function mkdir(dir) {
  fs.mkdirSync(dir,{recursive:true,mode:0o700})
  return dir
}

// Use the app-server wire protocol. Only the executable is simulated. Require
// exact fixture bytes before running the restored tests in the actual cwd.
function engine({workerId,original,fixed,specification,instruction,history,marker}) {
  const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
  if (process.argv[2]==='login' && process.argv[3]==='status') process.exit(0)
  assert.equal(process.argv[2],'app-server')
  const home=fs.realpathSync(process.env.HOME)
  const log=entry=>fs.appendFileSync(path.join(home,'events'),JSON.stringify(entry)+'\n')
  const threadId=require('node:crypto').randomUUID(),turnId='fixture-turn'
  const send=value=>console.log(JSON.stringify(value))
  const event=(method,params)=>send({method,params:{threadId,turnId,...params}})
  const model='fixture-code'
  let started=false
  require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const {id,method,params}=JSON.parse(line)
    const reply=result=>send({id,result})
    if (method==='initialize') return reply({})
    if (method==='model/list') return reply({data:[{id:model,model,isDefault:true,
      defaultReasoningEffort:'medium',supportedReasoningEfforts:[{reasoningEffort:'medium'}]}]})
    if (method==='thread/resume') { log({method});process.exit(2) }
    if (method==='thread/start') {
      assert.ok(!params.threadId)
      assert.equal(params.config.mcp_servers.context_dock.enabled,false)
      started=true
      log({method,threadId})
      return reply({thread:{id:threadId},model,reasoningEffort:'medium'})
    }
    if (method!=='turn/start') return
    assert.ok(started && params.threadId===threadId)
    const prompt=params.input.map(i=>i.text).join('\n')
    const cwd=fs.realpathSync(process.cwd())
    assert.ok(cwd.startsWith(home+path.sep))

    for (const [name,expected] of [['total.mjs',original],['total.test.mjs',specification],['data/id.txt',marker]]) {
      assert.equal(fs.realpathSync(name),path.join(cwd,name))
      assert.equal(fs.readFileSync(name,'utf8'),expected)
    }
    if (workerId==='laptop') {
      assert.ok(prompt.includes('核对计数'))
      log({method,threadId})
      reply({turn:{id:turnId,status:'inProgress'}})
      // Release each transition only after the preceding upload was accepted.
      let sent=false
      const timer=setInterval(()=>{
        if (!sent && fs.existsSync(path.join(home,'reply'))) {
          sent=true
          event('item/completed',{item:{id:'source',type:'agentMessage',text:history}})
        } else if (sent && fs.existsSync(path.join(home,'finish'))) {
          clearInterval(timer)
          event('turn/completed',{turn:{id:turnId,status:'completed'}})
        }
      },30)
      timer.unref()
      return
    }
    assert.equal(params.model,model)
    assert.equal(params.effort,'medium')
    assert.ok(!fs.existsSync('untracked.txt'))
    assert.ok(prompt.includes(history) && prompt.includes(instruction))
    const turn={id:turnId,status:'inProgress'}
    reply({turn})
    const run=()=>require('node:child_process').spawnSync(process.execPath,['--test','total.test.mjs'],
      {env:{HOME:home,PATH:'',TMPDIR:process.env.TMPDIR},timeout:5000,encoding:'utf8'})
    const before=run()
    assert.equal(before.status,1)
    assert.match(before.stdout,/combine both counts/)
    fs.writeFileSync('total.mjs',fixed)
    const after=run()
    assert.equal(after.status,0)
    assert.match(after.stdout,/combine both counts/)
    const text='测试通过 '+fs.readFileSync('data/id.txt','utf8')+' '+require('node:crypto').randomUUID().slice(0,12)
    log({method,cwd,text,threadId,before:before.status,after:after.status})
    event('item/completed',{item:{id:'report',type:'agentMessage',text}})
    event('turn/completed',{turn:{...turn,status:'completed'}})
  })
}

// Observe real loopback responses inside each isolated connector. Never
// forward request headers, credentials or the full heartbeat to the parent.
function observeWorker(config) {
  const request=globalThis.fetch
  globalThis.fetch=async(url,options)=>{
    const response=await request(url,options)
    const route=new URL(url).pathname.split('/').at(-1)
    if (!['heartbeat','poll','projectSync','result'].includes(route)) return response
    const body=options?.body?JSON.parse(options.body):{}
    const data=await response.clone().json()
    const authenticated=new Headers(options?.headers).get('authorization')==='Bearer '+config.token
    if (route==='heartbeat') {
      const {snapshotProjects,backgroundBrowser}=body.capabilities
      process.send({route,snapshotProjects,backgroundBrowser,targets:data.projectSync})
    }
    if (route==='projectSync') process.send({route,authenticated,method:options.method,body,
      ok:data.ok,snapshotReady:data.snapshotReady})
    if (route==='result' && body.result?.execWorkDir)
      process.send({route,jobId:body.jobId,workDir:body.result.execWorkDir,matched:data.matched})
    for (const job of data.jobs || []) if (job.type==='direct:snapshot') {
      const {node,projectSnapshot,backgroundBrowser,orcaSessionId}=job.payload
      process.send({route:'snapshot',jobId:job.jobId,backgroundBrowser,agent:node.agent,runtime:node.runtime,
        bound:!!(node.orcaSessionId || orcaSessionId),projectId:projectSnapshot.projectId,
        snapshot:projectSnapshot.snapshot.id,context:projectSnapshot.context})
    }
    return response
  }
}

async function startWorker(t,{workerId,home,url,token,history,marker}) {
  const vaultDir=mkdir(path.join(home,'vault'))
  const bin=mkdir(path.join(home,'bin'))
  const options=JSON.stringify({workerId,original,fixed,specification,instruction,history,marker})
  const exe=path.join(bin,'codex')
  fs.writeFileSync(exe,'#!'+process.execPath+'\n('+engine.toString()+')('+options+')\n',{mode:0o700})
  write(home,'events','')
  const worker=new URL('../mindflow-hub/worker-agent.mjs',import.meta.url)
  const script=`
    import {startMindflowWorkerConnector} from ${JSON.stringify(worker.href)}
    process.once('message',config=>{
      (${observeWorker.toString()})(config)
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
  const wire=[]
  let ready=false
  child.on('message',event=>{
    if (event==='ready') ready=true
    else wire.push(event)
  })
  const projectDirs={counts:mkdir(path.join(home,'project'))}
  child.send({hubUrl:url,token,nativeCodex:true,projectDirs,workerId,workerName:workerId==='mini'?'Mini':'Laptop',vaultDir})
  await until(workerId+' heartbeat',()=>ready)
  const events=()=>read(home,'events').trim().split('\n').filter(Boolean).map(s=>JSON.parse(s))
  return {events,stop,wire}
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
  write(dir,'total.mjs',original)
  write(dir,'total.test.mjs',specification)
  write(dir,'data/id.txt',marker)
  const git=(...args)=>execFileSync('/usr/bin/git',args,{cwd:dir,env:{HOME:dir,PATH:'/usr/bin:/bin',
    GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}})
  git('init','-q','--template=')
  git('add','.')
  write(dir,'untracked.txt','private-board')
}

async function setup(t) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mobile-handoff-')))
  try {
    return await fixture(t,root)
  } finally {
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  }
}

async function fixture(t,root) {
  const home=mkdir(path.join(root,'mini')),laptop=mkdir(path.join(root,'laptop')),source=path.join(laptop,'project')
  const marker=randomUUID().slice(0,12),history='已检查计数 '+randomUUID().slice(0,8)
  project(source,marker)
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
  const origin=await startWorker(t,{workerId:'laptop',home:laptop,url,token,history,marker})
  const {events,wire}=await startWorker(t,{workerId:'mini',home,url,token,history,marker})
  const launch=await hub('runNode',{...target,promptOverride:'核对计数',requestId:randomUUID(),runtime:'direct'})
  target.expectedSessionId=launch.pages.find(p=>p.id===page.id).nodes[0].orcaSessionId
  assert.ok(target.expectedSessionId)
  const uploads=()=>origin.wire.filter(e=>e.route==='projectSync')
  const initial=await until('initial active history and project snapshot',()=>
    uploads().some(e=>e.ok && e.body.chat?.state==='working') &&
    uploads().find(e=>e.ok && e.body.snapshot))
  const synced=initial.body.snapshot.id
  write(laptop,'reply','')
  await until('changed history during same turn',()=>uploads().some(e=>e.body.chat?.state==='working' &&
    e.body.chat.entries.some(entry=>entry.text===history)))
  write(laptop,'finish','')
  // The fixture leaves source files unchanged. Count subsequent uploads only
  // after the Hub has confirmed those exact bytes for the completed turn.
  const final=await until('final history and confirmed checkout',()=>uploads().find(e=>
    e.ok && e.snapshotReady===true && e.body.chat?.state==='done' &&
    e.body.orcaSessionId===target.expectedSessionId && e.body.chat.entries.some(entry=>entry.text===history)))
  assert.equal(final.body.chat.snapshotId,synced)
  await until('original conversation',async()=>{
    const snap=await hub('getSnapshot')
    return snap.pages.find(p=>p.id===page.id).nodes[0].liveState==='done'
  })
  assert.deepEqual(origin.events().map(e=>e.method),['thread/start','turn/start'])
  const beats=()=>origin.wire.filter(e=>e.route==='heartbeat')
  const before=beats().length,count=uploads().length
  await until('unchanged heartbeats',()=>beats().length>=before+3)
  assert.equal(uploads().length,count,'unchanged history and snapshot must not be uploaded again')
  const beat=beats().at(-1)
  assert.deepEqual(beat.snapshotProjects,['counts'])
  assert.equal(typeof beat.backgroundBrowser,'boolean')
  assert.equal(beat.targets.length,1)
  const binding={nodeId:target.nodeId,pageId:target.pageId,orcaSessionId:target.expectedSessionId,projectId:'counts'}
  assert.deepEqual(beat.targets[0],{...binding,workDir:source})
  for (const item of uploads()) {
    assert.ok(item.authenticated && item.method==='POST' && item.ok===true)
    const {chat,snapshot,...keys}=item.body
    assert.ok(chat || snapshot)
    assert.deepEqual(keys,{workerId:'laptop',...binding})
  }
  const snapshots=uploads().filter(e=>e.body.snapshot)
  assert.equal(snapshots.length,1)
  const post=patch=>http(url+'/api/worker/projectSync',token,{...snapshots[0].body,...patch})
  for (const patch of [{pageId:'hidden'},{workerId:'mini'},{projectId:'other'},{orcaSessionId:randomUUID()}])
    assert.equal((await post(patch)).ok,false,'reject mismatched upload binding')
  const unauthenticated=await fetch(url+'/api/worker/projectSync',{method:'POST',redirect:'error',
    headers:{'Content-Type':'application/json'},body:JSON.stringify(snapshots[0].body),signal:AbortSignal.timeout(5000)})
  await unauthenticated.body?.cancel()
  assert.ok([400,401,403].includes(unauthenticated.status))
  const legacy=await api('worker/heartbeat',{workerId:'legacy',agents:[],capabilities:{}})
  assert.equal(legacy.projectSync,undefined)
  // A third device advertises the same engine but only a different project.
  await api('worker/heartbeat',{workerId:'outside',label:'Outside',agents:[],capabilities:{
    directEngines:{codex:true},directStatus:{codex:'ready'},snapshotProjects:['unrelated'],
    directModels:{codex:[{id:'fixture-code',efforts:['medium']}]}}})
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
    for (const value of [token,owner,visitor,root,'private-board']) assert.ok(!text.includes(value),'private data in mobile response')
    return reply
  }
  const snapshot=async()=>{
    const reply=await phone('getSnapshot')
    assert.equal(reply.status,200)
    assert.deepEqual(reply.output.pages.map(p=>p.id),[page.id])
    return reply.output.pages[0].nodes.find(n=>n.id===node.id)
  }
  const onlineRead=async()=>{
    const reply=await phone('readChat',target)
    assert.equal(reply.status,200)
    assert.equal(reply.output.entries.at(-1).text,history)
  }
  return {post,wire,synced,origin,source,home,marker,history,phone,target,visitor,snapshot,onlineRead,events,hub}
}

test('phone moves one authorized Hub card to a fresh Mini Codex thread after the source goes offline',{timeout:45000},async t=>{
  const {post,wire,synced,phone,target,snapshot,onlineRead,visitor,events,origin,source,home,hub,history,marker}=await setup(t)
  assert.equal((await snapshot()).orcaSessionId,target.expectedSessionId)
  for (const [input,account,status] of [
    [target,visitor,404],[{...target,pageId:'hidden'},undefined,403],
    [{...target,expectedSessionId:randomUUID()},undefined,403]
  ]) {
    assert.equal((await phone('readChat',input,account)).status,status)
  }
  await onlineRead()
  // Snapshot upload, the model probe and the first direct turn race. Wait
  // for the actual server-side grant before inspecting the phone projection.
  await until('authorized snapshot and Mini model',async()=>{
    const {workers}=await hub('executionCatalog',target)
    return workers.some(w=>w.workerId==='mini' && w.ready)
  })
  const catalog=await phone('executionCatalog',target)
  assert.equal(catalog.status,200,'phone catalog')
  assert.ok(!catalog.output.workers.some(w=>w.label==='Outside'))
  const worker=catalog.output.workers.find(w=>w.label==='Mini')
  assert.ok(worker?.ready && worker.online,'authorized Mini ready')
  assert.equal(worker.reason,'')
  assert.notEqual(worker.workerId,'mini')
  const model=worker.models.find(m=>m.model==='fixture-code')
  assert.ok(model?.efforts.includes('medium'))
  const choice={...target,workerId:worker.workerId,model:model.model,effort:'medium',
    backgroundBrowser:false,includeChildren:false}
  for (const patch of [{pageId:'hidden'},{workDir:source},{workerId:'f'.repeat(64)},{model:'not-listed'}]) {
    const reply=await phone('configureExecution',{...choice,...patch})
    assert.equal(reply.status,403,'rejected untrusted selection')
  }
  assert.equal((await phone('executionCatalog',{...target,pageId:'hidden'})).status,403)
  assert.ok([403,404].includes((await phone('configureExecution',choice,visitor)).status))
  assert.equal((await hub('executionCatalog',target)).effective.workerId,'laptop')
  const selected=await phone('configureExecution',choice)
  assert.equal(selected.status,200,'authorized selection')
  assert.equal(selected.output.pages[0].nodes.find(n=>n.id===target.nodeId).workerId,worker.workerId)
  assert.equal(selected.output.affectedCount,1)
  assert.equal((await snapshot()).orcaSessionId,target.expectedSessionId)
  assert.deepEqual(events(),[])
  await origin.stop()
  fs.renameSync(source,source+'-unmounted')
  // Advance only the test process clock beyond Hub's Worker TTL. No new
  // heartbeat or poll can arrive from the terminated source process.
  const now=Date.now
  t.mock.method(Date,'now',()=>now()+40000)
  await until('source offline',async()=>{
    const {hosts}=(await hub('getSnapshot')).catalog
    return hosts.some(w=>w.id==='laptop' && !w.online) && hosts.some(w=>w.id==='mini' && w.online)
  })
  await until('fresh target heartbeat',async()=>{
    const {workers}=await hub('executionCatalog',target)
    return workers.some(w=>w.workerId==='mini' && w.ready)
  })
  assert.ok(!fs.existsSync(source))
  const archived=await phone('readChat',target)
  assert.equal(archived.status,200,'offline history')
  assert.ok(archived.output.entries.some(e=>e.role==='assistant' && e.text===history))
  const offlineCatalog=await phone('executionCatalog',target)
  assert.equal(offlineCatalog.status,200)
  const offline=offlineCatalog.output.workers.find(w=>w.label==='Laptop')
  assert.ok(offline && !offline.ready && !offline.online && offline.reason)
  const run={...target,promptOverride:instruction,runtime:'direct',requestId:randomUUID()}
  assert.equal((await phone('runNode',{...run,pageId:'hidden',requestId:randomUUID()})).status,403)
  assert.deepEqual(events(),[])
  const receipt=await phone('runNode',run)
  assert.equal(receipt.status,200,'explicit handoff')
  const task=await until('new session on original card',async()=>{
    const current=await snapshot()
    if (current.orcaSessionId && current.orcaSessionId!==target.expectedSessionId && current.liveState==='done') return current
  })
  assert.equal(task.host,'Mini')
  const trace=events()
  assert.deepEqual(trace.map(e=>e.method),['thread/start','turn/start'])
  const [thread,turn]=trace
  const jobs=wire.filter(e=>e.route==='snapshot')
  assert.equal(jobs.length,1)
  const [job]=jobs
  assert.deepEqual([job.projectId,job.snapshot,job.runtime,job.agent,job.bound,job.backgroundBrowser],
    ['counts',synced,'direct','codex',false,false])
  assert.ok(job.context.includes(history) && !job.context.includes(target.expectedSessionId))
  const receiptRow=await until('matched checkout receipt',()=>wire.find(e=>e.route==='result' && e.jobId===job.jobId))
  assert.ok(receiptRow.matched && receiptRow.workDir===turn.cwd)
  assert.equal(turn.threadId,thread.threadId)
  assert.notEqual(thread.threadId,origin.events()[0].threadId)
  assert.deepEqual([turn.before,turn.after],[1,0])
  assert.ok(turn.cwd.startsWith(path.join(home,'project')+path.sep))
  assert.equal(read(turn.cwd,'total.mjs'),fixed)
  assert.equal(read(turn.cwd,'total.test.mjs'),specification)
  assert.equal(read(turn.cwd,'data/id.txt'),marker)
  assert.equal(read(source+'-unmounted','total.mjs'),original)
  assert.ok(!fs.existsSync(source))
  const current={...target,expectedSessionId:task.orcaSessionId}
  assert.equal((await post({})).ok,false,'late source snapshot after rebinding')
  const restored=await until('target uploads edited checkout under the same grant',()=>wire.find(e=>
    e.route==='projectSync' && e.ok && e.body.snapshot && e.body.orcaSessionId===current.expectedSessionId && e.body.snapshot.id!==synced))
  assert.equal(restored.body.projectId,'counts')
  assert.equal(restored.body.workerId,'mini')
  assert.equal(restored.body.pageId,current.pageId)
  assert.equal(restored.body.nodeId,current.nodeId)
  const updated=restored.body.snapshot.files.find(f=>f.path==='total.mjs')
  assert.equal(Buffer.from(updated.base64,'base64').toString(),fixed)
  const chat=await phone('readChat',current)
  assert.equal(chat.status,200)
  const messages=chat.output.entries.filter(e=>e.role==='assistant').map(e=>e.text)
  const previous=await hub('readChat',{...current,cursor:{previous:0}})
  assert.ok(previous.entries.some(e=>e.role==='assistant' && e.text===history))
  assert.equal(messages.filter(text=>text===turn.text).length,1,'phone sees the unique test run')
  for (const [name,input] of [['readChat',target],['configureExecution',choice],
    ['runNode',{...run,requestId:randomUUID()}],['readChat',{...current,pageId:'hidden'}]]) {
    assert.equal((await phone(name,input)).status,403,'stale or unauthorized binding')
  }
  assert.deepEqual(events().map(e=>e.method),['thread/start','turn/start'])
  assert.equal((await phone('readChat',{...current,cursor:{previous:0}})).status,403)
  assert.deepEqual(messages,[history,turn.text],'old reply followed by exactly one new result')
})
