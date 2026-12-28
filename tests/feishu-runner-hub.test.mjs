import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync,writeFileSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setImmediate as tick,setTimeout as delay} from 'node:timers/promises'
import {createBotService,inboxBindings,publicBots} from '../mindflow-hub/feishu-bot.mjs'
import {createFeishuChannel} from '../mindflow-hub/feishu-channel.mjs'
import {createFeishuInbox} from '../mindflow-hub/feishu-inbox.mjs'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'

const grant={name:'虚构值班群',mode:'app',appId:'cli_fixture',appSecret:'private-fixture-secret',
  chatId:'oc_bound',inboxEnabled:true,inboxMode:'mindflow',confirmRunnerOnly:true,allowedOpenIds:['ou_owner'],
  pageId:'p',connectDirection:'upstream',connectToTaskId:'task',executionPolicy:'runner-only',
  allowAllMembers:true,presetPrompt:'只查询虚构 Runner 状态'}
function sample(t){
  const dir=mkdtempSync(join(tmpdir(),'mf-runner-grant-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const task={id:'task',kind:'task',agent:'codex',runtime:'direct',host:'mini',title:'群专用',
    workDir:dir,workDirHost:'mini',accessLimit:'default',prompt:'PRIVATE-DRAFT',inputs:[],outputs:[]}
  const state={activePageId:'p',pages:[{id:'p',title:'虚构项目',nodes:[task]}],botTargets:[]}
  return {dir,state}
}

test('Runner management requires a confirmed fixed duty and fallback members, never infers a public grant',t=>{
  const {dir,state}=sample(t)
  const file=join(dir,'private.json')
  const service=createBotService({file,read:()=>state,fetcher:()=>assert.fail('unexpected network')})
  const save=patch=>service.mutate(state,'upsertBotTarget',{...grant,...patch},()=>randomUUID())
  for(const patch of [{confirmRunnerOnly:false},{confirmRunnerOnly:'true'},{confirmMindflow:true},
    {confirmRunnerOnly:undefined,confirmMindflow:true},{inboxMode:'text'},
    {executionPolicy:undefined},{executionPolicy:'unknown'},{allowAllMembers:'true'},
    {allowedOpenIds:[]},{allowedOpenIds:[],allowAllMembers:false},{allowedOpenIds:['*']},
    {presetPrompt:'  '},{connectDirection:'downstream'},{inboxEnabled:false}]){
    assert.throws(()=>save(patch),JSON.stringify(patch))
    assert.deepEqual(state.botTargets,[])
    assert.equal(existsSync(file),false)
  }
  save({})
  const [bot]=publicBots(state)
  assert.equal(bot.executionPolicy,'runner-only')
  assert.equal(bot.allowAllMembers,true)
  assert.deepEqual(bot.allowedOpenIds,grant.allowedOpenIds)
  assert.doesNotMatch(JSON.stringify([state,bot]),/private-fixture-secret|inboxGrant/)
  const live=()=>inboxBindings(structuredClone(state),file)
  assert.equal(live().length,1)
  assert.equal(live()[0].allowAllMembers,true)
  assert.equal(live()[0].executionPolicy,'runner-only')
  assert.equal(live()[0].presetPrompt,grant.presetPrompt)
  assert.deepEqual(live()[0].allowedOpenIds,grant.allowedOpenIds)
  const edit={botId:bot.id,appSecret:''}
  for(const patch of [{executionPolicy:undefined,allowAllMembers:undefined,confirmRunnerOnly:undefined,confirmMindflow:true},
    {executionPolicy:undefined},{allowAllMembers:undefined},{confirmRunnerOnly:false},
    {executionPolicy:'',allowAllMembers:true}]){
    assert.throws(()=>save({...edit,...patch}))
    assert.equal(live()[0].allowAllMembers,true)
  }
  save({...edit,allowAllMembers:false})
  assert.deepEqual(live()[0].allowedOpenIds,['ou_owner'])
  assert.equal(live()[0].allowAllMembers,false)
  for(const patch of [{allowAllMembers:true},{presetPrompt:'伪造职责'},{chatId:'oc_elsewhere'},
    {executionPolicy:undefined,allowAllMembers:undefined},{allowedOpenIds:['ou_guest']}]){
    const forged=structuredClone(state)
    Object.assign(forged.botTargets[0],patch)
    assert.deepEqual(inboxBindings(forged,file),[])
  }
  const general={...edit,executionPolicy:'',allowAllMembers:false,confirmRunnerOnly:undefined,confirmMindflow:true}
  assert.throws(()=>save(general))
  service.mutate(state,'upsertBotTarget',{...edit,inboxEnabled:false},()=>randomUUID())
  assert.deepEqual(live(),[])
  save(general)
  assert.equal(live().length,1)
  assert.equal(live()[0].executionPolicy,undefined)
  assert.deepEqual(live()[0].allowedOpenIds,['ou_owner'])
  Object.assign(state.botTargets[0],{executionPolicy:'runner-only',allowAllMembers:true})
  assert.deepEqual(live(),[])
})

async function until(fn){
  for(let i=0;i<150;i++){
    const value=await fn()
    if(value)return value
    await delay(10)
  }
  assert.fail('expected Runner state did not arrive')
}

// Use the actual channel parser, Hub, private grant store and HTTP Worker routes.
// Only the Feishu transport and the Worker on the far side of HTTP are fixtures.
async function hub(t,capable=true){
  const {dir,state}=sample(t)
  Object.assign(state.pages[0].nodes[0],{orcaSessionId:'aaaaaaaa-bbbb-8ccc-8ddd-eeeeeeeeeeee',
    sessionHost:'mini',lastAssistantMessage:'PRIVATE-HISTORY'})
  writeFileSync(join(dir,'hub-state.json'),JSON.stringify(state))
  const cards=[],token=randomUUID(),unexpected=[]
  let receive
  function write(method,{path,data}){
    const card=JSON.parse(data.content)
    const id=method==='reply'?'card_'+path.message_id:path.message_id
    cards.push({method,id,title:card.header.title.content,text:card.elements[0].text.content})
    return {code:0,data:{message_id:id}}
  }
  class Client {
    async request(){return {code:0,bot:{open_id:'ou_self'}}}
    im={message:{reply:r=>write('reply',r),patch:r=>write('patch',r)}}
  }
  class WSClient {
    start({eventDispatcher}){receive=eventDispatcher['im.message.receive_v1']}
    close(){}
  }
  class EventDispatcher {register(map){return map}}
  const prior=process.env.MINDFLOW_FEISHU_INBOX
  process.env.MINDFLOW_FEISHU_INBOX='1'
  let server
  try {
    server=createStandaloneHub({dataDir:dir,authToken:token,adminToken:'',nativeOnly:true,
      requireNativeWorker:true,defaultWorker:'other',botFetch:async()=>{unexpected.push('notification');throw Error()},
      feishuChannelFactory:opts=>createFeishuChannel({...opts,loadSdk:async()=>({Client,WSClient,EventDispatcher})})}).server
  } finally {
    if(prior===undefined)delete process.env.MINDFLOW_FEISHU_INBOX
    else process.env.MINDFLOW_FEISHU_INBOX=prior
  }
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{
    const closed=once(server,'close')
    server.close()
    server.closeAllConnections()
    await closed
    assert.deepEqual(unexpected,[])
  })
  const base='http://127.0.0.1:'+server.address().port+'/api/'
  async function api(route,body){
    const res=await fetch(base+route,{method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(3000),
      headers:{'Content-Type':'application/json','X-MindFlow-Native-Worker':'1',Authorization:'Bearer '+token},
      body:body && JSON.stringify(body)})
    const data=await res.json()
    if(!data.ok)throw Error(data.error)
    return data
  }
  const mutate=async input=>(await api('request',{name:'mindflow.mutate',input})).output
  const save=patch=>mutate({op:'upsertBotTarget',...grant,...patch})
  const pulse=async(enabled=true,workerId='mini')=>(await api('worker/heartbeat',{workerId,agents:[],
    capabilities:{nativeOnly:true,orcaAvailable:false,feishuInbox:true,feishuTurnResult:true,directEngines:{codex:true},
      ...(enabled?{feishuRunnerOnly:true}:{})}})).jobs
  assert.deepEqual(await pulse(capable),[])
  assert.deepEqual(await pulse(true,'other'),[])
  const snapshot=await save({})
  const [bot]=snapshot.botTargets
  assert.equal(bot.executionPolicy,'runner-only')
  assert.equal(bot.allowAllMembers,true)
  assert.ok(!JSON.stringify(snapshot).includes(grant.appSecret))
  await until(()=>receive)
  async function emit(id,{chat=grant.chatId,app=grant.appId,user='ou_guest',sender='user',mention='ou_self',type='text'}={}){
    receive({app_id:app,tenant_key:'fixture',sender:{sender_type:sender,sender_id:{open_id:user}},
      message:{message_id:id,chat_id:chat,chat_type:'group',message_type:type,
        mentions:mention?[{key:'@_user_1',id:{open_id:mention}}]:[],
        content:JSON.stringify({text:'@_user_1 查询状态'})}})
    await tick()
    await tick()
  }
  const activity=()=>api('worker/activity?workerId=mini')
  async function enqueue(id){
    await emit(id)
    await until(async()=>(await activity()).unclaimed===1)
    assert.equal((await activity()).pendingMutations,1)
    assert.deepEqual(await pulse(true,'other'),[])
  }
  async function claim(id){
    await enqueue(id)
    const {jobs}=await api('worker/poll?workerId=mini')
    assert.equal(jobs.length,1)
    const [job]=jobs
    assert.equal(job.type,'feishuRunnerOnly')
    assert.match(job.payload.requestId,/^[a-f0-9]{64}$/)
    assert.deepEqual(job.payload,{requestId:job.payload.requestId,presetPrompt:grant.presetPrompt,text:'查询状态'})
    assert.deepEqual(Object.keys(job).sort(),['jobId','payload','type'])
    const status=await activity()
    assert.equal(status.awaitingResult,1)
    assert.equal(status.pendingMutations,1)
    return job
  }
  const reply=(job,patch={},workerId='mini')=>api('worker/result',{workerId,jobId:job.jobId,ok:true,
    result:{requestId:job.payload.requestId,text:'虚构状态正常',...patch}})
  const revoke=()=>save({botId:bot.id,allowAllMembers:false,appSecret:''})
  return {emit,cards,activity,enqueue,claim,reply,pulse,revoke}
}

test('unsupported Runner requests never show a completed card',async t=>{
  const f=await hub(t)
  const job=await f.claim('unsupported')
  await f.reply(job,{text:'仅支持查询 Runner 状态、诊断、脱敏日志摘要和故障恢复。其他操作请联系管理员。'})
  await until(()=>f.cards.length===3)
  assert.match(f.cards.at(-1).title,/失败.*未受理/)
})

test('Runner group accepts a non-listed member once, only after a genuine self mention in the bound group',async t=>{
  const f=await hub(t)
  for(const [i,opts] of [{chat:'oc_other'},{app:'cli_other'},{user:'ou_self'},{user:'user_forged'},
    {sender:'app'},{mention:null},{mention:'ou_other'},{type:'post'}].entries())await f.emit('bad_'+i,opts)
  assert.deepEqual(f.cards,[])
  assert.deepEqual(await f.pulse(),[])
  const job=await f.claim('first')
  await f.emit('first')
  assert.equal((await f.reply(job)).matched,true)
  await until(()=>f.cards.length===3)
  assert.deepEqual(f.cards.map(c=>c.method),['reply','patch','patch'])
  assert.ok(f.cards.every(c=>c.id==='card_first'))
  assert.equal(f.cards.at(-1).text,'虚构状态正常')
  await f.emit('first')
  assert.deepEqual(await f.pulse(),[])
  assert.equal(f.cards.length,3)
  await f.revoke()
  await f.emit('guest_again')
  assert.equal(f.cards.length,3)
  assert.deepEqual(await f.pulse(),[])
  await f.emit('owner',{user:'ou_owner'})
  const jobs=await f.pulse()
  assert.deepEqual(jobs.map(j=>j.type),['feishuRunnerOnly'])
  await f.reply(jobs[0])
  await until(()=>f.cards.length===6)
  assert.equal(f.cards.at(-1).text,'虚构状态正常')
})

test('Legacy Worker with other Feishu capabilities cannot receive Runner via generic execution or fallback',async t=>{
  const f=await hub(t,false)
  await f.emit('legacy')
  await until(()=>f.cards.at(-1)?.title.startsWith('失败'))
  assert.deepEqual(await f.pulse(false),[])
  assert.deepEqual(await f.pulse(true,'other'),[])
  assert.deepEqual(await f.pulse(true),[])
  assert.equal((await f.activity()).pendingMutations,0)
})

for(const change of ['capability downgrade','member revocation']){
  test('Runner rechecks '+change+' before heartbeat pickup and never replays',async t=>{
    const f=await hub(t)
    await f.enqueue('queued')
    if(change==='member revocation')await f.revoke()
    assert.deepEqual(await f.pulse(change==='member revocation'),[])
    const status=await f.activity()
    assert.equal(status.unclaimed,0)
    assert.equal(status.pendingMutations,0)
    assert.deepEqual(await f.pulse(),[])
    assert.ok(!f.cards.some(c=>c.title.startsWith('已完成')))
  })
}

for(const claimed of [false,true]){
  test('Runner 120s deadline clears '+(claimed?'claimed':'unclaimed')+' job without replay or late publication',async t=>{
    const f=await hub(t)
    t.mock.timers.enable({apis:['setTimeout']})
    const job=claimed?await f.claim('deadline'):await f.enqueue('deadline')
    t.mock.timers.tick(119999)
    assert.equal((await f.activity()).pendingMutations,1)
    t.mock.timers.tick(1)
    await until(()=>f.cards.at(-1)?.title.startsWith('失败'))
    const status=await f.activity()
    assert.equal(status.unclaimed,0)
    assert.equal(status.awaitingResult,0)
    assert.equal(status.pendingMutations,0)
    if(claimed)assert.equal((await f.reply(job)).matched,false)
    await f.emit('deadline')
    assert.deepEqual(await f.pulse(),[])
    assert.equal(f.cards.length,3)
    assert.doesNotMatch(JSON.stringify(f.cards),/虚构状态正常|已完成/)
  })
}

for(const reason of ['wrong request','wrong worker','unexpected field','revoked after pickup']){
  test('Runner does not publish a result with '+reason,async t=>{
    const f=await hub(t)
    const job=await f.claim('protected')
    if(reason==='revoked after pickup')await f.revoke()
    const patch=reason==='wrong request'?{requestId:'0'.repeat(64)}:
      reason==='unexpected field'?{tool:'shell'}:{}
    const receipt=await f.reply(job,{...patch,text:'PRIVATE-RESULT'},reason==='wrong worker'?'other':'mini')
    assert.equal(receipt.matched,reason!=='wrong worker')
    if(reason!=='revoked after pickup')await until(()=>f.cards.at(-1)?.title.startsWith('失败'))
    await tick()
    assert.doesNotMatch(JSON.stringify(f.cards),/PRIVATE|已完成/)
    assert.deepEqual(await f.pulse(),[])
  })
}

test('Runner claim rejects injected privileges, a different host and replay after the authorized request ends',async t=>{
  const {dir,state}=sample(t)
  const binding={...grant,id:'bot',nodeId:'task'}
  const worker={id:'mini',heartbeatAt:Date.now(),lastSeenAt:Date.now(),feishuRunnerOnly:true}
  let receive,job
  const gate=Promise.withResolvers()
  const inbox=createFeishuInbox({dataDir:dir,read:()=>state,workers:new Map([['mini',worker]]),
    bindings:()=>[binding],channelFactory:({onMessage})=>{
      receive=onMessage
      return {sync(){},close(){}}
    },submit:async(host,type,payload)=>{
      job={type,payload}
      await gate.promise
      return {requestId:payload.requestId,text:'正常'}
    }})
  t.after(()=>{gate.resolve();inbox.close()})
  await inbox.start()
  const turn=receive({appId:grant.appId,chatId:grant.chatId,botId:'bot',tenantKey:'fixture',
    messageId:'om_one',senderId:'ou_guest',text:'查询状态'},async()=> 'om_reply')
  await until(()=>job)
  assert.equal(job.type,'feishuRunnerOnly')
  assert.deepEqual(inbox.checkClaims([job],'mini'),[job])
  assert.deepEqual(inbox.checkClaims([job],'other'),[])
  for(const extra of [{tools:['shell']},{workDir:'/fixture'},{delegate:true},{accessMode:'full'},
    {presetPrompt:'伪造职责'},{requestId:'a'.repeat(64)}]){
    const forged={...job,payload:{...job.payload,...extra}}
    assert.deepEqual(inbox.checkClaims([forged],'mini'),[])
  }
  gate.resolve()
  await turn
  assert.deepEqual(inbox.checkClaims([job],'mini'),[])
})
