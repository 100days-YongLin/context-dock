import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {execFileSync} from 'node:child_process'
import {once} from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {startMindflowWorkerConnector} from '../mindflow-hub/worker-agent.mjs'
import {deliveryRule} from '../mindflow-hub/prompt-decoder.mjs'
import {workerProjects} from '../mindflow-hub/worker-projects.mjs'
import {isDirectSid,wireJob,receiveHeartbeat,workerJob} from '../mindflow-hub/direct-worker.mjs'

async function fakeCodex() {
  const fs=require('node:fs')
  if (process.argv[2]==='login') return
  const log=require('node:path').join(process.env.HOME,'calls')
  const send=data=>console.log(JSON.stringify({jsonrpc:'2.0',...data}))
  for await (const line of require('node:readline').createInterface({input:process.stdin})) {
    const {id,method,params}=JSON.parse(line)
    if (id==null) continue
    if (process.env.MINDFLOW_TOKEN || process.env.MINDFLOW_MCP_SOCKET) process.exit(1)
    fs.appendFileSync(log,JSON.stringify({method,params,cwd:process.cwd()})+'\n')
    if (method==='initialize') send({id,result:{}})
    if (method==='model/list') send({id,result:{data:[{id:'fixture',isDefault:true,supportedReasoningEfforts:[{reasoningEffort:'high'}]}]}})
    if (method.startsWith('thread/')) send({id,result:{thread:{id:'local-thread'},model:params.model,reasoningEffort:params.config.model_reasoning_effort}})
    if (method==='turn/start') {
      send({method:'item/completed',params:{threadId:'local-thread',turnId:'turn',
        item:{type:'agentMessage',id:'msg',text:'fixture response'}}})
      send({id,result:{turn:{id:'turn',status:'completed'}}})
    }
  }
}

async function fixture(t,{browser=false,configured=true,mixed=false}={}) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf-native-')))
  const env={HOME:home,PATH:home,CODEX_BIN:path.join(home,'codex'),MINDFLOW_TEST_CODEX:'1',MINDFLOW_TEST_DIRECT_CATALOG:browser?'1':'0'}
  for (const [key,value] of Object.entries(env)) {
    const old=process.env[key]
    process.env[key]=value
    t.after(()=>{if (old===undefined) delete process.env[key];else process.env[key]=old})
  }
  assert.equal(os.homedir(),home)
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  fs.writeFileSync(path.join(home,'codex'),'#!'+process.execPath+'\n('+fakeCodex.toString()+')()',{mode:0o700})
  fs.writeFileSync(path.join(home,'agy'),'#!/bin/sh\nexit 1\n',{mode:0o700})
  const orcaBin=path.join(home,'orca')
  fs.writeFileSync(orcaBin,'#!/bin/sh\n: > "$HOME/orca-used"\nexit 1\n',{mode:0o700})
  if (browser) {
    const base=path.join(home,'.local/share/mindflow-browser/v0.0.87')
    fs.mkdirSync(base,{recursive:true,mode:0o700})
    fs.writeFileSync(path.join(base,'browser-mcp.mjs'),fs.readFileSync(new URL('../scripts/browser-mcp.mjs',import.meta.url)),{mode:0o600})
    fs.writeFileSync(path.join(base,'verified.sha256'),'a'.repeat(64),{mode:0o600})
  }
  if (mixed) fs.writeFileSync(orcaBin,'#!'+process.execPath+'\n'+`
    const sid='11111111-1111-4111-8111-111111111111'
    const result=process.argv[3]==='list'?{agents:[{orcaSessionId:sid,agent:'codex',worktreeId:'repo::'+process.env.HOME+'/source',state:'done'}]}:
      process.argv[3]==='read'?{orcaSessionId:sid,state:'done',entries:[{role:'assistant',text:'offline sample'}]}:{}
    console.log(JSON.stringify({ok:true,result}))
  `)
  const jobs=[],results=new Map(),targets=[],uploads=[]
  const token='fixture-'+Math.random()
  let heartbeat
  const server=createServer(async(req,res)=>{
    let raw=''
    for await (const chunk of req) raw+=chunk
    const data=raw && JSON.parse(raw)
    if (req.url.endsWith('/heartbeat')) heartbeat=data
    if (req.url==='/api/worker/projectSync') {
      assert.equal(req.method,'POST')
      assert.ok(req.headers.authorization==='Bearer '+token)
      uploads.push(data)
    }
    if (req.url.endsWith('/result')) results.set(data.jobId,data)
    if (req.url.includes('/poll')) await wait(30)
    res.end(JSON.stringify({ok:true,projectSync:targets,jobs:req.url.endsWith('/heartbeat')?jobs.splice(0):[]}))
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const project=path.join(home,'mini-only')
  fs.mkdirSync(project)
  const source=path.join(home,'source')
  fs.mkdirSync(source)
  const worker=startMindflowWorkerConnector({hubUrl:'http://127.0.0.1:'+server.address().port,workerId:'mini',
    token,nativeCodex:!mixed,projectDirs:configured?{demo:project,origin:source}:{},orcaBin})
  t.after(()=>{worker.stop();server.closeAllConnections();server.close()})
  await worker.triggerHeartbeat()
  let seq=0
  async function dispatch(type,payload) {
    const jobId='job-'+(++seq)
    jobs.push({jobId,type,payload})
    for(let i=0;i<150;i++) {
      await worker.triggerHeartbeat()
      if (results.has(jobId)) return results.get(jobId)
      await wait(15)
    }
    assert.fail('No receipt')
  }
  async function done(sid) {
    for(let i=0;i<80;i++) {
      const chat=await dispatch('direct:readChat',{orcaSessionId:sid})
      if(chat.result?.state==='done') return chat.result
      await wait(20)
    }
    assert.fail('No completed turn')
  }
  return {home,project,source,dispatch,done,worker,targets,uploads,get heartbeat(){return heartbeat},calls:()=>fs.readFileSync(path.join(home,'calls'),'utf8').trim().split('\n').map(JSON.parse)}
}

const node={id:'task',runtime:'direct',agent:'codex',model:'default',title:'Fixture',prompt:'new message'}
const transfer={projectId:'demo',snapshot:{version:'v1'},context:'server context'}
const payload={node,workDir:'/does-not-exist/source',projectSnapshot:transfer,requestId:'first'}

test('two independent workers advertise different projects and reject unsupported takeover routes',()=>{
  const mini={},book={}
  for(const [device,project] of [[mini,'demo'],[book,'other']]) {
    receiveHeartbeat(device,{capabilities:{directEngines:{codex:true},snapshotProjects:[project]}},'id')
  }
  const job={type:'runNode',payload}
  assert.throws(()=>wireJob(job,book),{notSent:true})
  assert.equal(wireJob(job,mini).type,'direct:snapshot')
  assert.throws(()=>workerJob(job),{notSent:true})
  for(const change of [{orcaSessionId:'source'},{agent:'antigravity'},{runtime:'orca'},{prompt:'/goal run'}])
    assert.throws(()=>workerJob({type:'direct:snapshot',payload:{...payload,node:{...node,...change}}}),{notSent:true})
  receiveHeartbeat(mini,{capabilities:{directEngines:{codex:true}}},'id')
  assert.throws(()=>wireJob(job,mini),{notSent:true})
})

test('snapshot creates a local native thread once, and later turns use only its local directory',async t=>{
  const f=await fixture(t)
  const git=(...args)=>execFileSync('/usr/bin/git',args,{cwd:f.source,env:{HOME:f.home,PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1'}})
  git('init','--quiet','--template=')
  fs.writeFileSync(path.join(f.source,'sample'),'v1')
  git('add','sample')
  const capture=await f.dispatch('projectSnapshot',{projectId:'origin',workDir:f.source})
  assert.equal(capture.ok,true,capture.error)
  const payload={node,workDir:f.source,projectSnapshot:{...transfer,snapshot:capture.result.snapshot},requestId:'first'}
  fs.renameSync(f.source,f.source+'-offline')
  assert.equal(f.heartbeat.capabilities.orcaAvailable,false)
  assert.deepEqual(f.heartbeat.capabilities.directEngines,{codex:true,antigravity:false})
  assert.deepEqual(f.heartbeat.capabilities.snapshotProjects,['demo','origin'])
  const first=await f.dispatch('direct:snapshot',payload)
  assert.equal(first.ok,true,first.error)
  const {orcaSessionId:sid,execWorkDir:cwd}=first.result
  assert.ok(isDirectSid(sid))
  assert.ok(cwd.startsWith(f.project+path.sep))
  assert.equal(fs.readFileSync(path.join(cwd,'sample'),'utf8'),'v1')
  const chat=await f.done(sid)
  assert.equal(chat.entries.at(-1).text,'fixture response')
  fs.writeFileSync(path.join(cwd,'sample'),'edited')
  assert.equal((await f.dispatch('direct:snapshot',payload)).result.orcaSessionId,sid)
  assert.equal(fs.readFileSync(path.join(cwd,'sample'),'utf8'),'edited')
  const captured=await f.dispatch('projectSnapshot',{projectId:'demo',workDir:cwd})
  assert.equal(captured.ok,true)
  assert.equal(Buffer.from(captured.result.snapshot.files[0].base64,'base64').toString(),'edited')
  const different=await f.dispatch('direct:snapshot',{...payload,
    projectSnapshot:{...transfer,snapshot:captured.result.snapshot}})
  assert.equal(different.ok,false)
  const follow=await f.dispatch('direct:runNode',{node:{...node,orcaSessionId:sid,prompt:'follow'},workDir:payload.workDir})
  assert.equal(follow.ok,true,follow.error)
  await f.done(sid)
  const calls=f.calls()
  assert.deepEqual(calls.map(c=>c.method),['initialize','thread/start','turn/start','initialize','thread/resume','turn/start'])
  assert.ok(calls.every(c=>c.cwd===cwd))
  assert.equal(calls[1].params.threadId,undefined)
  assert.equal(calls[1].params.config.mcp_servers.context_dock.enabled,false)
  assert.equal(calls[1].params.approvalPolicy,'on-request')
  assert.match(calls[2].params.input[0].text,/server context.*new message/s)
  assert.equal(calls[4].params.threadId,'local-thread')
  assert.equal(calls[5].params.input[0].text,'follow')
  assert.ok(!JSON.stringify(calls).includes(payload.workDir))
  assert.ok(!fs.existsSync(path.join(f.home,'orca-used')))
})

test('failed snapshot and unregistered projects never fall back to Orca, source or home',async t=>{
  const f=await fixture(t)
  const mismatch=await f.dispatch('projectSnapshot',{projectId:'origin',workDir:f.project})
  assert.equal(mismatch.ok,false)
  for(const projectId of ['other','demo']) {
    const result=await f.dispatch('direct:snapshot',{...payload,projectSnapshot:{...transfer,projectId}})
    assert.equal(result.ok,false)
    assert.equal(result.result.notSent,true)
    assert.doesNotMatch(result.error,/fixture-private/)
  }
  assert.deepEqual(fs.readdirSync(f.project),[])
  assert.equal((await f.dispatch('runNode',{node:{...node,runtime:'orca'}})).ok,false)
  assert.equal((await f.dispatch('direct:runNode',{node,workDir:f.home})).ok,false)
  assert.ok(!fs.existsSync(path.join(f.home,'calls')))
  assert.ok(!fs.existsSync(path.join(f.home,'orca-used')))
})

test('local project declarations require distinct roots and never follow a replaced destination',async t=>{
  const f=await fixture(t)
  const child=path.join(f.project,'subdir')
  fs.mkdirSync(child)
  for(const config of ['bad', {demo:'relative'}, {demo:f.home}, {demo:'/'}, {demo:f.project,other:child}])
    assert.throws(()=>workerProjects(config),{notSent:true})
  assert.equal(workerProjects(JSON.stringify({demo:f.project})).get('demo'),f.project)
  fs.renameSync(f.project,f.project+'-old')
  fs.symlinkSync(f.source,f.project)
  const rejected=await f.dispatch('direct:snapshot',payload)
  assert.equal(rejected.result.notSent,true)
  assert.deepEqual(fs.readdirSync(f.source),[])
})

test('active sync authenticates, follows the restored SID, and passes browser and effort only as selected',async t=>{
  const f=await fixture(t,{browser:true})
  const git=(...args)=>execFileSync('/usr/bin/git',args,{cwd:f.source,env:{HOME:f.home,PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1'}})
  git('init','--quiet','--template=')
  fs.writeFileSync(path.join(f.source,'sample'),'first')
  git('add','sample')
  const snapshot=(await f.dispatch('projectSnapshot',{projectId:'origin',workDir:f.source})).result.snapshot
  await f.dispatch('refreshDirectCatalog',{})
  await f.worker.triggerHeartbeat()
  const target={}
  receiveHeartbeat(target,f.heartbeat,'mini')
  assert.equal(target.projectSync,true)
  assert.equal(target.backgroundBrowser,true)
  const selected={...node,model:'fixture',effort:'high'}
  const request={...payload,node:selected,backgroundBrowser:true,projectSnapshot:{...transfer,snapshot}}
  assert.throws(()=>wireJob({type:'runNode',payload:request},{...target,backgroundBrowser:false}),{notSent:true})
  const job=wireJob({type:'runNode',payload:request},target)
  const receipt=await f.dispatch(job.type,job.payload)
  assert.equal(receipt.ok,true,receipt.error)
  const {execWorkDir:cwd,orcaSessionId:sid}=receipt.result
  assert.equal(receipt.result.launchedEffort,'high')
  await f.done(sid)
  const row={pageId:'canvas',nodeId:node.id,orcaSessionId:sid,workDir:cwd}
  f.targets.push({...row,workDir:f.source,projectId:'origin'},{...row,projectId:'origin'})
  await f.worker.triggerHeartbeat()
  await wait(80)
  assert.equal(f.uploads.length,0)
  f.targets.splice(0,2,row)
  async function flush(count) {
    for(let i=0;i<60 && f.uploads.length<count;i++){
      await f.worker.triggerHeartbeat()
      await wait(25)
    }
    assert.equal(f.uploads.length,count)
  }
  await flush(2)
  assert.equal(f.uploads[0].chat.entries.at(-1).text,'fixture response')
  assert.ok(f.uploads[0].chat.entries.some(e=>e.role==='user' && e.text.includes('new message')))
  assert.ok(!JSON.stringify(f.uploads[0]).includes('server context'))
  assert.equal(f.uploads[1].snapshot.id,snapshot.id)
  for(const item of f.uploads) {
    assert.equal(item.workerId,'mini')
    assert.equal(item.projectId,'demo')
    assert.equal(item.pageId,'canvas')
    assert.equal(item.nodeId,node.id)
    assert.equal(item.orcaSessionId,sid)
    assert.ok(!('workDir' in item))
  }
  f.targets[0].projectId='demo'
  await f.worker.triggerHeartbeat()
  await wait(200)
  assert.equal(f.uploads.length,2)
  fs.writeFileSync(path.join(cwd,'sample'),'second')
  await flush(3)
  assert.notEqual(f.uploads[2].snapshot.id,snapshot.id)
  const follow=await f.dispatch('direct:runNode',{node:{...selected,orcaSessionId:sid,prompt:'follow'},backgroundBrowser:false,workDir:f.source})
  assert.equal(follow.result.execWorkDir,cwd)
  await f.done(sid)
  // A heartbeat may upload both the working and completed follow-up.
  const completedFollow=()=>f.uploads.slice(3).some(({chat})=>{
    if (chat?.orcaSessionId!==sid || chat.state!=='done') return false
    const index=chat.entries.findIndex(e=>e.role==='user' && e.text==='follow')
    return index>=0 && chat.entries.slice(index+1).some(e=>e.role==='assistant' && e.text==='fixture response')
  })
  for (let i=0;i<60 && !completedFollow();i++) {
    await f.worker.triggerHeartbeat()
    await wait(25)
  }
  assert.ok(completedFollow(),'completed follow-up was not synchronized')
  const calls=f.calls().filter(c=>c.cwd===cwd)
  const threads=calls.filter(c=>c.method.startsWith('thread/'))
  assert.deepEqual(threads.map(c=>c.params.config.mcp_servers.mindflow_browser.enabled),[true,false])
  assert.equal(threads[1].params.threadId,'local-thread')
  assert.ok(threads.every(c=>c.params.config.model_reasoning_effort==='high'))
  const turns=calls.filter(c=>c.method==='turn/start')
  assert.equal(turns.length,2)
  assert.ok(turns.every(c=>c.params.effort==='high' && c.params.model==='fixture'))
  assert.match(turns[0].params.input[0].text,/mindflow_browser/)
  assert.equal(turns[1].params.input[0].text,'follow')
})

test('unconfigured Worker never advertises or uploads project sync',async t=>{
  const f=await fixture(t,{configured:false})
  f.targets.push({pageId:'canvas',nodeId:'task',orcaSessionId:'old',workDir:f.source})
  await f.worker.triggerHeartbeat()
  assert.equal(f.heartbeat.capabilities.projectSync,undefined)
  assert.equal(f.heartbeat.capabilities.snapshotProjects,undefined)
  assert.equal(f.uploads.length,0)
})

test('mixed connector syncs an actual Orca CLI history page and keeps transferred continuations native',async t=>{
  const f=await fixture(t,{mixed:true})
  const git=(...args)=>execFileSync('/usr/bin/git',args,{cwd:f.source,env:{HOME:f.home,PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1'}})
  git('init','--quiet','--template=')
  fs.writeFileSync(path.join(f.source,'sample'),'first')
  git('add','sample')
  f.targets.push({pageId:'canvas',nodeId:node.id,orcaSessionId:'11111111-1111-4111-8111-111111111111',workDir:f.source})
  for(let i=0;i<30 && f.uploads.length<2;i++){
    await f.worker.triggerHeartbeat()
    await wait(50)
  }
  assert.equal(f.uploads.length,2)
  assert.equal(f.uploads[0].chat.entries[0].text,'offline sample')
  f.targets.length=0
  const first=await f.dispatch('direct:snapshot',{...payload,projectSnapshot:{...transfer,snapshot:f.uploads[1].snapshot}})
  assert.equal(first.ok,true,first.error)
  const {execWorkDir:cwd,orcaSessionId:sid}=first.result
  await f.done(sid)
  const next={node:{...node,orcaSessionId:sid,prompt:'follow'},workDir:f.source}
  const follow=await f.dispatch('direct:runNode',next)
  assert.equal(follow.ok,true,follow.error)
  assert.equal(follow.result.execWorkDir,cwd)
  await f.done(sid)
  const resume=f.calls().find(c=>c.method==='thread/resume')
  assert.equal(resume.params.config.mcp_servers.context_dock.enabled,false)
  assert.equal(resume.cwd,cwd)
  fs.unlinkSync(path.join(cwd,'..','ready'))
  assert.equal((await f.dispatch('direct:runNode',next)).ok,false)
})

test('standalone Hub survives source disconnect, launches native Worker and archives the continued project',{timeout:30000},async t=>{
  const {createStandaloneHub}=await import('../mindflow-hub/server.mjs')
  const f=await fixture(t,{browser:true})
  const git=(...args)=>execFileSync('/usr/bin/git',args,{cwd:f.source,env:{HOME:f.home,PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1'}})
  git('init','--quiet','--template=')
  fs.writeFileSync(path.join(f.source,'sample'),'tracked')
  git('add','sample')
  fs.writeFileSync(path.join(f.source,'sample'),'source edit')
  const first=await f.dispatch('direct:runNode',{node,workDir:f.source,requestId:'seed'})
  assert.equal(first.ok,true,first.error)
  const sid=first.result.orcaSessionId
  await f.done(sid)
  f.worker.stop()
  const dataDir=path.join(f.home,'isolated-hub')
  fs.mkdirSync(dataDir)
  const file=path.join(dataDir,'hub-state.json')
  const source={...node,host:'source',launchedHost:'source',orcaSessionId:sid,workDir:f.source,inputs:[],outputs:[]}
  fs.writeFileSync(file,JSON.stringify({pages:[{id:'canvas',projectHost:'source',workDir:f.source,nodes:[source]}]}))
  const read=()=>JSON.parse(fs.readFileSync(file,'utf8'))
  const token='test-'+Math.random()
  let server,worker
  const stop=async()=>{
    worker?.stop()
    if (server) {
      server.closeAllConnections()
      await new Promise(resolve=>server.close(resolve))
    }
  }
  t.after(stop)
  async function restart(){
    await stop()
    server=createStandaloneHub({dataDir,authToken:token}).server
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
  }
  const hubUrl=()=>'http://127.0.0.1:'+server.address().port
  async function connect(workerId,dir){
    worker=startMindflowWorkerConnector({hubUrl:hubUrl(),token,workerId,nativeCodex:true,projectDirs:{common:dir},heartbeatIntervalMs:250})
    await worker.triggerHeartbeat()
  }
  const target={pageId:'canvas',nodeId:node.id,expectedSessionId:sid}
  async function call(name,options={}) {
    const response=await fetch(hubUrl()+'/api/request',{method:'POST',headers:{authorization:'Bearer '+token},
      body:JSON.stringify({name:'mindflow.'+name,input:{...target,...options}}),signal:AbortSignal.timeout(7000)})
    const data=await response.json()
    assert.equal(data.ok,true,data.error)
    return data.output
  }
  async function until(check,label) {
    for(let i=0;i<80;i++) {
      if (await check()) return
      await wait(60)
    }
    assert.fail(label)
  }
  const bindings=()=>Object.values(read().projectBindings || {})
  await restart()
  await connect('source',f.source)
  await until(()=>bindings().some(b=>b.id && b.idle),'source upload')
  await restart()
  fs.renameSync(f.source,f.source+'-offline')
  assert.ok((await call('readChat')).entries.some(e=>e.text==='fixture response'))
  await connect('mini',f.project)
  await until(async()=>(await call('executionCatalog')).workers.some(w=>w.workerId==='mini' && w.ready),'target catalog')
  await call('configureExecution',{workerId:'mini',model:'fixture',effort:'high',backgroundBrowser:true})
  await call('runNode',{promptOverride:'continue from history'})
  const active=read().pages[0].nodes[0]
  assert.notEqual(active.orcaSessionId,sid)
  assert.equal(active.host,'mini')
  assert.ok(active.workDir.startsWith(f.project+path.sep))
  assert.equal(fs.readFileSync(path.join(active.workDir,'sample'),'utf8'),'source edit')
  target.expectedSessionId=active.orcaSessionId
  await until(()=>bindings().filter(b=>b.id && b.idle).length===2,'target snapshot')
  fs.writeFileSync(path.join(active.workDir,'sample'),'mini edit')
  await call('runNode',{promptOverride:'another turn'})
  await until(()=>f.calls().some(c=>c.cwd===active.workDir && c.method==='thread/resume'),'resume')
  // The file edit can sync before the resumed turn reaches the Hub archive.
  const {createProjectHistory}=await import('../mindflow-hub/project-history.mjs')
  const history=createProjectHistory({dataDir})
  const binding={pageId:target.pageId,nodeId:target.nodeId,host:'mini',orcaSessionId:active.orcaSessionId}
  await until(()=>{
    const rows=bindings()
    return new Set(rows.map(b=>b.id)).size===2 && rows.every(b=>b.idle) &&
      history.read(binding)?.entries.some(e=>e.text.includes('another turn'))
  },'resync and archive follow-up')
  await restart()
  await until(async()=>(await call('readChat')).entries.some(e=>e.text.includes('another turn')),'offline follow-up')
})

import {png,jpeg} from './photo-fixture.mjs'
test('native Codex receives mobile bytes on snapshot and resume exactly once per request',async t=>{
  const f=await fixture(t)
  const git=(...args)=>execFileSync('/usr/bin/git',args,{cwd:f.source,env:{HOME:f.home,PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1'}})
  git('init','--quiet','--template=')
  fs.writeFileSync(path.join(f.source,'sample'),'project')
  git('add','sample')
  const {snapshot}=(await f.dispatch('projectSnapshot',{projectId:'origin',workDir:f.source})).result
  const images=[png,jpeg(),png,jpeg(30)]
  const first={node,requestId:'takeover',projectSnapshot:{...transfer,snapshot},images}
  const receipt=await f.dispatch('direct:snapshot',first)
  assert.equal(receipt.ok,true,receipt.error)
  const {orcaSessionId,execWorkDir}=receipt.result
  await f.done(orcaSessionId)
  assert.equal((await f.dispatch('direct:snapshot',first)).result.orcaSessionId,orcaSessionId)
  const follow={node:{...node,orcaSessionId,prompt:'请查看图片'},requestId:'mobile:phone:resume',images:images.slice().reverse()}
  const sent=await f.dispatch('direct:runNode',follow)
  assert.equal(sent.ok,true,sent.error)
  await f.done(orcaSessionId)
  assert.equal((await f.dispatch('direct:runNode',follow)).ok,true)
  assert.equal((await f.dispatch('direct:runNode',{...follow,images})).ok,false)
  const turns=f.calls().filter(c=>c.method==='turn/start')
  assert.equal(turns.length,2)
  for(const [turn,index] of turns.entries()) {
    const [text,...parts]=index.params.input
    assert.doesNotMatch(text.text,/data:image|mindflow-mobile-images/)
    const expected=turn?follow.images:first.images
    assert.deepEqual(parts.pop(),{type:'text',text:deliveryRule(),text_elements:[]})
    assert.equal(parts.length,4)
    for (const [i,part] of parts.entries()) {
      assert.equal(part.type,'localImage')
      assert.ok(part.path.startsWith(f.home+path.sep) && !part.path.startsWith(execWorkDir+path.sep))
      assert.equal(fs.statSync(part.path).mode&0o777,0o600)
      assert.equal(fs.readFileSync(part.path,'base64'),expected[i].dataUrl.split(',')[1])
    }
  }
  assert.ok(!fs.existsSync(path.join(f.home,'orca-used')))
})
