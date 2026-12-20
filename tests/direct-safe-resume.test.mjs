import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {directSend,directHistory,directStop} from '../mindflow-hub/direct-runtime.mjs'

const engine=String.raw`
const fs=require('node:fs')
const mode=process.env.MODE
let attempts=0
const send=data=>console.log(JSON.stringify(data))
const busy={code:-32001,message:'Server overloaded; retry later.'}
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {method,id,params:p}=JSON.parse(line)
  fs.appendFileSync('calls',line+'\n')
  if (!method || id==null) return
  const ok=result=>send({id,result})
  if (method==='initialize') return ok({agentCapabilities:{loadSession:true,sessionCapabilities:{resume:mode!=='single'}}})
  if (method==='session/load') {
    if (mode==='approval') send({id:80,method:'session/request_permission',params:{sessionId:p.sessionId}})
    if (mode==='update') send({method:'session/update',params:{sessionId:p.sessionId,update:{sessionUpdate:'agent_message_chunk'}}})
    if (mode==='login') return send({id,error:{code:-32601,message:'Authentication required'}})
    if (mode==='missing') return send({id,error:{code:-32000,message:'missing'}})
    return send({id,error:{code:-32601,message:'Method not found'}})
  }
  if (method==='session/resume' && mode==='second') return send({id,error:{code:-32000,message:'unknown'}})
  if (method==='session/resume') return ok({sessionId:mode==='other'?'another':p.sessionId})
  if (method==='thread/resume') {
    if (mode==='disconnect') process.exit(1)
    if (mode==='ambiguous') return send({id,error:{code:-32001,message:'unknown'}})
    if (mode==='always' || attempts++===0) return send({id,error:busy})
    return ok({thread:{id:p.threadId}})
  }
  if (method==='turn/start' || method==='session/prompt') {
    if (mode==='delivered') return send({id,error:busy})
    return ok({turn:{id:'turn',status:'completed'},stopReason:'end_turn'})
  }
  send({id,error:{code:-1,message:'unexpected'}})
})
`

function fixture(t,agent,mode) {
  const cwd=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'safe-resume-')))
  const env={HOME:cwd,PATH:cwd,MODE:mode,MINDFLOW_TEST_CODEX:'1',MINDFLOW_DIRECT_TIMEOUT_MS:'6000'}
  for (const [key,value] of Object.entries(env)) {
    const old=process.env[key]
    process.env[key]=value
    t.after(()=>{if (old===undefined) delete process.env[key];else process.env[key]=old})
  }
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}))
  assert.equal(os.homedir(),cwd)
  fs.writeFileSync(path.join(cwd,agent==='codex'?'codex':'agy'),'#!'+process.execPath+'\n'+engine,{mode:0o700})
  const dir=path.join(cwd,'.mindflow-direct-v1')
  fs.mkdirSync(dir,{mode:0o700})
  const sid=randomUUID().replace(/^(.{14})./,'$18')
  const file=path.join(dir,sid+'.json')
  const entries=['context','previous'].map((text,i)=>({kind:'message',role:'user',ordinal:i+1,text}))
  fs.writeFileSync(file,JSON.stringify({sid,cwd,version:1,epoch:randomUUID(),agent,state:'done',providerId:'original',
    entries,requests:{},...(['always','second'].includes(mode) && {migration:{entryCount:1}})}))
  const log=path.join(cwd,'calls')
  const calls=()=>fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\n').map(line=>JSON.parse(line)):[]
  const send=()=>directSend({sid,cwd,node:{id:'fixture',runtime:'direct',agent},prompt:'next',requestId:'same'})
  return {sid,calls,send,read:()=>JSON.parse(fs.readFileSync(file))}
}

for (const [agent,modes] of Object.entries({
  codex:['recover','always','ambiguous','disconnect','stop','delivered'],
  antigravity:['recover','second','single','approval','update','login','missing','other','delivered']
})) for (const mode of modes) test(agent+' resume boundary: '+mode,async t=>{
  const {sid,send,calls,read}=fixture(t,agent,mode)
  await send()
  if (mode==='stop') {
    for (let i=0;i<300 && !calls().some(c=>c.method==='thread/resume');i++) await delay(10)
    await directStop(sid)
  }
  for (let i=0;i<700 && read().active;i++) await delay(10)
  const chat=await directHistory(sid)
  assert.equal(chat.state,mode==='recover'?'done':mode==='stop'?'interrupted':'failed')
  assert.equal((await send()).state,chat.state)
  assert.equal(read().providerId,'original')
  assert.equal(chat.entries.filter(e=>e.text==='next').length,1)
  assert.doesNotMatch(JSON.stringify(chat),/original|overloaded|Method not found/)
  const log=calls()
  assert.equal(log.filter(c=>c.method==='initialize').length,1)
  assert.ok(!log.some(c=>['thread/start','session/new'].includes(c.method) || c.result?.outcome))
  const resumes=log.filter(c=>['thread/resume','session/load','session/resume'].includes(c.method))
  assert.equal(resumes.length,['recover','always','second','other','delivered'].includes(mode)?2:1)
  for (const c of resumes) assert.equal(c.params.threadId || c.params.sessionId,'original')
  if (resumes.length===2) {
    assert.deepEqual(resumes[1].params,resumes[0].params)
    assert.equal(resumes[1].method,agent==='codex'?'thread/resume':'session/resume')
  }
  assert.equal(log.filter(c=>['turn/start','session/prompt'].includes(c.method)).length,
    ['recover','delivered'].includes(mode)?1:0)
})
