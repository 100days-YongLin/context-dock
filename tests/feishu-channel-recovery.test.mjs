import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {createRequire} from 'node:module'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setImmediate as tick} from 'node:timers/promises'
import {format} from 'node:util'
import {createFeishuChannel} from '../mindflow-hub/feishu-channel.mjs'
import {createFeishuInbox} from '../mindflow-hub/feishu-inbox.mjs'

const bot={id:'bot_fixture',appId:'cli_1234567890abcdef',appSecret:'secret_canary',chatId:'oc_canary',
  pageId:'page',nodeId:'node',allowedOpenIds:['ou_allowed'],presetPrompt:'fixture'}
const type='im.message.receive_v1'
const identity={code:0,bot:{open_id:'ou_self'}}
function envelope(name,{chat=bot.chatId,sender='ou_allowed',text='@_user_1Hello',target='ou_self'}={}){
  return {schema:'2.0',header:{event_type:type,app_id:bot.appId,tenant_key:'tenant_canary'},
    event:{sender:{sender_type:'user',sender_id:{open_id:sender}},message:{
      message_id:'om_canary_'+name,chat_id:chat,chat_type:'group',message_type:'text',
      content:JSON.stringify({text}),mentions:[{key:'@_user_1',id:{open_id:target}}]}}}
}

function capture(t){
  const logs=[]
  for(const level of ['log','warn','error','info','debug'])t.mock.method(console,level,(...args)=>logs.push(format(...args)))
  return (...patterns)=>{
    const output=logs.join('\n')
    assert.doesNotMatch(output,/canary|cli_1234567890abcdef|ou_allowed|ou_self|Hello|ticket=/i)
    for(const pattern of patterns)assert.match(output,pattern)
  }
}

async function fixture(t,failCard=false){
  const check=capture(t)
  const cards=[],calls=[],clients=[]
  class Client {
    async request(){return identity}
    im={message:{
      async reply(r){
        cards.push(r.path.message_id)
        if(failCard)throw Object.assign(Error('ticket=private_canary'),{
          response:{data:{code:230001,msg:bot.appSecret}},config:{url:'https://fixture.invalid/private_canary'}})
        return {code:0,data:{message_id:'card_'+r.path.message_id}}
      },
      async patch(r){cards.push(r.path.message_id);return {code:0}}
    }}
  }
  class EventDispatcher {register(map){return map}}
  class WSClient {
    constructor(options){this.options=options;clients.push(this)}
    async start({eventDispatcher}){
      this.state='connected'
      this.receive=eventDispatcher[type]
      this.options.onReady?.()
    }
    getConnectionStatus(){return {state:this.state}}
    close(){this.closed=true}
  }
  const dataDir=mkdtempSync(join(tmpdir(),'feishu-recovery-'))
  const inbox=createFeishuInbox({dataDir,bindings:()=>[bot],
    read:()=>({pages:[{id:'page',nodes:[{id:'node',runtime:'direct',agent:'codex',host:'mini'}]}]}),
    workers:new Map([['mini',{id:'mini',heartbeatAt:Date.now(),lastSeenAt:Date.now(),feishuInbox:true}]]),
    submit:async(host,kind,payload)=>{calls.push([host,kind,payload.text]);return {text:'reply_canary'}},
    channelFactory:opts=>createFeishuChannel({...opts,loadSdk:async()=>({Client,EventDispatcher,WSClient})})})
  t.after(()=>{inbox.close();rmSync(dataDir,{recursive:true,force:true})})
  await inbox.start()
  await tick()
  async function send(name,overrides){
    const {header,event}=envelope(name,overrides)
    clients.at(-1).receive({...header,...event})
    await tick()
    await tick()
  }
  return {cards,calls,clients,send,check,inbox}
}

test('Feishu accepts English adjacent to the exact self mention once and preserves the word',async t=>{
  const f=await fixture(t)
  await f.send('tight')
  await f.send('tight')
  assert.deepEqual(f.calls,[['mini','feishuInbox','Hello']])
  assert.deepEqual(f.cards,['om_canary_tight','card_om_canary_tight','card_om_canary_tight'])
  f.check(/reject reason=duplicate/)
})

test('Feishu unbound group, unlisted member, other bot and longer mention key cannot post or dispatch',async t=>{
  const f=await fixture(t)
  await f.send('group',{chat:'oc_canary_other',text:'@_user_1 private_canary'})
  await f.send('member',{sender:'ou_canary_denied',text:'@_user_1 private_canary'})
  await f.send('other',{target:'ou_canary_other',text:'@_user_1 Hello'})
  await f.send('prefix',{text:'@_user_10Hello'})
  assert.deepEqual(f.cards,[])
  assert.deepEqual(f.calls,[])
  await f.send('allowed',{text:'@_user_1 Hello'})
  assert.deepEqual(f.calls,[['mini','feishuInbox','Hello']])
  f.check(/reject reason=group/,/reject reason=member/,/reject reason=mention/,/accepted/)
})

test('Feishu card failure logs an operation and code without request, credentials or content',async t=>{
  const f=await fixture(t,true)
  await f.send('failed',{text:'@_user_1 private_canary'})
  assert.deepEqual(f.cards,['om_canary_failed'])
  assert.deepEqual(f.calls,[])
  f.check(/card failed op=reply code=230001/)
})

test('Feishu status monitor leaves SDK reconnects alone and cancels pending recovery on shutdown',async t=>{
  t.mock.timers.enable({apis:['setTimeout','setInterval']})
  const f=await fixture(t)
  const first=f.clients[0]
  first.state='reconnecting'
  t.mock.timers.tick(60000)
  await tick()
  assert.equal(f.clients.length,1)
  assert.ok(!first.closed)
  first.state='failed'
  t.mock.timers.tick(5000)
  await tick()
  assert.equal(first.closed,true)
  f.inbox.close()
  t.mock.timers.tick(120000)
  await tick()
  assert.equal(f.clients.length,1)
  f.check(/state=reconnecting/,/state=failed/,/retry scheduled/)
})

test('Feishu terminal failure recovers with unchanged bindings and ignores stale callbacks after close',async t=>{
  t.mock.timers.enable({apis:['setTimeout','setInterval']})
  const f=await fixture(t)
  const first=f.clients[0]
  await f.send('before')
  first.state='failed'
  first.options.onError?.(Error('ticket=private_canary '+bot.appSecret))
  f.inbox.sync()
  await tick()
  t.mock.timers.tick(120000)
  await tick()
  assert.equal(f.clients.length,2)
  assert.equal(first.closed,true)
  const stale=envelope('stale')
  first.receive({...stale.header,...stale.event})
  await f.send('before')
  assert.deepEqual(f.cards,['om_canary_before','card_om_canary_before','card_om_canary_before'])
  await f.send('after',{text:'@_user_1 Hello'})
  assert.deepEqual(f.calls,[['mini','feishuInbox','Hello'],['mini','feishuInbox','Hello']])
  assert.deepEqual(f.cards.slice(3),['om_canary_after','card_om_canary_after','card_om_canary_after'])
  f.inbox.close()
  first.options.onError?.(Error('ticket=private_canary'))
  t.mock.timers.tick(120000)
  await tick()
  assert.equal(f.clients.length,2)
  assert.equal(f.clients[1].closed,true)
  f.check(/state=failed/,/retry scheduled/,/state=connected/)
})

// Same opt-in as feishu-channel.test.mjs. Only HTTP and the socket transport are local doubles.
test('Feishu SDK terminal endpoint error then fragmented WS event reaches one card after recovery',
  {skip:process.env.MINDFLOW_FEISHU_SDK_TEST!=='1' && 'Set MINDFLOW_FEISHU_SDK_TEST=1 with SDK 1.78.0 installed'},async t=>{
  const require=createRequire(new URL('../mindflow-hub/feishu-channel.mjs',import.meta.url))
  const sdk=require('@larksuiteoapi/node-sdk')
  const {Frame}=createRequire(require.resolve('@larksuiteoapi/node-sdk'))('protobufjs/minimal').roots.default.pbbp2
  const check=capture(t)
  t.mock.timers.enable({apis:['setTimeout','setInterval']})
  const clients=[],acks=[],events=[],requests=[],receipts=[]
  let pulls=0
  const socket=Object.assign(new EventEmitter(),{readyState:1,terminate(){this.readyState=3},
    send(bytes,cb){
      const frame=Frame.decode(bytes)
      if(frame.method===1)acks.push(JSON.parse(Buffer.from(frame.payload).toString()).code)
      cb?.()
    }})
  class Client extends sdk.Client {
    constructor(opts){
      super({...opts,httpInstance:{
        post:async()=>({tenant_access_token:'token_canary',expire:7200}),
        request:async r=>{
          if(r.method==='GET')return identity
          requests.push([r.method,new URL(r.url).pathname])
          return {code:0,data:{message_id:'om_card'}}
        }
      }})
    }
  }
  class WSClient extends sdk.WSClient {
    constructor(opts){
      super({...opts,httpInstance:{request:async()=>{
        if(++pulls===1)return {code:1000040350,data:{},msg:'ticket=private_canary '+bot.appSecret}
        return {code:0,data:{URL:'wss://fixture.invalid/?device_id=1&service_id=1',
          ClientConfig:{PingInterval:60,ReconnectCount:1,ReconnectNonce:1,ReconnectInterval:60}}}
      }}})
      clients.push(this)
    }
    async connect(){this.wsConfig.setWSInstance(socket);return true}
  }
  const channel=createFeishuChannel({loadSdk:async()=>({...sdk,Client,WSClient}),onMessage:async(e,card)=>{
    events.push([e.tenantKey,e.senderId,e.text])
    for(const status of ['queued','running','done'])receipts.push(await card({status,text:'reply_canary'}))
  }})
  t.after(()=>{channel.close();for(const client of clients)client.close({force:true})})
  await channel.sync([bot])
  await tick()
  assert.equal(pulls,1)
  t.mock.timers.tick(120000)
  await tick()
  await channel.sync([bot])
  await tick()
  assert.equal(pulls,2)
  assert.equal(clients.at(-1).getConnectionStatus().state,'connected')
  const payload=Buffer.from(JSON.stringify(envelope('wire')))
  for(const [seq,part] of [payload.subarray(0,80),payload.subarray(80)].entries()){
    const headers=Object.entries({message_id:'wire',trace_id:'fixture',sum:'2',seq:String(seq),type:'event'})
      .map(([key,value])=>({key,value}))
    socket.emit('message',Frame.encode({SeqID:seq+1,LogID:2,service:1,method:1,headers,payload:part}).finish())
  }
  await tick()
  assert.deepEqual(acks,[200])
  assert.deepEqual(events,[['tenant_canary','ou_allowed','Hello']])
  assert.deepEqual(receipts,['om_card','om_card','om_card'])
  const base='/open-apis/im/v1/messages/'
  assert.deepEqual(requests,[['POST',base+'om_canary_wire/reply'],['PATCH',base+'om_card'],['PATCH',base+'om_card']])
  check(/state=failed code=1000040350\b/,/retry scheduled/,/state=connected/)
})
