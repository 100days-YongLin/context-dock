import {fixtureCatalog} from './direct-device-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {execFileSync} from 'node:child_process'
import {setTimeout as delay} from 'node:timers/promises'

// Exercise the real local scheduler, session store, MCP stdio and locks. Only
// the CLI transport is replaced, in a temporary copy with an isolated HOME.
async function standalone(t) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf-local-direct-')))
  const saved={...process.env}
  let dashboard
  t.after(()=>{
    dashboard?.stopDashboardServer()
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env,saved)
    fs.rmSync(home,{recursive:true,force:true})
  })
  const src=path.join(home,'src'),root=path.join(home,'vault'),cwd=path.join(home,'unregistered project')
  for (const dir of [src,root,cwd]) fs.mkdirSync(dir)
  const plugin=new URL('../context-dock-plugin/src/',import.meta.url)
  for (const name of fs.readdirSync(plugin).filter(f=>f.endsWith('.mjs')))
    fs.copyFileSync(new URL(name,plugin),path.join(src,name))
  fixtureCatalog(src)
  fs.writeFileSync(path.join(src,'direct-provider.mjs'),`
    import fs from 'node:fs'
    export const directCapabilities=()=>({codex:true,antigravity:true})
    export async function runProvider({cwd,prompt,agent,providerId,model,browserPrompt,vaultDir,effort,onSession,onQuestion,onEvent,signal,command,onCommands,onSteer}) {
      await onCommands(['goal','help','status'])
      if (command) {
        if (prompt) throw Error('command leaked to prompt')
        onEvent({kind:'message',role:'assistant',text:'native '+command})
        return
      }
      fs.appendFileSync(cwd+'/calls',JSON.stringify([agent,providerId,model])+'\\n')
      onSession(providerId || 'private-id')
      if (prompt==='fixture steering') {
        const close=onSteer({available:()=>!signal.aborted,send:async text=>{
          fs.appendFileSync(cwd+'/steers',JSON.stringify(text)+'\\n')
        }})
        await new Promise(resolve=>signal.addEventListener('abort',resolve))
        await close?.()
        return
      }
      if (prompt==='hold' || prompt.includes('wait-until-stop')) return new Promise(resolve=>signal.addEventListener('abort',resolve))
      const text=prompt==='verify local'?[model,effort,browserPrompt,!!vaultDir,!!providerId].join('|'):prompt==='approve'?await onQuestion({title:'Continue?',options:['No','Yes']}):'ok'
      const receipt=prompt.match(/MF_[a-f0-9]+ PASS/)?.[0]
      onEvent({kind:'message',role:'assistant',text:receipt?agent+' done\\n'+receipt:text})
    }`)
  Object.assign(process.env,{HOME:home,PATH:'/usr/bin:/bin',CONTEXT_DOCK_VAULT:root,ORCA_CLI_COMMAND:path.join(home,'missing'),
    CONTEXT_DOCK_DISABLE_ORCA_DB:'1',MINDFLOW_DIRECT_TIMEOUT_MS:'5000'})
  assert.equal(os.homedir(),home)
  const core=await import(pathToFileURL(path.join(src,'mindflow-core.mjs')))
  dashboard=await import(pathToFileURL(path.join(src,'dashboard-server.mjs')))
  const {url}=await dashboard.ensureDashboardServer({preferredPort:0})
  async function api(action,input) {
    const response=await fetch(url+'/api/request',{method:'POST',headers:{origin:url,'content-type':'application/json'},
      body:JSON.stringify({name:'mindflow.'+action,input})})
    const result=await response.json()
    if (!result.ok) throw Error(result.error)
    return result.output
  }
  const mutate=(op,payload)=>api('mutate',{op,...payload})
  return {home,src,root,cwd,core,mutate,api}
}

test('standalone local dual-engine graph, approvals, MCP identity and legacy sessions',async t=>{
  const {home,src,root,cwd,core,mutate,api}=await standalone(t)
  const legacy={id:'old',host:'local',agent:'codex',orcaSessionId:'old-session',title:'legacy',outputs:[],inputs:[]}
  fs.writeFileSync(path.join(root,'mindflow.json'),JSON.stringify({activePageId:'old',pages:[{id:'old',nodes:[legacy]}]}))
  const initial=await mutate('addPage',{workDir:cwd})
  assert.deepEqual(initial.catalog.hosts[0].directEngines,{codex:true,antigravity:true})
  const page=initial.pages.at(-1)
  assert.equal(page.nodes[0].runtime,'direct')
  const ids={pageId:page.id,nodeId:page.nodes[0].id}
  const run=(promptOverride,opts)=>api('runNode',{...ids,runtime:page.nodes[0].runtime,promptOverride,...opts})
  const chat=()=>api('readChat',ids)
  async function wait(state) {
    for (let i=0;i<150;i++) {
      const data=await chat()
      if (data.state===state) return data
      await delay(15)
    }
    assert.fail('Missing '+state)
  }
  const bad=await mutate('addNode',{pageId:page.id,runtime:'direct',agent:'antigravity',workDir:path.join(home,'missing')})
  const nodeId=bad.pages.at(-1).nodes.at(-1).id
  await assert.rejects(core.runOrSteerMindflowNode(root,{pageId:page.id,nodeId,promptOverride:'invalid'}),/目录不可用/)
  await mutate('deleteNode',{pageId:page.id,nodeId})
  await assert.rejects(run('wrong runtime',{runtime:'orca'}),/运行方式/)
  await assert.rejects(api('runNode',{pageId:'old',nodeId:'old',runtime:'direct',promptOverride:'wrong'}),/运行方式/)
  const first=await run('start',{requestId:'initial-launch'})
  const sid=first.pages.at(-1).nodes[0].orcaSessionId
  assert.match(sid,/^[a-f0-9]{8}-[a-f0-9]{4}-8/)
  assert.equal((await wait('done')).entries.at(-1).text,'ok')
  await run('approve',{requestId:'approval-turn'})
  const pending=(await wait('waiting')).pendingQuestion
  const answer={answerQuestion:true,expectedSessionId:sid,questionId:pending.id}
  await assert.rejects(run('Yes',{...answer,questionId:'old'}),/直连审批已过期或不匹配，未授权/)
  await assert.rejects(run('Yes',{...answer,questionId:undefined}),/刷新/)
  assert.equal((await chat()).pendingQuestion.id,pending.id)
  assert.equal((await run('No',answer)).answerDelivery,'confirmed')
  assert.equal((await wait('done')).entries.at(-1).text,'No')
  await run('approve',{requestId:'approval-turn'})
  assert.equal((await chat()).state,'done')
  await assert.rejects(mutate('updateNode',{...ids,runtime:'orca'}),/新建/)
  await run('hold')
  await delay(30)
  await assert.rejects(run('duplicate'),/待发|忙|派发/)
  await api('stopNode',{...ids,expectedSessionId:sid})
  await wait('interrupted')
  const mcp=(name,args)=>JSON.parse(execFileSync(process.execPath,[path.join(src,'mcp-server.mjs')],{
    cwd,env:{HOME:home,PATH:process.env.PATH,CONTEXT_DOCK_VAULT:root,ORCA_CLI_COMMAND:process.env.ORCA_CLI_COMMAND,CONTEXT_DOCK_DISABLE_ORCA_DB:'1',CONTEXT_DOCK_SESSION_ID:sid,ORCA_AGENT_SESSION_ID:'11111111-1111-4111-8111-111111111111'},
    input:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})+'\n',
    encoding:'utf8',timeout:12000
  }))
  assert.ok(mcp('get_active_context',{cwd}).result.content[0].text.includes('structured-agent-session-'+sid))
  assert.ok(mcp('record_task_output',{title:'demo',summary:'done'}).result)
  const spawned=mcp('spawn_subagent_task',{title:'child',prompt:'continue',model:'antigravity'})
  assert.ok(spawned.result,spawned.error?.message)
  const snapshot=await api('getSnapshot',{})
  const [parent,child]=snapshot.pages.at(-1).nodes
  assert.equal(parent.outputs.at(-1).title,'demo')
  assert.equal(child.parentId,parent.id)
  assert.equal(child.runtime,'direct')
  assert.equal(child.agent,'antigravity')
  assert.equal(child.liveState,'done')
  const delegate={role:child.id,prompt:'follow up',steer:true,requestId:'child-follow-up'}
  for (let i=0;i<2;i++) {
    const reply=mcp('dispatch_to_child_agent',delegate)
    assert.ok(reply.result,reply.error?.message)
    assert.equal(JSON.parse(reply.result.content[0].text).runtime,'direct')
  }
  const read=mcp('read_child_agent',{role:child.id})
  assert.equal(JSON.parse(read.result.content[0].text).entries.filter(e=>e.role==='user').length,2)
  assert.doesNotMatch(JSON.stringify(snapshot),/private-id/)
  assert.deepEqual(core.readMindflowRaw(root).pages[0].nodes[0],legacy)
  assert.deepEqual(fs.readFileSync(path.join(cwd,'calls'),'utf8').trim().split('\n').map(s=>JSON.parse(s)),[
    ['codex',null,''],['codex','private-id',''],['codex','private-id',''],['antigravity',null,''],['antigravity','private-id','']
  ])
  const childIds={pageId:page.id,nodeId:child.id,runtime:child.runtime}
  await api('runNode',{...childIds,promptOverride:'approve',requestId:'child-approval'})
  const childHistory=()=>api('readChat',childIds)
  for (let i=0;i<100 && !(await childHistory()).pendingQuestion;i++) await delay(15)
  const question=JSON.parse(mcp('read_child_agent',{role:child.id}).result.content[0].text)
  assert.ok(question.questionId)
  assert.equal(question.runtime,'direct')
  const reply=mcp('dispatch_to_child_agent',{role:child.id,questionId:question.questionId,prompt:'No'})
  assert.equal(JSON.parse(reply.result.content[0].text).answerDelivery,'confirmed')
  for (let i=0;i<100 && (await childHistory()).state!=='done';i++) await delay(15)
  assert.equal((await childHistory()).entries.at(-1).text,'No')
})

test('local plans keep old runtimes and use direct engines for explicit steps, chat and stop',async t=>{
  const {cwd,api,mutate}=await standalone(t)
  const page=(await mutate('addPage',{workDir:cwd})).pages.at(-1)
  const pageId=page.id
  const plan=input=>api('plan',input)
  const create=steps=>plan({op:'save',pageId,plan:{title:'plan',goal:'demo',mode:'auto',steps}})
  const start=({id,rev})=>plan({op:'start',id,rev})
  const step={id:'s1',kind:'task',title:'first',dir:cwd,host:'local',model:'codex::gpt-6-sol'}
  const legacy=await create([step])
  await assert.rejects(start(legacy),/Orca/)
  assert.equal(fs.existsSync(path.join(cwd,'calls')),false)
  const first={...step,runtime:'direct',model:'codex::default'}
  const next={...first,id:'s2',title:'second',model:'antigravity::default',deps:[{id:first.id}],prompt:'wait-until-stop'}
  const draft=await create([first,next])
  await start(draft)
  const id=draft.id
  const until=async read=>{
    for (let i=0;i<240;i++) {
      const value=await read()
      if (value) return value
      await delay(50)
    }
    assert.fail('plan transition timed out')
  }
  const active=await until(async()=>{
    const result=await plan({op:'get',id})
    return result.steps[1].state==='running' && result
  })
  assert.equal(active.steps[0].result,'codex done')
  const history=await plan({op:'chat',id,stepId:'s1'})
  assert.equal(history.orcaSessionId,active.steps[0].sid)
  assert.match(history.entries.at(-1).text,/codex done/)
  const snapshot=await api('getSnapshot',{})
  const child=snapshot.pages.find(p=>p.id===pageId).nodes.find(n=>n.parentPlanId===id)
  assert.equal(child.runtime,'direct')
  assert.equal(child.liveState,'working')
  assert.equal(child.orcaSessionId,active.steps[1].sid)
  assert.equal((await api('stopNode',{pageId,nodeId:draft.nodeId})).mode,'paused')
  await until(async()=>(await plan({op:'chat',id,stepId:'s2'})).state==='interrupted')
  assert.equal((await plan({op:'get',id})).state,'paused')
  assert.deepEqual(fs.readFileSync(path.join(cwd,'calls'),'utf8').trim().split('\n').map(s=>JSON.parse(s)),
    [['codex',null,''],['antigravity',null,'']])
})

test('local Dashboard routes raw commands, keeps paths, context and delegated text ordinary',async t=>{
  const {cwd,api,mutate}=await standalone(t)
  const page=(await mutate('addPage',{runtime:'direct',agent:'codex',workDir:cwd})).pages.at(-1)
  const ids={pageId:page.id,nodeId:page.nodes[0].id}
  const run=(promptOverride,extra)=>api('runNode',{...ids,promptOverride,...extra})
  const history=async()=>{
    for (let i=0;i<100;i++) {
      const chat=await api('readChat',ids)
      if (chat.state==='done') return chat
      await delay(15)
    }
    assert.fail('no reply')
  }
  const first=await run('/help')
  const sid=first.pages.at(-1).nodes[0].orcaSessionId
  const chat=await history()
  assert.deepEqual(chat.commands,['goal','help','status'])
  assert.deepEqual(chat.entries.map(e=>e.text),['/help','native /help'])
  await mutate('addNode',{pageId:page.id,parentId:ids.nodeId,title:'/goal clear'})
  await run('/goal build  feature')
  assert.equal((await history()).entries.at(-1).text,'native /goal build  feature')
  await run('/goal/notes.md',{command:'/goal clear'})
  assert.equal((await history()).entries.at(-1).text,'ok')
  await run('【上游】\n/status')
  assert.equal((await history()).entries.at(-1).text,'ok')
  await api('queue',{...ids,op:'enqueue',itemId:'q_command01',text:'/status'})
  await api('queue',{...ids,op:'sendNow',itemId:'q_command01'})
  assert.equal((await history()).entries.at(-1).text,'native /status')
  const child=await api('spawnSubagent',{pageId:page.id,parentSessionId:sid,prompt:'/goal clear',model:'antigravity'})
  const readChild=()=>api('readChat',{pageId:page.id,nodeId:child.childNodeId})
  for (let i=0;i<80 && (await readChild()).state==='working';i++) await delay(20)
  assert.equal((await readChild()).entries.at(-1).text,'ok')
})

test('local forceCatalog is read only and direct changes apply to the next turn on the original session',async t=>{
  const {root,cwd,mutate,api}=await standalone(t)
  const page=(await mutate('addPage',{runtime:'direct',agent:'codex',model:'first',effort:'low',workDir:cwd})).pages.at(-1)
  const ids={pageId:page.id,nodeId:page.nodes[0].id}
  const update=fields=>mutate('updateNode',{...ids,...fields})
  await assert.rejects(update({model:'second'}),/未列出/)
  const file=path.join(root,'mindflow.json'),before=fs.readFileSync(file,'utf8')
  const snap=await api('getSnapshot',{forceCatalog:true,host:'local'})
  assert.equal(snap.catalog.hosts[0].directModels.codex[1].id,'second')
  assert.equal(fs.readFileSync(file,'utf8'),before)
  assert.ok(!fs.existsSync(path.join(cwd,'calls')))
  const run=promptOverride=>api('runNode',{...ids,promptOverride})
  const started=await run('hold')
  const sid=started.pages.at(-1).nodes[0].orcaSessionId
  const edited=(await update({model:'second',effort:'ultra'})).pages.at(-1).nodes[0]
  assert.equal(edited.orcaSessionId,sid)
  assert.equal(edited.launchedModel,'first')
  assert.equal(edited.model,'second')
  await api('stopNode',{...ids,expectedSessionId:sid})
  for (let i=0;i<100 && (await api('readChat',ids)).state==='working';i++) await delay(15)
  assert.equal((await run('verify local')).pages.at(-1).nodes[0].orcaSessionId,sid)
  for (let i=0;i<100 && (await api('readChat',ids)).state==='working';i++) await delay(15)
  assert.equal((await api('readChat',ids)).entries.at(-1).text,'second|ultra|verify local|true|true')
})

for (const agent of ['antigravity','codex']) test('local '+agent+' steers the leased turn without a second launch',async t=>{
  const {api,mutate,cwd}=await standalone(t)
  const page=(await mutate('addPage',{workDir:cwd})).pages.at(-1)
  const task={pageId:page.id,nodeId:page.nodes[0].id}
  await mutate('updateNode',{...task,agent,runtime:'direct',model:'default'})
  const node=s=>s.pages.at(-1).nodes[0]
  const run=input=>api('runNode',{...task,runtime:'direct',...input})
  const first=node(await run({promptOverride:'start',requestId:'start'}))
  const sid=first.orcaSessionId
  const snap=async()=>node(await api('getSnapshot',{}))
  for(let i=0;i<80 && (await snap()).liveState==='working';i++) await delay(15)
  await run({promptOverride:'fixture steering',requestId:'turn'})
  const active=await snap()
  assert.ok(active.steerTurnId)
  const pin={expectedTurnId:active.steerTurnId,expectedSessionId:sid}
  const send={...pin,steer:true,requestId:'pc:one',promptOverride:'adjust'}
  try {
    for(const bad of [{expectedTurnId:'stale'},{expectedSessionId:'other'},{steer:false},{steer:'true'},{forceNewLaunch:true}])
      await assert.rejects(run({...send,...bad}))
    if(agent==='antigravity') await assert.rejects(run({...send,expectedTurnId:undefined}))
    await run(send)
    await run(send)
    await assert.rejects(run({...send,promptOverride:'changed'}))
    const add=await api('queue',{...task,op:'enqueue',itemId:'q_steer_local',text:'queued'})
    const queued=node(add.snapshot)
    const now={...task,...pin,op:'sendNow',itemId:'q_steer_local',expectedQueueRevision:queued.queueRevision}
    if(agent==='antigravity') for(const key of ['expectedSessionId','expectedTurnId','expectedQueueRevision'])
      await assert.rejects(api('queue',{...now,[key]:undefined}))
    await assert.rejects(api('queue',{...now,expectedQueueRevision:0}))
    await assert.rejects(api('queue',{...now,expectedTurnId:'old'}))
    const result=node((await api('queue',now)).snapshot)
    assert.equal(result.orcaSessionId,sid)
    assert.equal(result.messageQueue?.length || 0,0)
    assert.equal(fs.readFileSync(path.join(cwd,'calls'),'utf8').trim().split('\n').length,2)
    assert.deepEqual(fs.readFileSync(path.join(cwd,'steers'),'utf8').trim().split('\n').map(JSON.parse),['adjust','queued'])
  } finally { await api('stopNode',{...task,expectedSessionId:sid}) }
})

for(const op of ['resume','sendNow'])test('local stopped turn retains a merged queue until '+op,async t=>{
  const {api,mutate,cwd}=await standalone(t)
  const page=(await mutate('addPage',{workDir:cwd})).pages.at(-1)
  const task={pageId:page.id,nodeId:page.nodes[0].id}
  await mutate('updateNode',{...task,agent:'codex',runtime:'direct',model:'default'})
  const node=s=>s.pages.at(-1).nodes[0]
  const snap=async()=>node(await api('getSnapshot',{}))
  const first=node(await api('runNode',{...task,runtime:'direct',promptOverride:'wait-until-stop'}))
  const target={...task,expectedSessionId:first.orcaSessionId}
  const queue=(op,extra)=>api('queue',{...target,op,...extra})
  for(const text of ['first','second'])await queue('enqueue',{text})
  await api('stopNode',target)
  for(let i=0;i<80 && (await snap()).liveState!=='interrupted';i++)await delay(20)
  const stopped=await snap()
  assert.equal(stopped.liveState,'interrupted')
  assert.equal(stopped.queuePaused,true)
  const merged=node((await queue('merge',{expectedQueueRevision:stopped.queueRevision})).snapshot)
  assert.equal(merged.queuePaused,true)
  assert.deepEqual(merged.messageQueue.map(q=>q.text),['first\n\nsecond'])
  await assert.rejects(queue(op,{itemId:merged.messageQueue[0].id,expectedQueueRevision:stopped.queueRevision}),/队列|轮次/)
  assert.equal((await snap()).queuePaused,true)
  await queue(op,{expectedQueueRevision:merged.queueRevision,...(op==='sendNow' && {itemId:merged.messageQueue[0].id})})
  for(let i=0;i<120 && (await snap()).messageQueue.length;i++)await delay(35)
  assert.equal((await snap()).messageQueue.length,0)
  const history=await api('readChat',target)
  assert.equal(history.entries.filter(e=>e.role==='user' && e.text==='first\n\nsecond').length,1)
  assert.equal(fs.readFileSync(path.join(cwd,'calls'),'utf8').trim().split('\n').length,2)
})
