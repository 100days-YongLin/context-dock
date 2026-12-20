import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {ChildProcess,execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {setTimeout as delay} from 'node:timers/promises'

// Only the CLI is synthetic. Keep the provider, RPC, session store and team router intact.
const cli=String.raw`
const fs=require('node:fs')
if (process.argv[2]==='login') process.exit(0)
if (process.argv[2]==='models') { console.log('fixture'); process.exit(0) }
const acp=process.argv[2]==='acp'
let promptId
const threadId=process.env.CONTEXT_DOCK_SESSION_ID
const turnId='test-turn'
const send=data=>console.log(JSON.stringify({jsonrpc:'2.0',...data}))
const event=(method,params)=>send({method,params:{threadId,turnId,...params}})
function finish(text) {
  if (acp) {
    send({method:'session/update',params:{sessionId:threadId,
      update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}})
    return send({id:promptId,result:{stopReason:'end_turn'}})
  }
  event('item/completed',{item:{type:'agentMessage',id:'message',text}})
  event('turn/completed',{turn:{id:turnId,status:'completed'}})
}
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {method,id,params,result}=JSON.parse(line)
  const reply=result=>send({id,result})
  if (method==='initialize') reply({agentCapabilities:{loadSession:true}})
  if (method==='session/new' || method==='session/load') reply({sessionId:threadId})
  if (method==='model/list') reply({data:[{model:'fixture'}]})
  if (method==='thread/start' || method==='thread/resume')
    reply({thread:{id:threadId},model:'fixture'})
  if (method==='turn/interrupt') reply({})
  if (method==='turn/start' || method==='session/prompt') {
    promptId=id
    const prompt=(params.input || params.prompt)[0].text
    const tag=prompt.match(/PROBE_[A-Z]+/g)?.at(-1) || 'notice'
    fs.appendFileSync(process.env.HOME+'/turns',JSON.stringify({threadId,tag})+'\n')
    if (!acp) reply({turn:{id:turnId,status:'inProgress'}})
    if (tag==='PROBE_HOLD') return
    if (tag==='PROBE_ASK' && acp) return send({id:502,method:'session/request_permission',
      params:{sessionId:threadId,toolCall:{title:'Permit fixture?',rawInput:{command:'echo PRIVATE_FIXTURE'}},options:[
        {kind:'allow_once',optionId:'once'},{kind:'reject_once',optionId:'reject'}]}})
    if (tag==='PROBE_ASK') return send({id:501,method:'item/tool/requestUserInput',
      params:{threadId,turnId,questions:[{id:'choice',question:'Choose a color',options:[{label:'Blue'},{label:'Red'}]}]}})
    finish('received '+tag)
  }
  if (!method && id===502) finish('chosen '+result.outcome.optionId)
  if (!method && id===501) finish('chosen '+result.answers.choice.answers[0])
})
`

async function scenario(binary) {
  const codex=binary==='codex'
  const title=codex?'Choose a color':'Permit fixture?\n{"command":"echo PRIVATE_FIXTURE"}'
  const answer=codex?'Blue':'拒绝'
  const reply=codex?'chosen Blue':'chosen reject'
  const home=process.cwd()
  assert.equal(os.homedir(),home)
  assert.equal(process.env.PATH,path.join(home,'bin'))
  const independent=process.env.MINDFLOW_STANDALONE==='1'
  assert.equal(fs.existsSync(process.env.ORCA_CLI_COMMAND),independent)
  // Observe even a failed spawn that a discovery fallback might otherwise hide.
  const starts=[]
  const spawn=ChildProcess.prototype.spawn
  ChildProcess.prototype.spawn=function(options) {
    const name=path.basename(options.file)
    starts.push(name)
    if (['codex','agy','orca'].includes(name)) assert.equal(options.file,path.join(home,'bin',binary))
    return spawn.call(this,options)
  }
  const dashboard=await import('./src/dashboard-server.mjs')
  const {callTeamTool}=await import('./src/team-tools.mjs')
  const {url}=await dashboard.ensureDashboardServer({preferredPort:0})
  async function dispatch(name,input) {
    const res=await fetch(url+'/api/request',{method:'POST',headers:{origin:url,'content-type':'application/json'},
      body:JSON.stringify({name,input})})
    const result=await res.json()
    if (!result.ok) throw Error(name+': '+result.error)
    return result.output
  }
  const api=(name,input={})=>dispatch('mindflow.'+name,input)
  const turns=()=>fs.readFileSync('turns','utf8').trim().split('\n').map(line=>JSON.parse(line))
  async function until(label,read) {
    const deadline=Date.now()+10000
    do {
      const value=await read()
      if (value) return value
      await delay(80)
    } while (Date.now()<deadline)
    assert.fail('Timed out: '+label)
  }
  try {
    if (independent) {
      assert.equal((await import('./src/macos-bridge.mjs')).resolveOrcaBin(),'')
      await assert.rejects(api('mutate',{op:'addPage',payload:{runtime:'orca'}}),/仅供查阅/)
      const {standaloneInput}=await import('./src/standalone.mjs')
      const target={host:'mini',targetWorkDir:'/fixture',parentNodeId:'parent'}
      assert.deepEqual(standaloneInput('mindflow.spawnSubagent',target),{...target,runtime:'direct',agent:'codex'})
      const calls=[]
      const legacy=async(name,input)=>{
        calls.push(name)
        if (name==='mindflow.readChat') return {entries:[{role:'assistant',text:'fixture'}]}
        return {pages:[{id:'old',nodes:[{id:'root',title:'Root'},{id:'legacy',parentId:'root',
          title:'Old',runtime:'orca',orcaSessionId:'legacy-sid',liveState:'working'}]}]}
      }
      const oldTool=(name,args)=>callTeamTool(legacy,name,args,{pageId:'old',nodeId:'root'})
      assert.equal((await oldTool('read_child_agent',{role:'Old'})).entries[0].text,'fixture')
      for (const fields of [{},{steer:true},{questionId:'q'}])
        await assert.rejects(oldTool('dispatch_to_child_agent',{role:'Old',prompt:'demo',...fields}),/仅供查阅/)
      assert.ok(calls.every(name=>['mindflow.getSnapshot','mindflow.readChat'].includes(name)))
    }
    const created=await api('mutate',{op:'addPage',title:'Demo',workDir:path.join(home,'project')})
    const page=created.pages.at(-1),pageId=page.id,parent=page.nodes[0]
    assert.equal(parent.runtime,'direct')
    assert.equal(parent.agent,codex?'codex':'antigravity')
    const root={pageId,nodeId:parent.id}
    const launched=await api('runNode',{...root,promptOverride:'PROBE_ROOT'})
    const parentSessionId=launched.pages.at(-1).nodes[0].orcaSessionId
    assert.ok(parentSessionId)
    await until('parent',async()=> (await api('readChat',root)).state==='done')
    assert.deepEqual(turns(),[{threadId:parentSessionId,tag:'PROBE_ROOT'}])
    const role='Reviewer'
    await api('mutate',{op:'addNode',pageId,parentId:parent.id,title:role})
    const tool=(name,args)=>callTeamTool(dispatch,name,args,{pageId,parentSessionId})
    const roster=async()=> (await tool('list_child_agents',{})).children[0]
    const read=()=>tool('read_child_agent',{role})
    const send=(prompt,fields)=>tool('dispatch_to_child_agent',{role,prompt,...fields})
    const child=await roster()
    assert.equal(child.runtime,'direct')
    const first=await send('PROBE_ASK',{requestId:'test-question'})
    const sid=first.orcaSessionId
    assert.ok(sid && sid!==parentSessionId)
    const question=await until('child question',async()=>{
      const chat=await read()
      return chat.questionId && chat
    })
    assert.equal(question.pendingQuestion.questions[0].title,title)
    const {questionId}=question
    const notices=async()=> (await api('readChat',root)).entries.filter(e=>
      e.role==='user' && e.text.includes('【MindFlow 直属子代理待确认】'))
    await until('question forwarded to parent',async()=> (await notices()).length===1)
    const [{text}]=await notices()
    assert.ok(text.includes('"questionId":'+JSON.stringify(questionId)))
    if (codex) assert.ok(text.includes(title))
    else {
      assert.match(text,/【MindFlow 直属子代理待确认】单次工具调用待审批。/)
      assert.doesNotMatch(text,/Permit fixture|PRIVATE_FIXTURE|"command"/)
    }
    await assert.rejects(send('Red',{questionId:'stale'}),/问题/)
    await assert.rejects(send('invalid choice',{questionId}),/审批选项/)
    assert.equal((await read()).questionId,questionId)
    assert.equal((await send(answer,{questionId})).answerDelivery,'confirmed')
    await until('child reply',async()=> (await read()).entries.some(e=>e.role==='assistant' && e.text===reply))
    await assert.rejects(send('Red',{questionId}),/问题/)
    await send('PROBE_HOLD',{requestId:'test-hold'})
    await until('busy',async()=> (await roster()).state==='working' && turns().some(t=>t.tag==='PROBE_HOLD'))
    const queued=()=>send('PROBE_NEXT',{requestId:'test-next'})
    await queued()
    await queued()
    assert.equal((await roster()).queuedCount,1)
    const target={pageId,nodeId:child.nodeId,expectedSessionId:sid}
    await api('stopNode',target)
    const current=async()=> (await api('getSnapshot')).pages.find(p=>p.id===pageId).nodes.find(n=>n.id===child.nodeId)
    await until('paused',async()=> (await current()).queuePaused && (await roster()).state!=='working')
    assert.equal((await roster()).queuedCount,1)
    assert.ok(!turns().some(t=>t.tag==='PROBE_NEXT'))
    await api('queue',{...target,op:'resume'})
    await until('resumed',async()=> (await read()).entries.some(e=>e.role==='assistant' && e.text==='received PROBE_NEXT'))
    assert.equal((await roster()).queuedCount,0)
    assert.equal((await notices()).length,1)
    assert.ok(starts.includes(binary))
    assert.ok(!starts.includes('orca'))
    assert.deepEqual(turns().filter(t=>t.threadId===sid).map(t=>t.tag),['PROBE_ASK','PROBE_HOLD','PROBE_NEXT'])
  } finally {
    dashboard.stopDashboardServer()
    ChildProcess.prototype.spawn=spawn
  }
}

if (process.argv[2]==='isolated-team') {
  await scenario(process.argv[3])
} else for (const mode of ['codex','agy','standalone']) test(mode+' without Orca calls: delegate, answer, stop and resume once',async t=>{
  const binary=mode==='standalone'?'codex':mode
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'standalone-team-')))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  for (const dir of ['project','vault','bin']) fs.mkdirSync(path.join(home,dir))
  const bin=path.join(home,'bin')
  fs.writeFileSync(path.join(bin,binary),'#!'+process.execPath+'\n'+cli,{mode:0o700})
  if (mode==='standalone') fs.writeFileSync(path.join(bin,'orca'),'#!/bin/sh\nexit 99\n',{mode:0o700})
  const script=path.join(home,'scenario.mjs')
  fs.copyFileSync(fileURLToPath(import.meta.url),script)
  const src=new URL('../context-dock-plugin/src/',import.meta.url)
  fs.mkdirSync(path.join(home,'src'))
  for (const file of fs.readdirSync(src).filter(name=>name.endsWith('.mjs')))
    fs.copyFileSync(new URL(file,src),path.join(home,'src',file))
  await promisify(execFile)(process.execPath,[script,'isolated-team',binary],{
    cwd:home,timeout:40000,env:{HOME:home,PATH:bin,TMPDIR:home,
      MINDFLOW_STANDALONE:mode==='standalone'?'1':'0',ORCA_CLI_COMMAND:path.join(bin,'orca'),ORCA_USER_DATA_PATH:home,
      CONTEXT_DOCK_DISABLE_ORCA_DB:'1',CONTEXT_DOCK_VAULT:path.join(home,'vault')}
  })
})
