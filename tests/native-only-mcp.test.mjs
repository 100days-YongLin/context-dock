import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {createServer} from 'node:http'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {runProvider} from '../mindflow-hub/direct-provider.mjs'
import {withWorkerHub,workerMcp} from '../mindflow-hub/direct-worker-mcp.mjs'
import {resolveCallerSessionId} from '../context-dock-plugin/src/team-tools.mjs'

const sid='11111111-1111-8111-8111-111111111111'
const child='22222222-2222-8222-8222-222222222222'
const legacy='33333333-3333-4333-8333-333333333333'
const entry=fileURLToPath(new URL('../context-dock-plugin/src/mcp-server.mjs',import.meta.url))

// The fixture knows only the server configuration passed over the engine protocol.
async function engine() {
  if (["login","models"].includes(process.argv[2])) process.exit(1)
  const {spawn}=require('node:child_process')
  const {createInterface}=require('node:readline')
  const fs=require('node:fs')
  const send=(id,result)=>console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
  let config
  for await (const line of createInterface({input:process.stdin})) {
    const {id,method,params}=JSON.parse(line)
    if (method==='model/list') send(id,{data:[]})
    if (method==='initialize') send(id,{agentCapabilities:{loadSession:true}})
    if (method==='thread/start') {
      config=params.config.mcp_servers.context_dock
      send(id,{thread:{id:'thread'}})
    }
    if (method==='session/new') {
      const m=params.mcpServers.find(s=>s.name==='context_dock')
      config={...m,env:Object.fromEntries(m.env.map(({name,value})=>[name,value]))}
      send(id,{sessionId:'thread'})
    }
    if (!['turn/start','session/prompt'].includes(method)) continue
    const result={disabled:config.enabled===false,orca:Object.keys(process.env).some(k=>k.startsWith('ORCA_'))}
    if (!result.disabled) {
      result.env=config.env
      const proc=spawn(config.command,config.args,{stdio:['pipe','pipe','ignore'],env:{HOME:process.cwd(),...config.env}})
      const lines=createInterface({input:proc.stdout})[Symbol.asyncIterator]()
      const call=async(name,args={})=>{
        proc.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})+'\n')
        return JSON.parse((await lines.next()).value)
      }
      result.list=(await call('list_child_agents')).result?.content[0].text
      result.invalid=!!(await call('list_child_agents',{parentSessionId:'foreign'})).error
      result.old=!!(await call('dispatch_to_child_agent',{role:'legacy',prompt:'never'})).error
      result.sent=(await call('dispatch_to_child_agent',{role:'review',prompt:'fixture',requestId:'retry-id'})).result?.content[0].text
      proc.stdin.end()
    }
    fs.writeFileSync('result',JSON.stringify(result))
    send(id,method==='turn/start'?{turn:{id:'turn',status:'completed'}}:{stopReason:'end_turn'})
  }
}
function fixture(t) {
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf-nm-')))
  const home=path.join(tmp,'home')
  fs.mkdirSync(home)
  const previous=process.env
  t.after(()=>{process.env=previous;fs.rmSync(tmp,{recursive:true,force:true})})
  process.env={HOME:home,TMPDIR:tmp,PATH:home,MINDFLOW_TEST_CODEX:'1',MINDFLOW_NATIVE_ONLY:'1',
    MINDFLOW_TOKEN:'test-secret',MINDFLOW_WORKER_PROJECTS:'hidden',ORCA_AGENT_SESSION_ID:legacy,
    ORCA_CLI_COMMAND:path.join(home,'orca'),CONTEXT_DOCK_DISABLE_ORCA_DB:'0'}
  fs.writeFileSync(process.env.ORCA_CLI_COMMAND,'#!/bin/sh\ntouch_marker="$HOME/orca-started"\n: > "$touch_marker"\nexit 1\n',{mode:0o700})
  for (const name of ['codex','agy']) fs.writeFileSync(path.join(home,name),'#!'+process.execPath+'\n('+engine.toString()+')()',{mode:0o700})
  return {home,options:{cwd:home,sid,agent:'codex',model:'default',prompt:'test',vaultDir:home,
    onEvent:()=>{},onSession:()=>{},signal:AbortSignal.timeout(12000)}}
}
for (const agent of ['codex','antigravity']) test('native-only '+agent+' retains ordinary team MCP over pinned IPC',async t=>{
  const {home,options}=fixture(t)
  const nodes=[{id:'controller',orcaSessionId:sid,runtime:'direct'},
    {id:'legacy',parentId:'controller',title:'legacy',orcaSessionId:legacy,runtime:'orca'},
    {id:'review',parentId:'controller',title:'review',orcaSessionId:child,runtime:'direct'}]
  const writes=[]
  const server=createServer(async(req,res)=>{
    let body=''
    for await (const chunk of req) body+=chunk
    const {name,input}=JSON.parse(body)
    if (name!=='mindflow.getSnapshot') writes.push({name,input})
    res.setHeader('Content-Type','application/json')
    res.end(JSON.stringify({ok:true,output:{pages:[{id:'page',nodes}]}}))
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const route={hubUrl:'http://127.0.0.1:'+server.address().port,token:'test-secret',workerId:'fixture'}
  await withWorkerHub(route,()=>runProvider({...options,agent}))
  const r=JSON.parse(fs.readFileSync(path.join(home,'result')))
  assert.equal(r.orca,false)
  assert.equal(r.env.CONTEXT_DOCK_SESSION_ID,sid)
  assert.equal(r.env.CONTEXT_DOCK_AGENT,agent)
  assert.equal(r.env.MINDFLOW_NATIVE_ONLY,'1')
  assert.equal(r.env.CONTEXT_DOCK_DISABLE_ORCA_DB,'1')
  assert.ok(!Object.keys(r.env).some(k=>k.startsWith('ORCA_')))
  assert.doesNotMatch(JSON.stringify(r.env),/test-secret|MINDFLOW_WORKER_PROJECTS/)
  assert.match(r.list,/review/)
  assert.ok(r.invalid && r.old)
  assert.match(r.sent,/review/)
  assert.deepEqual(writes.map(x=>[x.name,x.input.expectedSessionId,x.input.requestId]),[['mindflow.runNode',child,'retry-id']])
  assert.equal(fs.existsSync(path.join(home,'orca-started')),false)
})
test('isolated takeover cannot acquire team tools through either transport',async t=>{
  const {home,options}=fixture(t)
  await withWorkerHub({nativeCodex:true},async()=>{
    await runProvider(options)
    assert.equal(JSON.parse(fs.readFileSync(path.join(home,'result'))).disabled,true)
    await assert.rejects(workerMcp({args:[entry]},process.env,home),/隔离/)
    await assert.rejects(runProvider({...options,agent:'antigravity'}),/隔离/)
  })
})
test('native-only MCP never guesses a caller from Orca or accepts payload identity',async t=>{
  const {home,options}=fixture(t)
  assert.equal(await resolveCallerSessionId('list_child_agents',{parentSessionId:sid}),'')
  await assert.rejects(runProvider({...options,sid:legacy}),/直连会话/)
  const msg={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'list_child_agents',arguments:{parentSessionId:sid}}}
  const response=JSON.parse(execFileSync(process.execPath,[entry],{cwd:home,env:{...process.env,CONTEXT_DOCK_VAULT:home},
    input:JSON.stringify(msg)+'\n',encoding:'utf8',timeout:5000}))
  assert.match(response.error.message,/直连会话/)
  assert.equal(fs.existsSync(path.join(home,'orca-started')),false)
})
test('packaged native MCP binds local team calls to its own session and rejects legacy execution',t=>{
  const {home}=fixture(t)
  const nodes=[{id:'owner',orcaSessionId:sid,runtime:'direct'},
    {id:'other',orcaSessionId:child,runtime:'direct'},
    {id:'old',parentId:'owner',runtime:'orca',orcaSessionId:legacy,title:'history'}]
  fs.writeFileSync(path.join(home,'mindflow.json'),JSON.stringify({activePageId:'p',pages:[{id:'p',nodes}]}))
  const messages=[{method:'tools/list'},{name:'list_child_agents'},{name:'list_child_agents',arguments:{nodeId:'other'}},
    {name:'spawn_subagent_task',arguments:{runtime:'orca',title:'deny',prompt:'never'}},
    {name:'dispatch_to_child_agent',arguments:{role:'history',prompt:'never'}}]
  const input=messages.map(({method,...params},id)=>JSON.stringify({jsonrpc:'2.0',id,method:method || 'tools/call',params})).join('\n')+'\n'
  const output=execFileSync(process.execPath,[entry],{input,encoding:'utf8',cwd:home,timeout:10000,
    env:{...process.env,CONTEXT_DOCK_SESSION_ID:sid,CONTEXT_DOCK_VAULT:home}})
  const results=output.trim().split('\n').map(line=>JSON.parse(line)).sort((a,b)=>a.id-b.id)
  const tool=results[0].result.tools.find(t=>t.name==='spawn_subagent_task')
  assert.deepEqual(tool.inputSchema.properties.runtime.enum,['direct'])
  assert.match(results[1].result.content[0].text,/history/)
  for (const response of results.slice(2)) assert.ok(response.error)
  assert.equal(results.length,5)
  assert.equal(fs.existsSync(path.join(home,'orca-started')),false)
  assert.equal(JSON.parse(fs.readFileSync(path.join(home,'mindflow.json'))).pages[0].nodes.length,3)
})
