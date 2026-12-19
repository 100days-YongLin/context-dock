import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {setTimeout as delay} from 'node:timers/promises'

const home=process.cwd(),root=path.join(home,'vault')
assert.equal(os.homedir(),home)
assert.equal(process.env.CONTEXT_DOCK_VAULT,root)
const graph=path.join(root,'mindflow.json')
const dashboard=await import(pathToFileURL(path.join(home,'src/dashboard-server.mjs')))
const {url}=await dashboard.ensureDashboardServer({preferredPort:0})
const scenario=process.argv[2]
const sid=randomUUID()
const ids={pageId:'p',nodeId:'n'}
const parent={id:'n',host:'local',agent:'codex',workDir:home,inputs:[],outputs:[],orcaSessionId:sid,launchedHost:'local'}
const graphState=()=>JSON.parse(fs.readFileSync(graph,'utf8'))
const nodes=()=>graphState().pages[0].nodes
const write=state=>fs.writeFileSync(graph,JSON.stringify(state))
const init=node=>write({activePageId:'p',pages:[{id:'p',workDir:home,nodes:[node]}]})
const logs=()=>fs.existsSync('calls')?fs.readFileSync('calls','utf8').trim().split('\n').map(line=>JSON.parse(line)):[]
async function until(check) {
  for(let i=0;i<180;i++) {
    if (check()) return
    await delay(50)
  }
  assert.fail('Timed out waiting for fixture dispatch')
}
async function api(action,input) {
  const response=await fetch(url+'/api/request',{method:'POST',headers:{origin:url,'content-type':'application/json'},
    body:JSON.stringify({name:'mindflow.'+action,input})})
  const result=await response.json()
  if (!result.ok) throw Error(result.error)
  return result.output
}

async function queue() {
  init({...parent,runtime:'direct',model:'default',orcaSessionId:'',messageQueue:[{id:'q_client_00001',text:'once'}]})
  await until(()=>!nodes()[0].messageQueue.length && logs().length)
  assert.equal(logs().length,1)
  assert.ok(fs.existsSync('.mindflow-direct-v1'))
}

async function handoff() {
  init(parent)
  const source=text=>fs.writeFileSync('source',JSON.stringify({orcaSessionId:sid,state:'done',
    entries:[{role:'user',text},{role:'assistant',text:'private answer'}]}))
  source('old source')
  const pin={nodeId:'n',orcaSessionId:sid}
  const add=(nodeId,fields)=>api('mutate',{op:'addNode',pageId:'p',nodeId,parentId:'n',runtime:'direct',
    host:'local',agent:'codex',model:'default',workDir:home,...fields})
  const target={pageId:'p',nodeId:'node_handoff'}
  const run=(promptOverride,fields)=>api('runNode',{...target,promptOverride,...fields})
  for (const handoffFrom of [{...pin,nodeId:'other'},{...pin,orcaSessionId:'wrong'},{...pin,host:'other'},null])
    await assert.rejects(add(target.nodeId,{handoffFrom}),/接力/)
  const snap=await add(target.nodeId,{handoffFrom:{...pin,entries:['forged']}})
  assert.deepEqual(snap.pages[0].nodes[1].handoffFrom,{...pin,host:'local'})
  assert.doesNotMatch(fs.readFileSync(graph,'utf8'),/old source|private answer|forged/)
  await assert.rejects(run('/status'),/接力/)
  await assert.rejects(api('queue',{...target,op:'enqueue',text:'/status'}),/接力/)
  await assert.rejects(run('task',{workflow:true}),/接力/)
  await assert.rejects(run('task',{answerQuestion:true,questionId:'q',expectedSessionId:sid,requestId:'r'}),/接力/)
  const state=graphState()
  state.pages[0].nodes[0].orcaSessionId='changed'
  write(state)
  await assert.rejects(run('task'),/接力/)
  state.pages[0].nodes[0].orcaSessionId=sid
  write(state)
  assert.equal(logs().length,0)
  source('fresh source')
  await api('queue',{...target,op:'enqueue',itemId:'q_handoff_01',text:'first turn'})
  await until(()=>!nodes()[1].messageQueue.length && logs().length)
  assert.match(logs()[0],/fresh source/)
  assert.match(logs()[0],/private answer/)
  assert.doesNotMatch(logs()[0],/old source|forged/)
  assert.ok(nodes()[1].orcaSessionId)
  assert.equal(nodes()[1].handoffFrom,undefined)
  assert.doesNotMatch(fs.readFileSync(graph,'utf8'),/fresh source|private answer|forged/)
  await run('next turn')
  await until(()=>logs().length===2)
  assert.doesNotMatch(logs()[1],/fresh source|private answer/)
  await add('node_normal')
  await run('normal',{nodeId:'node_normal'})
  await until(()=>logs().length===3)
  assert.doesNotMatch(logs()[2],/fresh source|private answer|MindFlow 对话接力/)
  const direct=nodes().find(n=>n.id==='node_normal')
  const ref={nodeId:direct.id,orcaSessionId:direct.orcaSessionId}
  await add('node_second',{parentId:direct.id,agent:'antigravity',handoffFrom:ref})
  await run('cross engine',{nodeId:'node_second'})
  await until(()=>logs().length===4)
  assert.match(logs()[3],/private response/)
  assert.match(logs()[3],/normal/)
  assert.doesNotMatch(logs()[3],/fresh source|private answer/)
}

async function answer() {
  init(parent)
  const epoch=randomUUID()
  execFileSync('/usr/bin/sqlite3',['agent-session-domain.db',`
    CREATE TABLE journal_chat_state(session_id,epoch,derived_turn_item_id,last_activity_at);
    CREATE TABLE journal_items(session_id,epoch,ordinal,item_id,turn_id,kind,message_role,root,hidden,subagent_row,signed_out,payload_json);
    CREATE TABLE journal_removed_turns(session_id,epoch,turn_id);
    CREATE TABLE journal_item_tombstones(session_id,epoch,item_id);
    CREATE TABLE journal_queue_cards(session_id,epoch,state);
    INSERT INTO journal_chat_state VALUES('${sid}','${epoch}',NULL,1);
    INSERT INTO journal_items VALUES('${sid}','${epoch}',1,'u',1,'message','user',1,0,0,0,'{"body":{"blocks":[{"type":"text","text":"test"}]}}');
    INSERT INTO journal_items VALUES('${sid}','${epoch}',2,'q',1,'question','assistant',1,0,0,0,'{"body":{"callId":"q","questions":[{"question":"allow?","options":["no","yes"]}]}}');`])
  const {pendingQuestion:q}=await api('readChat',ids)
  assert.equal(q.id,'q')
  const data={...ids,answerQuestion:true,questionId:q.id,expectedSessionId:sid,requestId:'opt_'+sid+':2:q',promptOverride:'no'}
  for (const change of [{questionId:'stale'},{requestId:'opt_'+sid+':1:q'},{expectedSessionId:'wrong'},{questionId:''}])
    await assert.rejects(api('runNode',{...data,...change}),/问题|会话/)
  assert.equal(fs.existsSync('answers'),false)
  assert.equal((await api('runNode',data)).answerDelivery,'confirmed')
  await assert.rejects(api('runNode',data),/已提交/)
  assert.equal(fs.readFileSync('answers','utf8'),'sent\n')
}

async function cold() {
  init(parent)
  const step={id:'one',kind:'task',runtime:'direct',host:'local',model:'codex::first',effort:'low',title:'draft',dir:home}
  const start=async change=>{
    const plan=await api('plan',{op:'save',pageId:'p',plan:{title:'cold',goal:'fixture',mode:'auto',steps:[{...step,...change}]}})
    return api('plan',{op:'start',id:plan.id,rev:plan.rev})
  }
  await start({})
  await until(()=>logs().length===1)
  assert.deepEqual(JSON.parse(fs.readFileSync('selection','utf8')),{agent:'codex',model:'first',effort:'low'})
  await assert.rejects(start({effort:'high'}),/强度/)
  await assert.rejects(start({model:'antigravity::first'}),/登录/)
  assert.equal(logs().length,1)
}

async function rebind() {
  const cwd=path.join(home,'project')
  fs.mkdirSync(cwd)
  init({...parent,orcaSessionId:'',workDir:cwd,model:'first',effort:'low',runtime:'direct'})
  const result=await api('runNode',{...ids,promptOverride:'first message'})
  const id=result.pages[0].nodes[0].orcaSessionId
  await until(()=>fs.existsSync(path.join(cwd,'calls')))
  init(parent)
  const snap=await api('getSnapshot',{})
  const session=snap.orcaSessions.find(s=>s.orcaSessionId===id)
  assert.equal(session.workDir,cwd)
  const request={op:'importSession',pageId:'p',orcaSessionId:id,runtime:'direct',workDir:home}
  await assert.rejects(api('mutate',{...request,host:'remote'}),/本机/)
  await assert.rejects(api('mutate',{...request,agent:'antigravity'}),/引擎/)
  const imported=await api('mutate',request)
  const bound=imported.pages[0].nodes.find(n=>n.orcaSessionId===id)
  assert.equal(bound.workDir,cwd)
  assert.equal(bound.agent,'codex')
  assert.equal(bound.model,'first')
  assert.equal(bound.effort,'low')
  await api('runNode',{pageId:'p',nodeId:bound.id,promptOverride:'continue'})
  await until(()=>fs.readFileSync(path.join(cwd,'calls'),'utf8').trim().split('\n').length===2)
  assert.equal(logs().length,0)
  assert.equal(nodes().find(n=>n.id===bound.id).orcaSessionId,id)
}

try {
  await ({queue,handoff,answer,cold,rebind})[scenario]()
} finally { dashboard.stopDashboardServer() }
