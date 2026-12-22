import {deliveryRule} from '../mindflow-hub/prompt-decoder.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {directSend,directSteer,directStop,directAgents,directHistory} from '../mindflow-hub/direct-runtime.mjs'
import {agyPrompts} from '../mindflow-hub/direct-agy-steer.mjs'

const agentInfo={name:'Antigravity ACP Server',version:'1.6.2'}
const chunk={sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'thinking'}}
const yielded={stopReason:'end_turn'}
const final={...yielded,usage:{totalTokens:42}}
function harness(extra={}) {
  const calls=[]
  let channel,closed=false
  const rpc={call(method,params){
    const ticket=Promise.withResolvers()
    calls.push({method,params,...ticket})
    return ticket.promise
  }}
  const api=agyPrompts({rpc,sessionId:'fixture',agentInfo,onSteer(c){channel=c;return ()=>{closed=true}},...extra})
  const result=api.run([{type:'text',text:'start'}])
  assert.equal(channel,undefined)
  api.observe(chunk)
  return {api,calls,channel,result,closed:()=>closed}
}

test('ACP only exposes verified servers and waits for progress on the successor',async()=>{
  for(const info of [undefined,{name:'other',version:'1.6.2'},{...agentInfo,version:'1.5.0'}]){
    const f=harness({agentInfo:info})
    assert.equal(f.channel,undefined)
    f.calls[0].resolve(final)
    await f.result
  }
  const f=harness({imageBlock:async()=>({type:'image',data:'AA=='})})
  const release=f.api.block()
  assert.equal(f.channel.available(),false)
  await assert.rejects(f.channel.send('blocked'),{beforeAgyPrompt:true})
  release()
  let confirmed=false
  const send=f.channel.send('more',[{}]).then(()=>{confirmed=true})
  await delay(0)
  assert.deepEqual(f.calls[1].params.prompt.map(x=>x.type),['text','image','text'])
  for (const call of f.calls) assert.equal(call.params.prompt.at(-1).text,deliveryRule())
  f.api.observe(chunk)
  f.calls[0].resolve(yielded)
  await delay(0)
  assert.equal(confirmed,false)
  assert.equal(f.closed(),false)
  f.api.observe(chunk)
  await send
  assert.equal(f.channel.available(),true)
  const last=f.channel.send('again')
  f.calls[1].resolve(yielded)
  await delay(0)
  f.calls[2].resolve(final)
  await last
  assert.deepEqual(await f.result,final)
  assert.equal(f.closed(),true)
  assert.equal(f.calls.length,3)
  assert.ok(f.calls.every(c=>c.method==='session/prompt' && c.params.sessionId==='fixture'))
})

test('ACP natural finish racing steer or rejected follow-up cannot confirm delivery',async()=>{
  for (const rejected of [true,false]){
    const f=harness()
    const check=assert.rejects(f.channel.send('more'),/未确认/)
    if (rejected) f.calls[1].reject(Error('unavailable'))
    else f.calls[0].resolve(final)
    await check
    f.calls[rejected?0:1].resolve(final)
    await f.result
    assert.equal(f.calls.length,2)
  }
})
test('a completed second prompt alone never confirms a handoff',async()=>{
  const f=harness()
  const check=assert.rejects(f.channel.send('more'),/未确认/)
  f.calls[1].resolve(final)
  await check
  f.calls[0].resolve(yielded)
  await f.result
})

test('ACP repeats the runtime permission and lease check before sending decoded images',async()=>{
  const f=harness({imageBlock:async()=>({type:'image',data:'AA=='})})
  await assert.rejects(f.channel.send('image',[{}],()=>false),{beforeAgyPrompt:true})
  assert.equal(f.calls.length,1)
  f.calls[0].resolve(final)
  await f.result
})

test('ACP cannot send after stop or while loading an image across a permission request',async()=>{
  for(const stop of [true,false]){
    const ctrl=new AbortController(),image=Promise.withResolvers()
    const f=harness({signal:ctrl.signal,imageBlock:()=>image.promise})
    const check=assert.rejects(f.channel.send('more',[{}]),{beforeAgyPrompt:true})
    if(stop) ctrl.abort()
    else f.api.block()()
    image.resolve({})
    await check
    assert.equal(f.calls.length,1)
    f.calls[0].resolve(final)
    await f.result
  }
})

const fake=String.raw`
const fs=require('node:fs')
const send=x=>console.log(JSON.stringify(x))
const agentInfo={name:'Antigravity ACP Server',version:'1.6.2'}
const sessionId='fixture'
let first
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const {method,params,id}=JSON.parse(line)
 if(method==='initialize')return send({id,result:{agentInfo,agentCapabilities:{}}})
 if(method==='session/new')return send({id,result:{sessionId}})
 if(method!=='session/prompt'||params.sessionId!==sessionId)process.exit(1)
 fs.appendFileSync('trace',JSON.stringify([process.pid,params.prompt[0].text])+'\n')
 const thought=()=>send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'thinking'}}}})
 if(!first){first=id;return thought()}
 send({id:first,result:{stopReason:'end_turn'}})
 setTimeout(thought,30)
 const timer=setInterval(()=>{
  if(!fs.existsSync('finish'))return
  clearInterval(timer)
  send({id,result:{stopReason:'end_turn',usage:{totalTokens:42}}})
 },10)
})
`
async function until(read){
  for(let i=0;i<1500;i++){if(await read())return;await delay(10)}
  assert.fail('fixture did not settle')
}
test('Antigravity keeps one live lease, deduplicates the instruction and binds agent and turn',async t=>{
  const cwd=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'agy-steer-')))
  const {HOME,PATH}=process.env
  let sid
  t.after(async()=>{
    try{
      if(sid){await directStop(sid);await until(async()=>(await directHistory(sid)).state!=='working')}
    } finally {
      Object.assign(process.env,{HOME,PATH})
      fs.rmSync(cwd,{recursive:true,force:true})
    }
  })
  Object.assign(process.env,{HOME:cwd,PATH:cwd})
  fs.writeFileSync(path.join(cwd,'agy'),'#!'+process.execPath+'\n'+fake,{mode:0o700})
  const node={id:'task',agent:'antigravity',runtime:'direct'}
  sid=(await directSend({node,cwd,prompt:'first'})).orcaSessionId
  const marker=()=>directAgents().find(a=>a.orcaSessionId===sid)?.steerTurnId
  await until(()=>{
    const row=directAgents().find(a=>a.orcaSessionId===sid)
    assert.equal(row?.state,'working',row?.lastError)
    return row.steerTurnId
  })
  const args={sid,node:{...node,orcaSessionId:sid},requestId:'second',text:'more',expectedTurnId:marker()}
  await assert.rejects(directSteer({...args,node:{...args.node,agent:'codex'}}),{notSent:true})
  await assert.rejects(directSteer({...args,expectedTurnId:'stale'}),{notSent:true})
  const receipts=await Promise.all([directSteer(args),directSteer(args)])
  assert.equal(receipts[0].delivery,'confirmed')
  assert.deepEqual(await directSteer(args),receipts[0])
  assert.equal(marker(),args.expectedTurnId)
  const h=await directHistory(sid)
  assert.equal(h.state,'working')
  assert.deepEqual(h.entries.filter(e=>e.steer).map(e=>e.text),['more'])
  const rows=fs.readFileSync(path.join(cwd,'trace'),'utf8').trim().split('\n').map(s=>JSON.parse(s))
  assert.deepEqual(rows,[[rows[0][0],'first'],[rows[0][0],'more']])
  fs.writeFileSync(path.join(cwd,'finish'),'')
  await until(async()=>(await directHistory(sid)).state==='done')
  assert.equal(marker(),undefined)
  await assert.rejects(directSteer(args),{notSent:true})
})
