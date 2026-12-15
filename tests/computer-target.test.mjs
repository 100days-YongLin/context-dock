import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {execFileSync} from 'node:child_process'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'

const promptOverride='【使用 Orca 电脑操控】\n仅供模拟测试'
const ids={pageId:'page',nodeId:'task'}
const pin=(sessionId,host='local')=>({...ids,promptOverride,computerTarget:{sessionId,host}})
const task={id:'task',title:'Test',agent:'codex',host:'local',inputs:[],outputs:[]}
const graph=nodes=>JSON.stringify({activePageId:'page',pages:[{id:'page',nodes}]})
function fixture(t) {
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf-pin-')))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}

test('Dashboard pins the original chat, rejects bridge changes and never guesses the latest session',async t=>{
  const dir=fixture(t),bin=path.join(dir,'orca'),env={...process.env}
  t.after(()=>{process.env=env})
  Object.assign(process.env,{CONTEXT_DOCK_VAULT:dir,ORCA_CLI_COMMAND:bin,ORCA_USER_DATA_PATH:dir,
    CONTEXT_DOCK_DISABLE_ORCA_DB:'1',CODEX_HOME:dir})
  fs.writeFileSync(bin,`#!/bin/sh
echo "$@" >> "$0.calls"
echo '{}'
`,{mode:0o700})
  execFileSync(bin,['--version'],{timeout:30000})
  const {dispatchHubAction}=await import('../context-dock-plugin/src/action-router.mjs')
  const run=input=>dispatchHubAction('mindflow.runNode',input,{clientOnly:true})
  const save=fields=>fs.writeFileSync(path.join(dir,'mindflow.json'),graph([{...task,workDir:dir,...fields}]))
  save({orcaSessionId:'bound'})
  for (const input of [pin(''),pin('other'),pin('bound','mini'),{...ids,promptOverride},
    {...pin('bound'),forceNewLaunch:true},{...pin('bound'),answerQuestion:true}]) {
    await assert.rejects(run(input),/电脑操控/)
  }
  save({orcaSessionId:'bound',host:'env:mini'})
  await assert.rejects(run(pin('bound')),/电脑操控/)
  save({orcaSessionId:'bound',launchedModel:'old',model:'new'})
  await assert.rejects(run(pin('bound')),/电脑操控/)
  assert.equal(fs.readFileSync(bin+'.calls','utf8'),'--version\n')
  save({})
  await assert.rejects(run(pin('')),/回执/)
  assert.doesNotMatch(fs.readFileSync(bin+'.calls','utf8'),/agent list/)
  save({orcaSessionId:'bound'})
  await run(pin('bound'))
  assert.match(fs.readFileSync(bin+'.calls','utf8'),/agent send orca_session_id:bound[\s\S]*--environment local/)
  fs.writeFileSync(path.join(dir,'remote-hub.json'),JSON.stringify({enabled:true,hubUrl:'http://127.0.0.1:1',workerId:'mac'}))
  let calls=0
  t.mock.method(globalThis,'fetch',async(_,options)=>{
    calls++
    assert.deepEqual(JSON.parse(options.body).input.computerTarget,pin('bound','mac').computerTarget)
    return Response.json({ok:true,output:{pages:[]}})
  })
  await assert.rejects(run(pin('bound','mini')),/本机设备/)
  await run(pin('bound','mac'))
  assert.equal(calls,1)
})

test('Hub rejects stale sessions, implicit reassignment and mismatched receipts while ordinary sends stay compatible',async t=>{
  const dir=fixture(t),file=path.join(dir,'hub-state.json')
  fs.writeFileSync(file,graph([{...task,host:'auto',orcaSessionId:'bound',launchedHost:'mac'},
    {...task,id:'empty',host:'auto'},{...task,id:'new',host:'mac'},{...task,id:'moved',host:'mac',orcaSessionId:'foreign'}]))
  const {server}=createStandaloneHub({dataDir:dir,authToken:'test'})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const api=async(route,body)=>{
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{
      method:body?'POST':'GET',headers:{Authorization:'Bearer test','Content-Type':'application/json'},
      signal:AbortSignal.timeout(4500),body:JSON.stringify(body)})
    return response.json()
  }
  for (const [workerId,orcaSessionId] of [['mac','bound'],['mini','foreign']]) {
    await api('worker/heartbeat',{workerId,agents:[{orcaSessionId,state:'done',agent:'codex'}]})
  }
  const send=input=>api('request',{name:'mindflow.runNode',input})
  for (const input of [pin('bound','mini'),pin('old','mac'),pin('','mac'),{...ids,promptOverride},
    {...pin('foreign','mac'),nodeId:'moved'},{...pin('','mac'),nodeId:'empty'},{...pin('bound','mac'),forceNewLaunch:true}]) {
    assert.match((await send(input)).error,/电脑操控/)
  }
  await api('worker/heartbeat',{workerId:'mini',agents:[{orcaSessionId:'bound',state:'done'}]})
  assert.match((await send(pin('bound','mac'))).error,/电脑操控/)
  await api('worker/heartbeat',{workerId:'mini',agents:[]})
  async function deliver(input,workerId,orcaSessionId,beforeReceipt) {
    const request=send(input)
    const {jobs:[job]}=await api('worker/poll?workerId=mac')
    assert.deepEqual(job.payload.computerTarget,input.computerTarget)
    beforeReceipt?.()
    await api('worker/result',{jobId:job.jobId,result:{workerId,orcaSessionId}})
    return request
  }
  assert.match((await deliver(pin('bound','mac'),'mini','bound')).error,/回执/)
  assert.match((await deliver(pin('bound','mac'),'mac','wrong')).error,/回执/)
  assert.equal(JSON.parse(fs.readFileSync(file)).pages[0].nodes[0].orcaSessionId,'bound')
  assert.equal((await deliver(pin('bound','mac'),'mac','bound')).ok,true)
  assert.equal((await deliver({...pin('','mac'),nodeId:'new'},'mac','created')).ok,true)
  assert.equal((await deliver({...ids,promptOverride:'普通消息'},'mac','bound')).ok,true)
  await api('worker/heartbeat',{workerId:'mac',agents:[{orcaSessionId:'bound',state:'done'}]})
  const changed=await deliver(pin('bound','mac'),'mac','bound',()=>{
    const state=JSON.parse(fs.readFileSync(file))
    state.pages[0].nodes.find(n=>n.id==='task').orcaSessionId='replacement'
    fs.writeFileSync(file,JSON.stringify(state))
  })
  assert.match(changed.error,/电脑操控/)
  assert.equal(JSON.parse(fs.readFileSync(file)).pages[0].nodes.find(n=>n.id==='task').orcaSessionId,'replacement')
})
