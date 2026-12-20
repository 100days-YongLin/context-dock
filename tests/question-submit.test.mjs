import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {answerWorkerQuestion} from '../mindflow-hub/direct-worker-transport.mjs'
import {dispatchQuestionAnswer} from '../mindflow-hub/question-relay.mjs'
import {readOrcaHistory} from '../mindflow-hub/history.mjs'
import {answerLocalOrca} from '../context-dock-plugin/src/local-question-answer.mjs'

const sqlite='/usr/bin/sqlite3'
function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mf-submit-'))
  const original=process.env
  process.env={...original,ORCA_USER_DATA_PATH:root,CONTEXT_DOCK_DISABLE_ORCA_DB:'0',ORCA_PLUGIN_CHECK:''}
  t.after(()=>{process.env=original;fs.rmSync(root,{recursive:true,force:true})})
  const sid=randomUUID(),epoch=randomUUID()
  const sql=query=>execFileSync(sqlite,[path.join(root,'agent-session-domain.db'),query])
  sql(`CREATE TABLE journal_chat_state(session_id,epoch,derived_turn_item_id,last_activity_at);
    CREATE TABLE journal_items(session_id,epoch,ordinal,item_id,turn_id,kind,message_role,root,hidden,subagent_row,signed_out,payload_json);
    CREATE TABLE journal_removed_turns(session_id,epoch,turn_id);
    CREATE TABLE journal_item_tombstones(session_id,epoch,item_id);
    CREATE TABLE journal_queue_cards(session_id,epoch,state);
    INSERT INTO journal_chat_state VALUES('${sid}','${epoch}','turn',1);
    INSERT INTO journal_items VALUES('${sid}','${epoch}',1,'turn',1,'turn',NULL,1,0,0,0,'{"body":{"state":"running"}}');
    INSERT INTO journal_items VALUES('${sid}','${epoch}',2,'q',1,'question',NULL,1,0,0,0,
      '{"body":{"callId":"choice","questions":[{"title":"fixture","options":["A","B"]}]}}');`)
  const calls=[]
  async function run(args) {
    if (args[1]==='read') return {orcaSessionId:sid,state:'working',entries:[]}
    calls.push(args)
    return {orcaSessionId:sid,delivery:'confirmed'}
  }
  const node={id:'n',agent:'codex',orcaSessionId:sid,liveState:'working'}
  const requestId='opt_'+sid+':2:choice'
  const local=()=>answerLocalOrca({root,run,node,expectedSessionId:sid,text:'B',questionId:'choice',requestId,
    read:id=>readOrcaHistory(run,id)})
  const worker=()=>dispatchQuestionAnswer(async(host,type,payload)=>{
    assert.equal(type,'runNode')
    assert.equal(payload.steer,true)
    return answerWorkerQuestion(root,run,{...payload,requestId})
  },'worker',{},node,'B','choice')
  return {sql,sid,run,calls,local,worker}
}

for (const route of ['local','worker']) test(route+' steers the current question once when the running transcript grows beyond the reader limit',
  {skip:!fs.existsSync(sqlite)},async t=>{
    const f=fixture(t)
    const initial=await readOrcaHistory(f.run,f.sid)
    assert.equal(initial.pendingQuestion.id,'choice')
    assert.equal(initial.state,'waiting')
    f.sql(`INSERT INTO journal_items SELECT session_id,epoch,3,'m',1,'message','assistant',1,0,0,0,
      json_object('body',json_object('blocks',json_array(json_object('type','text','text',hex(zeroblob(4300000))))))
      FROM journal_chat_state;`)
    assert.equal((await f[route]()).answerDelivery,'confirmed')
    await assert.rejects(f[route==='local'?'worker':'local'](),/已提交/)
    assert.deepEqual(f.calls,[['agent','send','orca_session_id:'+f.sid,'B','--now','--environment','local']])
  })

test('a text reply after the question card invalidates both submission routes',{skip:!fs.existsSync(sqlite)},async t=>{
  const f=fixture(t)
  f.sql(`INSERT INTO journal_items SELECT session_id,epoch,3,'m',1,'message','user',1,0,0,0,
    '{"body":{"blocks":[{"type":"text","text":"fixture reply"}]}}' FROM journal_chat_state;`)
  for (const send of [f.local,f.worker]) await assert.rejects(send,/已变化/)
  assert.deepEqual(f.calls,[])
})

test('a failed live question read sends nothing and does not consume the reply claim',{skip:!fs.existsSync(sqlite)},async t=>{
  const f=fixture(t)
  f.sql('ALTER TABLE journal_chat_state RENAME TO unavailable')
  for (const send of [f.worker,f.local]) await assert.rejects(send,{notSent:true,message:/暂时无法核对/})
  assert.deepEqual(f.calls,[])
  f.sql('ALTER TABLE unavailable RENAME TO journal_chat_state')
  const settled=await Promise.allSettled([f.worker(),f.local()])
  assert.equal(settled.filter(item=>item.status==='fulfilled').length,1)
  assert.equal(f.calls.length,1)
})

test('Orca native question supersedes its running tool until resolution or terminal turn',async t=>{
  const {sql,sid,run}=fixture(t)
  const {indexOrca}=await import('../context-dock-plugin/src/orca-index.mjs')
  const now=Date.now()
  sql(`CREATE TABLE agent_session_records(session_id,record_json);
    INSERT INTO agent_session_records VALUES('${sid}','{}');
    UPDATE journal_chat_state SET last_activity_at=${now};
    UPDATE journal_items SET ordinal=4,payload_json=json_set(payload_json,'$.body.resolution.state','pending') WHERE ordinal=2;
    INSERT INTO journal_items SELECT session_id,epoch,3,'tool',NULL,'tool-call',NULL,1,0,0,0,
      '{"body":{"name":"ask_question","state":"running","input":{"questions":[{"title":"fixture"}]}}}' FROM journal_chat_state;`)
  async function check(state,ordinal) {
    const page=await readOrcaHistory(run,sid)
    const live=await readOrcaHistory(run,sid,null,'',{questionOnly:true})
    const {agents:[agent]}=await indexOrca([],[{orcaSessionId:sid,state:'working',updatedAt:now}])
    assert.equal(page.state,state)
    assert.equal(agent.state,state)
    assert.equal(page.pendingQuestion?.ordinal,ordinal)
    assert.equal(live?.pendingQuestion?.ordinal,ordinal)
    assert.equal(!!agent.hasPendingQuestion,!!ordinal)
  }
  await check('waiting',4)
  sql("UPDATE journal_items SET payload_json=json_set(payload_json,'$.body.resolution.state','resolved') WHERE ordinal=4")
  await check('working')
  sql("UPDATE journal_items SET payload_json=json_set(payload_json,'$.body.resolution.state','pending') WHERE ordinal=4")
  for (const state of ['completed','interrupted','cancelled','failed']) {
    sql(`UPDATE journal_items SET payload_json=json_set(payload_json,'$.body.state','${state}') WHERE ordinal=1`)
    await check(state==='failed'?'failed':'done')
  }
})
