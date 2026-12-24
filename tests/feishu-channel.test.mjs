import test from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {EventEmitter} from 'node:events'
import {setImmediate as tick} from 'node:timers/promises'
import {createFeishuChannel} from '../mindflow-hub/feishu-channel.mjs'

const bot={id:'bot_one',appId:'cli_0123456789abcdef',appSecret:'fictional-secret',chatId:'oc_a'}
const other={...bot,id:'bot_two',chatId:'oc_b'}
const identity={code:0,bot:{open_id:'ou_bot'}}
const message={message_id:'om_a',chat_id:bot.chatId,chat_type:'group',message_type:'text',
  content:JSON.stringify({text:'@_user_1  请继续'}),mentions:[{key:'@_user_1',id:{open_id:'ou_bot'}}]}
const sender={sender_type:'user',sender_id:{open_id:'ou_person',user_id:'unused'}}
const data={app_id:bot.appId,tenant_key:'tenant',sender,message}
const type='im.message.receive_v1'
const queued={status:'queued',title:'虚构任务',text:'<at id=all></at> [test](https://example.invalid)'}
const expected={botId:bot.id,appId:bot.appId,tenantKey:'tenant',chatId:bot.chatId,senderId:'ou_person',
  messageId:'om_a',rootId:'',parentId:'',text:'请继续'}

function fixture(t,{lookup=async()=>identity,onMessage,reply,patch}={}) {
  const sockets=[],events=[],requests=[]
  class Client {
    request=lookup
    im={message:{
      async reply(r){requests.push(r);return reply?reply(r):{code:0,data:{message_id:'om_reply'}}},
      async patch(r){requests.push(r);return patch?patch(r):{code:0}}
    }}
  }
  class EventDispatcher { register(map){return map} }
  class WSClient {
    start({eventDispatcher}) {sockets.push(this); this.emit=eventDispatcher[type]}
    close(){this.closed=true}
  }
  const channel=createFeishuChannel({onMessage:(event,card)=>{
    events.push({event,card})
    return onMessage?.(event,card)
  },loadSdk:async()=>({Client,EventDispatcher,WSClient})})
  t.after(()=>channel.close())
  return {channel,sockets,events,requests}
}

test('optional dependency is lazy and initialization errors exclude credentials',async()=>{
  let loads=0
  const ch=createFeishuChannel({loadSdk(){loads++;throw Error(bot.appSecret)},onMessage:assert.fail})
  await ch.sync([])
  assert.equal(loads,0)
  await assert.rejects(ch.sync([bot]),e=>!String(e).includes(bot.appSecret) && /SDK/.test(e.message))
  assert.equal(loads,1)
  ch.close()
})

test('reject bot, wrong app/group, non-text, malformed identity, bogus or missing self mention',async t=>{
  const {channel,sockets,events}=fixture(t)
  await channel.sync([bot])
  const {emit}=sockets[0]
  for (const patch of [{app_id:'other'},{tenant_key:''},{sender:{...sender,sender_type:'app'}},
    {sender:{...sender,sender_type:'bot'}},{sender:{...sender,sender_id:{user_id:'only'}}},
    {sender:{...sender,sender_id:{open_id:'ou_bot'}}}]) emit({...data,...patch})
  for (const patch of [{chat_type:'p2p'},{chat_id:'oc_b'},{message_type:'post'},{content:'bad'},
    {content:'{"text":"@_user_10 hi"}'},{content:'{"text":"@_user_1  "}'},{message_id:'../x'},
    {mentions:[]},{mentions:[{key:'@_user_1',name:'bot',id:{open_id:'ou_another'}}]}])
    emit({...data,message:{...message,...patch}})
  await tick()
  assert.equal(events.length,0)
  emit(data)
  await tick()
  assert.deepEqual(events.map(v=>v.event),[expected])
})

test('one connection per app, immediate ACK, dedup, threaded follow-up and revoke',async t=>{
  const pending=Promise.withResolvers()
  const {channel,sockets,events}=fixture(t,{onMessage:()=>pending.promise})
  t.after(()=>pending.resolve())
  await Promise.all([channel.sync([bot]),channel.sync([bot,other])])
  assert.equal(sockets.length,1)
  const {emit}=sockets[0]
  assert.equal(emit(data),undefined)
  emit(data)
  emit({...data,message:{...message,chat_id:'oc_b',message_id:'om_next',root_id:'om_root',parent_id:'om_card'}})
  await tick()
  assert.deepEqual(events.map(v=>v.event),[expected,{...expected,botId:other.id,chatId:'oc_b',
    messageId:'om_next',rootId:'om_root',parentId:'om_card'}])
  await channel.sync([other])
  await channel.sync([bot,other])
  await assert.rejects(events[0].card(queued))
  assert.equal(await events[1].card(queued),'om_reply')
  await channel.sync([{...other,appSecret:'rotated'}])
  assert.equal(sockets[0].closed,true)
  assert.equal(sockets.length,2)
  await assert.rejects(events[1].card(queued))
  channel.close()
  channel.close()
  assert.equal(sockets[1].closed,true)
  sockets[1].emit(data)
  await tick()
  assert.equal(events.length,2)
})

test('close during identity lookup cannot start a late connection',async t=>{
  const pending=Promise.withResolvers()
  const {channel,sockets}=fixture(t,{lookup:()=>pending.promise})
  const ready=channel.sync([bot])
  await tick()
  channel.close()
  pending.resolve(identity)
  await ready
  assert.equal(sockets.length,0)
})

test('two apps in one group route independently, removal before deferred dispatch cancels delivery',async t=>{
  const second={...other,chatId:bot.chatId,appId:'cli_0000000000000002'}
  const {channel,sockets,events}=fixture(t)
  await channel.sync([bot,second])
  assert.equal(sockets.length,2)
  sockets[0].emit(data)
  sockets[1].emit(data)
  sockets[1].emit({...data,app_id:second.appId})
  await channel.sync([second])
  await tick()
  assert.equal(sockets[0].closed,true)
  assert.deepEqual(events.map(v=>v.event),[{...expected,botId:second.id,appId:second.appId}])
  await channel.sync([])
  assert.equal(sockets[1].closed,true)
})

test('failed identity or conflicting secrets never open a connection',async t=>{
  const {channel,sockets}=fixture(t,{lookup:async()=>({code:1,bot:identity.bot})})
  await assert.rejects(channel.sync([bot]))
  await assert.rejects(channel.sync([bot,{...other,appSecret:'changed'}]))
  assert.equal(sockets.length,0)
})

test('card writes serialize, failed patches do not create another reply',async t=>{
  const {channel,sockets,events,requests}=fixture(t,{patch:r=>({code:r.data.content.includes('执行中')?1:0})})
  await channel.sync([bot])
  sockets[0].emit(data)
  await tick()
  const {card}=events[0]
  const result=await Promise.allSettled(['queued','running','failed'].map(status=>card({...queued,status})))
  assert.deepEqual(result.map(r=>r.value || r.status),['om_reply','rejected','om_reply'])
  assert.deepEqual(requests.map(r=>r.path.message_id),['om_a','om_reply','om_reply'])
})

test('lost first receipt never retries a reply and SDK errors stay private',async t=>{
  const {channel,sockets,events,requests}=fixture(t,{reply:()=>{throw Error(bot.appSecret)}})
  await channel.sync([bot])
  sockets[0].emit(data)
  await tick()
  for(const status of ['queued','running']) await assert.rejects(events[0].card({...queued,status}),
    e=>!String(e).includes(bot.appSecret))
  assert.equal(requests.length,1)
})

// Opt in on an SDK-equipped host. Replace both HTTP transports before calling any SDK method.
test('official Feishu SDK offline: v2 envelope, bot info, WS startup, reply and patch wire payloads',
  {skip:process.env.MINDFLOW_FEISHU_SDK_TEST!=='1' && 'Set MINDFLOW_FEISHU_SDK_TEST=1 with optional SDK installed'},async t=>{
  const sdk=createRequire(new URL('../mindflow-hub/feishu-channel.mjs',import.meta.url))('@larksuiteoapi/node-sdk')
  let dispatcher,received,ws
  const requests=[]
  class Client extends sdk.Client {
    constructor(options){
      super({...options,httpInstance:{
        post:async()=>({tenant_access_token:'dummy',expire:7200}),
        request:async r=>{
          requests.push(r)
          return r.method==='GET'?identity:{code:0,data:{message_id:'om_reply'}}
        }
      }})
    }
  }
  let handshakes=0
  class WSClient extends sdk.WSClient {
    constructor(options){
      super({...options,httpInstance:{request:async()=>{
        handshakes++
        return {code:0,data:{URL:'wss://fixture.invalid/?device_id=1&service_id=1',
          ClientConfig:{PingInterval:60,ReconnectCount:1,ReconnectNonce:1,ReconnectInterval:60}}}
      }},autoReconnect:false})
      ws=this
    }
    // Keep SDK startup and lifecycle callbacks, substituting only the socket transport.
    async connect(){
      this.wsConfig.setWSInstance(Object.assign(new EventEmitter(),{
        readyState:1,send(_bytes,done){done?.()},terminate(){this.readyState=3}
      }))
      return true
    }
    start(params){dispatcher=params.eventDispatcher;return super.start(params)}
  }
  const ch=createFeishuChannel({loadSdk:async()=>({...sdk,Client,WSClient}),onMessage:(event,card)=>{received={event,card}}})
  t.after(()=>ch.close())
  await ch.sync([bot])
  await tick()
  assert.equal(ws.getConnectionStatus().state,'connected')
  await dispatcher.invoke({schema:'2.0',header:{event_type:type,app_id:bot.appId,tenant_key:'tenant'},
    event:{sender,message}},{needCheck:false})
  await tick()
  assert.equal(handshakes,1)
  assert.deepEqual(received.event,expected)
  for(const status of ['queued','running','done'])assert.equal(await received.card({...queued,status}),'om_reply')
  assert.deepEqual(requests.map(r=>[r.method,new URL(r.url).pathname]),[
    ['GET','/open-apis/bot/v3/info'],['POST','/open-apis/im/v1/messages/om_a/reply'],
    ['PATCH','/open-apis/im/v1/messages/om_reply'],['PATCH','/open-apis/im/v1/messages/om_reply']])
  const first=requests[1].data
  assert.equal(first.msg_type,'interactive')
  assert.equal(first.reply_in_thread,true)
  assert.ok(first.uuid)
  for(const r of requests.slice(1)){
    const body=JSON.parse(r.data.content)
    assert.equal(body.config.update_multi,true)
    assert.equal(body.header.title.tag,'plain_text')
    assert.deepEqual(body.elements,[{tag:'div',text:{tag:'plain_text',content:queued.text}}])
  }
})
