import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {deliveryRule} from '../mindflow-hub/prompt-decoder.mjs'
import {runProvider,directCapabilities} from '../mindflow-hub/direct-provider.mjs'

const sid='00000000-0000-8000-8000-000000000001'
function fixture(t) {
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'direct-provider-'))
  const env=process.env
  process.env={HOME:cwd,PATH:cwd,MINDFLOW_TEST_CODEX:'1',ORCA_AGENT_SESSION_ID:'wrong',CODEX_THREAD_ID:'wrong',
    CONTEXT_DOCK_WORKSPACE_ID:'wrong',ANTIGRAVITY_CONVERSATION_ID:'wrong'}
  t.after(()=>{process.env=env;fs.rmSync(cwd,{recursive:true,force:true})})
  const file=path.join(cwd,'image.png')
  fs.writeFileSync(file,Buffer.from('89504e470d0a1a0a','hex'))
  const sessions=[],events=[]
  const options={cwd,sid,images:[{path:file}],model:'default',prompt:'sample',signal:AbortSignal.timeout(20000),
    onSession:id=>sessions.push(id),onEvent:event=>events.push(event)}
  const log=()=>fs.readFileSync(path.join(cwd,'log'),'utf8').trim().split('\n').map(line=>JSON.parse(line))
  for (const name of ['codex','agy']) fs.writeFileSync(path.join(cwd,name),'#!'+process.execPath+'\n'+fake,{mode:0o700})
  return {cwd,options,log,sessions,events}
}

const fake=String.raw`
const fs=require('node:fs')
const args=process.argv.slice(2)
const codex=args[0]==='app-server'
const {CONTEXT_DOCK_SESSION_ID,CONTEXT_DOCK_WORKDIR,ORCA_AGENT_SESSION_ID,CODEX_THREAD_ID,CONTEXT_DOCK_WORKSPACE_ID,ANTIGRAVITY_CONVERSATION_ID}=process.env
const log=value=>fs.appendFileSync('log',JSON.stringify(value)+'\n')
log({args,CONTEXT_DOCK_SESSION_ID,CONTEXT_DOCK_WORKDIR,ORCA_AGENT_SESSION_ID,CODEX_THREAD_ID,CONTEXT_DOCK_WORKSPACE_ID,ANTIGRAVITY_CONVERSATION_ID})
const send=value=>console.log(JSON.stringify({jsonrpc:'2.0',...value}))
const provider='private-id'
const threadId=provider,turnId='turn',sessionId=provider
const event=(method,params)=>send({method,params:{threadId,turnId,...params}})
const update=update=>event('session/update',{sessionId,update})
const text=text=>update({sessionUpdate:'agent_message_chunk',content:{type:'text',text}})
let prompt,requestId
require('node:readline').createInterface({input:process.stdin}).on('line',msg=>{
  const data=JSON.parse(msg)
  log(data)
  const {method,id,params}=data
  const reply=result=>send({id,result})
  if (method==='initialize') reply({agentCapabilities:{loadSession:true,promptCapabilities:{image:true}}})
  if (method==='model/list') reply({data:['custom','sample'].map(model=>({model,supportedReasoningEfforts:[{reasoningEffort:'high'}]}))})
  if (method==='thread/start' || method==='thread/resume') reply({thread:{id:threadId},
    model:process.env.SUBSTITUTE?'other':params.model || 'sample',reasoningEffort:'high'})
  const configOptions=[{id:'thought_level',currentValue:'high'}]
  if (method==='session/load') {text('old');reply(params.sessionId===provider?{configOptions}:{sessionId:provider})}
  if (method==='session/new') reply({sessionId,configOptions})
  if (method==='session/set_model') reply({currentModelId:process.env.SUBSTITUTE?'other':params.modelId})
  if (method==='turn/start' || method==='session/prompt') {
    requestId=id
    prompt=(params.input || params.prompt)[0].text
    if (prompt==='crash') process.exit(2)
    if (prompt==='error') return send({id,error:{code:-32000,message:'Authentication required, private-id'}})
    if (codex) {
      const turn={id:turnId,status:'inProgress'}
      if (prompt.startsWith('burst')) {
        const approval=(id,threadId,turnId,command)=>({id,method:'item/commandExecution/requestApproval',params:{threadId,turnId,command}})
        const batch=[{id,result:{turn}}]
        if (prompt==='burst-started') batch.push({method:'turn/started',params:{threadId,turn}})
        if (prompt==='burst-mixed') batch.push(approval(2,'other',turnId,'wrong thread'),
          approval(3,threadId,'stale','wrong turn'),approval(4,threadId,undefined,'missing turn'))
        batch.push(approval(1,threadId,turnId,'current'))
        return process.stdout.write(batch.map(m=>JSON.stringify(m)).join('\n')+'\n')
      }
      reply({turn})
      event('item/agentMessage/delta',{itemId:'a',delta:'hello'})
      event('item/completed',{item:{type:'agentMessage',id:'a',text:'hello'}})
      if (prompt==='view') {
        event('item/started',{item:{type:'imageView',path:'fixture.png'}})
        event('item/completed',{item:{type:'imageView',path:'fixture.png'}})
      }
      event('item/started',{item:{type:'commandExecution'}})
      send({method:'item/commandExecution/requestApproval',id:1,params:{threadId,turnId,command:'sample'}})
    } else {
      text('hello')
      update({sessionUpdate:'tool_call',title:'sample',toolCallId:'t'})
      send({method:'session/request_permission',id:1,params:{sessionId,toolCall:{title:'sample'},options:[
        {optionId:'always',kind:'allow_always'},{optionId:'yes',kind:'allow_once'},{optionId:'no',kind:'reject_once'}]}})
    }
  }
  if (!method && id===1) {
    if (codex) event('turn/completed',{turn:{id:turnId,status:prompt==='fail'?'failed':'completed'}})
    else send({id:requestId,result:{stopReason:prompt==='fail'?'cancelled':'end_turn'}})
  }
})
`

test('direct engine discovery excludes empty and relative PATH entries and uses macOS user bins',t=>{
  const {cwd}=fixture(t)
  assert.deepEqual(directCapabilities(),{codex:true,antigravity:true})
  process.env.PATH=':.:../'+path.basename(cwd)
  const prev=process.cwd()
  process.chdir(cwd)
  try {
    assert.deepEqual(directCapabilities(),{codex:false,antigravity:false})
    if (process.platform==='darwin') {
      for (const [name,dir] of [['agy','.local/bin'],['codex','.npm-global/bin']]) {
        fs.mkdirSync(dir,{recursive:true})
        fs.renameSync(name,path.join(dir,name))
      }
      assert.deepEqual(directCapabilities(),{codex:true,antigravity:true})
    }
  } finally {process.chdir(prev)}
})

for (const agent of ['codex','antigravity']) {
  const codex=agent==='codex'
  for (const resume of [false,true]) test(agent+' direct '+(resume?'resume and grant once':'start and deny'),async t=>{
    const {options,sessions,events,log,cwd}=fixture(t)
    await runProvider({...options,agent,providerId:resume?'private-id':'',model:resume?'custom':'default',effort:'high',
      onQuestion:async q=>resume?q.options[1]:'unknown'})
    assert.deepEqual(sessions,['private-id'])
    assert.deepEqual(events.map(e=>e.text || e.kind),['hello','tool'])
    const [env,...calls]=log()
    assert.deepEqual(env,{args:codex?['app-server','--stdio']:['acp','--stdio'],
      CONTEXT_DOCK_SESSION_ID:sid,CONTEXT_DOCK_WORKDIR:cwd,ORCA_AGENT_SESSION_ID:sid})
    const get=method=>calls.find(c=>c.method===method)?.params
    const start=get(codex?(resume?'thread/resume':'thread/start'):(resume?'session/load':'session/new'))
    assert.equal(start.threadId || start.sessionId,resume?'private-id':undefined)
    const mcp=codex?start.config.mcp_servers.context_dock:start.mcpServers[0]
    assert.ok(fs.existsSync(mcp.args[0]))
    const identity=codex?mcp.env:Object.fromEntries(mcp.env.map(o=>[o.name,o.value]))
    assert.equal(identity.CONTEXT_DOCK_SESSION_ID,sid)
    assert.equal(identity.CONTEXT_DOCK_WORKDIR,cwd)
    assert.equal(identity.CONTEXT_DOCK_TAB_ID,'structured-agent-session-'+sid)
    const blocks=codex?get('turn/start').input:get('session/prompt').prompt
    assert.equal(blocks[0].text,options.prompt)
    assert.deepEqual(blocks.filter(b=>b.type==='text').map(b=>b.text),[options.prompt,deliveryRule()])
    const reply=calls.find(c=>c.result).result
    if (codex) {
      assert.equal(start.model,resume?'custom':undefined)
      assert.equal(get('turn/start').effort,'high')
      assert.equal(get('turn/start').input[1].path,options.images[0].path)
      assert.deepEqual(reply,{decision:resume?'accept':'decline'})
    } else {
      assert.equal(get('session/set_model')?.modelId,resume?'custom':undefined)
      assert.equal(get('session/prompt').prompt[1].mimeType,'image/png')
      assert.equal(reply.outcome.optionId,resume?'yes':'no')
    }
  })
  test(agent+' stops while approval pending',async t=>{
    const {options,log}=fixture(t)
    const controller=new AbortController()
    await assert.rejects(runProvider({...options,agent,signal:controller.signal,
      onQuestion:()=>{controller.abort();return new Promise(()=>{})}}),{name:'AbortError'})
    assert.ok(log().some(c=>c.method===(codex?'turn/interrupt':'session/cancel')))
  })
  test(agent+' rejects mismatched sessions, failed turns, EOF and redacts RPC errors',async t=>{
    const {options}=fixture(t)
    await assert.rejects(runProvider({...options,agent,providerId:'different'}),/不匹配/)
    for (const prompt of ['fail','crash','error']) await assert.rejects(
      runProvider({...options,agent,prompt}),e=>!e.message.includes('private-id') && /未正常完成|中断|登录/.test(e.message))
  })
}

for (const prompt of ['burst','burst-started','burst-mixed']) {
  test('Codex approval and start response in one write interrupt only the confirmed turn: '+prompt,async t=>{
    const {options,log}=fixture(t)
    const controller=new AbortController()
    const questions=[]
    await assert.rejects(runProvider({...options,agent:'codex',prompt,
      signal:AbortSignal.any([options.signal,controller.signal]),
      onQuestion:({title})=>{
        questions.push(title)
        controller.abort()
        return new Promise(()=>{})
      }}),{name:'AbortError'})
    assert.equal(questions.length,1)
    assert.match(questions[0],/current$/)
    assert.deepEqual(log().filter(c=>c.method==='turn/interrupt').map(c=>c.params),
      [{threadId:'private-id',turnId:'turn'}])
  })
}

for (const agent of ['codex','antigravity']) test(agent+' rejects silent substitution before prompting',async t=>{
  const {options,log}=fixture(t)
  process.env.SUBSTITUTE='1'
  await assert.rejects(runProvider({...options,agent,model:'custom',providerId:'private-id'}),{code:'DIRECT_MODEL_MISMATCH'})
  assert.ok(!log().some(c=>c.method==='turn/start' || c.method==='session/prompt'))
})

test('Codex emits exactly one completed image view and never infers browser access from prompt',async t=>{
  const {options,log,events}=fixture(t)
  await runProvider({...options,agent:'codex',prompt:'view'})
  assert.deepEqual(events.filter(e=>e.kind==='imageView'),[{kind:'imageView',item:{type:'imageView',path:'fixture.png'}}])
  assert.equal(log().find(c=>c.method==='thread/start').params.config.mcp_servers.mindflow_browser.enabled,false)
})
