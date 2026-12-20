import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {directSend,directAgents,directHistory,directAnswer,directStop} from '../mindflow-hub/direct-runtime.mjs'
import {wireJob,workerJob,runDirect} from '../mindflow-hub/direct-worker.mjs'
import {hubAccess} from '../mindflow-hub/hub-access.mjs'

const fake=String.raw`
const fs=require('node:fs')
const threadId='private-thread',turnId='private-turn'
const send=x=>console.log(JSON.stringify(x))
const done=()=>send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed'}}})
require('readline').createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line)
  if (!method || method==='initialized') return
  const reply=result=>send({id,result})
  if (method==='initialize') return reply({})
  fs.appendFileSync('trace',JSON.stringify({method,pid:process.pid,params:method==='turn/steer'?params:undefined})+'\n')
  if (method==='thread/start'||method==='thread/resume') return reply({thread:{id:threadId}})
  if (method==='turn/start') return reply({turn:{id:turnId,status:'inProgress'}})
  if (method==='turn/interrupt') return reply({})
  if (method!=='turn/steer') process.exit(8)
  const text=params.input[0].text
  if (text==='old') return send({id,error:{code:-32601,message:'not supported'}})
  if (text==='bad') return reply({turnId:'different'})
  if (text==='race') { done(); return setTimeout(()=>reply({turnId}),30) }
  if (text==='slow') return setTimeout(()=>reply({turnId}),80)
  reply({turnId})
  if (text==='ask') send({id:99,method:'item/tool/requestUserInput',params:{threadId,turnId,
    questions:[{id:'q',question:'Choose',options:[{label:'Blue'},{label:'Red'}]}]}})
  if (text==='finish') done()
})
`
async function until(read){
  for(let n=0;n<300;n++){const value=await read();if(value) return value;await delay(10)}
  assert.fail('missing fixture state')
}
async function fixture(t,full=false,accessLimit) {
  const cwd=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf-steer-')))
  const restore=[]
  let sid
  t.after(async()=>{
    try {
      if (sid) {
        await directStop(sid)
        await until(async()=>['done','failed','interrupted'].includes((await directHistory(sid)).state))
      }
    } finally {
      for (const fn of restore) fn()
      fs.rmSync(cwd,{force:true,recursive:true})
    }
  })
  for(const [key,value] of Object.entries({HOME:cwd,PATH:cwd,MINDFLOW_TEST_CODEX:'1',CODEX_BIN:path.join(cwd,'codex')})){
    const prior=process.env[key]
    process.env[key]=value
    restore.push(()=>{if(prior===undefined) delete process.env[key];else process.env[key]=prior})
  }
  fs.writeFileSync(process.env.CODEX_BIN,'#!'+process.execPath+'\n'+fake,{mode:0o700})
  const policy=path.join(cwd,'.mindflow-access-v1')
  if (full) {
    fs.mkdirSync(policy,{mode:0o700})
    fs.writeFileSync(path.join(policy,'mode.json'),'{"version":1,"mode":"full"}\n',{mode:0o600})
  }
  const node={id:'task',agent:'codex',runtime:'direct'}
  const start=sid=>directSend({node,cwd,sid,prompt:'first',accessLimit})
  sid=(await start()).orcaSessionId
  const agent=()=>directAgents().find(a=>a.orcaSessionId===sid)
  const history=()=>directHistory(sid)
  const marker=()=>agent()?.steerTurnId
  const trace=()=>fs.readFileSync(path.join(cwd,'trace'),'utf8').trim().split('\n').map(s=>JSON.parse(s))
  const turn=await until(marker)
  const send=(text,patch={},id=text)=>{
    const payload={node:{...node,orcaSessionId:sid,prompt:text},expectedSessionId:sid,steer:true,
      expectedTurnId:turn,requestId:id,...patch}
    return runDirect(payload,{signal:t.signal,workerId:'test'})
  }
  return {cwd,sid,turn,send,agent,history,marker,trace,policy,resume:()=>start(sid)}
}

test('one native turn accepts new and selected queue text, with one receipt per request',async t=>{
  const {sid,turn,send,history,marker,trace,resume}=await fixture(t)
  assert.match(turn,/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/)
  assert.notEqual(turn,'private-turn')
  assert.equal((await history()).steerTurnId,undefined)
  const payload={node:{id:'task',agent:'codex',runtime:'direct',orcaSessionId:sid,prompt:'now'},
    expectedTurnId:turn,steer:true,requestId:'new'}
  const job=wireJob({type:'runNode',payload},{directEngines:{codex:true}})
  assert.equal(job.type,'direct:steer')
  assert.equal(workerJob(job),'runNode')
  assert.throws(()=>workerJob({...job,type:'direct:runNode'}))
  assert.throws(()=>workerJob({...job,payload:{...payload,expectedTurnId:undefined}}))
  for(const patch of [{accessLimit:'full'},{accessLimit:null},{requestId:undefined},{requestId:' '}]) {
    const invalid={...payload,...patch}
    assert.throws(()=>workerJob({...job,payload:invalid}),{notSent:true})
    await assert.rejects(runDirect(invalid,{jobId:'not-a-request-id',signal:t.signal}),{notSent:true})
  }
  for(const patch of [{steer:false},{expectedSessionId:'other'},{expectedTurnId:'old'},{expectedTurnId:undefined},{modelChanged:true},
    {forceNewLaunch:true},{answerQuestion:true},{files:[{}]},{images:[{}]},{backgroundBrowser:true},
    {node:{...payload.node,agent:'antigravity'}},{node:{...payload.node,id:'other'}}])
    await assert.rejects(send('invalid',patch),{notSent:true})
  await assert.rejects(send('/goal pause'),{notSent:true})
  assert.deepEqual(await send('now'),{workerId:'test',orcaSessionId:sid,delivery:'confirmed',mode:'steered'})
  await send('now')
  await assert.rejects(send('changed',{},'now'),{notSent:true})
  const pending=send('slow',{},'q_select')
  await until(()=>!marker())
  await assert.rejects(send('parallel'),{notSent:true})
  await pending
  await send('race')
  await until(()=>agentDone(history))
  assert.equal(marker(),undefined)
  assert.deepEqual((await history()).entries.filter(e=>e.role==='user').map(e=>e.text),['first','now','slow','race'])
  const rows=trace()
  assert.deepEqual(rows.map(e=>e.method),['thread/start','turn/start','turn/steer','turn/steer','turn/steer'])
  assert.equal(new Set(rows.map(e=>e.pid)).size,1)
  for (const [index,{params}] of rows.slice(2).entries()) assert.deepEqual(params,{
    threadId:'private-thread',expectedTurnId:'private-turn',input:[{type:'text',text:['now','slow','race'][index],text_elements:[]}]})
  await resume()
  const next=await until(marker)
  assert.notEqual(next,turn)
  await assert.rejects(send('stale'),{notSent:true})
  await send('finish',{expectedTurnId:next})
  await until(()=>agentDone(history))
})
async function agentDone(history){return (await history()).state==='done'}

test('pending input and stop close the steer window without answering or launching',async t=>{
  const {sid,send,marker,history,trace}=await fixture(t)
  await send('ask')
  const q=await until(async()=>(await history()).pendingQuestion)
  assert.equal(marker(),undefined)
  await assert.rejects(send('not an answer'),{notSent:true})
  assert.equal((await history()).pendingQuestion.id,q.id)
  await directAnswer(sid,q.id,'Blue')
  await until(marker)
  await directStop(sid)
  await assert.rejects(send('late'),{notSent:true})
  assert.equal(marker(),undefined)
  assert.equal(trace().filter(e=>e.method==='turn/steer').length,1)
})

for(const value of ['old','bad']) test('unsupported or mismatched steer never replays / '+value,async t=>{
  const {send,marker,history,trace}=await fixture(t)
  await assert.rejects(send(value),err=>value==='old'?err.notSent===true:!err.notSent)
  assert.equal(marker(),undefined)
  await assert.rejects(send(value))
  assert.equal((await history()).state,'working')
  assert.deepEqual((await history()).entries.map(e=>e.text),['first'])
  assert.deepEqual(trace().map(e=>e.method),['thread/start','turn/start','turn/steer'])
})

test('a full-access turn cannot receive newly restricted input',async t=>{
  const {send,marker,trace,policy}=await fixture(t,true)
  await assert.rejects(send('limited',{accessLimit:'default'}),{notSent:true})
  fs.unlinkSync(path.join(policy,'mode.json'))
  assert.equal(marker(),undefined)
  await assert.rejects(send('revoked'),{notSent:true})
  assert.equal(trace().length,2)
})

for (const initial of ['default','full']) test('a ceiling added at claim preserves direct:steer on a '+initial+' turn',async t=>{
  const {cwd,sid,turn,history,trace}=await fixture(t,true,initial==='default'?'default':undefined)
  const target={id:'test',accessMode:'full',directEngines:{codex:true}}
  const access=hubAccess({dataDir:cwd,fresh:()=>true})
  const payload={steer:true,expectedTurnId:turn,requestId:'selected-item',
    node:{id:'task',orcaSessionId:sid,agent:'codex',runtime:'direct',prompt:'selected text'}}
  const job=wireJob({type:'runNode',payload},target)
  access.restrict(job,target,false)
  assert.equal(job.payload.accessLimit,undefined)
  access.restrict(job,target,true)
  access.restrict(job,target,false)
  const wire=JSON.parse(JSON.stringify(job))
  assert.equal(wire.type,'direct:steer')
  assert.equal(wire.payload.accessLimit,'default')
  assert.equal(workerJob(wire),'runNode')
  const send=()=>runDirect(wire.payload,{workerId:target.id,signal:t.signal})
  if (initial==='full') {
    await assert.rejects(send(),{notSent:true})
    assert.equal(trace().length,2)
    assert.deepEqual((await history()).entries.map(x=>x.text),['first'])
  } else {
    const receipt=await send()
    assert.deepEqual(receipt,{workerId:'test',orcaSessionId:sid,mode:'steered',delivery:'confirmed'})
    assert.deepEqual(await send(),receipt)
    assert.deepEqual(trace().map(x=>x.method),['thread/start','turn/start','turn/steer'])
    assert.equal((await history()).entries.at(-1).text,'selected text')
  }
})

test('duplicate requests share an in-flight receipt and do not claim the original was unsent',async t=>{
  const {send,trace,history}=await fixture(t)
  const replies=await Promise.all([send('slow'),send('slow')])
  assert.deepEqual(replies[0],replies[1])
  assert.equal(replies[0].delivery,'confirmed')
  assert.equal(trace().filter(row=>row.method==='turn/steer').length,1)
  assert.equal((await history()).entries.filter(e=>e.text==='slow').length,1)
})

test('an ambiguous steer receipt remains unknown on duplicate submission',async t=>{
  const {send,trace}=await fixture(t)
  for(let i=0;i<2;i++) await assert.rejects(send('bad'),e=>!e.notSent)
  assert.equal(trace().filter(row=>row.method==='turn/steer').length,1)
})
