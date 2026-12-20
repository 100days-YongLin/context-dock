import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {configureNewTask} from '../mindflow-hub/subagent.mjs'

const input={title:'复核',prompt:'核对合计',duty:' 审校 '}
const parent={id:'root',host:'box',orcaSessionId:'parent',inputs:[],outputs:[]}
const child={...input,id:'node_existing',parentId:'root',runtime:'direct',subagent:true,
  host:'box',workDir:'/demo',subagentFromSid:'parent',duty:'审校'}

function candidate(existing,fields={}) {
  const request={...input,...fields}
  return configureNewTask({...child,...request,id:'node_new'},request,[],{nodes:[parent,existing]})
}

test('same role returns candidate IDs without rewriting or forwarding a different instruction',()=>{
  const existing={...child,orcaSessionId:'private-session',messageQueue:[{text:'private-message'}]}
  const before=structuredClone(existing)
  assert.throws(()=>candidate(existing,{prompt:'另一条指令'}),e=>
    /node_existing/.test(e.message) && !/private|另一条指令/.test(e.message))
  assert.deepEqual(existing,before)
  assert.throws(()=>candidate({...child,duty:''},{duty:''}),/node_existing/)
  assert.doesNotThrow(()=>candidate({...child,duty:''},{duty:'',prompt:'另一条指令'}))
  assert.doesNotThrow(()=>candidate(child,{title:'独立任务',prompt:'不同要求'}))
  assert.doesNotThrow(()=>candidate(child,{duty:'设计'}))
})

test('parent identity, originating session, directory and worker must match',()=>{
  for (const change of [{parentId:'elsewhere'},{subagentFromSid:'other'},{subagentFromSid:undefined},
    {host:'another'},{workDir:'/other'},{kind:'resource'},{planId:'plan'},{readOnly:true},{handoffFrom:{}}])
    assert.doesNotThrow(()=>candidate({...child,...change}))
})

function fixture(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'spawn-guard-'))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  return home
}

test('concurrent Hub launches with distinct random IDs produce one child and one Worker job',async t=>{
  const dataDir=fixture(t)
  fs.writeFileSync(path.join(dataDir,'hub-state.json'),JSON.stringify({activePageId:'p',
    pages:[{id:'p',nodes:[parent],projectHost:'box',workDir:'/demo'}]}))
  const {server,buildSnapshot}=createStandaloneHub({dataDir,authToken:'fixture'})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const api=async(route,body)=>(await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{
    method:body?'POST':'GET',headers:{authorization:'Bearer fixture'},body:JSON.stringify(body),
    signal:AbortSignal.timeout(5000)})).json()
  await api('worker/heartbeat',{workerId:'box',agents:[{orcaSessionId:'parent',state:'working'}]})
  const spawn=id=>api('request',{name:'mindflow.spawnSubagent',input:{...input,pageId:'p',parentNodeId:'root',
    parentSessionId:'parent',childNodeId:'node_branch_'+id,host:'box',modelQuery:'astra6.3'}})
  const pending=[spawn(1),spawn(2)]
  const first=await Promise.race(pending)
  assert.equal(first.ok,false)
  const {jobs}=await api('worker/poll?workerId=box')
  assert.equal(jobs.length,1)
  const [job]=jobs
  assert.ok(first.error.includes(job.payload.node.id),first.error)
  await api('worker/result',{jobId:job.jobId,ok:true,result:{workerId:'box',orcaSessionId:'created'}})
  const results=await Promise.all(pending)
  assert.equal(results.filter(r=>r.ok).length,1)
  assert.match((await spawn(3)).error,/候选/)
  assert.equal(buildSnapshot().pages[0].nodes.filter(n=>n.parentId==='root').length,1)
  assert.equal((await api('worker/activity?workerId=box')).unclaimed,0)
})

test('two local processes serialize candidate lookup and creation before the fake CLI launch',async t=>{
  const home=fixture(t),bin=path.join(home,'fake-orca')
  fs.writeFileSync(bin,`#!/bin/sh
if [ "$1 $2" = "agent launch" ]; then
  echo launched >> "$HOME/launches"
  echo '{"orcaSessionId":"fake-child"}'
else
  echo '{}'
fi`,{mode:0o700})
  const file=path.join(home,'mindflow.json')
  fs.writeFileSync(file,JSON.stringify({activePageId:'p',pages:[{id:'p',projectHost:'local',workDir:home,
    nodes:[{...parent,host:'local'}]}]}))
  fs.writeFileSync(path.join(home,'vault.json'),JSON.stringify({updatedAt:1,selectedKeys:[]}))
  const core=fileURLToPath(new URL('../context-dock-plugin/src/mindflow-core.mjs',import.meta.url))
  const program=`import {spawnLocalMindflowSubagent as spawn} from ${JSON.stringify(core)}
    try {
      await spawn(process.env.HOME,{...${JSON.stringify(input)},pageId:'p',parentNodeId:'root',
        parentSessionId:'parent',workDir:process.env.HOME,host:'local',modelQuery:'astra6.3'})
      console.log('launched')
    } catch(e) {if (!e.message.includes('候选')) throw e; console.log('candidate')}`
  const run=async()=> (await promisify(execFile)(process.execPath,['--input-type=module','-e',program],{
    cwd:home,timeout:15000,env:{HOME:home,PATH:'',TMPDIR:home,ORCA_CLI_COMMAND:bin,CONTEXT_DOCK_VAULT:home,
      NODE_TEST_CONTEXT:'fixture',CONTEXT_DOCK_DISABLE_ORCA_DB:'1',ORCA_USER_DATA_PATH:path.join(home,'profile')}
  })).stdout.trim()
  assert.deepEqual((await Promise.all([run(),run()])).sort(),['candidate','launched'])
  assert.equal(fs.readFileSync(path.join(home,'launches'),'utf8'),'launched\n')
  assert.equal(JSON.parse(fs.readFileSync(file)).pages[0].nodes.length,2)
})
