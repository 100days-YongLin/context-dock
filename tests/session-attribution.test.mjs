import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {randomUUID} from 'node:crypto'
import {extractParentOrcaSessionId, indexOrca} from '../context-dock-plugin/src/orca-index.mjs'
import {resolveCallerSessionId} from '../context-dock-plugin/src/team-tools.mjs'

const a=randomUUID(), b=randomUUID()
test('stale agent list needs positive journal evidence, with grace for newly sent messages',async()=>{
  const idle={hasChatState:true,activeTurn:false,lastRole:'assistant'}
  const state=async(meta,updatedAt=Date.now())=>(await indexOrca([],[{orcaSessionId:a,state:'working',updatedAt}],[],new Map([[a,meta]]))).agents[0].state
  const then=Date.now()-6000
  assert.equal(await state(idle),'working')
  assert.equal(await state({...idle,lastActivityAt:then,fetchedAt:then},then+501),'working')
  assert.equal(await state({...idle,lastActivityAt:Date.now()},Date.now()),'working')
  assert.equal(await state({...idle,lastActivityAt:then},then+500),'done')
  for (const field of ['activeTurn','hasPendingQueue','hasRunningTool']) assert.equal(await state({...idle,[field]:true}),'working')
  assert.equal(await state({lastRole:'assistant'}),'working')
  assert.equal(await state({...idle,lastRole:'user'}),'working')
  assert.equal(await state({...idle,lastRole:'user',lastActivityAt:Date.now()},0),'working')
  assert.equal(await state({...idle,lastRole:'user'},0),'done')
  assert.equal(await state({...idle,lastRole:null},0),'idle')
})

test('fresh journal settles a refocused session but protects recent dispatches and older cached reads',async()=>{
  const cliAt=Date.now()-10000
  const journal={hasChatState:true,lastRole:'assistant',activeTurn:false,lastTurnState:'completed',
    lastActivityAt:cliAt-8270000,fetchedAt:cliAt}
  const read=async(state,meta={},updatedAt=cliAt)=>(await indexOrca([],[{orcaSessionId:a,state,updatedAt}],[],
    new Map([[a,{...journal,...meta}]]))).agents[0].state
  for (const state of ['working','waiting','blocked']) {
    assert.equal(await read(state),'done')
    assert.equal(await read(state,{fetchedAt:cliAt-1}),state)
    assert.equal(await read(state,{fetchedAt:Date.now()},Date.now()-100),state)
    assert.equal(await read(state,{lastTurnState:'running'}),state)
    for (const flag of ['activeTurn','hasRunningTool','hasPendingQueue']) assert.equal(await read(state,{[flag]:true}),'done')
  }
  for (const state of ['idle','done']) {
    assert.equal(await read(state,{activeTurn:true,lastTurnState:'running'}),'working')
    assert.equal(await read(state,{hasRunningTool:true,lastTurnState:null}),'working')
    for (const lastTurnState of ['completed','interrupted','failed','cancelled'])
      assert.equal(await read(state,{activeTurn:true,lastTurnState}),lastTurnState==='failed'?'failed':state)
  }
})

test('lineage accepts early dispatch but rejects replies, status, self and mail after human tasks',async()=>{
  const seed='【本节点挂载的输入上下文】\n'+'资料'.repeat(900)
  const mail=(type,subject='Review')=>'──── From: ORCA_SESSION_ID:'+a+' (orca_session_id:'+a+') ('+type+') ────\nSubject: '+subject
  for (const marker of [
    "Your coordinator's Orca session ID is: orca_session_id:"+a,
    '【来自上级主控「Design」 (orca_session_id:'+a+') · 按角色「Review」委派】',
    '上级主控节点：「Design」 (orca_session_id:'+a+')'
  ]) assert.equal(extractParentOrcaSessionId(seed+'\n'+marker,b),a)
  assert.equal(extractParentOrcaSessionId(seed+'\n<<<MF_MSG>>>\n'+mail('question'),b),a)
  for (const type of ['status','reply','worker_done']) assert.equal(extractParentOrcaSessionId(mail(type),b),'')
  assert.equal(extractParentOrcaSessionId(mail('question','rE: old'),b),'')
  assert.equal(extractParentOrcaSessionId(['人工提问',mail('question')],b),'')
  assert.equal(extractParentOrcaSessionId([seed+'\n【当前节点任务：主控】\n人工提问',mail('question')],b),'')
  assert.equal(extractParentOrcaSessionId(mail('question'),a),'')
  const agents=[{orcaSessionId:a,parentSessionId:b,createdAt:1},{orcaSessionId:b,parentSessionId:a,createdAt:2}]
  const indexed=await indexOrca([],agents,[],new Map([[b,{coordinator:true}]]))
  assert.equal(indexed.agents[0].parentSessionId,undefined)
  assert.equal(indexed.agents[1].parentSessionId,a)
  assert.equal((await indexOrca([],agents,[])).agents[1].parentSessionId,undefined)
})

test('explicit session and Orca agent ID beat tab and provider hints',async()=>{
  const env={ORCA_AGENT_SESSION_ID:a,CONTEXT_DOCK_TAB_ID:'structured-agent-session-'+b,CONTEXT_DOCK_DISABLE_ORCA_DB:'1'}
  assert.equal(await resolveCallerSessionId('get_active_context',{},env),a)
  assert.equal(await resolveCallerSessionId('record_task_output',{nodeId:'session/structured-agent-session-'+b},env),b)
  assert.equal(await resolveCallerSessionId('list_child_agents',{parentSessionId:'orca_session_id:'+b},env),b)
})

test('shared MCP re-evaluates current tool and unique Codex turn on each call', {skip:!fs.existsSync('/usr/bin/sqlite3')},async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'session-db-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const db=path.join(dir,'agent-session-domain.db')
  const sql=query=>execFileSync('/usr/bin/sqlite3',[db,query])
  sql(`CREATE TABLE agent_session_records(session_id,record_json,adopted_native_id);
    CREATE TABLE journal_chat_state(session_id,workspace_id,epoch,last_activity_at,derived_turn_item_id);
    CREATE TABLE journal_items(session_id,epoch,root,kind,payload_json);
    INSERT INTO agent_session_records VALUES
      ('${a}','{"provider":"codex","providerHandleChain":[{"handle":{"threadId":"thread"}}]}',null),
      ('${b}','{"provider":"antigravity","providerHandleChain":[{"handle":{"nativeId":"native"}}]}','adopted');
    INSERT INTO journal_chat_state VALUES ('${a}','repo::/work/a',1,10,'turn1'),('${b}','repo::/work/b',2,20,'turn2');
    INSERT INTO journal_items VALUES
      ('${a}',1,1,'tool-call','{"body":{"name":"context_dock/record_task_output","state":"running"}}'),
      ('${b}',2,1,'tool-call','{"body":{"name":"mcp__context_dock__record_task_output","state":"running"}}');`)
  const resolve=(args={},extra={})=>resolveCallerSessionId('record_task_output',args,{ORCA_USER_DATA_PATH:dir,...extra})
  assert.equal(await resolve({}, {CODEX_THREAD_ID:'thread'}),a)
  assert.equal(await resolve({cwd:'/work/a'},{ANTIGRAVITY_SOURCE_METADATA:'{"tool":{"conversationId":"native"}}'}),b)
  assert.equal(await resolve({cwd:'/work/a'},{ANTIGRAVITY_CONVERSATION_ID:'adopted'}),b)
  assert.equal(await resolve(),b)
  assert.equal(await resolve({cwd:'/work/a/'}),a)
  sql("UPDATE journal_items SET epoch=0 WHERE epoch=2")
  assert.equal(await resolve(),a)
  sql("DELETE FROM journal_items")
  assert.equal(await resolve(),a)
  sql(`UPDATE agent_session_records SET record_json='{"provider":"codex"}'`)
  assert.equal(await resolve(),'')
  assert.equal(await resolve({cwd:'/work/b'}),b)
  assert.equal(await resolve({cwd:'/work/b'},{CONTEXT_DOCK_DISABLE_ORCA_DB:'1'}),'')
})

test('MCP archive follows the live tool call instead of the focused parent or process directory',{skip:!fs.existsSync('/usr/bin/sqlite3')},t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-archive-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const vault=path.join(dir,'vault')
  fs.mkdirSync(vault)
  fs.writeFileSync(path.join(vault,'vault.json'),JSON.stringify({focusedNodeId:'session/structured-agent-session-'+a}))
  execFileSync('/usr/bin/sqlite3',[path.join(dir,'agent-session-domain.db'),`
    CREATE TABLE journal_chat_state(session_id,workspace_id,epoch,last_activity_at,derived_turn_item_id);
    CREATE TABLE journal_items(session_id,epoch,root,kind,payload_json);
    INSERT INTO journal_chat_state VALUES ('${a}','focused',1,100,'parent'),('${b}','other',1,10,'child');
    INSERT INTO journal_items VALUES ('${b}',1,1,'tool-call','{"body":{"name":"mcp_context_dock_record_task_output","state":"running"}}');`])
  const input=JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'record_task_output',
    arguments:{title:'Fixture',summary:'assigned to child'}}})+'\n'
  const response=JSON.parse(execFileSync(process.execPath,['context-dock-plugin/src/mcp-server.mjs'],{
    input,timeout:5000,env:{PATH:'',HOME:dir,NODE_TEST_CONTEXT:'fixture',ORCA_CLI_COMMAND:'/nonexistent/orca',
      CONTEXT_DOCK_VAULT:vault,ORCA_USER_DATA_PATH:dir,ORCA_SHARED_TOOL_PROCESS_PROVIDER:'codex'}
  }))
  assert.ok(response.result.content[0].text.includes('session/structured-agent-session-'+b))
  assert.equal(fs.existsSync(path.join(vault,'sessions','structured-agent-session-'+a,'outputs')),false)
})
