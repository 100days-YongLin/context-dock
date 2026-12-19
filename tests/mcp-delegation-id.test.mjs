import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {callTeamTool} from '../context-dock-plugin/src/team-tools.mjs'
import {enqueueDispatch} from '../mindflow-hub/parents.mjs'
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
      input,encoding:'utf8',timeout:15000,env:{HOME:dir,PATH:'/usr/bin:/bin',CONTEXT_DOCK_VAULT:dir,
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
  const dispatch=async(name,input)=>{
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/request',{
      method:'POST',headers:{Authorization:'Bearer test','Content-Type':'application/json'},
      body:JSON.stringify({name,input}),signal:AbortSignal.timeout(5000)
    })
    const data=await response.json()
    assert.ok(data.ok,data.error)
    return data.output
  }
  const submit=()=>callTeamTool(dispatch,'dispatch_to_child_agent',
    {role:'writer',prompt:'检查',requestId:'same-request'},{nodeId:'a'})
  await Promise.all(Array.from({length:6},submit))
  await submit()
  const writer=buildSnapshot().pages[0].nodes.find(n=>n.id==='writer')
  assert.equal(writer.messageQueue.length,1)
  assert.equal(writer.queuePaused,true)
})
