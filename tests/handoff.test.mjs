import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildHandoff, handoffBudget, launchPolicy, sendQuestionAnswer } from '../mindflow-hub/handoff.mjs'
import { workerPrompt } from '../mindflow-hub/context.mjs'
import { createMessageQueue } from '../mindflow-hub/queue.mjs'

process.env.CONTEXT_DOCK_DISABLE_ORCA_DB='1'
const node={id:'n',title:'任务',orcaSessionId:'old',agent:'codex',launchedAgent:'antigravity',launchedModel:'neon',model:'astra'}
const user=text=>({role:'user',text})
const assistant=text=>({role:'assistant',text})
const parse=text=>JSON.parse(text.split('\n【MindFlow 对话接力】\n')[1].split('\n')[0])
const relay=entries=>buildHandoff(node,async()=>({entries,state:'done'}))

test('Orca switch preserves chronological messages and flattens repeated launch and follow-up envelopes',async()=>{
  const first=workerPrompt({...node,orcaSessionId:'',inputs:[{title:'private',content:'excluded'}],prompt:'原始问题\n要求'},false)
  const prev=await relay([user(first),{kind:'tool',role:'assistant',text:'tool data'},assistant('结论一')])
  const second=workerPrompt({...node,prompt:'下一步',teamRoster:'【当前节点团队拓扑】\n角色\n\n'},true,prev)
  const data=await buildHandoff(node,null,'',async (_,sid,cursor)=>({
    orcaSessionId:sid,epoch:'e',cursor:cursor?null:{epoch:'e',before:4},
    entries:cursor?[user(second),assistant('结论二'),{kind:'error',text:'ignore'}]:[
      user('【当前节点团队拓扑】\n角色\n\n【当前节点指令】\n继续'),
      user('【MindFlow停止指令】隐藏'),assistant('刚完成')]
  }))
  assert.deepEqual(parse(data),{model:'neon',truncated:false,entries:[
    user('原始问题\n要求'),assistant('结论一'),user('下一步'),assistant('结论二'),user('继续'),assistant('刚完成')]})
  assert.equal(data.split('\n').length,3)
  assert.match(data,/仅供参考/)
})

test('UTF-8 budget includes JSON escapes and retains first request and latest context',async()=>{
  const history=await relay([user('首要约束'),assistant('大段\n"😀'.repeat(18000)),user('最近的问题'),assistant('最终结果')])
  const data=parse(history)
  assert.ok(data.truncated)
  assert.ok(Buffer.byteLength(history.split('\n').at(-1))<=handoffBudget)
  assert.deepEqual(data.entries[0],user('首要约束'))
  assert.deepEqual(data.entries.slice(-2),[user('最近的问题'),assistant('最终结果')])
  assert.doesNotMatch(history,/�|\\ud[89ab][0-9a-f]{2}/i)
  const again=await relay([user(workerPrompt({...node,prompt:'继续'},true,history)),assistant('新结果')])
  assert.equal(parse(again).entries.at(-1).text,'新结果')
  assert.equal(parse(again).truncated,true)
})

test('same-host switch guards running and pending turns, rejects retired threads and permits cross-host launches',async()=>{
  for (const live of [{state:'working'},{state:'waiting'},{state:'blocked'},{hasPendingQuestion:true}]) {
    assert.throws(()=>launchPolicy(node,{live}),/队列/)
  }
  assert.equal(launchPolicy(node,{}).chatHandoff,true)
  assert.equal(launchPolicy(node,{crossHost:true}).chatHandoff,false)
  assert.throws(()=>launchPolicy({...node,agent:'codex-native'},{}),/只读/)
  let calls=0
  await assert.rejects(buildHandoff(node,null,'',async (_,sid,cursor)=>({
    orcaSessionId:sid,epoch:'a',entries:[user('answer')],state:++calls===3?'working':'done',
    cursor:cursor?null:{epoch:'a',before:2}
  })),/仍在运行/)
  await assert.rejects(relay([]),/保留原会话/)
  await assert.rejects(buildHandoff(node,async()=>{throw Error('private')}),/无法读取原会话/)
})

test('queue reads history at delivery and retries a stale idle heartbeat without launching twice',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'queue-history-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const input={pageId:'p',nodeId:'n',itemId:'q_12345678'}
  const task={...node,messageQueue:[]},state={pages:[{id:'p',nodes:[task]}]}
  let live='working'
  const sent=[]
  const q=createMessageQueue({dir,read:()=>state,save:fn=>fn(state),send:async payload=>{
    const history=await buildHandoff(node,async()=>({state:live,entries:[user('开头'),assistant(live==='done'?'完整内容':'半截')]}))
    sent.push(workerPrompt({...node,prompt:payload.promptOverride},true,history))
  }})
  await q.mutate({...input,op:'enqueue',text:'后续'})
  await q.deliver(input)
  assert.equal(sent.length,0)
  assert.equal(task.messageQueue[0].sendError,undefined)
  live='done'
  await q.deliver(input)
  assert.equal(task.messageQueue.length,0)
  assert.equal(parse(sent[0]).entries.at(-1).text,'完整内容')
})

test('local mock CLI keeps binding on history failure, answers original session, then launches a single relay',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'local-history-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const bin=path.join(dir,'fake-orca'), file=path.join(dir,'mindflow.json')
  fs.writeFileSync(file,JSON.stringify({activePageId:'p',pages:[{id:'p',workDir:dir,nodes:[{...node,host:'local',launchedHost:'local',inputs:[]}]}]}))
  fs.writeFileSync(bin,`#!/bin/sh
case "$1 $2" in
  "agent read") cat '${dir}/history' ;;
  "agent send") echo "$@" > '${dir}/send'; echo '{"delivery":"confirmed"}' ;;
  "agent launch") echo "$@" > '${dir}/launch'; echo '{"orcaSessionId":"new"}' ;;
  *) echo '{}' ;;
esac`,{mode:0o755})
  process.env.ORCA_CLI_COMMAND=bin
  const {runOrSteerMindflowNode}=await import('../context-dock-plugin/src/mindflow-core.mjs')
  const run=input=>runOrSteerMindflowNode(dir,{pageId:'p',nodeId:'n',promptOverride:'继续',...input})
  const saved=()=>JSON.parse(fs.readFileSync(file)).pages[0].nodes[0]
  await assert.rejects(run(),/无法读取原会话/)
  assert.equal(saved().orcaSessionId,'old')
  await assert.rejects(run({answerQuestion:true,expectedSessionId:'other'}),/已切换/)
  const paused={queuePaused:true,queueRevision:7,queueFailure:'prior',messageQueue:[{id:'q_a'},{id:'q_b'}]}
  const state=JSON.parse(fs.readFileSync(file))
  Object.assign(state.pages[0].nodes[0],paused,{liveState:'waiting',prompt:'原任务'})
  fs.writeFileSync(file,JSON.stringify(state))
  await run({answerQuestion:true,expectedSessionId:'old',steer:false})
  for (const [k,v] of Object.entries(paused)) assert.deepEqual(saved()[k],v)
  assert.equal(saved().prompt,'原任务')
  fs.writeFileSync(file,JSON.stringify({...state,pages:[{...state.pages[0],nodes:[{...node,host:'local',launchedHost:'local',inputs:[]}]}]}))
  assert.match(fs.readFileSync(path.join(dir,'send'),'utf8'),/orca_session_id:old.*--now/s)
  assert.equal(saved().launchedModel,'neon')
  assert.equal(fs.existsSync(path.join(dir,'launch')),false)
  fs.writeFileSync(path.join(dir,'history'),JSON.stringify({entries:[user('之前'),assistant('最新')]}))
  await run()
  assert.equal(saved().orcaSessionId,'new')
  assert.deepEqual(parse(fs.readFileSync(path.join(dir,'launch'),'utf8')).entries,[user('之前'),assistant('最新')])
})

test('answers steer once, distinguish admission from delivery and reject queue receipts',async()=>{
  const calls=[]
  const send=result=>sendQuestionAnswer(async args=>{calls.push(args);return result},node,'old','> 继续？\n\n可以')
  const accepted={status:'accepted',receipt:{orcaSessionId:'old',delivery:'admitted_queued'}}
  assert.equal((await send(accepted)).answerDelivery,'requested')
  assert.equal((await send({...accepted,receipt:{...accepted.receipt,deliveryMode:'steer'}})).answerDelivery,'confirmed')
  await assert.rejects(send({...accepted,receipt:{...accepted.receipt,deliveryMode:'queue'}}),/排队/)
  await assert.rejects(send({...accepted,deliveryMode:'queue'}),/排队/)
  await assert.rejects(send({receipt:{orcaSessionId:'other'}}),/不匹配/)
  assert.equal(calls.length,5)
  for (const args of calls) assert.deepEqual(args,['agent','send','orca_session_id:old','> 继续？\n\n可以','--now','--environment','local'])
  const queue=createMessageQueue({})
  await assert.rejects(queue.mutate({op:'enqueue',answerQuestion:true}),/不能排队/)
})
