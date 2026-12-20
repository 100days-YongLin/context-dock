import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {spawn} from 'node:child_process'
import {setTimeout as wait} from 'node:timers/promises'
import {once} from 'node:events'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {hubDevices} from '../mindflow-relay/hub-device.mjs'
import {mobileAction} from '../context-dock-plugin/src/mobile-actions.mjs'

const sid='12121212-1111-8111-8111-111111111111'
const workDir='/fixture/private-project'
const name='mindflow.manageTask'
const input={pageId:'board',nodeId:'source',expectedSessionId:sid,op:'child',requestId:'first',title:'子任务'}
const card=(snap,id='source')=>snap.pages[0].nodes.find(n=>n.id===id)

async function fixture(t,adjust=()=>{},live=false) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'manage-task-'))
  const project=live?path.join(fs.realpathSync(dataDir),'project'):workDir
  if (live) fs.mkdirSync(project)
  const file=path.join(dataDir,'hub-state.json')
  const base={host:'book',workDir:project,workDirHost:'book',agent:'codex',model:'default',runtime:'direct',
    inputs:[],outputs:[],orcaSessionId:''}
  const source={...base,id:'source',parentId:'ancestor',orcaSessionId:sid,title:'Original',
    prompt:'fixture-private',outputs:[{title:'private',filePath:'/fixture/private-file'}]}
  const state={activePageId:'board',selectedNodeId:'source',pages:[
    {id:'board',projectHost:'book',workDir:project,selectedNodeId:'source',nodes:[
      {...base,id:'ancestor',accessLimit:'default'},source,{...base,id:'locked',readOnly:true}]},
    {id:'other',title:'unshared-fixture',nodes:[]}]}
  adjust(state.pages[0].nodes)
  fs.writeFileSync(file,JSON.stringify(state))
  let server,url,phone,stop
  async function close() {
    if (!server) return
    server.closeAllConnections()
    await new Promise(resolve=>server.close(resolve))
  }
  t.after(async()=>{await stop?.();await close();fs.rmSync(dataDir,{recursive:true,force:true})})
  async function start() {
    await close()
    server=createStandaloneHub({dataDir,authToken:'fixture-auth',nativeOnly:true,requireNativeWorker:live,defaultWorker:'book'}).server
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    url='http://127.0.0.1:'+server.address().port
    const config=path.join(dataDir,'map.json')
    fs.writeFileSync(config,JSON.stringify({url,token:'fixture-auth',accounts:[{username:'one',pageId:'board'}]}),{mode:0o600})
    phone=hubDevices(config,{hasAccount:()=>true,verify:username=>({username})}).get('one')
  }
  const api=async(route,body,auth='fixture-auth')=>{
    const res=await fetch(url+'/api/'+route,{method:body?'POST':'GET',headers:{authorization:'Bearer '+auth},
      body:JSON.stringify(body),signal:AbortSignal.timeout(5000)})
    return res.json()
  }
  const beat=async(agy=false,grant=true)=>{
    const result=await api('worker/heartbeat',{workerId:'book',projects:[{id:'demo',workDir}],
      agents:[{orcaSessionId:sid,agent:'codex',runtime:'direct',folderPath:workDir,state:'working',updatedAt:Date.now()}],
      capabilities:{orcaAvailable:false,accessMode:'full',accessLimit:true,projectSync:true,snapshotProjects:grant?['demo']:[],
        directEngines:{codex:true,antigravity:agy},directStatus:{codex:'ready',antigravity:agy?'ready':'missing'}}})
    assert.ok(result.ok,result.error)
    assert.deepEqual(result.jobs,[])
  }
  const request=async(data,user='one',action=name)=>{
    const result=await phone.request(data?{name:action,input:data}:{name:'mindflow.getSnapshot',input:{}},user,AbortSignal.timeout(5000))
    assert.doesNotMatch(JSON.stringify(result),/fixture-private|private-project|private-file|unshared-fixture|workDir|fixture-auth|taskManagementReceipts/)
    return result.output
  }
  await start()
  if (live) stop=startWorker(fs.realpathSync(dataDir),url,project)
  else await beat()
  return {project,start,api,beat,request,read:()=>JSON.parse(fs.readFileSync(file))}
}

test('execution share creates a blank child, inherits ancestor limit, keeps selection and deduplicates across restart',async t=>{
  const {start,beat,request,read,api}=await fixture(t)
  const before=card(await request())
  assert.deepEqual(before.taskAgents,['codex'])
  assert.ok(before.canCreateChild && before.canCreateSibling && before.canRenameTask)
  const {snapshot,taskId}=await request(input)
  assert.deepEqual(Object.keys(await request(input)).sort(),['snapshot','taskId'])
  const node=card(snapshot,taskId)
  assert.equal(node.parentId,'source')
  assert.equal(node.orcaSessionId,'')
  assert.equal(node.title,input.title)
  const saved=card(read(),taskId)
  assert.equal(saved.accessLimit,'default')
  assert.equal(saved.workDir,workDir)
  assert.equal(saved.host,'book')
  assert.equal(saved.runtime,'direct')
  assert.equal(saved.prompt,'')
  assert.deepEqual(saved.inputs,[])
  assert.equal(read().pages[0].selectedNodeId,'source')
  assert.equal(read().pages[0].nodes.length,4)
  await start()
  await beat()
  assert.equal((await request(input)).taskId,taskId)
  assert.equal(read().pages[0].nodes.length,4)
  await assert.rejects(request({...input,title:'conflict'}))
  assert.equal((await api('worker/activity?workerId=book')).pendingMutations,0)
})

test('sibling keeps its parent, supports only ready engines and rename never reverts a later title',async t=>{
  const {beat,request,read}=await fixture(t)
  const create={...input,op:'sibling',agent:'antigravity'}
  await assert.rejects(request(create),/仅支持 Codex/)
  await beat(true)
  assert.deepEqual(card(await request()).taskAgents,['codex','antigravity'])
  const {taskId}=await request(create)
  const n=card(read(),taskId)
  assert.equal(n.parentId,'ancestor')
  assert.equal(n.accessLimit,'default')
  assert.equal(n.agent,'antigravity')
  const change={...input,op:'rename',title:'新标题',requestId:'rename'}
  const result=await request(change)
  assert.equal(result.taskId,'source')
  assert.equal(card(result.snapshot).title,change.title)
  await request({...change,title:'最近标题',requestId:'later'})
  await request(change)
  assert.equal(card(read()).title,'最近标题')
  assert.equal(card(read()).orcaSessionId,sid)
})

test('relay and Hub reject path, permission, scope, stale session and ungranted project independently',async t=>{
  const {request,api,beat,read}=await fixture(t)
  for (const patch of [{workDir:'/untrusted'},{targetWorkDir:'/untrusted'},{host:'mini'},{accessLimit:'inherit'},
    {runtime:'orca'},{parentId:'other'},{prompt:'unexpected'},{expectedSessionId:'stale'},{title:'bad\ntext'},
    {title:' '},{requestId:''},{agent:'other'},{op:'rename',agent:'codex'},{nodeId:'locked',expectedSessionId:''}]) {
    const body={...input,...patch}
    await assert.rejects(request(body))
    assert.equal((await api('request',{name,input:body})).ok,false)
  }
  await assert.rejects(request({...input,pageId:'other'}))
  await assert.rejects(request(input,'other'))
  assert.notEqual((await api('request',{name,input},'invalid')).ok,true)
  await beat(false,false)
  assert.equal(card(await request()).canCreateChild,false)
  await assert.rejects(request(input))
  assert.equal((await api('request',{name,input})).ok,false)
  assert.equal(read().pages[0].nodes.length,3)
  assert.equal(read().taskManagementReceipts,undefined)
})

test('ordinary mobile shares cannot manage tasks even when a caller supplies Hub capability flags',async()=>{
  await assert.rejects(mobileAction({name,input},'board',()=>assert.fail('unexpected RPC'),{id:'test'},{}))
})

test('explicit first send uses original directory and the inherited limit on a full Worker',async t=>{
  const {request,api}=await fixture(t)
  const {taskId}=await request(input)
  const pending=request({pageId:'board',nodeId:taskId,
    expectedSessionId:'',runtime:'direct',requestId:'first-send',promptOverride:'fixture'},'one','mindflow.runNode')
  const result=await Promise.race([api('worker/poll?workerId=book'),pending])
  assert.equal(result.jobs?.length,1,result.error)
  const [job]=result.jobs
  assert.equal(job.type,'direct:restricted')
  assert.equal(job.payload.accessLimit,'default')
  assert.equal(job.payload.workDir,workDir)
  assert.equal(job.payload.node.id,taskId)
  assert.ok((await api('worker/result',{workerId:'book',jobId:job.jobId,ok:true,result:{workerId:'book',
    delivery:'confirmed',orcaSessionId:'22222222-2222-8222-8222-222222222222',execWorkDir:workDir}})).ok)
  assert.equal(card(await pending,taskId).orcaSessionId,'22222222-2222-8222-8222-222222222222')
})

test('concurrent Hub retries create one node and a different payload never reuses the receipt',async t=>{
  const {api,read}=await fixture(t)
  const results=await Promise.all(Array.from({length:6},()=>api('request',{name,input})))
  assert.ok(results.every(r=>r.ok && r.output.taskId===results[0].output.taskId))
  assert.equal(read().pages[0].nodes.length,4)
  assert.equal((await api('request',{name,input:{...input,op:'sibling'}})).ok,false)
})

test('a root creates an independent root in the original project',async t=>{
  const {request,read}=await fixture(t)
  const {snapshot,taskId}=await request({...input,nodeId:'ancestor',expectedSessionId:'',op:'sibling'})
  assert.equal(card(snapshot,taskId).parentId,null)
  assert.equal(card(read(),taskId).parentId,null)
  assert.equal(card(read(),taskId).workDir,workDir)
  assert.equal(card(read(),taskId).accessLimit,'default')
})

for (const [reason,adjust] of Object.entries({
  multiple:([,n])=>{n.extraParentIds=['locked']},
  missing:([,n])=>{n.parentId='absent'},
  self:([,n])=>{n.parentId=n.id},
  cycle:([p,n])=>{p.parentId=n.id},
  duplicate:rows=>rows.push({...rows[0]}),
  readOnly:([p])=>{p.readOnly=true},
  resource:([p])=>{p.kind='resource'},
  extraOnly:([,n])=>{n.parentId=null;n.extraParentIds=['ancestor']}
})) test('invalid parent disables sibling at projection and mutation — '+reason,async t=>{
  const {request,api,read}=await fixture(t,adjust)
  const body={...input,op:'sibling'}
  assert.equal(card(await request()).canCreateSibling,false)
  await assert.rejects(request(body))
  assert.equal((await api('request',{name,input:body})).ok,false)
  assert.equal(read().taskManagementReceipts,undefined)
})

async function fakeCodex() {
  const fs=require('node:fs')
  if (process.argv[2]==='login') return
  const log=require('node:path').join(process.env.HOME,'calls')
  const send=data=>console.log(JSON.stringify({jsonrpc:'2.0',...data}))
  for await (const line of require('node:readline').createInterface({input:process.stdin})) {
    const {id,method,params}=JSON.parse(line)
    if (id==null) continue
    if (process.env.MINDFLOW_TOKEN || process.env.MINDFLOW_MCP_SOCKET) process.exit(1)
    if (method==='initialize') send({id,result:{}})
    if (method==='model/list') send({id,result:{data:[{id:'fixture',isDefault:true,supportedReasoningEfforts:[{reasoningEffort:'high'}]}]}})
    if (method.startsWith('thread/')) send({id,result:{thread:{id:'local-thread'},model:params.model,reasoningEffort:params.config.model_reasoning_effort}})
    if (method==='turn/start') {
      if (!params.input.some(item=>item.type==='text' && item.text.includes('fixture message'))) process.exit(1)
      fs.appendFileSync(log,process.cwd()+'\n')
      send({method:'item/completed',params:{threadId:'local-thread',turnId:'turn',
        item:{type:'agentMessage',id:'msg',text:'fixture response'}}})
      send({id,result:{turn:{id:'turn',status:'completed'}}})
    }
  }
}

function startWorker(home,hubUrl,project) {
  const exe=path.join(home,'codex')
  fs.writeFileSync(exe,'#!'+process.execPath+'\n('+fakeCodex.toString()+')()',{mode:0o700})
  const module=new URL('../mindflow-hub/worker-agent.mjs',import.meta.url)
  const script=`
    import {startMindflowWorkerConnector} from ${JSON.stringify(module.href)}
    process.once('message',config=>{
      const worker=startMindflowWorkerConnector({...config,heartbeatIntervalMs:300})
      process.once('disconnect',()=>{worker.stop();process.exit(0)})
    })`
  const child=spawn(process.execPath,['--input-type=module','-e',script],{
    cwd:home,stdio:['ignore','ignore','ignore','ipc'],env:{
      HOME:home,PATH:home,TMPDIR:os.tmpdir(),CODEX_BIN:exe,MINDFLOW_NATIVE_ONLY:'1',
      NODE_TEST_CONTEXT:'child-v8',MINDFLOW_TEST_CODEX:'1',MINDFLOW_TEST_DIRECT_CATALOG:'1'
    }})
  const closed=once(child,'exit')
  child.send({hubUrl,token:'fixture-auth',workerId:'book',workerName:'Book',nativeCodex:true,projectDirs:{demo:project}})
  return async()=>{
    if (child.connected) child.disconnect()
    const timer=setTimeout(()=>child.kill(),1500)
    try {await closed} finally {clearTimeout(timer)}
  }
}

test('native Worker heartbeat enables mobile creation and a mobile first turn in the granted directory',async t=>{
  const {request,project,read}=await fixture(t,()=>{},true)
  const calls=path.join(project,'..','calls')
  let node
  for (let i=0;i<80;i++) {
    node=card(await request(),'ancestor')
    if (node.canCreateChild) break
    await wait(100)
  }
  assert.deepEqual(node.taskAgents,['codex'])
  assert.ok(node.canCreateChild && node.canCreateSibling)
  const child=await request({...input,nodeId:'ancestor',expectedSessionId:''})
  const {taskId,snapshot}=await request({...input,nodeId:child.taskId,expectedSessionId:'',op:'sibling',requestId:'peer'})
  assert.equal(card(snapshot,taskId).parentId,'ancestor')
  assert.equal(fs.existsSync(calls),false)
  const sent=await request({pageId:'board',nodeId:taskId,expectedSessionId:'',requestId:'first-turn',
    promptOverride:'fixture message'},'one','mindflow.runNode')
  const session=card(sent,taskId).orcaSessionId
  assert.ok(session)
  assert.equal(card(read(),taskId).orcaSessionId,session)
  const target={pageId:'board',nodeId:taskId,expectedSessionId:session}
  let reply=false
  for (let i=0;i<40;i++) {
    const chat=await request(target,'one','mindflow.readChat')
    reply=chat.entries.some(e=>e.role==='assistant' && e.text==='fixture response')
    if (reply) break
    await wait(100)
  }
  assert.ok(reply)
  assert.deepEqual(card(await request(),taskId).taskAgents,['codex'])
  assert.equal(fs.readFileSync(calls,'utf8'),project+'\n')
})
