import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {syncDesktopThreads} from '../mindflow-hub/team.mjs'

async function fixture(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'mf-takeover-'))
  const original=process.env.HOME
  t.after(()=>{process.env.HOME=original;fs.rmSync(home,{recursive:true,force:true})})
  process.env.HOME=home
  const root=path.join(home,'.codex')
  fs.mkdirSync(root)
  const id=randomUUID(),sid='codex-native:'+id
  const registry=await import('../mindflow-hub/codex-native.mjs?fixture='+id)
  assert.equal(registry.nativeDir,path.join(root,'mindflow'))
  const db=(name,sql)=>execFileSync('sqlite3',[path.join(root,name+'.sqlite'),sql])
  const history=sql=>db('thread_history_1',sql)
  db('state_5',`CREATE TABLE threads(id,name,title,cwd,model,updated_at_ms,originator,source,archived);
    INSERT INTO threads VALUES('${id}',null,'Test','/demo','desktop-model',1,'cli','exec',0);`)
  history(`CREATE TABLE thread_turns(thread_id,turn_id,status,started_at,completed_at,duration_ms,error_json,rollout_ordinal);
    CREATE TABLE thread_items(thread_id,turn_id,item_type,item_json,rollout_ordinal);
    INSERT INTO thread_turns VALUES('${id}','prior','completed',1,2,1000,null,1);
    INSERT INTO thread_items VALUES('${id}','prior','agentMessage','{"text":"old"}',1);`)
  const run={previousTurn:'prior',runId:'cli-id',started:3500,ended:5100,state:'done',reply:'cli reply',model:'cli-model'}
  registry.saveRun(id,run)
  const node={id:'n',host:'local',agent:'codex-native',orcaSessionId:sid,title:'Test'}
  const page={id:'p',nodes:[node]}
  const check=async(state,key,summary)=>{
    const [agent]=await registry.nativeAgents()
    const chat=await registry.nativeHistory(sid)
    for (const record of [agent,chat]) {
      assert.equal(record.state,state)
      assert.equal(record.nativeTurn,key)
      assert.equal(record.updatedAt,agent.updatedAt)
    }
    assert.equal(agent.lastAssistantMessage,summary)
    return {agent,chat}
  }
  return {id,sid,history,check,registry,run,node,page}
}

test('CLI fallback survives lagging SQLite, then same-second desktop takeover owns the reply and archive',async t=>{
  const {id,history,check,node,page}=await fixture(t)
  const pending=await check('done','cli-id','cli reply')
  assert.equal(pending.chat.entries.at(-1).text,'cli reply')
  assert.equal(syncDesktopThreads(page,[pending.agent],'local'),true)
  history(`INSERT INTO thread_turns VALUES('${id}','cli','completed',3,5,1600,null,2);`)
  assert.equal((await check('done','cli-id','cli reply')).chat.entries.at(-1).text,'cli reply')
  history(`INSERT INTO thread_items VALUES('${id}','cli','agentMessage','{"text":"cli reply"}',2);`)
  const persisted=await check('done','cli-id','cli reply')
  assert.equal(persisted.chat.entries.filter(e=>e.text==='cli reply').length,1)
  assert.equal(syncDesktopThreads(page,[persisted.agent],'local'),false)
  history(`INSERT INTO thread_turns VALUES('${id}','desktop','inProgress',5,null,null,null,3);
    INSERT INTO thread_items VALUES('${id}','desktop','userMessage','{"content":[{"type":"text","text":"continue"}]}',3);`)
  const active=await check('working','desktop','')
  assert.ok(active.agent.updatedAt>persisted.agent.updatedAt)
  assert.equal(active.chat.entries.at(-1).text,'continue')
  assert.equal(active.agent.model,'desktop-model')
  history(`INSERT INTO thread_items VALUES('${id}','desktop','agentMessage','{"text":"desktop reply"}',4);
    UPDATE thread_turns SET status='completed',completed_at=5 WHERE turn_id='desktop';`)
  const done=await check('done','desktop','desktop reply')
  assert.equal(done.chat.entries.at(-1).text,'desktop reply')
  assert.equal(syncDesktopThreads(page,[done.agent],'local'),true)
  assert.deepEqual(node.outputs.map(o=>o.summary),['desktop reply','cli reply'])
  assert.equal(syncDesktopThreads(page,[done.agent],'local'),false)
})

test('new desktop failures and interruptions never reuse an old CLI reply or failure key',async t=>{
  const {id,history,check,registry,run,sid}=await fixture(t)
  registry.saveRun(id,{...run,state:'failed',reply:undefined,lastError:'CLI failed'})
  const old=await check('failed','cli-id','')
  assert.equal(old.chat.lastError,'CLI failed')
  assert.equal((await registry.resumeTarget(sid)).previousTurn,'prior')
  history(`INSERT INTO thread_turns VALUES('${id}','later','failed',6,7,1000,'{"message":"desktop failed"}',3);`)
  const next=await check('failed','later','')
  assert.equal(next.agent.lastError,'desktop failed')
  assert.equal(next.chat.failureKey,'later')
  assert.equal(next.chat.entries.at(-1).text,'desktop failed')
  history(`INSERT INTO thread_turns VALUES('${id}','stop','interrupted',8,9,1000,null,4);`)
  await check('interrupted','stop','')
})

test('openDesktop checks expected binding including explicit empty thread before launching',async t=>{
  const {sid,page,node,registry}=await fixture(t)
  const calls=[]
  const open=expectedSessionId=>registry.openDesktop({pages:[page]},{pageId:'p',nodeId:'n',expectedSessionId},
    async(cmd,args)=>calls.push(args.at(-1)))
  await assert.rejects(open('codex-native:'+randomUUID()),/会话已切换/)
  await assert.rejects(open(''),/会话已切换/)
  await open(sid)
  await open()
  node.orcaSessionId=''
  await assert.rejects(open(sid),/会话已切换/)
  await open('')
  const url='codex://threads/'+sid.split(':')[1]
  assert.deepEqual(calls,[url,url,'codex://threads/new'])
})
