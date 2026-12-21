import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {createProjectHistory} from '../mindflow-hub/project-history.mjs'
import {hubExecution} from '../mindflow-hub/hub-execution.mjs'
import {hubProjects} from '../mindflow-hub/hub-projects.mjs'
import {hubAccess} from '../mindflow-hub/hub-access.mjs'

const mac='macbook-pro',mini='mini',workDir='/fixture/root',old='legacy',next='11111111-1111-8111-8111-111111111111'
const request={pageId:'board',nodeId:'main',expectedSessionId:old,promptOverride:'new instruction'}
const query={pageId:'board',nodeId:'main',expectedSessionId:old}
const task=s=>s.pages[0].nodes[0]
const worker=id=>({id,accessMode:'full',projects:[{id:'fixture',workDir}],snapshotProjects:['fixture'],
  directEngines:{codex:true},directModels:{codex:[{id:'sample',efforts:['high']}]},directStatus:{codex:'ready'},
  agents:[],queueRows:new Map(),historyOnly:true})

async function fixture(t,{local=false,source=mac,state='done'}={}) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'native-archive-'))
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}))
  let graph={pages:[{id:'board',workDir,nodes:[{id:'main',host:source,sessionHost:source,
    runtime:'orca',agent:'codex',orcaSessionId:old}]}]}
  const workers=new Map([mac,mini].map(id=>[id,worker(id)]))
  const original=workers.get(source),live={orcaSessionId:old,agent:'codex',worktreeId:'repo::'+workDir,state,updatedAt:30}
  original.agents=[live]
  original.queueRows.set(old,{live})
  const read=()=>structuredClone(graph)
  const save=fn=>{graph=fn(read());return graph}
  const base={read,save,workers,fresh:Boolean,changed:()=>{},dataDir}
  const before=hubProjects({...base,nativeOnly:false})
  if (local) graph.pages[0].projectHost=source
  const snapshot={version:1,files:[{path:'fixture.md',executable:false,base64:'YQ=='}]}
  snapshot.id=createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')
  await before.sync({pageId:'board',nodeId:'main',workerId:source,projectId:'fixture',orcaSessionId:old,
    ...(!local && {snapshot}),chat:{orcaSessionId:old,state,updatedAt:30,epoch:1,snapshotId:local?null:snapshot.id,
      entries:[{role:'user',text:'previous background',ordinal:1}]}})
  delete graph.pages[0].projectHost
  const projects=hubProjects({...base,nativeOnly:true})
  assert.deepEqual(projects.targets(graph,original).projectSync,[])
  original.agents=[]
  original.queueRows.clear()
  projects.observe(graph,original)
  projects.observe(graph,original)
  const jobs=[]
  const execution=hubExecution({...base,projects,access:hubAccess(base),nativeOnly:true,defaultWorker:mac,
    locked:()=>false,online:Boolean,dispatch:async(workerId,type,payload)=>{
      const job={type:payload.projectSnapshot?'direct:snapshot':'direct:runNode',payload}
      execution.restrict(job,workers.get(workerId))
      jobs.push({workerId,...job})
      return {workerId,delivery:'confirmed',orcaSessionId:next,execWorkDir:payload.workDir || '/fixture/restored'}
    }})
  const show=()=>execution.publicNode(task(graph),graph,graph.pages[0])
  const prepare=(input=request,queueId)=>{
    const st=read(),node=task(st)
    execution.prepare(st,st.pages[0],node,input,queueId)
    return node.executionTarget
  }
  async function send(pin=prepare(),beforeCommit=()=>{}) {
    const receipt=await execution.launch(request,pin,request.promptOverride)
    beforeCommit()
    save(st=>{execution.commit(st,st.pages[0],task(st),pin,receipt);return st})
  }
  return {dataDir,read,save,show,prepare,send,jobs,execution,workers,projects}
}

test('native-only previews without persisting, then restores a hostless legacy snapshot on the default machine',async t=>{
  const {read,show,jobs,execution,send,projects}=await fixture(t)
  const original=read()
  assert.equal(show().executionWorkerId,mac)
  assert.equal(show().executionPending,true)
  assert.equal(execution.action(query,false).effective.workerId,mac)
  assert.deepEqual(read(),original)
  assert.equal(jobs.length,0)
  await send()
  assert.equal(jobs.length,1)
  assert.equal(jobs[0].type,'direct:snapshot')
  assert.equal(jobs[0].workerId,mac)
  assert.match(jobs[0].payload.projectSnapshot.context,/previous background/)
  assert.equal(jobs[0].payload.node.prompt,request.promptOverride)
  assert.equal(jobs[0].payload.node.orcaSessionId,undefined)
  const graph=read(),n=task(graph)
  assert.equal(n.orcaSessionId,next)
  assert.equal(n.runtime,'direct')
  assert.equal(n.executionHistory[0].orcaSessionId,old)
  assert.equal(projects.previous(graph.pages[0],n,{previous:0}).entries[0].text,'previous background')
  assert.equal(show().executionPending,undefined)
})

test('an explicit Mini selection survives preview and uses only an authorized snapshot without the original online',async t=>{
  const {workers,execution,show,send,jobs}=await fixture(t)
  workers.delete(mac)
  assert.equal(show().executionPending,undefined)
  execution.action({...query,workerId:mini,model:'sample',effort:'high'},true)
  assert.equal(show().executionWorkerId,mini)
  await send()
  assert.equal(jobs[0].workerId,mini)
  assert.equal(jobs[0].type,'direct:snapshot')
  assert.equal(jobs[0].payload.node.effort,'high')
})

test('an exact previously verified root inherits device policy without a project host or snapshot',async t=>{
  const {show,send,jobs,execution}=await fixture(t,{local:true})
  assert.equal(show().executionWorkerId,mac)
  assert.throws(()=>execution.action({...query,workerId:mini,model:'default'},true))
  await send()
  assert.equal(jobs[0].type,'direct:runNode')
  assert.equal(jobs[0].payload.accessLimit,undefined)
  assert.equal(jobs[0].payload.accessMode,undefined)
  assert.equal(jobs[0].payload.workDir,workDir)
  assert.match(jobs[0].payload.node.teamRoster,/previous background/)
})

test('never launches old queues, unresolved questions, uncertain sends, active work or changed bindings',async t=>{
  const {read,save,show,prepare,jobs,send,workers}=await fixture(t)
  const original=read(),pin=prepare()
  for (const patch of [{messageQueue:[{id:'kept'}]},{hasPendingQuestion:true},{pendingQuestionKey:'pending'},
    {hasPendingApproval:true},{executionAttempt:'unknown'},{sessionBlocked:true},{running:true},{queuePaused:true}]) {
    save(()=>{const st=structuredClone(original);Object.assign(task(st),patch);return st})
    const before=read()
    assert.notEqual(show().executionPending,true)
    assert.throws(()=>prepare())
    assert.deepEqual(read(),before)
  }
  save(()=>original)
  assert.throws(()=>prepare(request,'old-queue-id'))
  for (const patch of [{expectedSessionId:next},{expectedSessionId:undefined},{promptOverride:''},{answerQuestion:true}])
    assert.throws(()=>prepare({...request,...patch}))
  workers.get(mac).snapshotProjects=[]
  await assert.rejects(send(pin))
  assert.equal(jobs.length,0)
  assert.deepEqual(read(),original)
})

test('busy source progress remains protected after the last legacy heartbeat',async t=>{
  const {show,prepare,jobs}=await fixture(t,{state:'working'})
  assert.equal(show().executionPending,undefined)
  assert.throws(()=>prepare())
  assert.equal(jobs.length,0)
})

test('a late question or queue entry preserves the old binding and prevents another launch',async t=>{
  const {save,read,prepare,send,jobs}=await fixture(t)
  await assert.rejects(send(prepare(),()=>save(st=>{
    Object.assign(task(st),{hasPendingQuestion:true,messageQueue:[{id:'protected'}]})
    return st
  })),/核对接手回执/)
  const n=task(read())
  assert.equal(n.orcaSessionId,old)
  assert.equal(n.messageQueue[0].id,'protected')
  assert.ok(n.executionAttempt)
  await assert.rejects(send())
  assert.equal(jobs.length,1)
})

test('no implicit fallback to Mini or directory reuse on a stale original root',async t=>{
  const {workers,show,prepare,send,jobs,read,projects}=await fixture(t,{local:true})
  workers.get(mac).projects[0].workDir='/other/root'
  assert.equal(show().executionPending,undefined)
  assert.throws(()=>prepare())
  workers.get(mac).projects[0].workDir=workDir
  const pin=prepare()
  workers.get(mac).snapshotProjects=[]
  await assert.rejects(send(pin))
  assert.equal(task(read()).orcaSessionId,old)
  assert.equal(jobs.length,0)
  await assert.rejects(projects.sync({workerId:mac,pageId:'board',nodeId:'main',projectId:'fixture',orcaSessionId:old,chat:{}}))
})

test('an offline former owner is not required to select MacBook via the authorized snapshot',async t=>{
  const {workers,send,show,jobs}=await fixture(t,{source:mini})
  workers.delete(mini)
  assert.equal(show().executionWorkerId,mac)
  await send()
  assert.equal(jobs[0].workerId,mac)
  assert.equal(jobs[0].type,'direct:snapshot')
})

async function localGrantFixture(t) {
  const hub=await fixture(t,{local:true})
  const {save,workers,projects,dataDir}=hub
  save(st=>{delete st.projectBindings;return st})
  const worker=workers.get(mac)
  worker.projects=[]
  worker.snapshotProjects=[]
  const source={pageId:'board',nodeId:'main',host:mac,orcaSessionId:old}
  const file=path.join(dataDir,'local-history-grant.json')
  const historyHash=createHash('sha256').update(projects.handoff(source),'utf8').digest('hex')
  const grant={version:1,...source,workDir,historyHash}
  const install=(patch={})=>fs.writeFileSync(file,JSON.stringify({...grant,...patch}),{mode:0o600})
  return {...hub,worker,grant,install,file}
}

test('private history grant is local only, expires on rebind and never schedules project bytes',async t=>{
  const {show,read,prepare,send,jobs,execution,worker,projects,install,grant}=await localGrantFixture(t)
  assert.equal(show().executionPending,undefined)
  assert.throws(()=>execution.action({...query,grant},true))
  install()
  assert.deepEqual(execution.action(query,false).workers.map(w=>w.workerId),[mac])
  assert.throws(()=>execution.action({...query,workerId:mini,model:'default'},true))
  assert.equal(show().executionWorkerId,mac)
  assert.equal(show().historyHash,undefined)
  assert.throws(()=>prepare({...request,targetWorkDir:'/other'}))
  assert.throws(()=>prepare(request,'queued'))
  assert.equal(jobs.length,0)
  const pin=prepare()
  assert.equal(pin.historyHash,grant.historyHash)
  await send(pin)
  assert.equal(jobs.length,1)
  assert.equal(jobs[0].type,'direct:runNode')
  assert.equal(jobs[0].workerId,mac)
  assert.equal(jobs[0].payload.workDir,workDir)
  assert.equal(jobs[0].payload.projectSnapshot,undefined)
  assert.match(jobs[0].payload.node.teamRoster,/previous background/)
  const st=read(),n=task(st)
  assert.equal(n.orcaSessionId,next)
  assert.equal(st.projectBindings,undefined)
  assert.equal(projects.previous(st.pages[0],n,{previous:0}).entries[0].text,'previous background')
  await assert.rejects(send(pin))
  assert.equal(jobs.length,1)
  const live={orcaSessionId:next,agent:'codex',workDir,state:'done'}
  worker.agents=[live]
  worker.queueRows.set(next,{live})
  worker.snapshotProjects=['fixture']
  worker.projects=[{id:'fixture',workDir}]
  assert.deepEqual(projects.targets(st,worker).projectSync,[])
  await assert.rejects(projects.sync({...query,workerId:mac,projectId:'fixture',orcaSessionId:next,
    chat:{orcaSessionId:next,state:'done'}}))
  assert.deepEqual(execution.action({...query,expectedSessionId:next},false).workers.map(w=>w.workerId),[mac])
})

test('private grant refuses wrong scope, stale archive, unsafe files and revocation before claim',async t=>{
  const {show,prepare,send,jobs,worker,workers,install,file,save,read}=await localGrantFixture(t)
  for (const patch of [{pageId:'wrong'},{nodeId:'wrong'},{host:mini},{orcaSessionId:'wrong'},
    {workDir:'/other'},{historyHash:'a'.repeat(64)},{version:2},{projectId:'fixture'}]) {
    install(patch)
    assert.equal(show().executionPending,undefined)
  }
  install()
  fs.chmodSync(file,0o644)
  assert.throws(()=>prepare())
  fs.chmodSync(file,0o600)
  fs.linkSync(file,file+'.copy')
  assert.throws(()=>prepare())
  fs.unlinkSync(file)
  fs.symlinkSync(file+'.copy',file)
  assert.throws(()=>prepare())
  fs.unlinkSync(file)
  install()
  worker.historyOnly=false
  assert.throws(()=>prepare())
  worker.historyOnly=true
  workers.get(mini).agents.push({orcaSessionId:old,state:'done'})
  assert.throws(()=>prepare())
  workers.get(mini).agents=[]
  const original=read()
  for (const change of [st=>st.pages[0].nodes.push({...task(st),id:'other'}),
    st=>st.sessionProgress={},st=>Object.values(st.sessionProgress)[0].state='working',
    st=>task(st).workDir='/changed',st=>task(st).hasPendingQuestion=true,
    st=>task(st).messageQueue=[{id:'keep'}],st=>task(st).sessionBlocked=true]) {
    save(st=>{change(st);return st})
    assert.throws(()=>prepare())
    save(()=>structuredClone(original))
  }
  const pin=prepare()
  fs.unlinkSync(file)
  await assert.rejects(send(pin))
  assert.equal(jobs.length,0)
})

test('grant revoked before receipt preserves uncertain launch and never retries',async t=>{
  const {prepare,send,jobs,read,install,file}=await localGrantFixture(t)
  install()
  const pin=prepare()
  await assert.rejects(send(pin,()=>fs.unlinkSync(file)))
  assert.equal(task(read()).orcaSessionId,old)
  assert.ok(task(read()).executionAttempt)
  install()
  await assert.rejects(send(pin))
  assert.equal(jobs.length,1)
})

test('a newly archived turn invalidates the grant even if the original binding is unchanged',async t=>{
  const {dataDir,grant,install,prepare,send,jobs}=await localGrantFixture(t)
  install()
  const pin=prepare()
  const history=createProjectHistory({dataDir})
  assert.ok(history.record(grant,{orcaSessionId:old,state:'done',updatedAt:40,epoch:1,
    entries:[{kind:'message',role:'user',text:'later turn',ordinal:2}]}))
  assert.throws(()=>prepare())
  await assert.rejects(send(pin))
  assert.equal(jobs.length,0)
})

test('grant requires raw UTF-8 history and a current device access report in a non-writable data directory',async t=>{
  const {dataDir,projects,grant,install,prepare,worker}=await localGrantFixture(t)
  install({historyHash:createHash('sha256').update(JSON.stringify(projects.handoff(grant))).digest('hex')})
  assert.throws(()=>prepare())
  install()
  fs.chmodSync(dataDir,0o775)
  assert.throws(()=>prepare())
  fs.chmodSync(dataDir,0o755)
  const access=hubAccess({dataDir,fresh:Boolean})
  access.report(worker,{accessMode:'default'})
  assert.throws(()=>prepare())
  for (const accessMode of ['default','full']) {
    access.report(worker,{accessLimit:true,accessMode})
    assert.equal(prepare().historyHash,grant.historyHash)
  }
})
