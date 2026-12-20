import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {directAgents,directAnswer,directHistory,directSend} from '../mindflow-hub/direct-runtime.mjs'
import {claimDispatch} from '../mindflow-hub/mindflow-lock.mjs'
import {createQuestionRelay,questionRef} from '../mindflow-hub/question-relay.mjs'
import {runDirect} from '../mindflow-hub/direct-worker.mjs'
import {workerPrompt} from '../mindflow-hub/context.mjs'

function fixture(t,extraEnv={}) {
  // Use the same physical root for HOME and PATH even when TMPDIR is a symlink.
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'direct recovery ')))
  const cwd=home
  const env={HOME:home,PATH:cwd,MINDFLOW_DIRECT_TIMEOUT_MS:'8000',...extraEnv}
  for (const [key,value] of Object.entries(env)) {
    const previous=process.env[key]
    process.env[key]=value
    t.after(()=>{if (previous===undefined) delete process.env[key];else process.env[key]=previous})
  }
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  assert.equal(os.homedir(),home)
  const store=path.join(home,'.mindflow-direct-v1')
  fs.mkdirSync(store,{mode:0o700})
  function seed(fields={}) {
    const sid=randomUUID().replace(/^(.{14})./,'$18')
    const file=path.join(store,sid+'.json')
    const record={version:1,sid,epoch:randomUUID(),state:'done',updatedAt:1,cwd,agent:'codex',
      providerId:'old-private',requests:{},entries:[{kind:'message',ordinal:1,role:'user',text:'old question'}],...fields}
    fs.writeFileSync(file,JSON.stringify(record),{mode:0o600})
    return {sid,record,read:()=>JSON.parse(fs.readFileSync(file))}
  }
  return {home,cwd,store,seed}
}

async function localAnswer(home) {
  // Load the local wrapper against current runtime source before the shared build.
  for (const [name,code] of [
    ['direct-runtime',"export * from '"+new URL('../mindflow-hub/direct-runtime.mjs',import.meta.url).href+"'"],
    ['vault-core','export const expandHome=s=>s'],['macos-bridge',"export const resolveOrcaBin=()=>''"]
  ]) fs.writeFileSync(path.join(home,name+'.mjs'),code)
  const file=path.join(home,'local-engines.mjs')
  fs.copyFileSync(new URL('../context-dock-plugin/src/standalone.mjs',import.meta.url),path.join(home,'standalone.mjs'))
  fs.copyFileSync(new URL('../context-dock-plugin/src/local-engines.mjs',import.meta.url),file)
  return (await import(pathToFileURL(file))).answerDirect
}

for (const worker of [false,true]) test('invalid direct approval releases only the unsent relay claim via '+(worker?'Worker':'local'),async t=>{
  const {home,store,seed}=fixture(t)
  const q={id:randomUUID(),ordinal:2,questions:[{title:'执行命令？',options:[{label:'拒绝'},{label:'允许一次'}]}]}
  const {sid,read}=seed({state:'waiting',active:{deadline:Date.now()+60000},pendingQuestion:q})
  const release=claimDispatch(store,'direct',sid)
  t.after(release)
  const answer=await localAnswer(home)
  const node={id:'child',parentId:'parent',runtime:'direct',agent:'codex',orcaSessionId:sid}
  const parentSessionId=worker?'orca-parent':randomUUID().replace(/^(.{14})./,'$18')
  const page={id:'page',nodes:[node,{id:'parent',orcaSessionId:parentSessionId}]}
  const dir=path.join(home,'claims')
  const relay=createQuestionRelay({dir,read:()=>({pages:[page]}),history:()=>directHistory(sid),
    send:(host,page,node,prompt,steer,questionId)=>worker
      ? runDirect({node:{...node,prompt},answerQuestion:true,expectedSessionId:sid,questionId},
        {signal:new AbortController().signal,workerId:host})
      : answer(sid,prompt,questionId)})
  const questionId=questionRef(sid,await directHistory(sid))
  const reply=prompt=>relay.reply({pageId:'page',nodeId:'child',parentSessionId,expectedSessionId:sid,questionId,prompt},
    new Map([[sid,{_workerId:'fixture'}]]))
  await assert.rejects(answer(sid,'  ',q.id),{notSent:true})
  await assert.rejects(answer(sid,'允许一次',''),{notSent:true})
  await assert.rejects(answer(sid,'允许一次','stale'),{notSent:true})
  await assert.rejects(reply('允许一次，继续执行'),{notSent:true})
  assert.deepEqual(fs.readdirSync(dir),[])
  assert.equal(read().active.answer,undefined)
  assert.equal(read().pendingQuestion.id,q.id)
  assert.equal((await reply('允许一次')).answerDelivery,'confirmed')
  assert.equal(fs.readdirSync(dir).length,1)
  assert.equal(read().active.answer,'允许一次')
  await assert.rejects(reply('允许一次'))
  await assert.rejects(directAnswer(sid,q.id,'拒绝'),{notSent:true})
  assert.equal(read().entries.filter(e=>e.answerQuestion).length,1)
})

test('expired approvals stay ungranted and a post-commit error never reopens the claim',async t=>{
  const {store,seed}=fixture(t)
  const q={id:'q',ordinal:2,questions:[{title:'允许？',options:[{label:'拒绝'},{label:'允许'}]}]}
  for (const expired of [true,false]) {
    const {sid,read}=seed({state:'waiting',active:{deadline:expired?1:Date.now()+60000},pendingQuestion:q})
    const release=claimDispatch(store,'direct',sid)
    t.after(release)
    if (expired) {
      await assert.rejects(directAnswer(sid,'q','允许'),{notSent:true})
      assert.equal(read().active.answer,undefined)
      continue
    }
    const rename=fs.renameSync
    t.mock.method(fs,'renameSync',(src,dest)=>{
      rename(src,dest)
      if (dest===path.join(store,sid+'.json')) throw Error('lost local acknowledgement')
    })
    await assert.rejects(directAnswer(sid,'q','允许'),e=>e.message.includes('lost local') && e.notSent!==true)
    assert.equal(read().active.answer,'允许')
  }
})

test('direct session discovery preserves the exact directory and uses only decoded first-turn text',async t=>{
  const {cwd,seed}=fixture(t)
  const raw=workerPrompt({title:'演示',prompt:'检查  目录\n下一行不展示',inputs:[]},true,'private background')
  const {sid}=seed({entries:[{kind:'message',role:'user',text:raw,ordinal:1},
    {kind:'message',role:'user',text:'later',ordinal:2}]})
  const info=directAgents().find(a=>a.orcaSessionId===sid)
  assert.equal(info.folderPath,cwd)
  assert.equal(info.cwd,cwd)
  assert.equal(info.title,'检查 目录')
  assert.doesNotMatch(JSON.stringify(info),/private background|old-private|下一行|later/)
  const chat=await directHistory(sid)
  assert.equal(chat.cwd,cwd)
  assert.ok(!('folderPath' in chat) && !('cwd' in JSON.parse(JSON.stringify(chat))))
  assert.equal(directAgents()[0].title,info.title)
})

test('real RPC adapters classify resume failures without replay, thread replacement or leaking provider details',async t=>{
  const {cwd,seed}=fixture(t,{MINDFLOW_TEST_CODEX:'1'})
  const log=path.join(cwd,'methods')
  const script=`#!${process.execPath}
    const fs=require('node:fs')
    const mode=fs.readFileSync('mode','utf8')
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method}=JSON.parse(line)
      fs.appendFileSync('methods',method+'\\n')
      if (id==null) return
      const caps=mode==='load'?{loadSession:true}:mode==='resume'?{sessionCapabilities:{resume:true}}:{}
      const body=method==='initialize'?{result:{agentCapabilities:caps}}:
        {error:{code:-32000,message:(mode==='login'?'Authentication required':'missing')+' private diagnostic'}}
      console.log(JSON.stringify({jsonrpc:'2.0',id,...body}))
    })`
  for (const name of ['codex','agy']) fs.writeFileSync(path.join(cwd,name),script,{mode:0o700})
  for (const mode of ['codex','load','resume','unsupported','login']) {
    fs.writeFileSync(path.join(cwd,'mode'),mode)
    fs.writeFileSync(log,'')
    const agent=['login','codex'].includes(mode)?'codex':'antigravity'
    const {sid,read}=seed({agent})
    const node={id:'task',agent,runtime:'direct',orcaSessionId:sid}
    const options={sid,node,cwd:directAgents().find(a=>a.orcaSessionId===sid).folderPath,prompt:'next',requestId:mode}
    await directSend(options)
    for (let i=0;i<300 && read().state==='working';i++) await delay(15)
    const chat=await directHistory(sid)
    assert.equal(chat.state,'failed')
    assert.equal(chat.lastErrorCode,mode==='login'?'DIRECT_LOGIN_REQUIRED':'DIRECT_RESUME_FAILED')
    assert.equal(chat.entries.at(-1).code,chat.lastErrorCode)
    assert.match(chat.lastError,mode==='login'?/登录/:/新建接力.*未自动重发/)
    assert.doesNotMatch(JSON.stringify(chat),/old-private|private diagnostic|32000/)
    assert.equal(read().providerId,'old-private')
    assert.equal((await directSend(options)).state,'failed')
    assert.equal(read().entries.filter(e=>e.text==='next').length,1)
    const methods=fs.readFileSync(log,'utf8').trim().split('\n')
    assert.deepEqual(methods,agent==='codex'?['initialize','initialized','thread/resume']:
      mode==='unsupported'?['initialize']:['initialize','session/'+mode])
  }
})
