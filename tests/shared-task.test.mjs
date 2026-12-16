import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {setTimeout as delay} from 'node:timers/promises'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {createQuestionRelay,questionRef} from '../mindflow-hub/question-relay.mjs'
import {bindLaunchedSession,resolveNodeTeam,formatTeamRosterBlock} from '../mindflow-hub/team.mjs'
import {mutateParents,detachSubtree,questionParent,recordSender} from '../mindflow-hub/parents.mjs'
import {mergePage} from '../mindflow-hub/merge-page.mjs'
import {callTeamTool} from '../context-dock-plugin/src/team-tools.mjs'

process.env.CONTEXT_DOCK_DISABLE_ORCA_DB='1'
process.env.ORCA_CLI_COMMAND='/nonexistent/orca'
const target={pageId:'p',nodeId:'writer'}
const sender=nodeId=>({nodeId,sessionId:'sid-'+nodeId})
const child=s=>s.pages.find(p=>p.id==='p').nodes.find(n=>n.id==='writer')
function fixture(t,host='local') {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'shared-task-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const nodes=['a','b','c','writer','leaf'].map(id=>({id,title:id,host,agent:'codex',inputs:[],outputs:[],
    orcaSessionId:id.length===1?'sid-'+id:''}))
  nodes[3].parentId='a'
  nodes[4].parentId='writer'
  const page={id:'p',title:'Demo',workDir:dir,projectHost:host,nodes}
  const state={activePageId:'p',pages:[page]}
  const file=path.join(dir,host==='local'?'mindflow.json':'hub-state.json')
  const save=()=>fs.writeFileSync(file,JSON.stringify(state))
  save()
  return {state,page,dir,save,read:()=>JSON.parse(fs.readFileSync(file))}
}

async function hub(t,dir) {
  const {server,buildSnapshot}=createStandaloneHub({dataDir:dir,authToken:'test'})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  async function api(route,body) {
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{
      method:body?'POST':'GET',body:JSON.stringify(body),signal:AbortSignal.timeout(6000),
      headers:{Authorization:'Bearer test','Content-Type':'application/json'}})
    const data=await res.json()
    if (!data.ok) throw Error(data.error)
    return data
  }
  const dispatch=async(name,input)=>(await api('request',{name,input})).output
  const beat=agents=>api('worker/heartbeat',{workerId:'mock',agents,capabilities:{pasteFiles:true},projects:[{workDir:dir}]})
  const poll=async()=> (await api('worker/poll?workerId=mock')).jobs[0]
  const finish=(job,result)=>api('worker/result',{jobId:job.jobId,result:{workerId:'mock',orcaSessionId:'shared',...result}})
  return {dispatch,beat,poll,finish,buildSnapshot}
}

for (const host of ['local','mock']) test(host+' supports shared branches, rejects invalid edges and promotes on removal',async t=>{
  const {dir,read}=fixture(t,host)
  const {mutateMindflowGraph}=await import('../context-dock-plugin/src/mindflow-core.mjs')
  const remote=host==='mock' && await hub(t,dir)
  const change=(op,parentId,nodeId='writer')=>{
    const payload={pageId:'p',parentId,nodeId}
    return remote ? remote.dispatch('mindflow.mutate',{op,...payload}) : mutateMindflowGraph(dir,{op,payload})
  }
  await change('addParent','b')
  await change('addParent','c')
  assert.deepEqual(child(read()).extraParentIds,['b','c'])
  for (const id of ['a','b','c','writer','leaf','absent']) await assert.rejects(change('addParent',id))
  await assert.rejects(change('addParent','leaf','b'),/不能/)
  await assert.rejects(change('setParent','writer','c'),/不能/)
  await assert.rejects(change('removeParent','leaf'))
  assert.equal(child(await change('removeParent','a')).parentId,'b')
  await change('deleteNode',undefined,'b')
  assert.equal(child(read()).parentId,'c')
  assert.deepEqual(child(read()).extraParentIds,[])
  assert.equal(read().pages[0].nodes.find(n=>n.id==='leaf').parentId,'writer')
  await change('addParent','a')
  await change('deleteNode',undefined,'a')
  assert.equal(child(read()).parentId,'c')
  assert.deepEqual(child(read()).extraParentIds,[])
  await change('setParent',null)
  assert.ok(child(read()).manualRoot)
  await change('setParent','c')
  await change('deleteNode',undefined,'c')
  assert.ok(!read().pages[0].nodes.some(n=>['writer','leaf'].includes(n.id)))
})

test('diamonds survive session discovery, merge and deletion of only one upstream',t=>{
  const {page,state,dir}=fixture(t)
  const writer=child(state)
  page.nodes[0].parentId='c'
  page.nodes[1].parentId='c'
  mutateParents(page,{...target,op:'addParent',parentId:'b'})
  page.nodes.push({id:'temp',autoDiscovered:true,orcaSessionId:'new'})
  page.nodes[4].extraParentIds=['temp']
  bindLaunchedSession(state,page,writer,'new')
  assert.deepEqual(page.nodes[4].extraParentIds,[])
  assert.match(formatTeamRosterBlock(resolveNodeTeam(state,{...target})),/「a」[\s\S]*「b」/)
  state.pages.push({id:'other',workDir:dir+'/other',projectHost:'local',nodes:[{id:'root'}]})
  const projects=state.pages.map(p=>({id:p.id,workDir:p.workDir,groupId:'g',hostId:'local'}))
  mergePage(state,{pageId:'p',targetPageId:'other'},{projects})
  const merged=state.pages[0]
  assert.deepEqual(merged.nodes.find(n=>n.id==='writer').extraParentIds,['b'])
  assert.deepEqual([...detachSubtree(merged,'a')],['a'])
  merged.nodes=merged.nodes.filter(n=>n.id!=='a')
  assert.deepEqual([...detachSubtree(merged,'c')],['c','b','writer','leaf'])
})

test('MCP stale idle readers serialize on Hub, preserve sender and reuse the exact session',async t=>{
  const {dir,read}=fixture(t,'mock')
  const {dispatch,beat,poll,finish,buildSnapshot}=await hub(t,dir)
  await beat([])
  await dispatch('mindflow.mutate',{...target,op:'addParent',parentId:'b'})
  const call=(id,name='dispatch_to_child_agent')=>callTeamTool(dispatch,name,{role:'writer',prompt:id},{parentSessionId:'sid-'+id})
  for (const id of ['a','b']) assert.equal((await call(id,'list_child_agents')).children[0].nodeId,'writer')
  const first=call('a')
  const job=await poll()
  assert.equal(job.type,'runNode')
  assert.match((await call('b')).message,/待发队列/)
  assert.deepEqual(child(read()).messageQueue[0].dispatchedBy,sender('b'))
  await finish(job)
  assert.equal((await first).orcaSessionId,'shared')
  assert.deepEqual(child(read()).dispatchedBy,sender('a'))
  await beat([{orcaSessionId:'shared',state:'done',updatedAt:Date.now(),parentSessionId:'sid-b'}])
  const next=await poll()
  assert.equal(next.type,'runNode')
  assert.equal(next.payload.node.orcaSessionId,'shared')
  assert.match(next.payload.node.prompt,/「b」/)
  await finish(next,{delivery:'confirmed'})
  for (let i=0;i<100 && child(read()).messageQueue.length;i++) await delay(10)
  assert.equal(child(read()).messageQueue.length,0)
  assert.deepEqual(child(read()).dispatchedBy,sender('b'))
  assert.deepEqual(child(buildSnapshot()).extraParentIds,['b'])
  for (const id of ['a','b']) {
    const reading=call(id,'read_child_agent')
    const query=await poll()
    assert.equal(query.type,'readChat')
    await finish(query,{entries:[{role:'assistant',text:'ok'}]})
    assert.equal((await reading).entries[0].text,'ok')
  }
  await dispatch('mindflow.mutate',{...target,op:'removeParent',parentId:'b'})
  await assert.rejects(dispatch('mindflow.runNode',{...target,promptOverride:'stale',dispatchedBy:sender('b')}),/已变更/)
  assert.equal(questionParent(read().pages[0],child(read())),undefined)
})

test('relay never guesses a shared sender, checks non-primary cycles and authorizes only its actual parent',async t=>{
  const {state,page,dir}=fixture(t)
  const writer=child(state)
  Object.assign(writer,{orcaSessionId:'shared',extraParentIds:['b']})
  const chat={epoch:'e',pendingQuestion:{id:'q',ordinal:4,questions:[{title:'确认？'}]}}
  const live=new Map(page.nodes.map(n=>[n.orcaSessionId,{_hostKey:'local',state:'working'}]))
  Object.assign(live.get('shared'),{hasPendingQuestion:true,pendingQuestionKey:'shared:4'})
  const sent=[]
  let dispatching=true
  const relay=createQuestionRelay({dir,read:()=>state,history:async()=>chat,dispatching:()=>dispatching,send:async(h,p,n)=>sent.push(n.id)})
  relay.arm('shared')
  await relay.observe(state.pages,live)
  recordSender(writer,sender('a'))
  await relay.observe(state.pages,live)
  assert.deepEqual(sent,[])
  recordSender(writer,sender('b'))
  dispatching=false
  page.nodes[0].extraParentIds=['leaf']
  await relay.observe(state.pages,live)
  assert.deepEqual(sent,[])
  delete page.nodes[0].extraParentIds
  await relay.observe(state.pages,live)
  assert.deepEqual(sent,['b'])
  const dispatch=async name=>name==='mindflow.getSnapshot'?state:chat
  const read=id=>callTeamTool(dispatch,'read_child_agent',{role:'writer'}, {parentSessionId:'sid-'+id})
  assert.equal((await read('a')).questionId,undefined)
  assert.equal((await read('b')).questionId,questionRef('shared',chat))
  const reply=parentSessionId=>relay.reply({...target,parentSessionId,expectedSessionId:'shared',questionId:questionRef('shared',chat),prompt:'确认'})
  await assert.rejects(reply('sid-a'),/已变更/)
  await reply('sid-b')
  assert.deepEqual(sent,['b','writer'])
  page.nodes[1].orcaSessionId='other'
  assert.equal(questionParent(page,writer),undefined)
})

test('two local MCP processes race on one unbound child without a second launch',async t=>{
  const {state,dir,save,read}=fixture(t)
  child(state).extraParentIds=['b']
  save()
  const bin=path.join(dir,'mock-orca')
  fs.writeFileSync(bin,`#!/bin/sh
case "$1 $2" in
  "agent launch") echo launch >> "$HOME/jobs"; sleep .4; echo '{"orcaSessionId":"shared"}';;
  "agent send") echo send >> "$HOME/jobs"; echo '{}';;
  "agent list") echo '{"agents":[]}';;
  *) echo '{}';;
esac`,{mode:0o755})
  const run=id=>promisify(execFile)(process.execPath,['--input-type=module','-e',`
    import {runOrSteerMindflowNode} from './context-dock-plugin/src/mindflow-core.mjs'
    const result=await runOrSteerMindflowNode(process.env.HOME,JSON.parse(process.env.INPUT))
    console.log(Boolean(result.dispatchQueued))
  `],{env:{...process.env,HOME:dir,ORCA_USER_DATA_PATH:dir,ORCA_CLI_COMMAND:bin,CONTEXT_DOCK_VAULT:dir,
    INPUT:JSON.stringify({...target,promptOverride:id,dispatchedBy:sender(id)})},timeout:12000})
  const results=await Promise.all([run('a'),run('b')])
  assert.deepEqual(results.map(r=>r.stdout.trim()).sort(),['false','true'])
  assert.equal(fs.readFileSync(path.join(dir,'jobs'),'utf8'),'launch\n')
  const node=child(read())
  assert.equal(node.orcaSessionId,'shared')
  assert.equal(node.messageQueue.length,1)
  assert.deepEqual([node.dispatchedBy.nodeId,node.messageQueue[0].dispatchedBy.nodeId].sort(),['a','b'])
})

test('missing initial receipt does not launch a second shared session from the queue',async t=>{
  const {state,dir,save,read}=fixture(t,'mock')
  child(state).extraParentIds=['b']
  save()
  const {dispatch,beat,poll,finish}=await hub(t,dir)
  await beat([])
  const run=id=>dispatch('mindflow.runNode',{...target,promptOverride:id,dispatchedBy:sender(id)})
  const first=assert.rejects(run('a'),/未确认共享任务会话/)
  const job=await poll()
  assert.ok((await run('b')).dispatchQueued)
  await finish(job,{orcaSessionId:''})
  await first
  assert.ok((await run('a')).dispatchQueued)
  await beat([])
  const node=child(read())
  assert.ok(node.queuePaused)
  assert.equal(node.orcaSessionId,'')
  assert.deepEqual(node.messageQueue[0].dispatchedBy,sender('b'))
})

test('Hub blocks cross-page aliases, retains attachments and requires explicit review without replay',async t=>{
  const {dir,state,save}=fixture(t,'mock')
  child(state).orcaSessionId='shared'
  const other={pageId:'other',nodeId:'other'}
  state.pages.push({id:'other',nodes:[{...child(state),id:'other',parentId:''}]})
  save()
  const {dispatch,beat,poll,finish,buildSnapshot}=await hub(t,dir)
  const agent={orcaSessionId:'shared',state:'working'}
  await beat([agent])
  const run=input=>dispatch('mindflow.runNode',{promptOverride:'test',steer:true,...input})
  const queue=(op,input)=>dispatch('mindflow.queue',{...target,op,...input})
  const file={name:'test.txt',dataUrl:'data:text/plain;base64,YQ=='}
  const {snapshot}=await queue('enqueue',{text:'check',files:[file]})
  const itemId=child(snapshot).messageQueue[0].id
  const pending=assert.rejects(queue('sendNow',{itemId}),/退回/)
  const job=await poll()
  await assert.rejects(run(other),/正在派发/)
  await finish(job,{state:'returned'})
  await pending
  const blocked=()=>buildSnapshot().pages.flatMap(p=>p.nodes).filter(n=>n.orcaSessionId==='shared')
  assert.equal(blocked().length,2)
  for (const n of blocked()) assert.ok(n.sessionBlocked && n.queuePaused)
  assert.ok(child(buildSnapshot()).messageQueue[0].sendError)
  await assert.rejects(run(other),/退回/)
  await assert.rejects(run({...target,steer:false,dispatchedBy:sender('a')}),/退回/)
  await assert.rejects(queue('sendNow',{itemId}),/退回/)
  await queue('enqueue',{text:'later'})
  assert.ok(child(buildSnapshot()).queuePaused)
  const failure={...agent,state:'failed',lastError:'conversationOpenElsewhere',failureKey:'e:9'}
  await beat([failure])
  await assert.rejects(queue('resume',{}),/核对/)
  await assert.rejects(queue('resume',{reviewed:true,expectedSessionId:'wrong'}),/核对/)
  await queue('resume',{reviewed:true,expectedSessionId:'shared'})
  assert.equal((await beat([failure])).jobs.length,0)
  assert.equal((await beat([{...agent,state:'done'}])).jobs.length,0)
  for (const n of blocked()) assert.ok(!n.sessionBlocked && !n.queuePaused)
  const items=child(buildSnapshot()).messageQueue
  assert.equal(items.length,2)
  assert.ok(items.every(x=>x.sendError))
  assert.deepEqual((await queue('withdraw',{itemId})).withdrawn.files,[file])
  const next=run(other)
  const nextJob=await poll()
  assert.equal(nextJob.payload.node.id,'other')
  await finish(nextJob,{delivery:'confirmed'})
  await next
})
