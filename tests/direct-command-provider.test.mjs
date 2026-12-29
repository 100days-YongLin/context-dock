import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {runProvider} from '../mindflow-hub/direct-provider.mjs'

const engine=String.raw`
const fs=require('node:fs')
if (process.argv[3]==='generate-json-schema') {
  const methods=['thread/goal/get','thread/goal/set','thread/goal/clear','thread/start','thread/resume',
    'turn/interrupt','thread/read','thread/compact/start','skills/list','model/list','account/usage/read',
    'hooks/list','plugin/installed','mcpServerStatus/list','command/exec']
  fs.writeFileSync('ClientRequest.json',JSON.stringify({oneOf:methods.map(method=>({properties:{method:{enum:[method]}}}))}))
  process.exit(0)
}
const send=data=>console.log(JSON.stringify(data))
const threadId='fixture',sessionId=threadId
const event=(method,params)=>send({method,params:{threadId,...params}})
let objective='sample'
const goal=status=>({threadId,objective,status,tokensUsed:42})
const turn=(id,status)=>event(status==='inProgress'?'turn/started':'turn/completed',{turn:{id,status}})
const catalog=(id,names)=>event('session/update',{sessionId:id,update:{sessionUpdate:'available_commands_update',availableCommands:names.map(name=>({name}))}})
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  fs.appendFileSync('log',line+'\n')
  const {method,id,params:p}=JSON.parse(line)
  const reply=result=>send({id,result})
  if (method==='initialize') reply({agentCapabilities:{loadSession:true}})
  if (method==='thread/start' || method==='thread/resume') reply({thread:{id:threadId}})
  if (method==='hooks/list') reply({data:[{hooks:[{enabled:true,eventName:'Stop',command:'secret'},{enabled:false,eventName:'private'}]}]})
  if (method==='plugin/installed') reply({marketplaces:[{plugins:[{installed:true,name:'demo'},{installed:false,name:'private'}]}]})
  if (method==='mcpServerStatus/list') reply({data:[{name:'fixture',url:'secret'},{name:'/private/file'}]})
  if (method==='thread/read') reply({thread:{id:threadId,model:'example',status:{type:'idle'}}})
  if (method?.startsWith('thread/goal/') && process.env.GOAL_REPLY) {
    const fixture=JSON.parse(process.env.GOAL_REPLY)
    if (fixture.unknown) return send({id,error:{code:-32600,message:'Invalid request: unknown variant '+String.fromCharCode(96)+method+String.fromCharCode(96)+', expected one of ...'}})
    return send({id,...fixture})
  }
  if (method==='thread/goal/get') reply({goal:goal('paused')})
  if (method==='thread/goal/clear') reply({cleared:true})
  if (method==='thread/goal/set') {
    if (p.status==='paused') return reply({goal:goal('paused')})
    event('thread/goal/updated',{goal:goal('paused')})
    objective=p.objective || objective
    reply({goal:goal('active')})
    turn('one','inProgress')
    event('item/agentMessage/delta',{turnId:'one',itemId:'a',delta:'first'})
    event('thread/goal/updated',{goal:goal('active')})
    event('thread/goal/updated',{turnId:'stale',goal:goal('complete')})
    event('thread/goal/updated',{turnId:'one',goal:{...goal('complete'),objective:'old'}})
    turn('one','completed')
    turn('two','inProgress')
    if (p.objective==='output') {
      const item={type:'commandExecution',id:'cmd'}
      const output=(delta,turnId='two')=>event('item/commandExecution/outputDelta',{turnId,itemId:item.id,delta})
      output('before')
      event('item/started',{turnId:'two',item})
      output('foreign','one')
      output(' ')
      output('private')
      output('private')
      output('changed')
      event('item/completed',{turnId:'two',item:{...item,status:'completed'}})
      output('late')
    }
    if (p.objective==='stop') return send({id:99,method:'item/commandExecution/requestApproval',params:{threadId,turnId:'two',command:'sample'}})
    setTimeout(()=>{
      event('item/agentMessage/delta',{turnId:'two',itemId:'b',delta:'second'})
      event('thread/goal/updated',{goal:goal('complete')})
      turn('two','completed')
    },30)
  }
  if (method==='thread/compact/start') {
    reply({})
    turn('compact','inProgress')
    setTimeout(()=>{
      if (!process.env.NO_ITEM) event('item/completed',{turnId:'compact',item:{type:'contextCompaction'}})
      turn('compact','completed')
    },35)
  }
  if (method==='skills/list') reply({data:[{skills:[{enabled:true,name:'visible',path:'private-path'},{enabled:false,name:'hidden'}]}]})
  if (method==='model/list') reply({data:[{model:'example',isDefault:true}]})
  if (method==='account/usage/read') reply({threadUsage:{groups:[{totalTokens:32},{totalTokens:10}]}})
  if (method==='turn/start') {reply({turn:{id:'normal',status:'completed'}})}
  if (method==='session/new' || method==='session/load') {
    catalog('other',['usage'])
    if (method==='session/load') catalog(sessionId,['goal','private-workflow','compact'])
    reply({sessionId})
    if (method==='session/new') setTimeout(()=>catalog(sessionId,['goal','private-workflow','compact']),20)
  }
  if (method==='session/prompt') {
    if (process.env.FAIL) return send({id,error:{code:-1,message:'private-path'}})
    reply({stopReason:'end_turn'})
  }
})
`

function setup(t) {
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'direct-commands-'))
  const old=process.env
  process.env={HOME:cwd,PATH:cwd,MINDFLOW_TEST_CODEX:'1'}
  t.after(()=>{process.env=old;fs.rmSync(cwd,{recursive:true,force:true})})
  for (const file of ['codex','agy']) fs.writeFileSync(path.join(cwd,file),'#!'+process.execPath+'\n'+engine,{mode:0o700})
  const events=[],catalogs=[]
  const run=(command,extra={})=>runProvider({agent:'codex',sid:'sample',cwd,providerId:'fixture',command,
    prompt:'wrapped /goal wrong',signal:AbortSignal.timeout(20000),onSession:id=>assert.equal(id,'fixture'),
    onEvent:e=>events.push(e.text),onCommands:async names=>catalogs.push(names),...extra})
  const calls=()=>fs.readFileSync(path.join(cwd,'log'),'utf8').trim().split('\n').map(line=>JSON.parse(line))
  return {run,calls,events,catalogs,cwd}
}

test('Codex metadata commands never start, load or prompt a thread',async t=>{
  const {run,calls,events,catalogs}=setup(t)
  for (const [cmd,expected] of [['/help',/goal/],['/hooks',/Stop/],['/mcp',/fixture/],['/plugins',/demo/],['/status',/空闲/],['/skills',/visible/],
    ['/model',/example/],['/usage',/42/],['/goal',/暂停/],['/goal pause',/暂停/],['/goal clear',/清除/]]) {
    await run(cmd)
    assert.match(events.at(-1),expected)
  }
  assert.deepEqual(catalogs[0],['goal','status','compact','skills','model','usage','help','mcp','hooks','plugins'])
  assert.doesNotMatch(events.join(''),/hidden|private|secret/)
  assert.ok(!calls().some(c=>['thread/start','thread/resume','turn/start'].includes(c.method)))
})

test('Codex lets the engine continue and ignores stale paused snapshots',async t=>{
  const {run,calls,events}=setup(t)
  await run('/goal sample',{providerId:''})
  await run('/goal resume')
  const params=calls().filter(c=>c.method==='thread/goal/set').map(c=>c.params)
  assert.deepEqual(params,[{threadId:'fixture',objective:'sample',status:'active',origin:'user'},
    {threadId:'fixture',status:'active',origin:'user'}])
  assert.ok(!calls().some(c=>c.method==='turn/start'))
  assert.equal(events.filter(e=>e==='second').length,2)
  assert.match(events.at(-1),/已完成/)
})

test('stop pauses a live Codex goal and interrupts only its current turn',async t=>{
  const {run,calls}=setup(t)
  const stop=new AbortController()
  await assert.rejects(run('/goal stop',{signal:AbortSignal.any([stop.signal,AbortSignal.timeout(20000)]),
    onQuestion:()=>{stop.abort();return '允许'}}),{name:'AbortError'})
  assert.ok(!calls().some(c=>c.result?.decision==='accept'))
  const last=calls().filter(c=>c.method).slice(-2)
  assert.deepEqual(last.map(c=>c.method),['thread/goal/set','turn/interrupt'])
  assert.equal(last[0].params.status,'paused')
  assert.deepEqual(last[1].params,{threadId:'fixture',turnId:'two'})
})

test('compact requires an actual completed compaction item and successful turn',async t=>{
  const {run,events}=setup(t)
  await run('/compact')
  assert.match(events.at(-1),/已压缩/)
  process.env.NO_ITEM='1'
  await assert.rejects(run('/compact'),{code:'DIRECT_COMMAND_FAILED'})
})

test('explicit commands only, no parsing prompts or additional lines',async t=>{
  const {run,calls}=setup(t)
  for (const cmd of ['/unknown','/help extra','/goal text\n/compact','/skills reload']) {
    await assert.rejects(run(cmd),{code:'DIRECT_COMMAND_UNSUPPORTED'})
  }
  await run(undefined,{prompt:'/goal sample'})
  assert.equal(calls().find(c=>c.method==='turn/start').params.input[0].text,'/goal sample')
  assert.ok(!calls().some(c=>c.method==='thread/goal/set'))
})

test('ACP filters early and late catalogs, sends raw advertised commands, and never falls back',async t=>{
  const {run,calls,events,catalogs}=setup(t)
  const agy={agent:'antigravity'}
  await run('/goal sample',{...agy,providerId:''})
  await run('/compact',agy)
  await run('/help',agy)
  assert.match(events.at(-1),/未公布原生.*goal.*compact/)
  for (const cmd of ['/goal pause','/goal','/usage']) await assert.rejects(run(cmd,agy),{code:'DIRECT_COMMAND_UNSUPPORTED'})
  for (const names of catalogs) assert.deepEqual(names,['goal','compact'])
  assert.deepEqual(calls().filter(c=>c.method==='session/prompt').map(c=>c.params.prompt),[
    [{type:'text',text:'/goal sample'}],[{type:'text',text:'/compact'}]])
  process.env.FAIL='1'
  await assert.rejects(run('/compact',agy),{code:'DIRECT_COMMAND_FAILED'})
  assert.doesNotMatch(events.join(''),/private-path|private-workflow/)
})

test('Codex missing goal methods never fall back to chat or retry a mutation',async t=>{
  const {run,calls,events}=setup(t)
  for (const [cmd,method] of [['/goal','get'],['/goal sample','set'],['/goal pause','set'],['/goal resume','set'],['/goal clear','clear']]) {
    process.env.GOAL_REPLY=JSON.stringify(method==='get'?{unknown:true}:{error:{code:-32601,message:'Method not found'}})
    await assert.rejects(run(cmd),{code:'DIRECT_COMMAND_UNSUPPORTED'})
    assert.match(events.at(-1),/不支持/)
    assert.equal(calls().at(-1).method,'thread/goal/'+method)
  }
  assert.equal(calls().filter(c=>c.method.startsWith('thread/goal/')).length,5)
  assert.ok(!calls().some(c=>c.method==='turn/start'))
})

test('Codex goal requires a native receipt for this thread and objective',async t=>{
  const {run,events,calls}=setup(t)
  const goal={threadId:'fixture',objective:'sample',status:'paused'}
  for (const [cmd,response] of [
    ['/goal',{error:{code:-32600,message:'thread not found'}}],
    ['/goal',{result:{}}],
    ['/goal pause',{result:{goal:{...goal,threadId:'foreign'}}}],
    ['/goal clear',{result:{cleared:'true'}}],
    ['/goal new',{result:{goal:{...goal,status:'active'}}}],
    ['/goal resume',{result:{goal}}]
  ]) {
    process.env.GOAL_REPLY=JSON.stringify(response)
    await assert.rejects(run(cmd),{code:'DIRECT_COMMAND_FAILED'})
  }
  assert.ok(events.every(text=>text.includes('未能完成')))
  process.env.GOAL_REPLY=JSON.stringify({result:{goal:null}})
  await run('/goal')
  assert.match(events.at(-1),/没有目标/)
  assert.ok(!calls().some(c=>c.method==='turn/start'))
})

test('CLI replacement invalidates schema and unsupported operations never become prompts',async t=>{
  const {run,calls,events,catalogs,cwd}=setup(t)
  await run('/help')
  assert.match(events.at(-1),/\/plugins/)
  const replace=body=>{
    const next=path.join(cwd,'replacement')
    fs.writeFileSync(next,'#!'+process.execPath+'\n'+engine.replace('const methods=[',body+'\n  const methods=['),{mode:0o700})
    fs.renameSync(next,path.join(cwd,'codex'))
  }
  replace(`fs.writeFileSync('ClientRequest.json',JSON.stringify({oneOf:['thread/goal/get','hooks/list','command/exec'].map(method=>({properties:{method:{const:method}}}))}));process.exit(0)`)
  await run('/help')
  assert.deepEqual(catalogs.at(-1),['help','hooks'])
  assert.doesNotMatch(events.at(-1),/goal|plugins|exec/)
  await assert.rejects(run('/goal sample'),{code:'DIRECT_COMMAND_UNSUPPORTED'})
  await assert.rejects(run('/plugins'),{code:'DIRECT_COMMAND_UNSUPPORTED'})
  replace("fs.writeFileSync('ClientRequest.json','broken');process.exit(0)")
  await run('/help')
  assert.deepEqual(catalogs.at(-1),['help'])
  assert.match(events.at(-1),/未检测到/)
  await assert.rejects(run('/hooks'),{code:'DIRECT_COMMAND_UNSUPPORTED'})
  assert.ok(calls().every(c=>['initialize','initialized'].includes(c.method)))
})

test('Goal counts only current command start and changed output without publishing stdout',async t=>{
  const {run,calls,events}=setup(t)
  let progress=0
  await run('/goal output',{onProgress:()=>progress++})
  assert.equal(progress,3)
  assert.doesNotMatch(events.join(''),/private|changed|foreign|late/)
  assert.equal(calls().filter(c=>c.method==='thread/goal/set').length,1)
  assert.ok(!calls().some(c=>c.method==='turn/start'))
})
