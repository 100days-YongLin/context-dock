import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {workerTransport,answerWorkerQuestion} from '../mindflow-hub/direct-worker-transport.mjs'

const sid='11111111-1111-8111-a111-111111111111'
const pin={nodeId:'parent',orcaSessionId:'old'}
const first={nodeId:'node_child01',parentId:'parent',runtime:'direct',agent:'codex',model:'default',
  host:'two',workDir:'/target',handoffFrom:pin}
const history={orcaSessionId:'old',state:'done',epoch:'e',entries:[{ordinal:1,role:'user',text:'private-history'}]}
async function hub(t,extra={}) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'mf-reconnect-'))
  const file=path.join(dataDir,'hub-state.json')
  const parent={id:'parent',host:'one',launchedHost:'one',agent:'codex',model:'default',
    orcaSessionId:'old',inputs:[],outputs:[],...extra}
  fs.writeFileSync(file,JSON.stringify({activePageId:'p',pages:[{id:'p',nodes:[parent]}]}))
  const {server,buildSnapshot}=createStandaloneHub({dataDir,authToken:'fixture'})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close();fs.rmSync(dataDir,{recursive:true,force:true})})
  async function call(route,body) {
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{
      method:body?'POST':'GET',headers:{authorization:'Bearer fixture'},body:JSON.stringify(body),signal:AbortSignal.timeout(4000)})
    return res.json()
  }
  const api=(name,input)=>call('request',{name:'mindflow.'+name,input:{pageId:'p',nodeId:first.nodeId,...input}})
  const beat=(workerId,agents=[],taskHandoff=true)=>call('worker/heartbeat',{workerId,agents,
    capabilities:{directEngines:{codex:true},taskHandoff}})
  const poll=async id=>(await call('worker/poll?workerId='+id)).jobs[0]
  const finish=(workerId,job,result)=>call('worker/result',{workerId,jobId:job.jobId,ok:true,result})
  await beat('one',[{orcaSessionId:'old',state:'done'}])
  await beat('two')
  return {beat,api,poll,finish,call,buildSnapshot,file,add:(opts={})=>api('mutate',{op:'addNode',...first,...opts}),
    run:(opts={})=>api('runNode',{promptOverride:'continue',...opts})}
}

test('explicit Hub handoff pins owner and parent, reads ordered pages, clears only after a valid receipt',async t=>{
  const {add,run,beat,poll,finish,buildSnapshot,file}=await hub(t)
  for (const handoffFrom of [{...pin,host:'two'},{...pin,nodeId:'other'},{...pin,orcaSessionId:'other'}])
    assert.equal((await add({handoffFrom})).ok,false)
  const added=await add({handoffFrom:{...pin,text:'forged'}})
  assert.ok(added.ok,added.error)
  const ref={...pin,host:'one'}
  assert.deepEqual(added.output.pages[0].nodes.at(-1).handoffFrom,ref)
  for (const options of [{promptOverride:'/goal test'},{answerQuestion:true},{workflow:true}])
    assert.equal((await run(options)).ok,false)
  await beat('two',[],false)
  assert.match((await run()).error,/Worker/)
  assert.deepEqual((await beat('one')).jobs,[])
  await beat('two')
  const pending=run({targetWorkDir:'/target'})
  const head={...history,cursor:{epoch:'e',before:2},entries:[{ordinal:2,role:'assistant',text:'next'}]}
  for (const page of [head,history,head]) {
    const job=await poll('one')
    assert.equal(job.type,'readChat')
    assert.equal(job.payload.orcaSessionId,'old')
    assert.deepEqual(job.payload.cursor,page===head?undefined:head.cursor)
    await finish('one',job,page)
  }
  const job=await poll('two')
  assert.equal(job.type,'direct:handoff')
  assert.deepEqual(job.payload.node.handoffFrom,ref)
  assert.equal(job.payload.node.parentId,'parent')
  assert.deepEqual(job.payload.taskHandoff.entries.map(e=>e.text),['private-history','next'])
  assert.deepEqual(buildSnapshot().pages[0].nodes.at(-1).handoffFrom,ref)
  await finish('two',job,{orcaSessionId:sid,workerId:'two'})
  const result=await pending
  assert.ok(result.ok,result.error)
  assert.equal(result.output.pages[0].nodes.at(-1).handoffFrom,undefined)
  assert.doesNotMatch(fs.readFileSync(file,'utf8'),/private-history|forged|taskHandoff/)
})

test('ordinary links never trigger history reads and wrong worker cannot bind the launch',async t=>{
  const {add,run,beat,poll,finish,buildSnapshot}=await hub(t)
  assert.ok((await add({handoffFrom:undefined})).ok)
  const pending=run()
  const job=await poll('two')
  assert.equal(job.type,'direct:runNode')
  assert.equal(job.payload.taskHandoff,undefined)
  await finish('one',job,{orcaSessionId:sid})
  assert.equal((await pending).ok,false)
  assert.deepEqual((await beat('one')).jobs,[])
  assert.ok(!buildSnapshot().pages[0].nodes.at(-1).orcaSessionId)
})

test('stop during source read leaves the reference and never delivers the launch',async t=>{
  const {add,run,api,poll,finish,beat,buildSnapshot}=await hub(t)
  await add()
  const pending=run()
  const job=await poll('one')
  assert.equal((await api('stopNode')).output.mode,'aborted')
  await finish('one',job,history)
  assert.equal((await pending).ok,false)
  assert.deepEqual((await beat('two')).jobs,[])
  assert.equal(buildSnapshot().pages[0].nodes.at(-1).handoffFrom.host,'one')
})

test('expired poll needs a new heartbeat, ambiguous owner blocks answers and valid IDs survive routing',async t=>{
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const {call,api,poll,finish,beat}=await hub(t)
  now+=40000
  assert.ok((await call('worker/poll?workerId=one')).unregistered)
  const agents=[{orcaSessionId:'old',state:'waiting'}]
  await beat('one',agents)
  await beat('two',agents)
  const input={nodeId:'parent',promptOverride:'yes',answerQuestion:true,expectedSessionId:'old',questionId:'q',requestId:'opt_old:1:q'}
  assert.match((await api('runNode',input)).error,/设备/)
  await beat('two',[])
  const pending=api('runNode',input)
  const job=await poll('one')
  assert.equal(job.payload.questionId,'q')
  assert.equal(job.payload.requestId,input.requestId)
  await finish('one',job,{workerId:'one',orcaSessionId:'old',mode:'steered',delivery:'confirmed'})
  assert.ok((await pending).ok)
})

test('adding then withdrawing a message cannot restart previously paused work',async t=>{
  const {api,beat,buildSnapshot}=await hub(t,{queuePaused:true,messageQueue:[{id:'q_original',text:'original'}]})
  const queue=(op,data)=>api('queue',{op,nodeId:'parent',...data})
  const added=await queue('enqueue',{text:'new'})
  const node=added.output.snapshot.pages[0].nodes[0]
  assert.equal(node.queuePaused,true)
  assert.ok((await queue('withdraw',{itemId:node.messageQueue.at(-1).id})).ok)
  await delay(30)
  assert.deepEqual((await beat('one',[{orcaSessionId:'old',state:'done'}])).jobs,[])
  assert.deepEqual(buildSnapshot().pages[0].nodes[0].messageQueue.map(i=>i.text),['original'])
})

for (const type of ['direct:handoff','direct:steer'])
test(type+' executes once across overlapping delivery, HTTP 503, lost acknowledgement and later duplicate',async t=>{
  let runs=0,stopped=false
  const receipts=[]
  const result=type==='direct:steer'?{orcaSessionId:sid,mode:'steered',delivery:'confirmed'}:{orcaSessionId:sid}
  t.mock.method(globalThis,'fetch',async(_,opts)=>{
    receipts.push(opts.body)
    if (receipts.length===1) return new Response('',{status:503})
    if (receipts.length===2) {
      if (type==='direct:steer') throw Error('lost acknowledgement')
      return new Response('{')
    }
    return Response.json({ok:true})
  })
  const transport=workerTransport({hubUrl:'https://fixture.invalid',headers:()=>({}),workerId:'one',stopped:()=>stopped,
    execute:async job=>{runs++;await transport.reply(job,{ok:true,result})}})
  const job={jobId:'job1',type}
  const pending=Promise.all([transport.accept(job),transport.accept({...job})])
  assert.equal(runs,1)
  assert.deepEqual(transport.activity(),{executing:0,unacknowledged:1})
  await pending
  assert.equal(receipts.length,3)
  assert.deepEqual(JSON.parse(receipts[0]),{jobId:job.jobId,workerId:'one',ok:true,result})
  assert.deepEqual(transport.activity(),{executing:0,unacknowledged:0})
  await transport.accept(job)
  assert.equal(receipts.length,4)
  stopped=true
  await transport.accept({...job,jobId:'job2'})
  assert.equal(runs,1)
  assert.equal(new Set(receipts).size,1)
})

test('queued first turn uses the pinned history and clears the pin only on success',async t=>{
  const {add,api,poll,finish,buildSnapshot,file}=await hub(t)
  await add()
  const queued=await api('queue',{op:'enqueue',text:'resume later'})
  assert.ok(queued.ok,queued.error)
  const read=await poll('one')
  assert.equal(read.type,'readChat')
  await finish('one',read,history)
  const launch=await poll('two')
  assert.equal(launch.type,'direct:handoff')
  assert.equal(launch.payload.workDir,'/target')
  assert.equal(launch.payload.taskHandoff.entries[0].text,'private-history')
  assert.equal(launch.payload.node.prompt,'resume later')
  await finish('two',launch,{workerId:'two',orcaSessionId:sid})
  for (let i=0;i<50 && !buildSnapshot().pages[0].nodes.at(-1).orcaSessionId;i++) await delay(10)
  const node=buildSnapshot().pages[0].nodes.at(-1)
  assert.equal(node.orcaSessionId,sid)
  assert.equal(node.handoffFrom,undefined)
  assert.equal(node.messageQueue?.length || 0,0)
  assert.doesNotMatch(fs.readFileSync(file,'utf8'),/private-history/)
})

test('unclaimed direct handoff is removed by stop before the target reconnects',async t=>{
  const {add,api,run,poll,finish,beat}=await hub(t)
  await add()
  const pending=run()
  await finish('one',await poll('one'),history)
  const stopped=await api('stopNode')
  assert.equal(stopped.output.mode,'aborted')
  assert.equal((await pending).ok,false)
  assert.deepEqual((await beat('two')).jobs,[])
})

test('Orca rechecks at send, rejects stale IDs and remembers uncertain replies across connectors',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mf-answer-'))
  t.after(()=>fs.rmSync(root,{force:true,recursive:true}))
  const env=process.env
  process.env={...env,ORCA_USER_DATA_PATH:root,CONTEXT_DOCK_DISABLE_ORCA_DB:'1'}
  t.after(()=>{process.env=env})
  const payload={node:{orcaSessionId:'old',prompt:'private answer'},expectedSessionId:'old',questionId:'q',requestId:'opt_old:7:q'}
  const chat={orcaSessionId:'old',epoch:'epoch',pendingQuestion:{id:'q',ordinal:7,questions:[{title:'approve?'}]}}
  let sends=0,fail=true
  const run=async args=>{
    if (args[1]!=='send') return {}
    sends++
    if (fail) throw Error('ETIMEDOUT')
    return {delivery:'confirmed'}
  }
  const answer=(extra={})=>answerWorkerQuestion(root,run,{...payload,...extra},undefined,async()=>chat)
  await assert.rejects(answer({questionId:undefined}),/刷新/)
  await assert.rejects(answer({questionId:'earlier'}),/变化/)
  await assert.rejects(answer({requestId:'opt_old:6:q'}),/变化/)
  assert.equal(sends,0)
  await assert.rejects(answer())
  assert.equal(sends,1)
  fail=false
  await assert.rejects(answer({requestId:'different'}),/已提交/)
  assert.equal(sends,1)
  chat.pendingQuestion.ordinal=8
  const next={requestId:'opt_old:8:q'}
  assert.equal((await answer(next)).answerDelivery,'confirmed')
  await assert.rejects(answer(next),/已提交/)
  assert.equal(sends,2)
  const markers=path.join(root,'.mindflow-questions')
  for (const file of fs.readdirSync(markers)) assert.equal(fs.statSync(path.join(markers,file)).size,0)
})

test('a downgrade while an unclaimed handoff waits cannot receive the transcript',async t=>{
  const {add,run,poll,finish,beat,buildSnapshot}=await hub(t)
  await add()
  const pending=run()
  await finish('one',await poll('one'),history)
  assert.deepEqual((await beat('two',[],false)).jobs,[])
  assert.equal((await pending).ok,false)
  assert.equal(buildSnapshot().pages[0].nodes.at(-1).handoffFrom.host,'one')
})

const cold={directEngines:{codex:true},directStatus:{codex:'unknown'},refreshDirect:true}
const catalog={...cold,directModels:{codex:[{id:'fixture-model',label:'Fixture',efforts:['high']}]}}
test('direct import trusts owner folder over client path and refreshes only the cold device before resume',async t=>{
  const {api,call,poll,finish,run,beat}=await hub(t)
  const agent={orcaSessionId:sid,agent:'codex',model:'fixture-model',effort:'high',folderPath:'/original::dir',state:'done'}
  await call('worker/heartbeat',{workerId:'two',agents:[agent],capabilities:cold})
  const input={op:'importSession',orcaSessionId:sid,runtime:'direct',agent:'codex',workDir:'/wrong'}
  assert.equal((await api('mutate',{...input,host:'one'})).ok,false)
  const imported=await api('mutate',{...input,host:'two'})
  assert.ok(imported.ok,imported.error)
  const node=imported.output.pages[0].nodes.at(-1)
  assert.equal(node.workDir,agent.folderPath)
  assert.equal(node.workDirHost,'two')
  const pending=run({nodeId:node.id})
  const refresh=await poll('two')
  assert.equal(refresh.type,'refreshDirectCatalog')
  await finish('two',refresh,catalog)
  const job=await poll('two')
  assert.equal(job.type,'direct:runNode')
  assert.equal(job.payload.node.model,agent.model)
  assert.equal(job.payload.node.effort,'high')
  assert.equal(job.payload.workDir,agent.folderPath)
  await finish('two',job,{orcaSessionId:sid,workerId:'two',delivery:'confirmed'})
  assert.ok((await pending).ok)
  assert.deepEqual((await beat('one')).jobs,[])
})

test('plan start prewarms selected cold devices without bypassing model validation',async t=>{
  const {api,call,poll,finish,beat}=await hub(t)
  for (const workerId of ['one','two']) await call('worker/heartbeat',{workerId,agents:[],capabilities:cold})
  const step={id:'s1',kind:'task',title:'step',host:'two',dir:'/target',runtime:'direct',model:'codex::fixture-model',effort:'high'}
  const saved=await api('plan',{nodeId:'',op:'save',plan:{title:'plan',goal:'test',mode:'auto',steps:[step]}})
  assert.ok(saved.ok,saved.error)
  const {id,rev}=saved.output
  const pending=api('plan',{op:'start',id,rev})
  const refresh=await poll('two')
  assert.equal(refresh.type,'refreshDirectCatalog')
  await finish('two',refresh,catalog)
  const start=await pending
  assert.ok(start.ok,start.error)
  const job=await poll('two')
  assert.equal(job.type,'direct:runNode')
  assert.equal(job.payload.node.model,'fixture-model')
  await finish('two',job,{orcaSessionId:sid,workerId:'two',execWorkDir:'/target'})
  assert.deepEqual((await beat('one')).jobs,[])
})

test('Orca Hub reconciles pending input, resumed work and a closed turn from an older worker',async t=>{
  const {api,beat,poll,finish,buildSnapshot}=await hub(t)
  const node=()=>buildSnapshot().pages[0].nodes[0]
  const pendingQuestion={ordinal:4,questions:[{title:'fixture'}]}
  const agent={orcaSessionId:'old',state:'working',updatedAt:Date.now()}
  await beat('one',[{...agent,hasPendingQuestion:true,pendingQuestionKey:'old:4'}])
  assert.equal(node().liveState,'waiting')
  await beat('one',[agent])
  async function inspect(lastTurnState,question) {
    const read=api('readChat',{nodeId:'parent'})
    const job=await poll('one')
    assert.equal(job.type,'readChat')
    await finish('one',job,{...history,state:'working',pendingQuestion:question,
      journal:{hasChatState:true,lastTurnState,activeTurn:true,hasRunningTool:true,
        lastActivityAt:agent.updatedAt,fetchedAt:Date.now()}})
    const result=await read
    assert.ok(result.ok,result.error)
    assert.equal(node().liveState,result.output.state)
    assert.equal(node().hasPendingQuestion,!!result.output.pendingQuestion)
    return result.output
  }
  assert.equal((await inspect('running',pendingQuestion)).state,'waiting')
  assert.equal((await inspect('running',null)).state,'working')
  const closed=await inspect('completed',pendingQuestion)
  assert.equal(closed.state,'done')
  assert.equal(closed.pendingQuestion,null)
})
