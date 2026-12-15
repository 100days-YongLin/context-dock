import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {syncDesktopThreads} from '../mindflow-hub/team.mjs'

test('Desktop hooks isolate Orca, opt-in discovery and exact first prompt claims',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'mf-native-'))
  const old=process.env.HOME
  t.after(()=>{process.env.HOME=old;fs.rmSync(home,{force:true,recursive:true})})
  process.env.HOME=home
  const root=home+'/.codex/'
  fs.mkdirSync(root)
  const {nativeSessions,nativeAgents,nativeHistory,openDesktop,nativeDir}=await import('../mindflow-hub/codex-native.mjs?fixture')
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
  let copied
  await openDesktop({pages:[page]},{pageId:'p',nodeId:'n',prompt:'go'},async(cmd,args,text)=>{
    if (cmd.endsWith('pbcopy')) copied=text
    else assert.equal(args.at(-1),'codex://threads/new')
  })
  assert.match(copied,/reference/)
  assert.deepEqual(await nativeAgents(),[])
  await assert.rejects(nativeHistory(sid),/关联/)
  db('state_5',`UPDATE threads SET first_user_message='${copied.split('\n')[0]}' WHERE id='${id}'`)
  const agents=await nativeAgents()
  assert.equal(agents[0].state,'working')
  assert.equal(syncDesktopThreads(page,agents,'other'),false)
  assert.equal(syncDesktopThreads(page,agents,'local'),true)
  assert.equal(n.orcaSessionId,sid)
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
  for(const state of ['working','failed','interrupted','done']){
    const agent={orcaSessionId:sid,agent:node.agent,nativeTurn:'r',state,lastError:'error',lastAssistantMessage:'summary',
      nativeClaim:{host:'mac',pageId:'p',nodeId:'d',expires:Date.now()+30000}}
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/worker/heartbeat',{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({workerId:'mac',agents:[agent]})})
    assert.deepEqual((await res.json()).desktopIds,[sid])
    const n=buildSnapshot().pages[0].nodes[0]
    assert.equal(n.liveState,state)
    assert.equal(n.outputs.length,state==='done'?1:0)
  }
})
