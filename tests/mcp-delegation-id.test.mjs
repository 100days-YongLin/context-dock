import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {callTeamTool} from '../context-dock-plugin/src/team-tools.mjs'
import {dispatchQueueInput,enqueueDispatch} from '../mindflow-hub/parents.mjs'
import {createMessageQueue} from '../mindflow-hub/queue.mjs'

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-delegation-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const nodes=['a','b','writer','review'].map(id=>({id,title:id,host:'local',agent:'codex',inputs:[],outputs:[]}))
  for (const n of nodes.slice(2)) Object.assign(n,{parentId:'a',extraParentIds:['b'],queuePaused:true})
  const state={activePageId:'p',pages:[{id:'p',title:'Demo',workDir:dir,projectHost:'local',nodes}]}
  return {dir,state,writer:nodes[2]}
}

test('MCP stdio retries cross the local run-to-queue fallback without using the JSON-RPC id or text',t=>{
  const {dir,state}=fixture(t)
  const file=path.join(dir,'mindflow.json')
  fs.writeFileSync(file,JSON.stringify(state))
  const read=()=>JSON.parse(fs.readFileSync(file)).pages[0].nodes.find(n=>n.id==='writer')
  function submit(id,requestId) {
    const args={nodeId:'a',role:'writer',prompt:'同一段文字',requestId}
    const input=JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name:'dispatch_to_child_agent',arguments:args}})+'\n'
    const res=JSON.parse(execFileSync(process.execPath,['context-dock-plugin/src/mcp-server.mjs'],{
      input,encoding:'utf8',timeout:15000,env:{HOME:dir,PATH:'',NODE_TEST_CONTEXT:'fixture',CONTEXT_DOCK_VAULT:dir,
        CONTEXT_DOCK_DISABLE_ORCA_DB:'1',ORCA_USER_DATA_PATH:dir,ORCA_CLI_COMMAND:'/nonexistent/orca'}
    }))
    assert.match(res.result?.content[0].text || res.error?.message,/待发队列/)
  }
  submit(1,'retry:一')
  const first=read()
  assert.match(first.messageQueue[0].id,/^q_[a-z0-9_]{6,48}$/)
  submit(2,'retry:一')
  assert.deepEqual(read().messageQueue,first.messageQueue)
  assert.equal(read().queueRevision,first.queueRevision)
  submit(2,'retry:二')
  submit(2)
  submit(2)
  assert.equal(read().messageQueue.length,4)
  assert.equal(read().queuePaused,true)
})

test('shared child isolates request IDs across senders, sessions and targets and honors withdrawal receipts',async t=>{
  const {dir,state,writer}=fixture(t)
  const queue=createMessageQueue({dir,read:()=>state,save:fn=>fn(state)})
  const requestId='委派/Case:'.padEnd(512,'x')
  const calls=[]
  async function dispatch(name,input) {
    if (name==='mindflow.getSnapshot') return state
    calls.push(input)
    if (name==='mindflow.queue') return queue.mutate(input)
    assert.equal(name,'mindflow.runNode')
    assert.equal(input.requestId,requestId)
    await enqueueDispatch(queue,input,input.dispatchedBy)
    return {dispatchQueued:true}
  }
  const send=(nodeId='a',role='writer',key=requestId)=>callTeamTool(dispatch,'dispatch_to_child_agent',
    {role,prompt:'核对',requestId:key,targetWorkDir:'/demo'},{nodeId})
  await assert.rejects(send('a','writer',' '),/标识无效/)
  assert.equal(calls.length,0)
  await Promise.all(Array.from({length:8},()=>send()))
  assert.equal(writer.messageQueue.length,1)
  const first=writer.messageQueue[0]
  assert.equal(first.targetWorkDir,'/demo')
  writer.orcaSessionId='bound'
  writer.title='new title'
  await send()
  assert.equal(calls.at(-1).itemId,first.id)
  await assert.rejects(callTeamTool(dispatch,'dispatch_to_child_agent',
    {role:'writer',prompt:'换一条指令',requestId,targetWorkDir:'/demo'},{nodeId:'a'}),/另一条指令/)
  await send('b')
  await send('a','review')
  state.pages[0].nodes[0].orcaSessionId='new-parent'
  await send()
  assert.equal(writer.messageQueue.length,3)
  assert.equal(new Set(state.pages[0].nodes.flatMap(n=>(n.messageQueue || []).map(q=>q.id))).size,4)
  state.pages[0].nodes[0].orcaSessionId=''
  await queue.mutate({op:'withdraw',pageId:'p',nodeId:'writer',itemId:first.id})
  await send()
  assert.equal(writer.messageQueue.length,2)
  for (const key of ['  ',42,null,'x'.repeat(513)]) await assert.rejects(send('a','writer',key),/标识无效/)
  assert.equal(writer.messageQueue.length,2)
})

test('Hub gives stale and busy MCP snapshots the same queue identity',async t=>{
  const {createStandaloneHub}=await import('../mindflow-hub/server.mjs')
  const {dir,state}=fixture(t)
  fs.writeFileSync(path.join(dir,'hub-state.json'),JSON.stringify(state))
  const {server,buildSnapshot}=createStandaloneHub({dataDir:dir,authToken:'test'})
  t.after(()=>{ server.closeAllConnections(); server.close() })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  const api=async(route,body)=>{
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{
      method:body?'POST':'GET',headers:{Authorization:'Bearer test','Content-Type':'application/json'},
      body:JSON.stringify(body),signal:AbortSignal.timeout(5000)
    })
    const data=await response.json()
    assert.ok(data.ok,data.error)
    return data
  }
  const dispatch=async(name,input)=>(await api('request',{name,input})).output
  const submit=(requestId='same-request')=>callTeamTool(dispatch,'dispatch_to_child_agent',
    {role:'writer',prompt:'检查',requestId},{nodeId:'a'})
  await Promise.all(Array.from({length:6},()=>submit()))
  await submit()
  const writer=buildSnapshot().pages[0].nodes.find(n=>n.id==='writer')
  assert.equal(writer.messageQueue.length,1)
  assert.equal(writer.queuePaused,true)
  const ids={pageId:'p',nodeId:'writer'}
  await dispatch('mindflow.queue',{...ids,op:'withdraw',itemId:writer.messageQueue[0].id})
  assert.equal((await submit()).dispatchReplay,'withdrawn')

  await api('worker/heartbeat',{workerId:'mock',agents:[],projects:[{workDir:dir}]})
  const first=submit('idle')
  const [job]=(await api('worker/poll?workerId=mock')).jobs
  assert.equal(job.type,'runNode')
  assert.equal((await submit('idle')).dispatchReplay,'unconfirmed')
  await api('worker/result',{jobId:job.jobId,result:{workerId:'mock',orcaSessionId:'bound'}})
  assert.equal((await first).orcaSessionId,'bound')
  await api('worker/heartbeat',{workerId:'mock',agents:[{orcaSessionId:'bound',state:'done',updatedAt:Date.now()}]})
  const retry=await dispatch('mindflow.runNode',{...ids,dispatchedBy:{nodeId:'a',sessionId:''},
    requestId:'idle',promptOverride:'检查',steer:true})
  assert.equal(retry.dispatchReplay,'sent')
  assert.equal(buildSnapshot().pages[0].nodes.find(n=>n.id==='writer').messageQueue.length,0)
})

test('local MCP replay after withdrawal, delivery and immediate launch never starts an extra turn',async t=>{
  const {dir,state,writer}=fixture(t)
  const file=path.join(dir,'mindflow.json'),bin=path.join(dir,'mock-orca')
  const read=()=>JSON.parse(fs.readFileSync(file))
  const save=fn=>fs.writeFileSync(file,JSON.stringify(fn(read())))
  const ids={pageId:'p',nodeId:'writer'}
  const queue=createMessageQueue({dir,read,save,send:async()=>{}})
  const source={nodeId:'a',sessionId:''}
  fs.writeFileSync(bin,`#!/bin/sh
case "$1 $2" in
  "agent launch") echo launch >> "$HOME/jobs"; echo '{"orcaSessionId":"shared"}';;
  "agent send") echo send >> "$HOME/jobs"; echo '{"delivery":"confirmed"}';;
  "agent list") echo '{"agents":[]}';;
  *) echo '{}';;
esac`,{mode:0o755})
  delete writer.queuePaused
  fs.writeFileSync(file,JSON.stringify(state))
  function submit(requestId,steer=false) {
    const args={nodeId:'a',role:'writer',prompt:'原始任务',requestId,steer}
    const input=JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'dispatch_to_child_agent',arguments:args}})+'\n'
    const res=JSON.parse(execFileSync(process.execPath,['context-dock-plugin/src/mcp-server.mjs'],{
      input,encoding:'utf8',timeout:15000,env:{HOME:dir,PATH:'',NODE_TEST_CONTEXT:'fixture',CONTEXT_DOCK_VAULT:dir,
        CONTEXT_DOCK_DISABLE_ORCA_DB:'1',ORCA_USER_DATA_PATH:dir,ORCA_CLI_COMMAND:bin}
    }))
    assert.ok(res.result,res.error?.message)
    return JSON.parse(res.result.content[0].text)
  }
  for (const [op,status] of [['withdraw','withdrawn'],['remove','withdrawn'],['sendNow','sent']]) {
    const entry=dispatchQueueInput({...ids,requestId:op,promptOverride:'原始任务'},source)
    await queue.mutate(entry)
    await queue.mutate({...ids,op,itemId:entry.itemId})
    assert.equal(submit(op).dispatchReplay,status)
    assert.equal(submit(op,true).dispatchReplay,status)
  }
  assert.ok(!fs.existsSync(path.join(dir,'jobs')))
  assert.equal(submit('idle').orcaSessionId,'shared')
  assert.equal(submit('idle',true).dispatchReplay,'sent')
  assert.equal(fs.readFileSync(path.join(dir,'jobs'),'utf8'),'launch\n')
})

test('immediate claims reject conflicting payloads and retain uncertain attempts across restart',async t=>{
  const {dir,state,writer}=fixture(t)
  const open=()=>createMessageQueue({dir,read:()=>state,save:fn=>fn(state)})
  const input={pageId:'p',nodeId:'writer',requestId:'stable',promptOverride:'original'}
  const source={nodeId:'a',sessionId:''}
  const claim=()=>open().claimDelegation(input,source)
  const first=claim()
  first.finish(Error('preflight failed'))
  const second=claim()
  second.attempt()
  second.finish(Object.assign(Error('offline'),{notSent:true}))
  const third=claim()
  third.attempt()
  third.finish(Error('unknown'))
  assert.equal(claim().replay,'unconfirmed')
  await enqueueDispatch(open(),input,source)
  assert.equal(writer.messageQueue,undefined)
  const conflict={...input,promptOverride:'changed'}
  assert.throws(()=>open().claimDelegation(conflict,source),/另一条指令/)
  await assert.rejects(enqueueDispatch(open(),conflict,source),/另一条指令/)
  assert.doesNotMatch(JSON.stringify(state.queueReceipts),/stable|original/)
})

test('legacy owner-only queue receipts still suppress idle replays',async t=>{
  const {dir,state}=fixture(t)
  const queue=createMessageQueue({dir,read:()=>state,save:fn=>fn(state)})
  const source={nodeId:'a',sessionId:''}
  const input={pageId:'p',nodeId:'writer',requestId:'old',promptOverride:'old message'}
  const entry=dispatchQueueInput(input,source)
  await queue.mutate(entry)
  await queue.mutate({...entry,op:'withdraw'})
  const [key]=Object.keys(state.queueReceipts)
  state.queueReceipts[key]=state.queueReceipts[key].owner
  assert.equal(queue.claimDelegation(input,source).replay,'settled')
})
