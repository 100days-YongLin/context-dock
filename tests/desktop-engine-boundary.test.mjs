import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import vm from 'node:vm'
import {once} from 'node:events'
import {setTimeout as wait} from 'node:timers/promises'
import {settleWorkerResult} from '../mindflow-hub/hub-worker-routing.mjs'
import {createProjectHistory} from '../mindflow-hub/project-history.mjs'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'

// Local stdio fixtures only. Refuse any attempt to resume an existing thread.
const peer=String.raw`
const codex=process.argv[2]==='app-server'
const reply=x=>console.log(JSON.stringify(x))
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params}=JSON.parse(line)
 if(id==null)return
 if(method==='initialize')return reply({id,result:{agentCapabilities:{loadSession:true}}})
 if(method==='thread/start'||method==='session/new')
   return reply({id,result:codex?{thread:{id:'fresh'}}:{sessionId:'fresh'}})
 if(method==='turn/start'||method==='session/prompt'){
   require('node:fs').writeFileSync('received',JSON.stringify({codex,params,cwd:process.cwd()}))
   if(!codex)return reply({id,result:{stopReason:'end_turn'}})
   reply({id,result:{turn:{id:'turn',status:'inProgress'}}})
   return reply({method:'turn/completed',params:{threadId:'fresh',turn:{id:'turn',status:'completed'}}})
 }
 reply({id,error:{code:-32601,message:'unsupported'}})
})
`
const sid='11111111-1111-8111-8111-111111111111'
const workerId='fixture',target={pageId:'p',nodeId:'n',expectedSessionId:sid}
const caps={accessLimit:true,accessMode:'default',directEngines:{codex:true,antigravity:true},
 directStatus:{codex:'ready',antigravity:'ready'},directModels:{codex:[{id:'c',isDefault:true}],antigravity:[{id:'a',isDefault:true}]}}
for(const [agent,refused] of [['antigravity',false],['codex',false],['codex',true]])test((refused?'After location refusal: ':'')+'Dashboard → Hub → local Worker starts '+agent+' on first ordinary send',async t=>{
 const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'engine-boundary-')))
 const vaultDir=path.join(home,'vault'),cwd=path.join(home,'project'),previous={...process.env}
 for(const dir of [vaultDir,cwd])fs.mkdirSync(dir)
 for(const k of Object.keys(process.env))if(!['TMPDIR','TEMP','TMP','NODE_TEST_CONTEXT'].includes(k))delete process.env[k]
 Object.assign(process.env,{HOME:home,PATH:home,MINDFLOW_TEST_CODEX:'1',MINDFLOW_NATIVE_ONLY:'1',
   CONTEXT_DOCK_DISABLE_ORCA_DB:'1',CONTEXT_DOCK_VAULT:vaultDir})
 for(const bin of ['agy','codex'])fs.writeFileSync(path.join(home,bin),'#!'+process.execPath+'\n'+peer,{mode:0o700})
 t.after(()=>{
  for(const k of Object.keys(process.env))delete process.env[k]
  Object.assign(process.env,previous)
  fs.rmSync(home,{recursive:true,force:true})
 })
 const source=agent==='codex'?'antigravity':'codex'
 const node={id:'n',title:'node',host:workerId,workDir:cwd,workDirHost:workerId,agent:source,launchedAgent:source,
   runtime:'direct',model:'default',orcaSessionId:sid,inputs:[],outputs:[]}
 const state=path.join(home,'hub-state.json')
 fs.writeFileSync(state,JSON.stringify({pages:[{id:'p',nodes:[node],workDir:cwd,projectHost:workerId}]}))
 const read=()=>JSON.parse(fs.readFileSync(state)).pages[0].nodes[0]
 const history=createProjectHistory({dataDir:home})
 const ref={pageId:'p',nodeId:'n',host:workerId,orcaSessionId:sid}
 history.record(ref,{orcaSessionId:sid,state:'done',epoch:'one',updatedAt:100,entries:[
  {kind:'message',role:'user',ordinal:1,text:'fixture prior context'}]})
 const {server,buildSnapshot}=createStandaloneHub({dataDir:home,authToken:'fixture-secret',nativeOnly:true,defaultWorker:workerId})
 server.listen(0,'127.0.0.1')
 await once(server,'listening')
 t.after(async()=>{server.closeAllConnections();await new Promise(done=>server.close(done))})
 const hubUrl='http://127.0.0.1:'+server.address().port
 fs.writeFileSync(path.join(vaultDir,'remote-hub.json'),JSON.stringify({enabled:true,workerId,hubUrl,token:'fixture-secret'}))
 const {dispatchHubAction}=await import('../context-dock-plugin/src/action-router.mjs')
 const call=(action,input)=>dispatchHubAction('mindflow.'+action,input,{localDashboard:true})
 const api=async(route,body)=>(await fetch(hubUrl+'/api/'+route,{method:body?'POST':'GET',
   headers:{authorization:'Bearer fixture-secret'},body:JSON.stringify(body),signal:AbortSignal.timeout(5000)})).json()
 const failure=refused?{state:'failed',lastError:'地区不支持',lastErrorCode:'DIRECT_LOCATION_UNSUPPORTED',failureKey:'one:3'}:{}
 const beat=await api('worker/heartbeat',{workerId,capabilities:caps,agents:[
   {orcaSessionId:sid,agent:source,runtime:'direct',cwd,folderPath:cwd,state:'done',updatedAt:100,...failure}]})
 assert.deepEqual(beat.jobs,[])
 if(refused){
   const snap=buildSnapshot(),card=snap.pages[0].nodes[0]
   assert.equal(card.liveState,'failed')
   assert.equal(card.lastErrorCode,failure.lastErrorCode)
   assert.equal(snap.orcaSessions.find(a=>a.orcaSessionId===sid).lastErrorCode,failure.lastErrorCode)
   const js=fs.readFileSync(new URL('../mindflow-ui/direct-models.js',import.meta.url),'utf8')
   const {engineSwitchIssue,verifyEngineHistory}=vm.runInNewContext(
     js.slice(js.indexOf('  function locationRefusal'),js.indexOf('  function engineSnapshotMatches'))+
     ';({engineSwitchIssue,verifyEngineHistory})',{ui:{snap,busyNodes:new Set()},pendingNodeEdits:new Set(),
       isDirectTask:n=>n.runtime==='direct',nativePending:()=>false,nativeSwitchIssue:()=>''})
   const issue=patch=>engineSwitchIssue(snap.pages[0],{...card,...patch},{...caps,id:workerId,online:true},agent)
   assert.equal(issue({}),'')
   for(const patch of [{lastErrorCode:undefined},{agent:'codex'},{queuePaused:true},{busy:true},{hasPendingApproval:true}])
     assert.ok(issue(patch))
   const check=patch=>verifyEngineHistory({...node,...failure,entries:[],...patch},target,workerId,source)
   check({})
   for(const patch of [{lastErrorCode:'DIRECT_LOGIN_REQUIRED'},{hasPendingQueue:true},{pendingQuestion:true}])
     assert.throws(()=>check(patch))
 }
 const select={...target,workerId,agent,model:'default',effort:'',includeChildren:false,backgroundBrowser:false}
 const configure=input=>call('configureExecution',input)
 for(const bad of [{agent:'other'},{includeChildren:true},{workerId:'other'},{expectedSessionId:'stale'},{model:'unknown'}])
   await assert.rejects(configure({...select,...bad}))
 assert.equal(read().executionTarget,undefined)
 const {agent:engine,...wire}=select
 wire.model=engine+'::'+(agent==='codex'?'c':'a')
 const saveWire=patch=>api('request',{name:'mindflow.configureExecution',input:{...wire,...patch}})
 for(const patch of [{agent},{includeChildren:true},{includeChildren:undefined},{accessLimit:'default'},
     {workerId:'other'},{expectedSessionId:'stale'},{effort:'bad'},
     ...['other::a','codex::','codex::c::','codex:::c','codex::c ','antigravity::c','codex::a'].map(model=>({model}))])
   assert.equal((await saveWire(patch)).ok,false,JSON.stringify(patch))
 assert.equal(read().executionTarget,undefined)
 const saved=await configure(wire)
 assert.equal(saved.effective.model,wire.model)
 assert.equal(read().executionTarget.agent,agent)
 assert.equal(read().executionTarget.model,wire.model.split('::')[1])
 assert.equal(read().orcaSessionId,sid)
 assert.equal((await configure({...wire,model:source+'::default'})).effective.model,source+'::default')
 assert.equal(read().executionTarget,undefined)
 const catalog=await call('executionCatalog',{...target,agent})
 assert.equal(catalog.workers[0].models[0].id,agent==='codex'?'c':'a')
 assert.equal((await configure(select)).effective.agent,agent)
 assert.equal((await configure({...select,agent:source})).effective.agent,source)
 assert.equal(read().executionTarget,undefined)
 await configure(select)
 assert.equal(read().orcaSessionId,sid)
 assert.equal(buildSnapshot().pages[0].nodes[0].executionAgent,agent)
 assert.equal((await api('worker/activity?workerId='+workerId)).unclaimed,0)
 const send=promptOverride=>api('request',{name:'mindflow.runNode',input:{...target,promptOverride}})
 assert.equal((await send('/status')).ok,false)
 const pending=send('fixture new input')
 const response=await Promise.race([pending,api('worker/poll?workerId='+workerId)])
 assert.equal(response.jobs?.length,1,response.error)
 const [job]=response.jobs
 const {workerJob,runDirect}=await import('../mindflow-hub/direct-worker.mjs')
 assert.equal(workerJob(job),'runNode')
 assert.match(job.payload.requestId,/^mobile:history:[a-f0-9-]+$/)
 assert.equal(job.payload.node.orcaSessionId,undefined)
 assert.equal(job.payload.node.agent,agent)
 assert.equal(job.payload.workDir,cwd)
 assert.equal(job.payload.projectSnapshot,undefined)
 assert.equal((await send('duplicate')).ok,false)
 const result=await runDirect(job.payload,{workerId,vaultDir,signal:t.signal,jobId:job.jobId,sync:async()=>{}})
 assert.equal(result.agent,agent)
 assert.equal(result.mode,'launched')
 assert.notEqual(result.orcaSessionId,sid)
 await api('worker/result',{workerId,jobId:job.jobId,ok:true,result})
 const done=await pending
 assert.ok(done.ok,done.error)
 assert.equal(read().orcaSessionId,result.orcaSessionId)
 assert.equal(read().executionHistory.at(-1).orcaSessionId,sid)
 assert.equal(read().agent,agent)
 assert.equal(buildSnapshot().orcaSessions.find(a=>a.orcaSessionId===result.orcaSessionId).agent,agent)
 const {directAgents}=await import('../mindflow-hub/direct-runtime.mjs')
 for(let i=0;i<150 && directAgents().some(a=>a.state==='working');i++)await wait(30)
 const event=JSON.parse(fs.readFileSync(path.join(cwd,'received')))
 assert.equal(event.codex,agent==='codex')
 assert.equal(event.cwd,cwd)
 assert.match(JSON.stringify(event.params),/fixture prior context/)
 assert.match(JSON.stringify(event.params),/fixture new input/)
})

test('contradictory launch results cannot authorize a retry or a rebind',async()=>{
 const launch={agent:'antigravity',workDir:'/fixture',effort:''}
 const result={workerId,orcaSessionId:sid,execWorkDir:launch.workDir,mode:'launched',delivery:'confirmed'}
 const settle=(patch,ok=true)=>new Promise((resolve,reject)=>settleWorkerResult(new Map([['j',{
  launch,expectedWorker:workerId,directRun:true,target:{id:workerId},resolve,reject
 }]]),{jobId:'j',workerId,ok,result:{...result,...patch}}))
 assert.deepEqual(await settle({}),result)
 for(const patch of [{agent:'codex'},{execWorkDir:'/wrong'},{mode:'sent'},{notSent:true},{workerId:'other'},{launchedEffort:'high'}])
  await assert.rejects(settle(patch),e=>!e.notSent)
 await assert.rejects(settle({notSent:true},false),e=>!e.notSent)
})

test('native loopback Dashboard previews local models and checks a single legacy bridge receipt',async()=>{
 const js=fs.readFileSync(new URL('../mindflow-ui/runtime.js',import.meta.url),'utf8')
 const host={id:workerId,online:true,...caps},node={id:'n',orcaSessionId:sid}
 const snap={hubMode:'remote-bridged',nativeOnly:true,pages:[{id:'p',nodes:[node]}]}
 const calls=[]
 let ack={},allowed=true
 const request=vm.runInNewContext(js.slice(js.indexOf('  async function requestHub'),js.indexOf('  /* ================= 全局状态'))+';requestHub',{
   ui:{snap},isOrcaFrame:false,AbortSignal,accessDashboard:()=>allowed,findHostMeta:id=>id===workerId && host,
   relayTargetHost:()=>workerId,engineSwitchIssue:()=>'',fetch:async(_,opts)=>{
     const {input}=JSON.parse(opts.body)
     calls.push(input)
     const {model,effort,workerId}=input
     return {ok:true,json:async()=>({ok:true,output:{effective:{model,effort,workerId,...ack}}})}
   }
 })
 const name='mindflow.configureExecution',query={...target,agent:'antigravity',includeChildren:false}
 const select={...query,workerId,model:'a',effort:''}
 const catalog=await request('mindflow.executionCatalog',query)
 assert.equal(catalog.workers[0].models[0].id,'a')
 await assert.rejects(request('mindflow.executionCatalog',{...query,expectedSessionId:'stale'}))
 allowed=false
 await assert.rejects(request(name,select))
 allowed=true
 for(const bad of [{agent:'unknown'},{includeChildren:true},{accessLimit:'default'},{model:'a::x'}])
   await assert.rejects(request(name,{...select,...bad}))
 assert.equal(calls.length,0)
 const {effective}=await request(name,select)
 assert.equal(effective.agent,'antigravity')
 assert.equal(effective.model,'a')
 assert.equal(calls[0].model,'antigravity::a')
 assert.equal(Object.hasOwn(calls[0],'agent'),false)
 for(ack of [{model:'a'},{model:'codex::a'},{model:'antigravity::b'},{agent:'codex'},{effort:'high'},{workerId:'wrong'}]){
   const count=calls.length
   await assert.rejects(request(name,select),/未确认/)
   assert.equal(calls.length,count+1)
 }
 snap.hubMode='standalone'
 ack={agent:select.agent}
 await request(name,select)
 assert.deepEqual(calls.at(-1),select)
})
