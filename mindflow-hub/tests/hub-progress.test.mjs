import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {createStandaloneHub} from '../server.mjs'
import {currentAgents,observeProgress,progressFor,pruneProgress,dispatchedProgress} from '../hub-progress.mjs'

const task={id:'n',host:'owner',launchedHost:'owner',orcaSessionId:'s',agent:'codex',inputs:[],outputs:[]}
const state=nodes=>({activePageId:'p',pages:[{id:'p',nodes}]})

test('undated legacy heartbeats remain usable only without a dated checkpoint',()=>{
  const st=state([task])
  const idle={orcaSessionId:'s',state:'idle'}
  const accepts=agent=>currentAgents(st,{id:'owner',agents:[agent]}).has('s')
  assert.equal(accepts(idle),true)
  observeProgress(st,'owner',new Map([['s',{state:'working',lastActivityAt:200}]]))
  assert.equal(accepts(idle),false)
  assert.equal(accepts({...idle,updatedAt:0}),false)
  assert.equal(accepts({...idle,updatedAt:201}),true)
})

test('checkpoints follow a bound host and session, not a card, and expire with the last binding',()=>{
  const copy={...task,id:'copy'}
  const st=state([task,copy])
  const agents=new Map([['s',{state:'waiting',updatedAt:200,pendingQuestion:{title:'private'}}]])
  observeProgress(st,'other',agents)
  assert.equal(progressFor(st,task),undefined)
  observeProgress(st,'owner',agents)
  assert.equal(progressFor(st,copy).state,'waiting')
  assert.equal(Object.keys(st.sessionProgress).length,1)
  assert.doesNotMatch(JSON.stringify(st),/private/)
  dispatchedProgress(st,task,'owner')
  assert.equal(progressFor(st,task).state,'working')
  observeProgress(st,'owner',new Map([['s',{state:'working',dispatchAt:900,updatedAt:900}]]))
  assert.equal(progressFor(st,task).lastActivityAt,200)
  observeProgress(st,'owner',new Map([['s',{state:'done',updatedAt:300}]]))
  assert.equal(progressFor(st,task).state,'done')
  st.pages[0].nodes=[{...copy,orcaSessionId:'new'}]
  pruneProgress(st)
  assert.deepEqual(st.sessionProgress,{})
})

test('restart keeps only public progress metadata, holds stale idle and resumes on a fresh report',async t=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-progress-'))
  const file=path.join(dataDir,'hub-state.json')
  const messageQueue=[{id:'q_test123',text:'fixture'}]
  fs.writeFileSync(file,JSON.stringify(state([{...task,messageQueue}])))
  let hub
  const close=async()=>{
    const {server}=hub
    server.closeAllConnections()
    await new Promise(resolve=>server.close(resolve))
  }
  t.after(async()=>{await close();fs.rmSync(dataDir,{recursive:true,force:true})})
  async function start() {
    hub=createStandaloneHub({dataDir,authToken:'fixture'})
    hub.server.listen(0,'127.0.0.1')
    await once(hub.server,'listening')
  }
  async function call(route,body) {
    const response=await fetch('http://127.0.0.1:'+hub.server.address().port+'/api/'+route,{
      method:body?'POST':'GET',headers:{authorization:'Bearer fixture'},
      body:JSON.stringify(body),signal:AbortSignal.timeout(3000)})
    const result=await response.json()
    assert.ok(result.ok,result.error)
    return result
  }
  const beat=agents=>call('worker/heartbeat',{workerId:'owner',agents})
  const chat=cursor=>call('request',{name:'mindflow.readChat',input:{pageId:'p',nodeId:'n',cursor}})
  const node=()=>hub.buildSnapshot().pages[0].nodes[0]
  const agent=(state,updatedAt)=>({orcaSessionId:'s',state,updatedAt})
  await start()
  await beat([agent('working',200)])
  for (const cursor of [undefined,{before:4}]) {
    const pending=chat(cursor)
    const [job]=(await call('worker/poll?workerId=owner')).jobs
    assert.equal(job.type,'readChat')
    await call('worker/result',{workerId:'owner',jobId:job.jobId,ok:true,result:{
      ...agent('working',200),epoch:'secret',entries:[
        {kind:'tool',ordinal:cursor?2:4,name:'secret',args:'secret'},
        {kind:'reasoning',ordinal:5,text:'secret'}]}})
    await pending
  }
  const checkpoint=node().lastProgress
  assert.deepEqual(checkpoint.event,{kind:'tool',ordinal:4})
  assert.equal(checkpoint.state,'working')
  assert.doesNotMatch(fs.readFileSync(file,'utf8'),/secret|reasoning/)
  await close()
  await start()
  assert.equal(hub.buildSnapshot().totalRunning,0)
  assert.deepEqual(node().lastProgress,checkpoint)
  assert.equal(node().liveState,'offline')
  const offline=(await chat()).output
  // Only the page-independent checkpoint stays in hub-state. The separate
  // read-only archive keeps sanitized tool steps from both history pages.
  assert.equal(offline.state,'offline')
  assert.equal(offline.readOnly,true)
  const steps=[2,4].map(ordinal=>({ordinal,kind:'tool',name:'tool',state:'unknown'}))
  assert.deepEqual(offline.entries,steps)
  const archive=path.join(dataDir,'project-history')
  const files=fs.readdirSync(archive)
  assert.equal(files.length,1)
  const stored=fs.readFileSync(path.join(archive,files[0]),'utf8')
  assert.deepEqual(JSON.parse(stored).entries,steps)
  for (const text of [stored,JSON.stringify(offline)]) assert.doesNotMatch(text,/secret|reasoning/)
  assert.deepEqual(offline.lastProgress,checkpoint)
  for (const agents of [[agent('idle')],[],[agent('idle',100)],[agent('done')]]) {
    assert.deepEqual((await beat(agents)).jobs,[])
    assert.deepEqual(node().lastProgress,checkpoint)
    assert.equal(node().liveState,'offline')
    const activity=await call('worker/activity?workerId=owner')
    assert.equal(activity.pendingMutations,0)
    assert.equal(activity.unclaimed,0)
    assert.deepEqual(node().messageQueue,messageQueue)
  }
  await beat([agent('waiting',300)])
  assert.equal(node().liveState,'waiting')
  assert.equal(node().lastProgress.state,'waiting')
  assert.equal(hub.buildSnapshot().totalRunning,1)
})
