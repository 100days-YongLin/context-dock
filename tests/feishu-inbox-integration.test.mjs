import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {createFeishuChannel} from '../mindflow-hub/feishu-channel.mjs'
import {createFeishuInboxWorker} from '../mindflow-hub/feishu-inbox-worker.mjs'
import {workerTransport} from '../mindflow-hub/direct-worker-transport.mjs'

const appId='cli_fixture',chatId='oc_room',self='ou_bot',member='ou_first'
const binding={mode:'app',name:'群问答',appId,chatId,appSecret:'fixture-private-secret',
  inboxEnabled:true,allowedOpenIds:[member,'ou_second'],presetPrompt:'只答测试问题',
  connectDirection:'upstream',connectToTaskId:'task'}
const apiModel='fixture-api-model'
const headers=()=>({'Content-Type':'application/json','X-MindFlow-Native-Worker':'1',Authorization:'Bearer fixture-token'})
async function until(check,label) {
  for (let i=0;i<200;i++) {
    const value=check()
    if (value) return value
    await delay(10)
  }
  assert.fail('等待超时：'+label)
}

// Only the SDK boundary is fake. Feed the same flattened event as EventDispatcher.
function fakeSdk() {
  const cards=[],connections=[]
  function write(method,{path,data}) {
    const card=JSON.parse(data.content)
    const id=method==='reply'?'om_card_'+cards.length:path.message_id
    cards.push({method,id,source:path.message_id,thread:data.reply_in_thread,
      title:card.header.title.content,text:card.elements[0].text.content,shared:card.config.update_multi})
    return {code:0,data:{message_id:id}}
  }
  class Client {
    async request({url}) {
      assert.equal(url,'/open-apis/bot/v3/info')
      return {code:0,bot:{open_id:self}}
    }
    im={message:{reply:req=>write('reply',req),patch:req=>write('patch',req)}}
  }
  class EventDispatcher { register(map) {return map} }
  class WSClient {
    start({eventDispatcher}) {
      this.emit=eventDispatcher['im.message.receive_v1']
      connections.push(this)
    }
    close() {this.closed=true}
  }
  const factory=options=>createFeishuChannel({...options,loadSdk:async()=>({Client,EventDispatcher,WSClient})})
  return {cards,connections,factory}
}
function event(id,text,{user=member,chat=chatId,mention=self,root='',parent='',type='text'}={}) {
  return {app_id:appId,tenant_key:'fixture',sender:{sender_type:'user',sender_id:{open_id:user}},
    message:{message_id:id,chat_id:chat,chat_type:'group',message_type:type,root_id:root,parent_id:parent,
      mentions:mention?[{key:'@_user_1',id:{open_id:mention}}]:[],
      content:JSON.stringify({text:(mention?'@_user_1 ':'')+text})}}
}

function fixture(t) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'mf-inbox-'))
  const state=path.join(dataDir,'hub-state.json')
  fs.writeFileSync(state,JSON.stringify({activePageId:'p',pages:[{id:'p',title:'群测试',nodes:[
    {id:'task',title:'问答',kind:'task',host:'mini',runtime:'direct',agent:'codex',model:'private-cli',effort:'persistent',
      prompt:'PRIVATE-TASK',workDir:'/fixture/PRIVATE-DIR',inputs:[]}
  ]}]}))
  const prior=process.env.MINDFLOW_FEISHU_INBOX
  const sdk=fakeSdk(),notifications=[],jobs=[],requests=[]
  let server,hubUrl
  async function close() {
    if (!server?.listening) return
    const closed=once(server,'close')
    server.close()
    server.closeAllConnections()
    await closed
  }
  t.after(async()=>{
    await close()
    if (prior===undefined) delete process.env.MINDFLOW_FEISHU_INBOX
    else process.env.MINDFLOW_FEISHU_INBOX=prior
    fs.rmSync(dataDir,{recursive:true,force:true})
  })
  async function start(enabled=true) {
    await close()
    process.env.MINDFLOW_FEISHU_INBOX=enabled?'1':'0'
    const hub=createStandaloneHub({dataDir,nativeOnly:true,requireNativeWorker:true,defaultWorker:'other',
      authToken:'fixture-token',adminToken:'',feishuChannelFactory:sdk.factory,
      botFetch:async(url,init)=>{
        notifications.push(new URL(url).pathname)
        return Response.json({code:0})
      }})
    server=hub.server
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    hubUrl='http://127.0.0.1:'+server.address().port
  }
  async function api(route,body) {
    const res=await fetch(hubUrl+'/api/'+route,{method:body?'POST':'GET',headers:headers(),
      body:body && JSON.stringify(body),signal:AbortSignal.timeout(4000),redirect:'error'})
    const data=await res.json()
    if (!data.ok) throw Error(data.error)
    return data
  }
  const request=async(name,input={})=>(await api('request',{name:'mindflow.'+name,input})).output
  const save=input=>request('mutate',{op:'upsertBotTarget',pageId:'p',...input})
  const pulse=async(workerId='mini',enabled=true)=>{
    const res=await api('worker/heartbeat',{workerId,agents:[],capabilities:{nativeOnly:true,
      orcaAvailable:false,feishuInbox:enabled,directEngines:{codex:false},directStatus:{codex:'signed-out'},
      directModels:{codex:[]}}})
    assert.deepEqual(res.jobs || [],[])
  }
  async function answer(id,text) {
    const first=await until(()=>sdk.cards.find(c=>c.source===id),'首卡')
    await until(()=>sdk.cards.some(c=>c.id===first.id && c.title.startsWith('执行中')),'进度')
    const poll=await api('worker/poll?workerId=mini')
    assert.equal(poll.jobs.length,1)
    const [job]=poll.jobs
    assert.equal(job.type,'feishuInbox')
    const infer=createFeishuInboxWorker({MINDFLOW_FEISHU_OPENAI_API_KEY:'fixture-api-key',
      MINDFLOW_FEISHU_OPENAI_MODEL:apiModel},async(url,init)=>{
      requests.push({url,...JSON.parse(init.body)})
      return Response.json({status:'completed',output:[{type:'message',role:'assistant',
        content:[{type:'output_text',text}]}]})
    })
    const worker=workerTransport({hubUrl,workerId:'mini',headers,stopped:()=>false,execute:async j=>{
      jobs.push(j.payload)
      await worker.reply(j,{ok:true,result:await infer(j.payload)})
    }})
    await worker.accept(job)
    await until(()=>sdk.cards.some(c=>c.id===first.id && c.title.startsWith('已完成')),'最终回复')
    const writes=sdk.cards.filter(c=>c.id===first.id)
    assert.deepEqual(writes.map(c=>c.method),['reply','patch','patch'])
    assert.ok(first.thread && first.title.startsWith('排队中') && writes.every(c=>c.shared))
    assert.equal(writes.at(-1).text,text)
    return first.id
  }
  return {...sdk,start,pulse,answer,request,save,jobs,requests,notifications,state}
}

test('飞书上游：真实通道、Hub、Mini 传输和受限问答，重启去重、话题隔离和解绑',async t=>{
  const f=fixture(t)
  await f.start()
  await f.pulse('other')
  await f.pulse()
  await assert.rejects(f.save({...binding,allowedOpenIds:[]}),/白名单/)
  const snapshot=await f.save(binding)
  const botId=snapshot.botTargets[0].id
  assert.equal(snapshot.botTargets[0].inboxEnabled,true)
  assert.ok(!JSON.stringify(snapshot).includes(binding.appSecret))
  const socket=await until(()=>f.connections[0],'长连接')
  for (const [i,options] of [{mention:null},{mention:'ou_other'},{user:'ou_denied'},{chat:'oc_other'},
    {user:self},{type:'image'}].entries()) socket.emit(event('om_deny_'+i,'禁止',options))
  const first=event('om_first','第一问')
  socket.emit(first)
  socket.emit(first)
  const card=await f.answer('om_first','第一答')
  assert.equal(f.cards.length,3)
  await f.pulse('other')
  await f.pulse()
  assert.match(f.jobs[0].requestId,/^[0-9a-f]{64}$/)
  assert.deepEqual(f.jobs[0],{requestId:f.jobs[0].requestId,model:'default',effort:'',presetPrompt:binding.presetPrompt,
    history:[],text:'第一问'})
  assert.equal(f.requests[0].url,'https://api.openai.com/v1/responses')
  assert.equal(f.requests[0].model,apiModel)
  assert.deepEqual(f.requests[0].tools,[])
  assert.equal(f.requests[0].store,false)
  assert.equal(f.requests[0].tool_choice,'none')
  assert.equal(f.requests[0].reasoning,undefined)
  assert.doesNotMatch(JSON.stringify(f.requests),/PRIVATE-|private-cli|persistent|fixture-private-secret|fixture-token/)
  await f.start()
  assert.equal(socket.closed,true)
  await f.pulse()
  const next=await until(()=>f.connections[1],'重连')
  next.emit(first)
  next.emit(event('om_next','第二问',{parent:card}))
  await f.answer('om_next','第二答')
  assert.deepEqual(f.requests[1].input,[{role:'user',content:'第一问'},
    {role:'assistant',content:'第一答'},{role:'user',content:'第二问'}])
  assert.notEqual(f.jobs[0].requestId,f.jobs[1].requestId)
  next.emit(event('om_other','另一人',{user:'ou_second',root:'om_first'}))
  await f.answer('om_other','独立回答')
  assert.deepEqual(f.jobs[2].history,[])
  assert.equal(f.cards.length,9)
  assert.doesNotMatch(fs.readFileSync(f.state,'utf8'),/第一问|第一答|第二问|第二答|fixture-private-secret/)
  await f.pulse('mini',false)
  next.emit(event('om_disabled','无能力'))
  await until(()=>f.cards.some(c=>c.title.startsWith('失败')),'缺少问答能力')
  await f.pulse()
  const unbound=await f.save({botId,inboxEnabled:false,allowedOpenIds:[]})
  assert.equal(unbound.botTargets[0].inboxEnabled,false)
  await until(()=>next.closed,'关闭连接')
  const count=f.cards.length
  next.emit(event('om_after','解绑后'))
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(f.cards.length,count)
  await f.pulse()
  assert.equal(f.requests.length,3)
  assert.deepEqual(f.notifications,[])
})

test('飞书入口关闭时不建连接，已有下游 Webhook 仍走原通知通道',async t=>{
  const f=fixture(t)
  await f.start()
  await f.save(binding)
  await until(()=>f.connections.length===1,'初次连接')
  await f.start(false)
  const old=await f.save({name:'通知',mode:'webhook',hookToken:'fixture_old_hook_012345',
    connectDirection:'downstream',connectToTaskId:'task'})
  assert.equal(old.feishuInboxAvailable,false)
  const bot=old.botTargets.find(b=>b.mode==='webhook')
  assert.equal(bot.inboxEnabled,false)
  await f.request('testBotTarget',{botId:bot.id})
  assert.equal(f.notifications.length,1)
  assert.match(f.notifications[0],/^\/open-apis\/bot\/v2\/hook\//)
  assert.equal(f.connections.length,1)
  assert.ok(f.connections[0].closed)
  assert.deepEqual(f.cards,[])
})

test('Mini 领取前撤销成员授权，已排队的问题也不得交付',async t=>{
  const f=fixture(t)
  await f.start()
  await f.pulse()
  const {botTargets:[{id:botId}]}=await f.save(binding)
  const socket=await until(()=>f.connections[0],'连接')
  socket.emit(event('om_revoke','撤权前的问题'))
  await until(()=>f.cards.some(c=>c.title.startsWith('执行中')),'已进入派发流程')
  await f.save({...binding,botId,allowedOpenIds:['ou_second']})
  await f.pulse()
  await until(()=>f.cards.some(c=>c.title.startsWith('失败')),'领取前重验授权')
  const count=f.cards.length
  socket.emit(event('om_revoked','撤权后的问题'))
  socket.emit(event('om_allowed','仍有权限',{user:'ou_second'}))
  await f.answer('om_allowed','允许回答')
  assert.equal(f.cards.length,count+3)
  assert.deepEqual(f.jobs.map(j=>j.text),['仍有权限'])
  assert.deepEqual(f.jobs[0].history,[])
})
