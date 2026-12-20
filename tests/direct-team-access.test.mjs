import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {once} from 'node:events'
import {pathToFileURL} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {workerJob,runDirect} from '../mindflow-hub/direct-worker.mjs'
import {directAgents,directHistory,directAnswer,directStop} from '../mindflow-hub/direct-runtime.mjs'
import {readAccessMode} from '../mindflow-hub/direct-access.mjs'

// Real stdio peers. They intentionally ask for approvals even if the CLI was
// launched in full mode. No command is executed and no URL is contacted.
const peer=String.raw`
const codex=process.argv[2]==='app-server'
const sid=process.env.CONTEXT_DOCK_SESSION_ID
const threadId='fake-'+sid,sessionId=threadId,turnId='turn'
const turn={id:turnId,status:'inProgress'}
const options=['allow_always','allow_once','reject_once'].map(kind=>({kind,optionId:kind}))
const requests=codex?[
  ['item/commandExecution/requestApproval',{command:'fixture'}],
  ['item/commandExecution/requestApproval',{networkApprovalContext:{host:'fixture.invalid'}}],
  ['item/permissions/requestApproval',{permissions:{network:{enabled:true}}}],
  ['item/tool/requestUserInput',{questions:[{id:'theme',question:'Choose a theme',options:[{label:'Blue'},{label:'Red'}]}]}]
]:['execute','fetch','other'].map((kind,i)=>['session/request_permission',{
  toolCall:{kind,toolCallId:'tool'+i,title:['Run fixture','Fetch fixture','Review special tool'][i]},options
}])
const write=data=>console.log(JSON.stringify(data))
const log={args:process.argv.slice(2),responses:[]}
let n=0,promptId
function next() {
  if(n===requests.length) {
    require('node:fs').appendFileSync(sid+'.log',JSON.stringify(log)+'\n')
    if(codex) write({method:'turn/completed',params:{threadId,turn:{...turn,status:'completed'}}})
    else write({id:promptId,result:{stopReason:'end_turn'}})
    return
  }
  const [method,p]=requests[n++]
  write({method,id:100+n,params:{...(codex?{threadId,turnId}:{sessionId}),...p}})
}
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params,result}=JSON.parse(line)
  const reply=value=>write({id,result:value})
  if(!method) { log.responses.push(result);return next() }
  if(method==='initialize') return reply({agentCapabilities:{loadSession:true}})
  if(['thread/start','thread/resume','session/new','session/load'].includes(method)) {
    log.start=method
    log.previous=params.threadId || params.sessionId
    log.policy=params.approvalPolicy
    log.sandbox=params.sandbox
    return reply(codex?{thread:{id:threadId}}:{sessionId})
  }
  if(method==='turn/start'||method==='session/prompt') {
    promptId=id
    if(codex) reply({turn})
    next()
  }
})
`

async function fixture(t,agent) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf-team-access-')))
  const previous={...process.env}
  const vaultDir=path.join(home,'vault')
  const cwd=path.join(home,'workspace')
  fs.mkdirSync(vaultDir)
  fs.mkdirSync(cwd)
  for (const key of Object.keys(process.env)) if (!['TMPDIR','TEMP','TMP','NODE_TEST_CONTEXT'].includes(key)) delete process.env[key]
  Object.assign(process.env,{HOME:home,PATH:home,MINDFLOW_TEST_CODEX:'1',
    CONTEXT_DOCK_DISABLE_ORCA_DB:'1',CONTEXT_DOCK_VAULT:vaultDir,MINDFLOW_DIRECT_TIMEOUT_MS:'10000'})
  t.after(async()=>{
    try {
      assert.equal(os.homedir(),home)
      for (const a of directAgents()) if (['working','waiting'].includes(a.state)) await directStop(a.orcaSessionId)
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key]
      Object.assign(process.env,previous)
      fs.rmSync(home,{recursive:true,force:true})
    }
  })
  assert.equal(os.homedir(),home)
  for (const bin of ['codex','agy']) fs.writeFileSync(path.join(home,bin),'#!'+process.execPath+'\n'+peer,{mode:0o700})

  // Use the Dashboard policy writer in a private copy with just the OS dialog replaced.
  const src=new URL('../context-dock-plugin/src/access-dashboard.mjs',import.meta.url)
  const writer=fs.readFileSync(src,'utf8').replace("'node:child_process'","'./dialog.mjs'")
  assert.doesNotMatch(writer,/node:child_process/)
  fs.writeFileSync(path.join(home,'dialog.mjs'),"export function execFile(_cmd,_args,_opts,done){done(null,{stdout:'approved'})}")
  fs.writeFileSync(path.join(home,'access-dashboard.mjs'),writer)
  fs.copyFileSync(new URL('../mindflow-hub/direct-access.mjs',import.meta.url),path.join(home,'direct-access.mjs'))
  const {dashboardAccess}=await import(pathToFileURL(path.join(home,'access-dashboard.mjs')))
  async function select(mode) {
    assert.equal(os.homedir(),home)
    await dashboardAccess({name:'mindflow.setAccessMode',input:{mode,confirmed:true}},t.signal)
    assert.equal(readAccessMode(),mode)
  }

  const root={id:'node_parent',title:'Parent',host:'fixture',runtime:'direct',agent,model:'default',inputs:[],outputs:[]}
  fs.writeFileSync(path.join(home,'hub-state.json'),JSON.stringify({activePageId:'p',pages:[{id:'p',workDir:cwd,nodes:[root]}]}))
  const {server,buildSnapshot}=createStandaloneHub({dataDir:home,authToken:'fixture'})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const workerId='fixture'
  async function api(route,body) {
    const result=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{
      method:body?'POST':'GET',headers:{authorization:'Bearer fixture','content-type':'application/json'},
      body:JSON.stringify(body),signal:AbortSignal.timeout(4000)}).then(r=>r.json())
    assert.ok(result.ok,result.error)
    return result
  }
  async function launch(nodeId,parent,agent,sid) {
    const beat=await api('worker/heartbeat',{workerId,agents:directAgents(),capabilities:{
      directEngines:{codex:true,antigravity:true},directStatus:{codex:'ready',antigravity:'ready'}}})
    assert.deepEqual(beat.jobs,[])
    const spawn=parent && !sid
    const input=spawn?{pageId:'p',parentNodeId:parent.id,parentSessionId:parent.orcaSessionId,
      childNodeId:nodeId,agent,model:'default',title:nodeId,prompt:'fixture'}:
      {pageId:'p',nodeId,promptOverride:'fixture',expectedSessionId:sid || ''}
    const pending=api('request',{name:spawn?'mindflow.spawnSubagent':'mindflow.runNode',input})
    const poll=api('worker/poll?workerId='+workerId)
    const {jobs:[job]}=await Promise.race([poll,pending])
    assert.equal(workerJob(job),'runNode')
    assert.equal(job.payload.node.runtime,'direct')
    assert.equal(job.payload.node.agent,agent)
    const result=await runDirect(job.payload,{workerId,vaultDir,jobId:job.jobId,signal:t.signal,sync:async()=>{}})
    await api('worker/result',{workerId,jobId:job.jobId,ok:true,result})
    await pending
    const node=buildSnapshot().pages[0].nodes.find(n=>n.id===nodeId)
    assert.equal(node.orcaSessionId,sid || result.orcaSessionId)
    assert.equal(node.parentId || null,parent?.id || null)
    assert.equal(node.sessionHost,workerId)
    return node
  }
  return {select,launch,cwd}
}

async function verifyTurn(cwd,node,round) {
  const sid=node.orcaSessionId,codex=node.agent==='codex',full=round<2
  const questions=[]
  for (let i=0;i<350;i++) {
    const chat=await directHistory(sid)
    if (chat.state==='done') break
    assert.notEqual(chat.state,'failed',chat.lastError)
    if (chat.pendingQuestion) {
      const {id,questions:[q]}=chat.pendingQuestion
      questions.push(q.title.split('\n')[0])
      await directAnswer(sid,id,q.title==='Choose a theme'?'Red':'拒绝')
    }
    await delay(12)
  }
  assert.equal((await directHistory(sid)).state,'done')
  const logs=fs.readFileSync(path.join(cwd,sid+'.log'),'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(logs.length,round+1)
  const log=logs[round]
  assert.equal(log.previous,round?'fake-'+sid:undefined)
  if (codex) {
    assert.equal(log.start,round?'thread/resume':'thread/start')
    assert.equal(log.policy,full?'never':'on-request')
    assert.equal(log.sandbox,full?'danger-full-access':undefined)
    assert.deepEqual(questions,full?['Choose a theme']:['是否允许执行命令或网络操作？','是否允许执行命令或网络操作？','是否允许授予本轮权限？','Choose a theme'])
    assert.deepEqual(log.responses.slice(0,2),Array(2).fill({decision:full?'accept':'decline'}))
    assert.deepEqual(log.responses[2],{permissions:full?{network:{enabled:true}}:{},scope:'turn'})
    assert.deepEqual(log.responses[3],{answers:{theme:{answers:['Red']}}})
  } else {
    assert.equal(log.start,round?'session/load':'session/new')
    assert.equal(log.args.includes('--dangerously-skip-permissions'),full)
    assert.deepEqual(questions,full?['Review special tool']:['Run fixture','Fetch fixture','Review special tool'])
    assert.deepEqual(log.responses.map(r=>r.outcome.optionId),full?['allow_once','allow_once','reject_once']:Array(3).fill('reject_once'))
  }
}

for (const first of ['codex','antigravity']) test('same-device direct team starting with '+first+' rechecks local access each turn',{timeout:30000},async t=>{
  const {select,launch,cwd}=await fixture(t,first)
  assert.equal(readAccessMode(),'default')
  const team=[]
  for (let round=0;round<3;round++) {
    if (round===0) await select('full')
    if (round===2) await select('default')
    for (const [level,id] of ['node_parent','node_child01','node_grand01'].entries()) {
      const agent=level===1?(first==='codex'?'antigravity':'codex'):first
      const node=await launch(id,team[level-1],agent,team[level]?.orcaSessionId)
      team[level]=node
      await verifyTurn(cwd,node,round)
    }
    assert.equal(new Set(team.map(n=>n.orcaSessionId)).size,3)
  }
})
