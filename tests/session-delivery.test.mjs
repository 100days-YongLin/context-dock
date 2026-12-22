import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFile,execFileSync} from 'node:child_process'
import {promisify} from 'node:util'
import {setTimeout as delay} from 'node:timers/promises'
import {withDeliveryRule} from '../mindflow-hub/prompt-decoder.mjs'
import {hubDispatch,journalDelivery,sendVerified,reviewSession,observeSession} from '../mindflow-hub/delivery.mjs'

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'session-delivery-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}

test('accepted journal-row is later rejected and returned, never confuse old status ordinals with sequences',
  {skip:!fs.existsSync('/usr/bin/sqlite3')},async t=>{
  const dir=fixture(t),db=path.join(dir,'agent-session-domain.db')
  const env=process.env
  process.env={...env,HOME:dir,ORCA_USER_DATA_PATH:dir,CONTEXT_DOCK_DISABLE_ORCA_DB:'0',ORCA_PLUGIN_CHECK:''}
  t.after(()=>{process.env=env})
  const sql=s=>execFileSync('/usr/bin/sqlite3',[db,s])
  sql(`CREATE TABLE agent_session_command_receipts(operation_id,session_id,status,result_json);
    CREATE TABLE journal_chat_state(session_id,epoch);
    CREATE TABLE journal_submission_attempts(session_id,epoch,message_id,current,submitted_sequence,ordinal,dispatch_state);
    CREATE TABLE journal_queue_cards(session_id,epoch,message_id,state);
    CREATE TABLE journal_items(session_id,epoch,ordinal,sequence,kind,payload_json);
    INSERT INTO journal_chat_state VALUES('s','e');
    INSERT INTO agent_session_command_receipts VALUES
      ('op','s','accepted','{"kind":"journal-row","epoch":"e","sequence":100}'),
      ('next','s','accepted','{"kind":"journal-row","epoch":"e","sequence":200}'),
      ('draft','s','accepted','{"kind":"queued-draft","messageId":"draft"}');
    INSERT INTO journal_submission_attempts VALUES
      ('s','e','m',1,100,43,'pending'),('s','e','other',0,100,42,'accepted'),
      ('s','older','m',1,100,43,'accepted'),('s','e','new',1,200,110,'accepted');
    INSERT INTO journal_queue_cards VALUES('s','e','draft','waiting');
    INSERT INTO journal_items VALUES('s','e',578,90,'status','active writer');`)
  const chat={operationId:'op',sessionId:'s',epoch:'e'}
  assert.equal(await journalDelivery(db,chat),'pending')
  const receipt={status:'accepted',receipt:{orcaSessionId:'s',delivery:'admitted_submitted',chat}}
  let count=0
  const run=async args=>args[1]==='read'?{entries:[]}:(count++,receipt)
  const send=()=>sendVerified(run,['agent','send','orca_session_id:s','test'])
  const pending=assert.rejects(send(),/占用/)
  await delay(4300)
  sql(`BEGIN;
    UPDATE journal_submission_attempts SET dispatch_state='rejected' WHERE message_id='m';
    INSERT INTO journal_queue_cards VALUES('s','e','m','returned');
    INSERT INTO journal_items VALUES('s','e',2178,104,'status','conversationOpenElsewhere');
    COMMIT;`)
  await pending
  assert.equal(count,1)
  chat.operationId='next'
  await send()
  chat.operationId='draft'
  receipt.receipt.delivery='admitted_queued'
  const draft=send()
  await delay(400)
  sql("UPDATE journal_queue_cards SET state='dispatched' WHERE message_id='draft'")
  await draft
  assert.equal(count,3)
  sql("UPDATE journal_queue_cards SET state='returned' WHERE message_id='draft'")
  await assert.rejects(send(),/退回/)
  assert.equal(count,4)
})

test('legacy CLI requires fresh matching execution evidence, not a repeated prompt or prior answer',async()=>{
  const entries=[{role:'user',text:'same'},{role:'assistant',text:'old'}]
  let sent=false
  await sendVerified(async args=>{
    if (args[1]==='read') return {entries:sent?[...entries,{role:'user',text:'same'},{role:'assistant',text:'new'}]:entries}
    sent=true
    return {}
  },['agent','send','orca_session_id:s','same'])
})

test('legacy Worker modes cannot acknowledge a send, workflow shares the same guard and reviewed failure is not replayed',async()=>{
  const node={orcaSessionId:'s',messageQueue:[{text:'old'}]}
  const state={pages:[{nodes:[node]}]}
  let resolve
  const send=hubDispatch({read:()=>state,save:fn=>fn(state),changed(){},dispatch:()=>new Promise(r=>{resolve=r})})
  const run=()=>send('w','runNode',{node,workflow:true})
  for (const mode of ['sent','steered','queued_or_sent']) {
    const pending=assert.rejects(run(),/未知|排队/)
    await assert.rejects(run(),/正在派发/)
    resolve({orcaSessionId:'s',mode})
    await pending
    assert.equal(node.sessionBlocked,true)
    await assert.rejects(run(),/未知|排队/)
    assert.throws(()=>reviewSession(state,node,{expectedSessionId:'other',reviewed:true}))
    reviewSession(state,node,{expectedSessionId:'s',reviewed:true})
    assert.ok(node.messageQueue[0].sendError)
  }
  const live={state:'failed',lastError:'active writer',failureKey:'e:12'}
  observeSession(state,'s',live)
  reviewSession(state,node,{expectedSessionId:'s',reviewed:true})
  observeSession(state,'s',live)
  assert.ok(!node.sessionBlocked)
  observeSession(state,'s',{...live,failureKey:'e:13'})
  assert.ok(node.sessionBlocked)
})

test('two local processes and different pages share one session claim, errors release it',async t=>{
  const dir=fixture(t),bin=path.join(dir,'mock')
  const pages=['a','b'].map(id=>({id,workDir:dir,nodes:[{id,host:'local',inputs:[],outputs:[],orcaSessionId:'shared'}]}))
  fs.writeFileSync(path.join(dir,'mindflow.json'),JSON.stringify({pages,activePageId:'a'}))
  fs.writeFileSync(bin,`#!/bin/sh
if [ "$1 $2" = "agent send" ]; then
  echo send >> "$HOME/jobs"
  if [ "$4" = "$FIRST_TASK" ]; then
    while [ ! -e "$HOME/release" ]; do sleep .1; done
    echo '{"status":"refused"}'
  elif [ "$4" = "$CONFLICT_TASK" ]; then echo '{"status":"refused","code":"conversationOpenElsewhere"}'
  else echo '{"delivery":"confirmed"}'; fi
else echo '{}'; fi`,{mode:0o700})
  const call=(id,text)=>promisify(execFile)(process.execPath,['--input-type=module','-e',`
    import {runOrSteerMindflowNode} from './context-dock-plugin/src/mindflow-core.mjs'
    const id=process.env.ID
    await runOrSteerMindflowNode(process.env.HOME,{nodeId:id,pageId:id,promptOverride:process.env.TEXT,steer:true})`],
    {timeout:12000,env:{...process.env,HOME:dir,ORCA_USER_DATA_PATH:dir,CONTEXT_DOCK_DISABLE_ORCA_DB:'1',
      CONTEXT_DOCK_VAULT:dir,ORCA_CLI_COMMAND:bin,ID:id,TEXT:text,
      FIRST_TASK:withDeliveryRule('first'),CONFLICT_TASK:withDeliveryRule('conflict')}})
  const pending=assert.rejects(call('a','first'),/拒绝派发/)
  for (let i=0;i<200 && !fs.existsSync(path.join(dir,'jobs'));i++) await delay(20)
  try { await assert.rejects(call('b','second'),/正在派发/) }
  finally { fs.writeFileSync(path.join(dir,'release'),'') }
  await pending
  await call('b','normal')
  await assert.rejects(call('a','conflict'),/占用/)
  await assert.rejects(call('b','after'),/占用/)
  assert.equal(fs.readFileSync(path.join(dir,'jobs'),'utf8'),'send\nsend\nsend\n')
  for (const p of JSON.parse(fs.readFileSync(path.join(dir,'mindflow.json'))).pages) assert.ok(p.nodes[0].sessionBlocked)
})

test('admission and a user-only echo in a working environment are not delivery proof',async t=>{
  let sends=0,now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const run=async args=>{
    if (args[1]==='read') {
      if (sends) now+=7000
      return {state:'working',entries:sends?[{role:'user',text:'demo'}]:[]}
    }
    sends++
    return {status:'accepted',receipt:{orcaSessionId:'s',delivery:'admitted_submitted'}}
  }
  await assert.rejects(sendVerified(run,['agent','send','orca_session_id:s','demo','--environment','mock']),/投递结果未知/)
  assert.equal(sends,1)
})

test('unknown delivery records only incident time and fixed stage across aliases until review',async()=>{
  for (const [cause,result] of [
    ['hub_claim_timeout',Object.assign(Error('private 已领取任务，结果尚未确认'),{code:'HUB_CLAIM_TIMEOUT'})],
    ['worker_unconfirmed',Error('private 投递结果未知')],
    ['journal_pending',Object.assign(Error('private 投递结果未知'),{proofFailure:'journal_pending'})],
    ['worker_unconfirmed',Object.assign(Error('private 投递结果未知'),{proofFailure:'private'})],
    ['receipt_unverified',{orcaSessionId:'s',mode:'sent',detail:'private'}],
    ['receipt_mismatch',{orcaSessionId:'private',delivery:'confirmed'}],
    ['receipt_mismatch',{orcaSessionId:'s',workerId:'private',delivery:'confirmed'}]
  ]) {
    const [node,alias]=[{orcaSessionId:'s'},{orcaSessionId:'s'}]
    const state={pages:[{nodes:[node]},{nodes:[alias]}]}
    let count=0
    const send=hubDispatch({read:()=>state,save:fn=>fn(state),changed(){},dispatch:async()=>{
      count++
      if (result instanceof Error) throw result
      return result
    }})
    const run=()=>send('w','runNode',{node})
    const start=Date.now()
    await assert.rejects(run(),/投递结果未知/)
    const at=node.sessionBlockedAt
    assert.ok(at>=start && at<=Date.now())
    await assert.rejects(run(),/投递结果未知/)
    assert.equal(count,1)
    assert.doesNotMatch(JSON.stringify(state),/private/)
    for (const n of [node,alias]) {
      assert.equal(n.sessionBlockedAt,at)
      assert.equal(n.sessionBlockCause,cause)
      assert.equal(n.queueRevision,1)
      assert.ok(n.sessionBlocked && n.queuePaused)
    }
    reviewSession(state,node,{reviewed:true,expectedSessionId:'s'})
    for (const n of [node,alias]) {
      assert.equal(n.sessionBlockedAt,undefined)
      assert.equal(n.sessionBlockCause,undefined)
    }
    assert.equal(count,1)
  }
})

test('slow journal handoff and a lost CLI reply require the original dispatch proof without replay',
  {skip:!fs.existsSync('/usr/bin/sqlite3')},async t=>{
  const dir=fixture(t),env=process.env
  process.env={...env,HOME:dir,ORCA_USER_DATA_PATH:dir,CONTEXT_DOCK_DISABLE_ORCA_DB:'0',ORCA_PLUGIN_CHECK:''}
  t.after(()=>{process.env=env})
  const sql=s=>execFileSync('/usr/bin/sqlite3',[path.join(dir,'agent-session-domain.db'),s])
  sql(`CREATE TABLE agent_session_command_receipts(operation_id,session_id,status,result_json);
    CREATE TABLE journal_chat_state(session_id,epoch);
    CREATE TABLE journal_submission_attempts(session_id,epoch,message_id,current,submitted_sequence,dispatch_state);
    CREATE TABLE journal_queue_cards(session_id,epoch,message_id,state);
    CREATE TABLE journal_items(session_id,epoch,ordinal,sequence,kind,payload_json);
    INSERT INTO journal_chat_state VALUES('s','e');
    INSERT INTO agent_session_command_receipts VALUES('op','s','accepted','{"kind":"journal-row","epoch":"e","sequence":20}');
    INSERT INTO journal_submission_attempts VALUES('s','e','m',1,20,'pending');`)
  const requestId='00000000-0000-4000-8000-000000000001'
  const receipt={status:'accepted',receipt:{requestId,orcaSessionId:'s',delivery:'admitted_submitted',
    chat:{sessionId:'s',epoch:'e',operationId:'op'}}}
  execFileSync('/usr/bin/sqlite3',[path.join(dir,'orchestration.db'),`
    CREATE TABLE mutation_receipts(request_id,method,state,receipt);
    INSERT INTO mutation_receipts VALUES('${requestId}','agent.send','completed','${JSON.stringify(receipt)}');`])
  let calls=0,loss
  const run=async args=>{
    if (args[1]==='read') return {state:'working',entries:[]}
    calls++
    if (loss) throw Object.assign(Error('private'),{code:'operation_unknown',orchestrationRequestId:loss})
    return receipt
  }
  const send=()=>sendVerified(run,['agent','send','orca_session_id:s','private'])
  const timer=setTimeout(()=>sql("UPDATE journal_submission_attempts SET dispatch_state='accepted'"),10978)
  t.after(()=>clearTimeout(timer))
  assert.equal(await send(),receipt)
  loss=requestId
  assert.equal((await send()).delivery,'confirmed')
  sql("UPDATE journal_submission_attempts SET dispatch_state='rejected'")
  await assert.rejects(send(),/退回/)
  sql("UPDATE journal_submission_attempts SET dispatch_state='accepted'")
  loss=requestId.slice(0,-1)+'2'
  let now=Date.now()
  t.mock.method(Date,'now',()=>now+=25000)
  await assert.rejects(send(),{proofFailure:'receipt_missing'})
  assert.equal(calls,4)
})
