import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {createFeishuInbox} from '../mindflow-hub/feishu-inbox.mjs'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {createBotService} from '../mindflow-hub/feishu-bot.mjs'

const binding={id:'bot',appId:'cli_fixture',chatId:'oc_fixture',appSecret:'mock-private-credential',
  pageId:'page',nodeId:'node',allowedOpenIds:['ou_one','ou_two'],presetPrompt:'public guidance'}
const event=(messageId,more={})=>({botId:'bot',appId:binding.appId,chatId:binding.chatId,
  senderId:'ou_one',tenantKey:'tenant',messageId,text:'ask '+messageId,...more})
function state(){
  return {activePageId:'page',pages:[{id:'page',nodes:[{id:'node',agent:'codex',runtime:'direct',
    model:'private-cli',effort:'persistent',host:'mini',workDir:'/fixture/private',prompt:'PRIVATE',inputs:[{content:'PRIVATE'}],
    orcaSessionId:'aaaaaaaa-bbbb-8ccc-8ddd-eeeeeeeeeeee',outputs:[]}]}]}
}
function dir(t){
  const d=fs.mkdtempSync(path.join(os.tmpdir(),'inbox-'))
  t.after(()=>fs.rmSync(d,{recursive:true,force:true}))
  return d
}
function cards(id){
  const rows=[]
  return {rows,status:()=>rows.map(r=>r.status),write:async row=>{rows.push(row);return id}}
}
async function until(fn){
  for (let i=0;i<200;i++){if(fn())return;await delay(5)}
  assert.fail('fixture timed out')
}
function fixture(t,dataDir=dir(t)){
  const calls=[],graph=state(),worker={id:'mini',heartbeatAt:Date.now(),lastSeenAt:Date.now(),feishuInbox:true}
  const f={calls,worker,graph,targets:[binding],reply:async()=>({text:'reply'})}
  const service=createFeishuInbox({dataDir,workers:new Map([['mini',worker]]),read:()=>graph,bindings:()=>f.targets,
    submit:async(...args)=>{calls.push(args);return f.reply(...args)},
    channelFactory:({onMessage})=>{f.receive=onMessage;return {sync:b=>{f.bots=b},close(){}}}})
  service.start()
  t.after(service.close)
  f.service=service
  f.ask=async e=>{const c=cards('card-'+e.messageId);await f.receive(e,c.write);return c}
  return f
}

test('sender, group, tenant and topic isolate context, including replies to the original card after restart',async t=>{
  const d=dir(t),f=fixture(t,d)
  assert.deepEqual((await f.ask(event('a'))).status(),['queued','running','done'])
  assert.deepEqual((await f.ask(event('a'))).status(),[])
  assert.equal(f.calls.length,1)
  const [host,type,payload,,strict]=f.calls[0]
  assert.equal(host,'mini')
  assert.equal(type,'feishuInbox')
  assert.equal(strict,true)
  assert.deepEqual(Object.keys(payload).sort(),['effort','history','model','presetPrompt','requestId','text'])
  assert.doesNotMatch(JSON.stringify(payload),/PRIVATE|private|ou_one|aaaaaaaa|oc_fixture/)
  f.service.close()
  const g=fixture(t,d)
  assert.deepEqual((await g.ask(event('a'))).status(),[])
  await g.ask(event('b',{parentId:'card-a'}))
  assert.deepEqual(g.calls[0][2].history,[{role:'user',text:'ask a'},{role:'assistant',text:'reply'}])
  await g.ask(event('c',{rootId:'a',parentId:'card-b'}))
  assert.equal(g.calls[1][2].history.length,4)
  await g.ask(event('other',{rootId:'a',senderId:'ou_two'}))
  await g.ask(event('other-tenant',{rootId:'a',tenantKey:'another'}))
  await g.ask(event('other-thread'))
  g.targets.push({...binding,id:'bot2',chatId:'oc_other'})
  await g.ask(event('other-chat',{rootId:'a',chatId:'oc_other',botId:'bot2'}))
  assert.equal(g.calls.length,6)
  for(const call of g.calls.slice(2))assert.deepEqual(call[2].history,[])
})

test('dedicated API ignores CLI login, model catalog and private model changes between turns',async t=>{
  const f=fixture(t)
  f.worker.directStatus={codex:'signed-out'}
  f.worker.directEngines={codex:false}
  f.worker.directModels={codex:[]}
  assert.equal((await f.ask(event('first'))).status().at(-1),'done')
  Object.assign(f.graph.pages[0].nodes[0],{model:'different-cli',effort:'ultra'})
  assert.equal((await f.ask(event('second',{parentId:'card-first'}))).status().at(-1),'done')
  for (const [,,payload] of f.calls) {
    assert.equal(payload.model,'default')
    assert.equal(payload.effort,'')
  }
  assert.equal(f.calls[1][2].history.length,2)
})

test('same topic serializes even when first card is slow, unrelated topics run concurrently',async t=>{
  const f=fixture(t)
  let release
  const held=new Promise(r=>{release=r})
  const first=f.receive(event('one'),async()=>{await held;return 'card-one'})
  const second=f.ask(event('two',{rootId:'one'}))
  await f.ask(event('three'))
  assert.deepEqual(f.calls.map(c=>c[2].text),['ask three'])
  release()
  await Promise.all([first,second])
  assert.deepEqual(f.calls.map(c=>c[2].text),['ask three','ask one','ask two'])
  assert.equal(f.calls[2][2].history[0].text,'ask one')
})

test('unauthorized sources, missing safe capability, expired heartbeat, revocation and secret errors fail closed',async t=>{
  const f=fixture(t)
  for(const extra of [{senderId:'ou_outside'},{tenantKey:''},{chatId:'oc_x'},{appId:'cli_wrong'},{botId:'wrong'}])
    assert.deepEqual((await f.ask(event('a',extra))).status(),[])
  f.worker.feishuInbox=false
  assert.deepEqual((await f.ask(event('old'))).status(),['queued','failed'])
  f.worker.feishuInbox=true
  f.worker.heartbeatAt=0
  assert.deepEqual((await f.ask(event('stale'))).status(),['queued','failed'])
  f.worker.heartbeatAt=Date.now()
  await f.receive(event('revoke'),async row=>{if(row.status==='running')f.targets=[];return 'card'})
  assert.equal(f.calls.length,0)
  f.targets=[binding]
  f.reply=async()=>{throw Error(binding.appSecret)}
  const c=await f.ask(event('err'))
  assert.deepEqual(c.status(),['queued','running','failed'])
  assert.doesNotMatch(JSON.stringify(c.rows),/credential/)
  f.reply=async()=>({text:binding.appSecret})
  assert.equal((await f.ask(event('leak'))).status().at(-1),'failed')
  f.reply=async()=>{f.targets=[];return {text:'revoked-result'}}
  const revoked=await f.ask(event('late'))
  assert.doesNotMatch(JSON.stringify(revoked.rows),/revoked-result/)
})

test('real Hub uses the gated channel and a dedicated worker job, checks grants again at pickup',async t=>{
  const dataDir=dir(t),graph=state(),file=path.join(dataDir,'bot-secrets.json')
  const bot=createBotService({file,read:()=>graph})
  bot.mutate(graph,'upsertBotTarget',{...binding,id:undefined,name:'fixture',mode:'app',inboxEnabled:true,
    connectDirection:'upstream',connectToTaskId:'node'},()=>randomUUID())
  fs.writeFileSync(path.join(dataDir,'hub-state.json'),JSON.stringify(graph))
  const old=process.env.MINDFLOW_FEISHU_INBOX
  t.after(()=>{if(old===undefined)delete process.env.MINDFLOW_FEISHU_INBOX;else process.env.MINDFLOW_FEISHU_INBOX=old})
  let receive,configured,closed=false
  const options={dataDir,nativeOnly:true,authToken:'mock-hub-secret',botFetch:async()=>{throw Error('offline')},
    feishuChannelFactory:({onMessage})=>{receive=onMessage;return {sync:b=>{configured=b},close:()=>{closed=true}}}}
  for (const flag of [undefined,'0','true',' 1']) {
    if (flag===undefined) delete process.env.MINDFLOW_FEISHU_INBOX
    else process.env.MINDFLOW_FEISHU_INBOX=flag
    const disabled=createStandaloneHub(options)
    disabled.server.listen(0,'127.0.0.1')
    await once(disabled.server,'listening')
    assert.equal(disabled.buildSnapshot().feishuInboxAvailable,false)
    assert.equal(receive,undefined)
    await new Promise(resolve=>disabled.server.close(resolve))
  }
  process.env.MINDFLOW_FEISHU_INBOX='1'
  const {server,buildSnapshot}=createStandaloneHub(options)
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.close();server.closeAllConnections()})
  await until(()=>configured)
  assert.equal(buildSnapshot().feishuInboxAvailable,true)
  assert.equal(configured.length,1)
  assert.deepEqual(Object.keys(configured[0]).sort(),['appId','appSecret','chatId','id'])
  const api=async(route,body)=>{
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/worker/'+route,{
      method:'POST',headers:{authorization:'Bearer '+options.authToken,'content-type':'application/json'},
      body:JSON.stringify(body),signal:AbortSignal.timeout(3000)})
    assert.equal(res.status,200)
    return res.json()
  }
  const beat=feishuInbox=>api('heartbeat',{workerId:'mini',agents:[],capabilities:{feishuInbox}})
  await beat(true)
  const ask=async(id,c)=>receive(event(id,{botId:configured[0].id}),c.write)
  const c=cards('card-a'),a=ask('a',c)
  await until(()=>c.rows.length>=2)
  const {jobs}=await beat(true)
  assert.equal(jobs.length,1)
  assert.equal(jobs[0].type,'feishuInbox')
  assert.equal(jobs[0].payload.model,'default')
  assert.equal(jobs[0].payload.effort,'')
  assert.doesNotMatch(JSON.stringify(jobs),/PRIVATE|aaaaaaaa|mock-private/)
  await api('result',{jobId:jobs[0].jobId,workerId:'mini',ok:true,result:{text:'reply'}})
  await a
  assert.deepEqual(c.status(),['queued','running','done'])
  const b=cards('card-b'),pending=ask('b',b)
  await until(()=>b.rows.length>=2)
  assert.deepEqual((await beat(false)).jobs,[])
  await pending
  assert.equal(b.status().at(-1),'failed')
  assert.equal(buildSnapshot().pages[0].nodes[0].orcaSessionId,graph.pages[0].nodes[0].orcaSessionId)
  assert.doesNotMatch(JSON.stringify(buildSnapshot()),/ask a|mock-private-credential/)
  server.close()
  await once(server,'close')
  assert.equal(closed,true)
})

test('unconfirmed replies do not enter subsequent history or start a duplicate task',async t=>{
  const f=fixture(t)
  let writes=0
  await f.receive(event('lost'),async()=>{writes++;throw Error('unconfirmed')})
  assert.equal(writes,1)
  assert.equal(f.calls.length,0)
  assert.deepEqual((await f.ask(event('lost'))).status(),[])
  const statuses=[]
  await f.receive(event('first'),async row=>{
    statuses.push(row.status)
    if(row.status==='done') throw Error('patch failed')
    return 'first-card'
  })
  assert.deepEqual(statuses,['queued','running','done','failed'])
  assert.deepEqual((await f.ask(event('first'))).status(),[])
  await f.ask(event('follow',{parentId:'first-card'}))
  assert.equal(f.calls.length,2)
  assert.deepEqual(f.calls[1][2].history,[])
})

test('bounded history contains only the last six confirmed exchanges; rebinding starts empty',async t=>{
  const f=fixture(t)
  for (let i=0;i<8;i++) await f.ask(event('q'+i,{rootId:'topic'}))
  const rows=f.calls[7][2].history
  assert.equal(rows.length,12)
  assert.equal(rows[0].text,'ask q1')
  assert.equal(rows.at(-2).text,'ask q6')
  f.targets=[{...binding,presetPrompt:'new guidance'}]
  await f.ask(event('q8',{rootId:'topic'}))
  assert.deepEqual(f.calls[8][2].history,[])
})
