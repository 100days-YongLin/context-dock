import {fixtureCatalog} from './direct-device-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {wireJob,workerJob,taskSettings,userCommand} from '../mindflow-hub/direct-worker.mjs'

const provider=`
export const directCapabilities=()=>({codex:true,antigravity:true})
export async function runProvider({model,effort,browserPrompt,vaultDir,agent,providerId,cwd,onSession,onEvent,onQuestion,prompt,command,onCommands,signal}) {
  await onCommands(['goal','status','help'])
  if (command) {
    if (prompt) throw Error('command leaked to prompt')
    if (command==='/goal wait') return new Promise(resolve=>signal.addEventListener('abort',resolve))
    if (command==='/usage') throw Object.assign(Error('private diagnostic'),{code:'DIRECT_COMMAND_UNSUPPORTED'})
    onEvent({kind:'message',role:'assistant',text:'native '+command})
    return
  }
  onSession(providerId || 'private-id')
  if (prompt.endsWith('hold') || prompt.includes('plan-hold')) return new Promise(resolve=>signal.addEventListener('abort',resolve))
  if (prompt==='verify model') return onEvent({kind:'message',role:'assistant',
    text:[model,effort,browserPrompt,!!vaultDir,!!providerId].join('|')})
  const text=prompt==='ask' ? await onQuestion({title:'Continue?',options:['No','Yes']})
    : [agent,providerId?'resume':'launch',cwd].join('|')
  onEvent({kind:'message',role:'assistant',text})
}`

test('direct jobs fail closed on old workers, invalid engines and conflicting bindings',()=>{
  const node={runtime:'direct',agent:'codex'}
  const job={type:'runNode',payload:{node}}
  assert.throws(()=>wireJob(job,{}),/更新/)
  assert.throws(()=>wireJob(job,{directEngines:{codex:false}}),/直连/)
  const routed=wireJob(job,{directEngines:{codex:true}})
  assert.notEqual(routed.type,'runNode')
  assert.equal(workerJob(routed),'runNode')
  node.orcaSessionId='legacy'
  assert.throws(()=>workerJob(routed),/接力/)
  assert.throws(()=>taskSettings({runtime:'other'}))
  assert.equal(taskSettings({},{}).runtime,'orca')
})

for (const embedded of [false,true]) test((embedded?'embedded':'standalone')+' direct Worker without Orca',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'direct-worker-'))
  const vaultDir=path.join(root,'vault'),cwd=path.join(root,'empty repo')
  fs.mkdirSync(vaultDir)
  fs.mkdirSync(cwd)
  const env={...process.env}
  Object.assign(process.env,{HOME:root,CONTEXT_DOCK_VAULT:vaultDir,ORCA_CLI_COMMAND:path.join(root,'missing'),
    CONTEXT_DOCK_DISABLE_ORCA_DB:'1',ORCA_USER_DATA_PATH:path.join(root,'profile')})
  t.after(()=>{
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key]
    Object.assign(process.env,env)
    fs.rmSync(root,{recursive:true,force:true})
  })
  assert.equal(os.homedir(),root)
  // Exercise both connectors against the same sources, without rebuilding the checkout.
  for (const dir of ['context-dock-plugin/src','mindflow-hub']) {
    const from=new URL('../'+dir+'/',import.meta.url)
    const dest=path.join(root,dir)
    fs.mkdirSync(dest,{recursive:true})
    for (const file of fs.readdirSync(from).filter(f=>f.endsWith('.mjs'))) {
      fs.copyFileSync(new URL(file,from),path.join(dest,file))
      if (dir==='mindflow-hub' && file.startsWith('direct-'))
        fs.copyFileSync(new URL(file,from),path.join(root,'context-dock-plugin/src',file))
    }
  }
  const base=path.join(root,embedded?'context-dock-plugin/src':'mindflow-hub')
  fixtureCatalog(base)
  fs.writeFileSync(path.join(base,'direct-provider.mjs'),provider)
  const legacy={id:'old',host:'fixture',agent:'codex',orcaSessionId:'legacy',queuePaused:true,
    messageQueue:[{id:'q_preserved',text:'unsent'}],outputs:[],inputs:[]}
  fs.writeFileSync(path.join(root,'hub-state.json'),JSON.stringify({activePageId:'p',pages:[{id:'p',title:'test',nodes:[legacy]}]}))
  const {server}=createStandaloneHub({dataDir:root,authToken:'fixture'})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const hubUrl='http://127.0.0.1:'+server.address().port
  const config={hubUrl,workerId:'fixture',workerName:'test',token:'fixture',enabled:true}
  let stop,heartbeat
  t.after(()=>{stop?.();server.closeAllConnections();server.close()})
  if (embedded) {
    fs.writeFileSync(path.join(vaultDir,'remote-hub.json'),JSON.stringify(config))
    const bridge=await import(pathToFileURL(path.join(base,'remote-hub-bridge.mjs')))
    stop=bridge.stopEmbeddedRemoteWorker
    heartbeat=()=>bridge.triggerEmbeddedHeartbeat(vaultDir)
    await bridge.syncEmbeddedRemoteWorker(vaultDir)
  } else {
    const {startMindflowWorkerConnector}=await import(pathToFileURL(path.join(base,'worker-agent.mjs')))
    const worker=startMindflowWorkerConnector({...config,vaultDir})
    stop=worker.stop
    heartbeat=worker.triggerHeartbeat
    await heartbeat()
  }
  async function api(name,input={}) {
    const result=await fetch(hubUrl+'/api/request',{method:'POST',headers:{authorization:'Bearer fixture'},
      body:JSON.stringify({name:'mindflow.'+name,input}),signal:AbortSignal.timeout(5000)}).then(r=>r.json())
    if (!result.ok) throw Error(result.error)
    assert.ok(!JSON.stringify(result).includes('private-id'))
    return result.output
  }
  const mutate=(op,data)=>api('mutate',{op,payload:{pageId:'p',...data}})
  const view=s=>s.pages[0].nodes
  const target={pageId:'p',nodeId:'node_direct1'}
  const run=(promptOverride,extra)=>api('runNode',{...target,promptOverride,...extra})
  const wait=async state=>{
    for (let i=0;i<50;i++) {
      await heartbeat()
      const chat=await api('readChat',target)
      if (chat.state===state) return chat
      if (i===49) t.diagnostic([chat.state,chat.entries.at(-1).text].join(' '))
      await delay(30)
    }
    assert.fail('expected '+state)
  }
  assert.deepEqual((await api('getSnapshot')).catalog.hosts[0].directEngines,{codex:true,antigravity:true})
  await assert.rejects(mutate('updateNode',{nodeId:'old',runtime:'direct'}),/新建/)
  await mutate('addNode',{...target,host:'fixture',runtime:'direct',agent:'codex',model:'default',workDir:cwd})
  const first=await run('hello',{images:[{dataUrl:'data:image/png;base64,iVBORw0KGgo='}],
    files:[{name:'fixture.txt',dataUrl:'data:text/plain;base64,YWJj'}]})
  const sid=view(first)[1].orcaSessionId
  assert.match(sid,/^.{8}-.{4}-8/)
  const chat=await wait('done')
  assert.equal(chat.entries.at(-1).text,'codex|launch|'+cwd)
  assert.match(chat.entries[0].text,/fixture.txt/)
  assert.ok(fs.existsSync(chat.entries[0].images[0].path))
  assert.ok(fs.existsSync(path.join(vaultDir,'sessions','structured-agent-session-'+sid)))
  await assert.rejects(mutate('updateNode',{...target,model:'second'}),/未列出/)
  const refreshed=await api('getSnapshot',{forceCatalog:true,host:'fixture'})
  assert.equal(refreshed.catalog.hosts[0].directModels.codex[1].id,'second')
  assert.ok(!JSON.stringify(refreshed).includes('never-expose'))
  await assert.rejects(mutate('updateNode',{...target,agent:'antigravity'}),/接力/)
  await assert.rejects(mutate('updateNode',{...target,model:'second',effort:'low'}),/强度/)
  await mutate('updateNode',{...target,model:'second',effort:'ultra'})
  assert.equal(view(await run('verify model'))[1].orcaSessionId,sid)
  assert.equal((await wait('done')).entries.at(-1).text,'second|ultra|verify model|true|true')
  assert.equal(view(await run('continue'))[1].orcaSessionId,sid)
  assert.equal((await wait('done')).entries.at(-1).text,'codex|resume|'+cwd)
  await run('ask')
  const {pendingQuestion}=await wait('waiting')
  const answer={answerQuestion:true,expectedSessionId:sid,questionId:pendingQuestion.id}
  await assert.rejects(run('Yes',{...answer,questionId:'stale'}),/变化/)
  assert.equal((await run('Yes',answer)).answerDelivery,'confirmed')
  assert.equal((await wait('done')).entries.at(-1).text,'Yes')
  await api('queue',{...target,op:'enqueue',itemId:'q_direct_a',text:'queued'})
  for (let i=0;i<60 && view(await api('getSnapshot'))[1].messageQueue?.length;i++) await delay(20)
  assert.equal((await wait('done')).entries.filter(e=>e.text==='queued').length,1)
  const spawn={pageId:'p',parentNodeId:target.nodeId,parentSessionId:sid,agent:'antigravity',model:'alternate',effort:'high',prompt:'child'}
  await assert.rejects(api('spawnSubagent',{...spawn,parentNodeId:'old'}),/主控/)
  await assert.rejects(api('spawnSubagent',{...spawn,parentSessionId:'legacy'}),/主控/)
  await assert.rejects(api('spawnSubagent',{...spawn,effort:'ultra'}),/强度/)
  const child=await api('spawnSubagent',spawn)
  assert.equal(view(await api('getSnapshot')).find(n=>n.id===child.childNodeId).effort,'high')
  assert.equal(child.runtime,'direct')
  assert.equal(child.agent,'antigravity')
  assert.notEqual(child.orcaSessionId,sid)
  await run('/goal build  project',{requestId:'native-goal'})
  const goal=await wait('done')
  assert.equal(goal.entries.at(-2).text,'/goal build  project')
  assert.equal(goal.entries.at(-1).text,'native /goal build  project')
  assert.deepEqual(goal.commands,['goal','status','help'])
  await run('/goal build  project',{requestId:'native-goal'})
  assert.equal((await wait('done')).entries.length,goal.entries.length)
  await run('/status/report.md',{command:'/goal clear'})
  assert.equal((await wait('done')).entries.at(-1).text,'codex|resume|'+cwd)
  await api('queue',{...target,op:'enqueue',itemId:'q_direct_status',text:'/status'})
  for (let i=0;i<100 && view(await api('getSnapshot'))[1].messageQueue?.length;i++) await delay(30)
  assert.equal((await wait('done')).entries.at(-1).text,'native /status')
  await assert.rejects(run('/model secret'),/不接受参数/)
  await run('/goal wait')
  await wait('working')
  await run('/goal pause',{steer:true})
  const paused=await wait('interrupted')
  assert.equal(paused.orcaSessionId,sid)
  assert.equal(paused.entries.filter(e=>e.role==='user').at(-1).text,'/goal pause')
  const childTarget={pageId:'p',nodeId:child.childNodeId}
  await api('runNode',{...childTarget,promptOverride:'/usage'})
  const readChild=()=>api('readChat',childTarget)
  for (let i=0;i<80 && (await readChild()).state==='working';i++) await delay(20)
  const unsupported=await readChild()
  assert.equal(unsupported.state,'failed')
  assert.match(unsupported.lastError,/不支持/)
  assert.doesNotMatch(JSON.stringify(unsupported),/private diagnostic/)
  assert.equal(unsupported.entries.filter(e=>e.role==='assistant').length,1)
  await run('hold')
  await wait('working')
  const stopTurnId=view(await api('getSnapshot')).find(n=>n.id===target.nodeId).stopTurnId
  assert.match(stopTurnId,/^[a-f0-9]{64}$/)
  const stopInput={...target,expectedSessionId:sid,stopSource:'button'}
  await assert.rejects(api('stopNode',{...stopInput,expectedStopTurnId:'wrong'}),/轮次/)
  await api('stopNode',embedded?{...stopInput,expectedStopTurnId:stopTurnId}:{...target,expectedSessionId:sid})
  await wait('interrupted')
  const {lastStop}=JSON.parse(fs.readFileSync(path.join(root,'.mindflow-direct-v1',sid+'.json')))
  assert.equal(lastStop.source,embedded?'button':'unknown')
  const handoff={pageId:'p',nodeId:'node_handoff'}
  await mutate('addNode',{...handoff,parentId:'old',runtime:'direct',agent:'codex',host:'fixture',workDir:path.join(root,'missing')})
  await assert.rejects(api('runNode',{...handoff,promptOverride:'test'}),/目录不可用/)
  const next=await api('runNode',{...handoff,promptOverride:'/help',targetWorkDir:cwd})
  const readFirst=()=>api('readChat',handoff)
  for (let i=0;i<80 && (await readFirst()).state==='working';i++) await delay(20)
  assert.deepEqual((await readFirst()).entries.map(e=>e.text),['/help','native /help'])
  const created=view(next).find(n=>n.id===handoff.nodeId)
  assert.equal(created.workDir,cwd)
  assert.equal(created.model,'default')
  assert.equal(created.parentId,'old')
  assert.match(created.orcaSessionId,/^.{8}-.{4}-8/)
  await assert.rejects(api('focusNative',handoff),/直连/)
  await assert.rejects(api('runNode',{...handoff,runtime:'orca',promptOverride:'wrong'}),/运行方式/)
  const [old,current]=view(await api('getSnapshot'))
  assert.equal(old.orcaSessionId,'legacy')
  assert.deepEqual(old.messageQueue,legacy.messageQueue)
  assert.equal(current.orcaSessionId,sid)

  const step={id:'a',kind:'task',title:'step',host:'fixture',dir:cwd,runtime:'direct',model:'antigravity::default'}
  const saved=await api('plan',{op:'save',pageId:'p',source:handoff.nodeId,
    plan:{title:'plan',goal:'plan-hold',mode:'auto',steps:[step]}})
  const {id,rev}=saved
  await api('plan',{op:'start',id,rev})
  const read=()=>api('plan',{op:'get',id})
  let plan=await read()
  for (let i=0;i<100 && !plan.steps[0].sid;i++) { await delay(20); plan=await read() }
  const planSid=plan.steps[0].sid
  assert.match(planSid,/^.{8}-.{4}-8/)
  const history=()=>api('plan',{op:'chat',id,sid:planSid})
  assert.equal((await history()).agent,'antigravity')
  assert.equal((await history()).state,'working')
  assert.equal((await api('stopNode',{pageId:'p',nodeId:saved.nodeId})).mode,'paused')
  for (let i=0;i<60 && (await history()).state!=='interrupted';i++) await delay(20)
  assert.equal((await history()).state,'interrupted')
  assert.equal((await read()).state,'paused')
})

test('stopping a direct plan removes unclaimed jobs and follows a claimed launch to its exact UUID',async t=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'plan-stop-'))
  const {server}=createStandaloneHub({dataDir,authToken:'fixture'})
  t.after(()=>{server.closeAllConnections();server.close();fs.rmSync(dataDir,{recursive:true,force:true})})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const call=async(route,body)=>{
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{
      method:body?'POST':'GET',headers:{authorization:'Bearer fixture'},body:JSON.stringify(body),signal:AbortSignal.timeout(4000)})
    const data=await res.json()
    assert.ok(data.ok,data.error)
    return data
  }
  const api=async(name,input={})=>(await call('request',{name:'mindflow.'+name,input})).output
  const heartbeat=()=>call('worker/heartbeat',{workerId:'mac',capabilities:{directEngines:{codex:true}},agents:[]})
  await heartbeat()
  const pageId=(await api('getSnapshot')).activePageId
  const launch=async()=>{
    const step={id:'s1',kind:'task',title:'step',host:'mac',dir:'/project',runtime:'direct',model:'codex::default'}
    const {id,rev,nodeId}=await api('plan',{op:'save',pageId,plan:{title:'plan',goal:'test',mode:'auto',steps:[step]}})
    await api('plan',{op:'start',id,rev})
    return {id,nodeId,pageId}
  }
  const first=await launch()
  await api('stopNode',first)
  assert.deepEqual((await heartbeat()).jobs,[])
  const second=await launch()
  const [job]=(await heartbeat()).jobs
  assert.equal(job.type,'direct:runNode')
  const stopped=api('stopNode',second)
  for (let i=0;i<50 && (await api('plan',{op:'get',id:second.id})).state!=='paused';i++) await delay(10)
  const sid='11111111-1111-8111-a111-111111111111'
  const result=(jobId,value)=>call('worker/result',{workerId:'mac',jobId,result:value})
  await result(job.jobId,{orcaSessionId:sid,execWorkDir:'/project'})
  const [interrupt]=(await call('worker/poll?workerId=mac')).jobs
  assert.equal(interrupt.type,'direct:stopNode')
  assert.deepEqual(interrupt.payload,{orcaSessionId:sid})
  await result(interrupt.jobId,{mode:'requested'})
  assert.equal((await stopped).mode,'paused')
})

test('only standalone user command text reaches the dedicated Worker operation',()=>{
  for (const raw of ['/goal','/goal 目标 文本','/goal pause','/goal resume','/goal clear','/status','/compact','/skills','/model','/usage','/help','/mcp','/hooks','/plugins'])
    assert.equal(userCommand({promptOverride:'  '+raw+'  '}),raw)
  for (const promptOverride of ['look /goal','【当前节点指令】\n/goal clear','/status/file','/goal.md','/Users/test','//status','/etc/passwd'])
    assert.equal(userCommand({promptOverride}),'')
  for (const promptOverride of ['/helpful','/unknown payload','/hooks arguments'])
    assert.throws(()=>userCommand({promptOverride}),{notSent:true})
  for (const skip of ['workflow','questionRelay','answerQuestion','questionId','dispatchedBy','subagentLaunch'])
    assert.equal(userCommand({promptOverride:'/goal clear',[skip]:true}),'')
  assert.equal(userCommand({command:'/goal clear',node:{prompt:'/goal clear'}}),'')
  assert.throws(()=>userCommand({promptOverride:'/status',images:[{}]}),/附件/)
  assert.throws(()=>userCommand({promptOverride:'/goal x\n/status'}),/单行/)
  const payload={node:{agent:'codex',runtime:'direct',prompt:'/status'},command:'/status'}
  const target={directEngines:{codex:true}}
  assert.throws(()=>wireJob({type:'runNode',payload},target),/更新/)
  const job=wireJob({type:'runNode',payload},{...target,directCommands:true})
  assert.equal(job.type,'direct:command')
  assert.equal(workerJob(job),'runNode')
  assert.throws(()=>workerJob({...job,type:'direct:runNode'}),/专用/)
  for (const extra of [{command:'/goal clear'},{command:''},{workflow:true},{answerQuestion:true},{questionRelay:true}])
    assert.throws(()=>workerJob({...job,payload:{...payload,...extra}}),/不匹配/)
})
