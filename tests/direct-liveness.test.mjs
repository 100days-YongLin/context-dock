import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {withRpc} from '../mindflow-hub/direct-rpc.mjs'
import {directAgents,directHistory,directAnswer,directStop} from '../mindflow-hub/direct-runtime.mjs'
import {claimDispatch} from '../mindflow-hub/mindflow-lock.mjs'

function fixture(t,state) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'direct-liveness-'))
  const old=process.env.HOME
  process.env.HOME=home
  t.after(()=>{
    if (old===undefined) delete process.env.HOME
    else process.env.HOME=old
    fs.rmSync(home,{recursive:true,force:true})
  })
  assert.equal(os.homedir(),home)
  const dir=path.join(home,'.mindflow-direct-v1')
  fs.mkdirSync(dir,{mode:0o700})
  const sid=randomUUID().replace(/^(.{14})./,'$18')
  const file=path.join(dir,sid+'.json')
  const record={version:1,sid,epoch:randomUUID(),agent:'codex',cwd:home,providerId:'fixture',requests:{key:'saved'},
    state,updatedAt:1,active:{start:0,deadline:2,pid:process.pid,token:'fixture'},
    entries:[{ordinal:1,kind:'message',role:'user',text:'test'},{ordinal:2,kind:'message',role:'assistant',text:'reply'}]}
  if (state==='waiting') record.pendingQuestion={id:'q',ordinal:3,questions:[{title:'confirm',options:[{label:'yes'}]}]}
  fs.writeFileSync(file,JSON.stringify(record),{mode:0o600})
  return {dir,sid,record,read:()=>JSON.parse(fs.readFileSync(file))}
}

test('terminal state survives stale active metadata and is rechecked after lease release',async t=>{
  const {dir,sid,record,read}=fixture(t,'done')
  const release=claimDispatch(dir,'direct',sid)
  try {
    directAgents()
    assert.deepEqual(read(),record)
  } finally {release()}
  assert.equal(directAgents()[0].state,'done')
  assert.equal(read().active,undefined)
  assert.equal((await directStop(sid)).mode,'already_done')
  assert.deepEqual(read().entries,record.entries)
  assert.deepEqual(read().requests,record.requests)
  assert.equal(read().providerId,record.providerId)
})

for (const state of ['working','waiting']) test('old '+state+' with live lease is never reaped by a reader',async t=>{
  const {dir,sid,record,read}=fixture(t,state)
  const release=claimDispatch(dir,'direct',sid)
  try {
    assert.equal(directAgents()[0].state,state)
    assert.equal((await directHistory(sid)).state,state)
    await assert.rejects(directAnswer(sid,'q','yes'),{notSent:true})
    assert.deepEqual(read(),record)
  } finally {release()}
  const lost=await directHistory(sid)
  assert.equal(lost.state,'failed')
  assert.equal(lost.hasPendingQuestion,false)
  assert.equal((await directHistory(sid)).entries.filter(e=>e.kind==='error').length,1)
})

test('RPC notices engine exit even while a descendant holds stdout',async t=>{
  const {dir}=fixture(t,'done')
  const code=`
    process.stdin.once('data',()=>{
      require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},6000)'],
        {stdio:['ignore','inherit','ignore']}).unref()
      process.exit(1)
    })`
  await assert.rejects(withRpc({file:process.execPath,args:['-e',code],cwd:dir,env:{HOME:dir,PATH:''},
    signal:AbortSignal.timeout(3000)},rpc=>rpc.call('session/prompt',{},0)),/连接中断/)
})

test('orphaned waiting state without active metadata cannot keep an approval open',async t=>{
  const {dir,sid,record}=fixture(t,'waiting')
  delete record.active
  fs.writeFileSync(path.join(dir,sid+'.json'),JSON.stringify(record))
  const chat=await directHistory(sid)
  assert.equal(chat.state,'failed')
  assert.equal(chat.hasPendingQuestion,false)
  await assert.rejects(directAnswer(sid,'q','yes'),{notSent:true})
})

test('quiet live engine can return a final reply immediately before exiting',async t=>{
  const {dir}=fixture(t,'working')
  const code=`
    process.stdin.once('data',data=>{
      const {id}=JSON.parse(data)
      setTimeout(()=>process.stdout.write(JSON.stringify({id,result:'ok'})+'\\n',()=>process.exit(0)),500)
    })`
  await withRpc({file:process.execPath,args:['-e',code],cwd:dir,env:{HOME:dir,PATH:''},
    signal:AbortSignal.timeout(5000)},async rpc=>assert.equal(await rpc.call('session/prompt',{},0),'ok'))
})

test('drain checks are local, read-only and cover concurrent startup and cancelled worker requests',async t=>{
  const {createDispatchRegistry}=await import('../mindflow-hub/stop.mjs')
  const {runDirect}=await import('../mindflow-hub/direct-worker.mjs')
  const {hasActiveDirectTasks}=await import('../mindflow-hub/direct-runtime.mjs')
  const {dir,sid,record,read}=fixture(t,'working')
  const initial=fs.readdirSync(dir)
  const registry=createDispatchRegistry()
  const legacy=registry.begin({id:'legacy',runtime:'orca'})
  assert.equal(hasActiveDirectTasks(),false)
  legacy.release()
  const launch=registry.begin({id:'new',runtime:'direct'})
  const resume=registry.begin({id:'resume',orcaSessionId:sid})
  assert.equal(hasActiveDirectTasks(),true)
  launch.release()
  assert.equal(registry.abort('resume',sid),true)
  assert.equal(hasActiveDirectTasks(),true)
  resume.release()
  assert.equal(hasActiveDirectTasks(),false)
  // Reject before catalog lookup or any CLI launch.
  const failed=runDirect({node:{agent:'antigravity'},backgroundBrowser:true},{signal:t.signal})
  assert.equal(hasActiveDirectTasks(),true)
  await assert.rejects(failed,{notSent:true})
  assert.equal(hasActiveDirectTasks(),false)
  assert.deepEqual(fs.readdirSync(dir),initial)
  assert.deepEqual(read(),record)
})
