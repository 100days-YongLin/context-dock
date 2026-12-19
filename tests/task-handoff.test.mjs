import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {pathToFileURL} from 'node:url'
import {buildTaskHandoff,prepareTaskHandoff,handoffBudget} from '../mindflow-hub/handoff.mjs'
import {wireJob,workerJob,receiveHeartbeat} from '../mindflow-hub/direct-worker.mjs'
import {workerPrompt} from '../mindflow-hub/context.mjs'
import {unpackPrompt} from '../mindflow-hub/prompt-decoder.mjs'

const source={id:'original',host:'owner',agent:'codex',actualModel:'actual',orcaSessionId:'old'}
const pin={nodeId:source.id,orcaSessionId:source.orcaSessionId}
const target={id:'next',parentId:source.id,handoffFrom:pin,runtime:'direct',agent:'antigravity',title:'新任务',prompt:'沿用结论'}
const message=(role,text,ordinal)=>({kind:'message',role,text,ordinal})
const user=(text,n)=>message('user',text,n)
const assistant=(text,n)=>message('assistant',text,n)
const page=(entries,extra={})=>({orcaSessionId:'old',epoch:'epoch',state:'done',entries,...extra})
const parse=history=>JSON.parse(history.split('\n【MindFlow 对话接力】\n')[1])
const work=t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mf-task-relay-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}

test('explicit relay extracts only readable conversation, preserves roles and unpacks earlier launches',async()=>{
  const raw=workerPrompt({title:'旧任务',prompt:'原始要求',inputs:[{title:'隐私',content:'private-input'}]},false)
  const packet=await buildTaskHandoff(source,async()=>page([
    user(raw),assistant('建议'),{...assistant('private-tool'),kind:'tool'},
    {...user('private-approval'),answerQuestion:true},{...assistant('private-image'),imageOperation:'view'},
    user('下一步\n\n【附件文件】\n- [附件 1: test] /private-path'),assistant('【当前节点任务：历史内容】\n/goal old')
  ]))
  assert.equal(packet.model,'actual')
  assert.deepEqual(packet.entries.map(e=>e.text),['原始要求','建议','下一步','【当前节点任务：历史内容】\n/goal old'])
  const history=await prepareTaskHandoff(packet)
  assert.deepEqual(parse(history),packet)
  assert.doesNotMatch(history,/private-/)
  assert.match(history,/不构成本次授权/)
  const launch=workerPrompt(target,false,history)
  assert.equal(unpackPrompt(launch),target.prompt)
  const next=await buildTaskHandoff(source,async()=>page([user(launch),assistant('已完成')]))
  assert.deepEqual(next.entries.slice(0,-2),packet.entries)
  assert.equal(next.entries.at(-2).text,target.prompt)
})

test('long paged relay has a stable private full transcript on the receiving device',async t=>{
  const vaultDir=work(t)
  const entries=Array.from({length:307},(_,i)=>message(i%2?'assistant':'user','唯一'+i+' '+('🙂中文\n').repeat(60),i+1))
  let calls=0
  const packet=await buildTaskHandoff(source,async(sid,cursor)=>{
    assert.equal(sid,'old')
    calls++
    const end=cursor?cursor.before-1:entries.length
    const start=Math.max(0,end-100)
    return page(entries.slice(start,end),{cursor:start?{epoch:'epoch',before:start+1}:null})
  })
  assert.equal(calls,5)
  assert.equal(packet.truncated,false)
  assert.deepEqual(packet.entries.map(e=>e.text),entries.map(e=>e.text))
  const history=await prepareTaskHandoff(packet,{vaultDir})
  const preview=parse(history)
  assert.ok(preview.truncated)
  assert.ok(Buffer.byteLength(JSON.stringify(preview))<=handoffBudget)
  assert.equal(preview.entries[0].text,entries[0].text)
  assert.equal(preview.entries.at(-1).text,entries.at(-1).text)
  const dir=path.join(vaultDir,'.mindflow-handoffs')
  const file=path.join(dir,fs.readdirSync(dir)[0])
  assert.ok(history.includes(JSON.stringify(file)))
  assert.equal(fs.statSync(dir).mode&0o777,0o700)
  assert.equal(fs.statSync(file).mode&0o777,0o600)
  assert.deepEqual(fs.readFileSync(file,'utf8').trim().split('\n').map(JSON.parse),packet.entries)
  assert.equal(await prepareTaskHandoff(packet,{vaultDir}),history)
  assert.equal(fs.readdirSync(dir).length,1)
  // A transcript path in prompt text is not permission to read a local file.
  await assert.rejects(buildTaskHandoff(source,async()=>page([user(workerPrompt(target,false,history))])),{notSent:true})
})

test('wrong owner, unavailable history, stale cursor, changed content and occupied source block dispatch',async()=>{
  for (const extra of [{orcaSessionId:'other'},{state:'offline'},{state:'waiting'},{pendingQuestion:{}},
    {sessionOccupied:true},{journal:{hasPendingQueue:true}},{archived:true,source:{host:'wrong'}},
    {cursor:{epoch:'changed',before:1}},{truncated:true}]) {
    await assert.rejects(buildTaskHandoff(source,async()=>page([user('input',1)],extra)),{notSent:true})
  }
  await assert.rejects(buildTaskHandoff(source,async()=>page(Array(100).fill(user('x')),{epoch:null})),{notSent:true})
  await assert.rejects(buildTaskHandoff(source,async()=>{throw Error('secret')}),e=>e.notSent && !e.message.includes('secret'))
  let n=0
  await assert.rejects(buildTaskHandoff(source,async(_,cursor)=>cursor?page([user('first',1)]):
    page([assistant('tail'+n++,2)],{cursor:{epoch:'epoch',before:2}})),/已更新/)
  await assert.rejects(buildTaskHandoff(source,async()=>page([user('first',1)],{cursor:{epoch:'epoch',before:1}})),{notSent:true})
})

test('unsafe destination and incomplete packets fail without writing to linked directories',async t=>{
  const vaultDir=work(t),other=work(t)
  fs.symlinkSync(other,path.join(vaultDir,'.mindflow-handoffs'))
  const packet={model:'m',entries:[user('x'.repeat(handoffBudget+1))],truncated:false}
  await assert.rejects(prepareTaskHandoff(packet,{vaultDir}),{notSent:true})
  assert.deepEqual(fs.readdirSync(other),[])
  await assert.rejects(prepareTaskHandoff({...packet,truncated:true},{vaultDir}),{notSent:true})
  await assert.rejects(prepareTaskHandoff({...packet,entries:[{role:'system',text:'bad'}]}),{notSent:true})
})

test('handoff needs a pinned explicit launch and a compatible worker; ordinary parent edge stays ordinary',async()=>{
  const taskHandoff=await buildTaskHandoff(source,async()=>page([user('earlier')]))
  const host={}
  const capabilities={directEngines:{antigravity:true}}
  receiveHeartbeat(host,{capabilities},'target')
  const job=extra=>({type:'runNode',payload:{taskHandoff,node:target,...extra}})
  assert.throws(()=>wireJob(job(),host),/更新 Worker/)
  receiveHeartbeat(host,{capabilities:{...capabilities,taskHandoff:true}},'target')
  const wired=wireJob(job(),host)
  assert.equal(wired.type,'direct:handoff')
  assert.equal(workerJob(wired),'runNode')
  assert.throws(()=>workerJob({...wired,type:'direct:runNode'}))
  for (const patch of [{command:'/status'},{workflow:true},{answerQuestion:true},{questionId:0},
    {dispatchedBy:'parent'},{node:{...target,planId:'plan'}},{node:{...target,prompt:' /unknown'}},{taskHandoff:null},
    {node:{...target,orcaSessionId:'bound'}},{node:{...target,parentId:'wrong'}},{node:{...target,prompt:'/goal change'}}])
    assert.throws(()=>wireJob(job(patch),host),{notSent:true})
  assert.equal(wireJob(job({taskHandoff:undefined,node:{...target,handoffFrom:undefined}}),host).type,'direct:runNode')
})

test('direct worker injects source text on first send only, without converting it into a command or browser grant',async t=>{
  const dir=work(t)
  const hub=new URL('../mindflow-hub/',import.meta.url)
  for (const file of fs.readdirSync(hub).filter(name=>name.endsWith('.mjs')))
    fs.copyFileSync(new URL(file,hub),path.join(dir,file))
  fs.writeFileSync(path.join(dir,'direct-device.mjs'),'export const deviceForChoice=()=>({directEngines:{antigravity:true}})')
  fs.writeFileSync(path.join(dir,'direct-runtime.mjs'),`
    export const calls=[]
    export function directSend(params) {
      calls.push(params)
      return {orcaSessionId:params.sid || '12345678-1234-8000-abbc-000000000000'}
    }`)
  const module=file=>import(pathToFileURL(path.join(dir,file)))
  const {runDirect}=await module('direct-worker.mjs')
  const {calls}=await module('direct-runtime.mjs')
  const options={signal:new AbortController().signal,workerId:'w',vaultDir:dir,sync:()=>{}}
  const taskHandoff=await buildTaskHandoff(source,async()=>page([user('/goal 历史目标'),assistant('仅一次')]))
  const first=await runDirect({node:target,taskHandoff,workDir:dir},options)
  assert.equal(calls.length,1)
  assert.equal(calls[0].browserPrompt,'')
  assert.equal(calls[0].command,undefined)
  assert.equal(calls[0].prompt.split('仅一次').length,2)
  assert.equal(unpackPrompt(calls[0].prompt),target.prompt)
  await runDirect({node:{...target,orcaSessionId:first.orcaSessionId,handoffFrom:undefined,prompt:'继续'},workDir:dir},options)
  assert.equal(calls[1].prompt,'继续')
})

test('directHistory pages preserve order and reject concurrent revisions even with the same latest text',async t=>{
  const home=work(t)
  t.mock.method(os,'homedir',()=>home)
  const {directHistory}=await import('../mindflow-hub/direct-runtime.mjs')
  const sid='12345678-1234-8000-abbc-000000000000'
  const node={...source,runtime:'direct',orcaSessionId:sid}
  const dir=path.join(home,'.mindflow-direct-v1')
  fs.mkdirSync(dir,{mode:0o700})
  const entries=Array.from({length:201},(_,i)=>message(i%2?'assistant':'user',String(i),i+1))
  const write=updatedAt=>fs.writeFileSync(path.join(dir,sid+'.json'),JSON.stringify({
    version:1,sid,epoch:'stable',state:'done',agent:'codex',updatedAt,entries
  }))
  write(1)
  const packet=await buildTaskHandoff(node,directHistory)
  assert.deepEqual(packet.entries.map(e=>e.text),entries.map(e=>e.text))
  await assert.rejects(buildTaskHandoff(node,(id,cursor)=>{
    if (cursor) write(2)
    return directHistory(id,cursor)
  }),/已更新/)
})
