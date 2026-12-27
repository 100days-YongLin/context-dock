import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {hubExecution} from '../mindflow-hub/hub-execution.mjs'
import {hubProjects,sourceOf} from '../mindflow-hub/hub-projects.mjs'
import {createProjectHistory} from '../mindflow-hub/project-history.mjs'
import {hubAccess} from '../mindflow-hub/hub-access.mjs'

const host='book',cwd='/fixture/project'
const first='11111111-1111-8111-8111-111111111111',second='22222222-2222-8222-8222-222222222222'
const old='legacy-session'
function fixture(t,agent='codex',sid=first){
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'engine-switch-'))
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}))
  const legacy=sid===old
  const node={id:'n',agent,host,sessionHost:host,workDirHost:host,launchedAgent:agent,
    runtime:legacy?'orca':'direct',orcaSessionId:sid,model:agent+'-model',prompt:'draft',
    accessLimit:'default',...(!legacy && {workDir:cwd})}
  const page={id:'p',nodes:[node]}
  let graph={pages:[page],sessionProgress:{[JSON.stringify([host,sid])]:{state:'done'}}}
  const source=sourceOf(page,node)
  const history=createProjectHistory({dataDir})
  function archive(stamp=10){
    history.record(source,{orcaSessionId:sid,state:'done',epoch:1,updatedAt:stamp,
      entries:[{role:'user',ordinal:1,text:'prior context '+stamp}]})
  }
  archive()
  if (legacy) {
    const dir=path.join(dataDir,'local-history-grants')
    fs.mkdirSync(dir,{mode:0o700})
    const sha=s=>createHash('sha256').update(s).digest('hex')
    const name=sha(JSON.stringify(['p','n',host,sid]))+'.json'
    fs.writeFileSync(path.join(dir,name),JSON.stringify({version:2,...source,workDir:cwd,workDirVerifiedBy:host,
      historyHash:sha(history.handoff(source))}),{mode:0o600})
  }
  const live={orcaSessionId:sid,state:'done',agent,cwd,updatedAt:10,runtime:'direct'}
  const w={id:host,accessMode:'full',historyOnly:true,agents:legacy?[]:[live],snapshotProjects:[],projects:[],
    queueRows:new Map(legacy?[]:[[sid,{live}]]),directEngines:{codex:true,antigravity:true},
    directStatus:{codex:'ready',antigravity:'ready'},directModels:Object.fromEntries(['codex','antigravity'].map(a=>
      [a,[{id:a+'-model',efforts:['high'],isDefault:true}]]))}
  const workers=new Map([[host,w],['mini',{...w,id:'mini',agents:[],queueRows:new Map()}]])
  const read=()=>structuredClone(graph)
  const save=fn=>{graph=fn(read());return graph}
  const current=()=>graph.pages[0].nodes[0]
  const jobs=[]
  let beforeClaim=()=>{}
  const base={nativeOnly:true,workers,dataDir,read,save,fresh:w=>w&&!w.stale,online:Boolean,changed:()=>{}}
  const projects=hubProjects(base)
  const exec=hubExecution({...base,projects,access:hubAccess(base),defaultWorker:host,locked:()=>false,
    dispatch:async(workerId,type,payload)=>{
      const job={type:'direct:runNode',payload}
      exec.restrict(job,w)
      beforeClaim()
      exec.restrict(job,w)
      jobs.push({workerId,...job})
      return {workerId,delivery:'confirmed',orcaSessionId:second,execWorkDir:cwd,agent:payload.node.agent}
    }})
  const query={pageId:'p',nodeId:'n',expectedSessionId:sid}
  const config=a=>({...query,workerId:host,agent:a,model:a+'-model',effort:'high',includeChildren:false})
  const choose=(a,patch)=>exec.action({...config(a),...patch},true)
  const view=()=>exec.publicNode(current(),graph,graph.pages[0])
  async function send(patch={},after=()=>{}){
    const input={...query,promptOverride:'new text',...patch}
    const p=read().pages[0],n=p.nodes[0]
    exec.prepare({pages:[p]},p,n,input)
    const pin=n.executionTarget
    const receipt=await exec.launch(input,pin,input.promptOverride)
    after()
    save(st=>{exec.commit(st,st.pages[0],st.pages[0].nodes[0],pin,receipt);return st})
  }
  const catalog=agent=>exec.action({...query,...(agent && {agent})},false)
  return {w,live,current,choose,catalog,view,jobs,send,archive,read,projects,claim:fn=>{beforeClaim=fn}}
}

test('pending browser selection reflects only the target and disappears on cancellation',t=>{
  const {w,choose,view,current,jobs}=fixture(t,'antigravity')
  w.backgroundBrowser=true
  for (const backgroundBrowser of [true,false]) {
    const original=current().backgroundBrowser
    choose('codex',{backgroundBrowser})
    assert.equal(view().executionBackgroundBrowser,backgroundBrowser)
    assert.equal(current().backgroundBrowser,original)
    choose('antigravity')
    assert.equal(Object.hasOwn(view(),'executionBackgroundBrowser'),false)
  }
  assert.equal(jobs.length,0)
})

test('old catalog and configuration omit the top-level engine',t=>{
  const {catalog,choose}=fixture(t)
  for (const result of [catalog(),choose('codex',{agent:undefined})]) {
    assert.equal(Object.hasOwn(result,'agent'),false)
    assert.equal(result.effective.agent,'codex')
  }
})

for (const [from,to] of [['codex','antigravity'],['antigravity','codex']]) {
  test(from+' to '+to+' saves, cancels and starts only on an explicit ordinary turn',async t=>{
    const {current,choose,catalog,view,jobs,send,projects,read}=fixture(t,from)
    const before=read()
    const options=catalog(to)
    assert.equal(options.agent,to)
    assert.equal(options.effective.agent,from)
    assert.deepEqual(read(),before)
    const saved=choose(to)
    assert.equal(saved.agent,to)
    assert.equal(saved.effective.agent,to)
    assert.equal(view().executionEngineSwitch,true)
    assert.equal(catalog(from).effective.agent,to)
    assert.deepEqual([view().executionPending,view().executionWorkerId,view().executionAgent,view().executionModel,
      view().executionEffort],[true,host,to,to+'-model','high'])
    assert.equal(current().orcaSessionId,first)
    assert.equal(current().agent,from)
    assert.equal(current().prompt,'draft')
    assert.equal(view().executionTarget,undefined)
    const cancelled=choose(from)
    assert.equal(cancelled.agent,from)
    assert.equal(cancelled.effective.agent,from)
    assert.equal(Object.hasOwn(view(),'executionEngineSwitch'),false)
    assert.equal(current().executionTarget,undefined)
    assert.equal(current().orcaSessionId,first)
    choose(to)
    for (const patch of [{promptOverride:'/clear'},{steer:true},{answerQuestion:true},{expectedSessionId:second},
      {dispatchedBy:'other'},{targetWorkDir:'/other'}]) await assert.rejects(send(patch))
    assert.equal(jobs.length,0)
    await send()
    assert.equal(jobs.length,1)
    const [{workerId,payload}]=jobs
    assert.equal(workerId,host)
    assert.equal(payload.node.agent,to)
    assert.equal(payload.node.orcaSessionId,undefined)
    assert.equal(payload.node.prompt,'new text')
    assert.equal(payload.workDir,cwd)
    assert.equal(payload.projectSnapshot,undefined)
    assert.equal(payload.accessLimit,'default')
    assert.match(payload.node.teamRoster,/prior context/)
    assert.equal(current().orcaSessionId,second)
    assert.equal(current().launchedAgent,to)
    assert.equal(current().agent,to)
    assert.equal(view().executionPending,undefined)
    assert.equal(Object.hasOwn(view(),'executionEngineSwitch'),false)
    assert.equal(current().executionHistory[0].orcaSessionId,first)
    assert.equal(projects.previous(before.pages[0],current(),{previous:0}).entries[0].text,'prior context 10')
  })
}

test('verified original device for unbound archived directory can change pending engine',async t=>{
  const {view,choose,send,current,jobs}=fixture(t,'antigravity',old)
  assert.equal(view().executionAgent,'codex')
  assert.equal(view().executionEngineSwitch,false)
  choose('codex',{agent:undefined})
  assert.equal(view().executionEngineSwitch,false)
  assert.equal(view().executionAgent,'codex')
  choose('codex')
  assert.equal(view().executionEngineSwitch,true)
  assert.equal(view().executionAgent,'codex')
  choose('antigravity')
  assert.equal(view().executionEngineSwitch,true)
  assert.equal(view().executionAgent,'antigravity')
  assert.equal(current().workDir,undefined)
  assert.equal(jobs.length,0)
  await send()
  assert.equal(current().agent,'antigravity')
  assert.equal(current().executionHistory[0].localOnly,true)
  assert.equal(jobs[0].payload.workDir,cwd)
})

test('engine change rejects other hosts, stale bindings, invalid models, queues and attempted elevation',t=>{
  const {choose,read,w,live,current}=fixture(t)
  const before=read()
  for (const patch of [{workerId:'mini'},{expectedSessionId:''},{expectedSessionId:second},{agent:'bad'},
    {model:'codex-model'},{effort:'invalid'},{accessLimit:'inherit'},{backgroundBrowser:true},{includeChildren:true},
    {workDir:'/bad'}]) assert.throws(()=>choose('antigravity',patch))
  assert.deepEqual(read(),before)
  for (const patch of [{state:'working'},{cwd:'/other'},{agent:'antigravity'},{hasPendingQueue:true},
    {pendingQuestion:true},{updatedAt:11}]) {
    const prior={...live}
    Object.assign(live,patch)
    assert.throws(()=>choose('antigravity'))
    for (const k of Object.keys(live)) delete live[k]
    Object.assign(live,prior)
  }
  w.stale=true
  assert.throws(()=>choose('antigravity'))
  w.stale=false
  current().messageQueue=[{id:'queued'}]
  assert.throws(()=>choose('antigravity'))
})

test('directory, history, queue or catalog drift aborts before claim',async t=>{
  for (const change of [f=>f.live.cwd='/changed',f=>f.archive(11),f=>f.current().queuePaused=true,
    f=>f.w.directModels.antigravity=[],f=>f.live.state='working']) {
    const f=fixture(t)
    f.choose('antigravity')
    f.claim(()=>change(f))
    await assert.rejects(f.send())
    assert.equal(f.jobs.length,0)
    assert.equal(f.current().orcaSessionId,first)
  }
})

test('receipt race leaves the original binding uncertain and prevents replay',async t=>{
  const f=fixture(t)
  f.choose('antigravity')
  await assert.rejects(f.send({},()=>{f.live.state='working'}))
  f.live.state='done'
  assert.equal(f.current().orcaSessionId,first)
  assert.equal(f.view().executionUnconfirmed,true)
  await assert.rejects(f.send())
  assert.equal(f.jobs.length,1)
})

test('native Hub HTTP switches without a project binding after reading the exact direct session',async t=>{
  const {createStandaloneHub}=await import('../mindflow-hub/server.mjs')
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'switch-hub-'))
  const node={id:'n',agent:'codex',host,orcaSessionId:first,runtime:'direct',model:'source',prompt:'keep draft'}
  fs.writeFileSync(path.join(dataDir,'hub-state.json'),JSON.stringify({pages:[{id:'p',nodes:[node]}]}))
  const {server}=createStandaloneHub({dataDir,authToken:'fake-only-token',nativeOnly:true,defaultWorker:host})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>{server.closeAllConnections();server.close();fs.rmSync(dataDir,{recursive:true,force:true})})
  const api=async(route,body)=>{
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{
      method:body?'POST':'GET',headers:{authorization:'Bearer fake-only-token'},body:JSON.stringify(body),signal:AbortSignal.timeout(2500)})
    return res.json()
  }
  const call=(name,input)=>api('request',{name:'mindflow.'+name,input})
  const ok=res=>{assert.equal(res.ok,true,res.error);return res.output}
  const query={pageId:'p',nodeId:'n',expectedSessionId:first}
  const config={...query,includeChildren:false,workerId:host,agent:'antigravity',model:'target',effort:'high'}
  const live={orcaSessionId:first,agent:'codex',cwd,state:'done',updatedAt:8,runtime:'direct'}
  ok(await api('worker/heartbeat',{workerId:host,agents:[live],capabilities:{
    nativeOnly:true,orcaAvailable:false,accessMode:'default',accessLimit:true,
    directEngines:{codex:true,antigravity:true},directStatus:{codex:'ready',antigravity:'ready'},
    directModels:{codex:[{id:'source'}],antigravity:[{id:'target',efforts:['high']}]}}}))
  const respond=async(pending,type,result)=>{
    const res=await Promise.race([api('worker/poll?workerId='+host),pending])
    const job=res.jobs?.[0]
    assert.equal(job?.type,type,res.error)
    ok(await api('worker/result',{workerId:host,jobId:job.jobId,ok:true,result}))
    return [ok(await pending),job.payload]
  }
  assert.equal((await call('configureExecution',config)).ok,false)
  await respond(call('readChat',query),'direct:readChat',{...live,epoch:1,entries:[{ordinal:1,role:'user',text:'fixture'}]})
  const list=ok(await call('executionCatalog',{...query,agent:config.agent,includeChildren:false}))
  assert.equal(list.workers[0].models[0].id,'target')
  assert.equal(ok(await call('configureExecution',config)).effective.agent,'antigravity')
  const staged=ok(await call('getSnapshot',{})).pages[0].nodes[0]
  assert.equal(staged.executionAgent,'antigravity')
  assert.equal(staged.orcaSessionId,first)
  assert.equal(staged.prompt,'keep draft')
  assert.equal((await api('worker/activity?workerId='+host)).unclaimed,0)
  const [result,payload]=await respond(call('runNode',{...query,promptOverride:'new text'}),'direct:runNode',
    {workerId:host,agent:'antigravity',orcaSessionId:second,delivery:'confirmed',execWorkDir:cwd,mode:'launched',launchedEffort:'high'})
  assert.equal(payload.node.agent,'antigravity')
  assert.equal(payload.node.orcaSessionId,undefined)
  assert.equal(payload.workDir,cwd)
  assert.equal(result.pages[0].nodes[0].orcaSessionId,second)
  assert.equal(result.pages[0].nodes[0].agent,'antigravity')
  const previous=ok(await call('readChat',{...query,expectedSessionId:second,cursor:{previous:0}}))
  assert.equal(previous.entries[0].text,'fixture')
})

test('location refusal remains failed and does not relax other Hub guards',t=>{
  const {live,choose,jobs,current}=fixture(t,'antigravity')
  Object.assign(live,{state:'failed',lastErrorCode:'DIRECT_LOCATION_UNSUPPORTED'})
  for(const patch of [{lastErrorCode:undefined},{lastErrorCode:'DIRECT_LOGIN_REQUIRED'},
      {busy:true},{hasPendingApproval:true},{hasPendingQueue:true},{sessionOccupied:true},{runtime:'orca'}]){
    const original={...live}
    Object.assign(live,patch)
    assert.throws(()=>choose('codex'))
    for(const key of Object.keys(patch)) live[key]=original[key]
  }
  assert.equal(choose('codex').effective.agent,'codex')
  assert.equal(current().agent,'antigravity')
  assert.equal(live.state,'failed')
  assert.deepEqual(jobs,[])
})
