import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {directSend,directHistory} from '../mindflow-hub/direct-runtime.mjs'

const warning='⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.'
const fake=String.raw`
const fs=require('node:fs')
const send=x=>console.log(JSON.stringify(x))
const sessionId='fixture'
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {id,method}=JSON.parse(line)
  if(method==='initialize')return send({id,result:{agentCapabilities:{}}})
  if(method==='session/new')return send({id,result:{sessionId}})
  if(method!=='session/prompt')process.exit(1)
  fs.appendFileSync('trace','1')
  for(const text of JSON.parse(fs.readFileSync('chunks','utf8')))
    send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}})
  send({id,result:{stopReason:'end_turn'}})
})
`

test('ACP end_turn rejects only a standalone location error and never retries',async t=>{
  const cwd=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'agy-location-')))
  const {HOME,PATH}=process.env
  t.after(()=>{
    Object.assign(process.env,{HOME,PATH})
    fs.rmSync(cwd,{recursive:true,force:true})
  })
  Object.assign(process.env,{HOME:cwd,PATH:cwd})
  fs.writeFileSync(path.join(cwd,'agy'),'#!'+process.execPath+'\n'+fake,{mode:0o700})
  let count=0
  for(const [chunks,state] of [
    [[warning],'failed'],
    [[warning.slice(2)],'failed'],
    [['说明'.repeat(160),warning],'done'],
    [['\n⚠','️',warning.slice(1,24),warning.slice(24),'\n'],'failed'],
    [['> ',warning],'done'],
    [[warning,'\n这是引用的错误。'],'done'],
    [[warning.replace('400','403')],'done'],
    [[warning.slice(0,40)],'done']
  ]){
    const node={id:'task'+(++count),agent:'antigravity',runtime:'direct'}
    fs.writeFileSync(path.join(cwd,'chunks'),JSON.stringify(chunks))
    const {orcaSessionId}=await directSend({node,cwd,prompt:'fixture'})
    let h
    for(let i=0;i<500;i++){
      h=await directHistory(orcaSessionId)
      if(h.state!=='working')break
      await delay(10)
    }
    assert.equal(h.state,state,h.lastError)
    assert.equal(h.agent,'antigravity')
    assert.equal(fs.readFileSync(path.join(cwd,'trace'),'utf8'),'1'.repeat(count))
    if(state==='failed'){
      assert.equal(h.lastErrorCode,'DIRECT_LOCATION_UNSUPPORTED')
      assert.match(h.lastError,/不支持当前地区.*本机切换到可用引擎.*未自动切换或重发/)
    }
  }
})
