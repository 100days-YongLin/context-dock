import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {syncDesktopThreads} from '../mindflow-hub/team.mjs'

test('Desktop hooks isolate Orca, opt-in discovery and explicit import',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'mf-native-'))
  const old=process.env.HOME
  t.after(()=>{process.env.HOME=old;fs.rmSync(home,{force:true,recursive:true})})
  process.env.HOME=home
  const root=home+'/.codex/'
  fs.mkdirSync(root)
  const registry=await import('../mindflow-hub/codex-native.mjs?fixture')
  const {nativeSessions,nativeAgents,nativeHistory,openDesktop,nativeDir}=registry
  assert.equal(nativeDir,root+'mindflow')
  const db=(name,sql)=>execFileSync('sqlite3',[root+name+'.sqlite',sql])
  const id=randomUUID(),sid='codex-native:'+id
  db('state_5',`CREATE TABLE threads(id,name,title,cwd,model,updated_at_ms,created_at_ms,originator,source,archived,first_user_message);
    INSERT INTO threads VALUES('${id}',null,'Web','/demo','gpt',1,${Date.now()},'Codex Desktop','vscode',0,'other'),
    ('${randomUUID()}',null,'private','/demo','gpt',1,1,'orca_desktop','vscode',0,'');`)
  db('thread_history_1',`CREATE TABLE thread_turns(thread_id,turn_id,status,started_at,completed_at,duration_ms,error_json,rollout_ordinal);
    INSERT INTO thread_turns VALUES('${id}','r','inProgress',1,null,1200,null,1);
    CREATE TABLE thread_items(thread_id,rollout_ordinal,item_type,item_json,turn_id TEXT DEFAULT 'r');
    INSERT INTO thread_items(thread_id,rollout_ordinal,item_type,item_json) VALUES('${id}',1,'userMessage','{"content":[{"type":"text","text":"go"}]}'),
      ('${id}',2,'mcpToolCall','{"tool":"chrome","arguments":"private"}'),
      ('${id}',3,'agentMessage','{"text":"finished"}');`)
  assert.deepEqual((await nativeSessions()).map(x=>x.orcaSessionId),[sid])
  const run=(script,env,input)=>execFileSync(process.execPath,['scripts/'+script+'.mjs'],{env:{...env,HOME:home},input})
  const hooks=root+'hooks.json'
  fs.writeFileSync(hooks,JSON.stringify({hooks:{Stop:[{hooks:[{command:'orca-agent-hook-form=2'}]}]}}))
  for(let i=0;i<2;i++) run('install-codex-hooks')
  const list=JSON.parse(fs.readFileSync(hooks)).hooks.Stop
  assert.equal(list.length,2)
  assert.equal(list[0].hooks[0].command,'orca-agent-hook-form=2')
  const event=JSON.stringify({hook_event_name:'UserPromptSubmit',session_id:id,prompt:'private'})
  run('codex-hook',{ORCA_PANE_KEY:''},event)
  assert.equal(fs.existsSync(nativeDir),false)
  run('codex-hook',{},event)
  const file=nativeDir+'/'+id+'.event'
  assert.equal(JSON.parse(fs.readFileSync(file)).status,'working')
  assert.doesNotMatch(fs.readFileSync(file,'utf8'),/private/)
  fs.unlinkSync(file)
  const n={id:'n',title:'浏览器',agent:'codex-native',host:'local',inputs:[{title:'资料',content:'reference'}]}
  const page={id:'p',nodes:[n]}
  await openDesktop({pages:[page]},{pageId:'p',nodeId:'n'},async(cmd,args)=>{
    assert.equal(cmd,'/usr/bin/open')
    assert.equal(args.at(-1),'codex://threads/new')
  })
  assert.deepEqual(await nativeAgents(),[])
  await assert.rejects(nativeHistory(sid),/关联/)
  await registry.authorizeImport(sid)
  n.orcaSessionId=sid
  assert.equal((await nativeAgents())[0].state,'working')
  const chat=await nativeHistory(sid)
  assert.equal(chat.entries[1].name,'chrome')
  assert.equal(chat.entries[0].text,'go')
  assert.doesNotMatch(JSON.stringify(chat),/private/)
  for(const [status,expected] of [['failed','failed'],['interrupted','interrupted'],['completed','done']]){
    db('thread_history_1',`UPDATE thread_turns SET status='${status}',completed_at=3,error_json='{"message":"failure"}'`)
    const result=await nativeHistory(sid)
    assert.equal(result.state,expected)
    if(status==='failed') assert.equal(result.entries.at(-1).kind,'error')
    syncDesktopThreads(page,await nativeAgents(),'local')
  }
  assert.equal(n.outputs[0].summary,'finished')
  assert.equal(syncDesktopThreads(page,await nativeAgents(),'local'),false)
  const {runCodex,stopCodex}=await import('../mindflow-hub/codex-exec.mjs')
  const binary=home+'/mock-codex'
  const thread=randomUUID()
  const out=home+'/calls'
  fs.writeFileSync(binary,String.raw`#!/usr/bin/env node
const fs=require('fs')
const args=process.argv.slice(2)
const text=fs.readFileSync(0,'utf8')
const emit=e=>console.log(JSON.stringify(e))
fs.appendFileSync(${JSON.stringify(out)},JSON.stringify({args,text,orca:process.env.ORCA_PANE_KEY})+'\n')
process.on('SIGINT',()=>{fs.writeFileSync('signal','SIGINT');process.exit(130)})
if(text.includes('early')) process.exit(1)
emit({type:'thread.started',thread_id:args[1]==='resume'?args[2]:'${thread}'})
if(text.includes('waitForStop')) setInterval(()=>{},500)
else if(text.includes('crash')) process.exitCode=9
else if(text.includes('badTurn')) emit({type:'turn.failed',error:{message:'failed mock'}})
else {emit({type:'item.completed',item:{type:'agent_message',text:'answer'}});emit({type:'turn.completed'})}
`,{mode:0o700})
  const node={...n,orcaSessionId:'',effort:'medium',model:'gpt-first'}
  const runTurn=async prompt=>{
    const {promise,resolve}=Promise.withResolvers()
    const result=await runCodex({node:{...node,prompt},workDir:home},{binary,registry,vaultDir:home,notify:resolve})
    assert.equal(result.orcaSessionId,'codex-native:'+thread)
    node.orcaSessionId=result.orcaSessionId
    if(prompt==='waitForStop'){
      assert.equal((await nativeHistory(node.orcaSessionId)).state,'working')
      await assert.rejects(runCodex({node,workDir:home},{binary,registry}),/运行|执行/)
      assert.ok(stopCodex({nodeId:n.id,orcaSessionId:node.orcaSessionId}))
    }
    await promise
    return (await nativeHistory(node.orcaSessionId)).state
  }
  await assert.rejects(runTurn('early'),/未完成/)
  assert.equal(await runTurn('first'),'done')
  assert.equal((await nativeHistory(node.orcaSessionId)).entries.at(-1).text,'answer')
  Object.assign(node,{effort:'high',model:'gpt-next'})
  assert.equal(await runTurn('second'),'done')
  const [,first,second]=fs.readFileSync(out,'utf8').trim().split('\n').map(line=>JSON.parse(line))
  assert.deepEqual(first.args.slice(0,3),['exec','-C',home])
  assert.ok(first.args.includes('--json'))
  assert.match(first.text,/reference/)
  assert.equal(first.orca,undefined)
  assert.deepEqual(second.args.slice(0,3),['exec','resume',thread])
  assert.equal(second.args[second.args.indexOf('-m')+1],'gpt-next')
  assert.equal(second.args[second.args.indexOf('-c')+1],'model_reasoning_effort=high')
  assert.equal(await runTurn('waitForStop'),'interrupted')
  assert.equal(fs.readFileSync(home+'/signal','utf8'),'SIGINT')
  assert.equal(await runTurn('badTurn'),'failed')
  assert.equal(await runTurn('crash'),'failed')
})
test('desktop task controls keep Orca as the default and provide a dedicated opener',()=>{
  const html=fs.readFileSync('mindflow-hub/public/index.html','utf8')
  assert.match(html,/id="task-runtime"[\s\S]*?value="orca"[\s\S]*?value="codex-native"/)
  assert.match(html,/data-action="open-desktop"/)
  assert.match(html,/id="desktop-session"/)
})

test('Hub binds the matching desktop worker, preserves failed turns and archives final summaries only',async t=>{
  const {createStandaloneHub}=await import('../mindflow-hub/server.mjs')
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'desktop-hub-'))
  const node={id:'d',agent:'codex-native',host:'mac',title:'Browser',inputs:[],outputs:[]}
  fs.writeFileSync(dataDir+'/hub-state.json',JSON.stringify({pages:[{id:'p',title:'Demo',nodes:[node]}],activePageId:'p'}))
  const {server,buildSnapshot}=createStandaloneHub({dataDir,authToken:'',botFetch:()=>assert.fail('unexpected network')})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>{server.close();server.closeAllConnections();fs.rmSync(dataDir,{recursive:true,force:true})})
  const sid='codex-native:'+randomUUID()
  const api=async(route,body)=>{
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{
      method:body?'POST':'GET',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(4000)})
    return res.json()
  }
  const ids={pageId:'p',nodeId:'d'}
  const beat=agents=>api('worker/heartbeat',{workerId:'mac',capabilities:{codexExec:true},agents})
  await beat([])
  const dispatch=async(resume)=>{
    const pending=api('request',{name:'mindflow.runNode',input:{...ids,promptOverride:'test'}})
    const {jobs:[job]}=await api('worker/poll?workerId=mac')
    assert.equal(job.payload.modelChanged,false)
    if(resume){
      assert.equal(job.payload.node.orcaSessionId,sid)
      assert.equal(job.payload.node.effort,'high')
      assert.equal(job.payload.node.model,'gpt-6.2-sol')
    }
    await api('worker/result',{jobId:job.jobId,result:{workerId:'mac',orcaSessionId:sid}})
    assert.equal((await pending).output.pages[0].nodes[0].orcaSessionId,sid)
  }
  await dispatch(false)
  for(const state of ['working','failed','interrupted','done']){
    const agent={orcaSessionId:sid,agent:node.agent,nativeTurn:'r',state,lastError:'error',lastAssistantMessage:'summary'}
    assert.deepEqual((await beat([agent])).desktopIds,[sid])
    const n=buildSnapshot().pages[0].nodes[0]
    assert.equal(n.liveState,state)
    assert.equal(n.outputs.length,state==='done'?1:0)
  }
  await api('request',{name:'mindflow.mutate',input:{...ids,op:'updateNode',model:'gpt-6.2-sol',effort:'high'}})
  await dispatch(true)
  const queued=await api('request',{name:'mindflow.queue',input:{...ids,op:'enqueue',text:'queued'}})
  assert.equal(queued.ok,true)
  assert.equal(buildSnapshot().pages[0].nodes[0].messageQueue.length,1)
  await beat([{orcaSessionId:sid,agent:node.agent,state:'done',updatedAt:Date.now()+1}])
  const {jobs:[job]}=await api('worker/poll?workerId=mac')
  assert.equal(job.payload.node.orcaSessionId,sid)
  assert.match(job.payload.node.prompt,/queued/)
  await api('worker/result',{jobId:job.jobId,result:{workerId:'mac',orcaSessionId:sid}})
  assert.equal(buildSnapshot().pages[0].nodes[0].messageQueue.length,0)
})
