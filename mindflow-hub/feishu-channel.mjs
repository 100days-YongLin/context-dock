// Optional on the receiving host only. No SDK import until the first configured app.
import {createHash} from 'node:crypto'

const quiet=()=>{}
const logger={error:quiet,warn:quiet,info:quiet,debug:quiet,trace:quiet}
const valid=value=>typeof value==='string' && /^[a-zA-Z0-9_-]{1,256}$/.test(value)
const labels={queued:'排队中',running:'执行中',done:'已完成',failed:'失败'}

// Only fixed labels and bounded service codes may reach diagnostics. SDK
// messages, request paths and socket URLs can all carry private information.
function codeOf(error) {
  const value=error?.response?.data?.code ?? error?.data?.code ?? error?.code ?? error?.response?.status
  if (Number.isSafeInteger(value) && Math.abs(value)<=9999999999) return ' code='+value
  if (typeof value==='string' && /^-?\d{1,10}$/.test(value)) return ' code='+Number(value)
  const match=typeof error?.message==='string' && /^pullConnectConfig failed: code=(-?\d{1,10}),/.exec(error.message)
  return match?' code='+Number(match[1]):''
}

function unconfirmed(response) {
  return Object.assign(Error('飞书服务未确认'),{code:response?.code})
}

function parseEvent(data,app,self,reject) {
  // EventDispatcher flattens the v2 header and event. Never trust a display name.
  const {sender,message:m,app_id:appId,tenant_key:tenantKey}=data || {}
  const senderId=sender?.sender_id?.open_id
  const botId=app.groups.get(m?.chat_id)?.id
  if (!botId || appId!==app.appId || !valid(tenantKey) || m.chat_type!=='group') return reject('group')
  if (sender?.sender_type!=='user' || !valid(senderId) || senderId===self) return reject('member')
  if (m.message_type!=='text' || !valid(m.message_id) || typeof m.content!=='string') return reject('type')
  const {chat_id:chatId,message_id:messageId,root_id:rootId='',parent_id:parentId=''}=m
  if ((rootId!=='' && !valid(rootId)) || (parentId!=='' && !valid(parentId))) return reject('type')
  let body
  try { body=JSON.parse(m.content)?.text } catch { return reject('type') }
  if (typeof body!=='string') return reject('type')
  if (!Array.isArray(m.mentions)) return reject('mention')
  const own=new Set()
  const others=new Set()
  for (const mention of m.mentions) {
    if (mention?.id?.open_id===self) own.add(mention.key)
    else others.add(mention?.key)
  }
  let mentioned=false
  // Match the complete digit run, even in "@_user_1hello". A prefix of
  // another mention (e.g. @_user_10) or a conflicting identity never counts.
  const text=body.replace(/@_user_\d+/g,key=>{
    if (!own.has(key) || others.has(key)) return key
    mentioned=true
    return ''
  }).trim()
  if (!mentioned) return reject('mention')
  if (!text) return reject('type')
  return {botId,appId,tenantKey,chatId,senderId,messageId,rootId,parentId,text}
}

function render({status,title='',text=''}) {
  if (!Object.hasOwn(labels,status) || typeof title!=='string' || typeof text!=='string') throw Error('卡片参数无效')
  const plain=content=>({tag:'plain_text',content})
  return JSON.stringify({config:{update_multi:true},header:{title:plain([labels[status],title].filter(Boolean).join(' · '))},
    elements:[{tag:'div',text:plain(text || labels[status])}]})
}

function cardWriter(client,{appId,messageId},active,report) {
  let id,attempted=false,tail=Promise.resolve()
  const uuid=createHash('sha256').update(appId+':'+messageId).digest('hex').slice(0,32)
  async function write(input) {
    const content=render(input)
    if (!active()) throw Error('飞书群绑定已失效')
    const api=client.im.message
    if (!id) {
      // A lost first receipt is not permission to post another reply.
      if (attempted) throw Error('飞书回复未确认')
      attempted=true
      const res=await api.reply({path:{message_id:messageId},data:{msg_type:'interactive',content,reply_in_thread:true,uuid}})
      if (res?.code!==0 || !valid(res.data?.message_id)) throw unconfirmed(res)
      id=res.data.message_id
    } else {
      const res=await api.patch({path:{message_id:id},data:{content}})
      if (res?.code!==0) throw unconfirmed(res)
    }
    return id
  }
  return input=>{
    const result=tail.then(()=>write(input)).catch(error=>{
      report('card failed op='+(id?'patch':'reply')+codeOf(error))
      throw Error('飞书卡片未确认')
    })
    tail=result.catch(quiet)
    return result
  }
}

function groupBots(bots) {
  const apps=new Map()
  for (const {id,appId,appSecret,chatId} of bots) {
    if (!valid(id) || !valid(appId) || !valid(chatId) || typeof appSecret!=='string' || !appSecret.trim()) throw Error()
    const app=apps.get(appId) || {appId,appSecret,groups:new Map()}
    if (appSecret!==app.appSecret || app.groups.has(chatId)) throw Error()
    app.groups.set(chatId,{id})
    apps.set(appId,app)
  }
  return apps
}

export function createFeishuChannel({onMessage,loadSdk=()=>import('@larksuiteoapi/node-sdk'),
  log=console.info,retryMs=30000,checkMs=5000}) {
  function report(line) {
    try { log('[feishu] '+line) } catch { /* Diagnostics cannot affect delivery. */ }
  }
  function reject(reason) { report('reject reason='+reason) }
  if (!Number.isSafeInteger(retryMs) || retryMs<1 || !Number.isSafeInteger(checkMs) || checkMs<1 || checkMs>2147483647)
    throw Error('飞书通道定时参数无效')
  const live=new Map()
  let closed=false
  const current=app=>!closed && live.get(app.appId)===app
  function state(app,next,error) {
    if (app.state===next) return
    app.state=next
    report('connection state='+next+codeOf(error))
  }
  function disconnect(app) {
    clearInterval(app.monitor)
    const ws=app.ws
    app.ws=null
    try { ws?.close({force:true}) } catch { report('connection close failed') }
  }
  function stop(app) {
    if (live.get(app.appId)!==app) return
    live.delete(app.appId)
    app.groups.clear()
    clearTimeout(app.retry)
    disconnect(app)
    state(app,'closed')
  }
  function failed(app,error) {
    if (!current(app) || app.retry) return
    disconnect(app)
    state(app,'failed',error)
    const wait=Math.min(300000,retryMs*2**Math.min(app.failures++,8))
    report('connection retry scheduled delayMs='+wait)
    app.retry=setTimeout(()=>{
      app.retry=null
      if (current(app)) launch(app)
    },wait)
    app.retry.unref?.()
  }
  function launch(app) {
    state(app,'connecting')
    // A late rejection from start() must not tear down its replacement.
    const ready=connect(app).catch(error=>{
      if (!current(app) || app.ready!==ready) return
      failed(app,error)
      throw Error('飞书通道初始化失败，请检查 SDK、应用配置及机器人身份')
    })
    // Autonomous retries may have no sync() caller waiting for this attempt.
    app.ready=ready
    ready.catch(quiet)
  }
  async function connect(app) {
    const sdk=await loadSdk()
    if (!current(app)) return
    const options={appId:app.appId,appSecret:app.appSecret,logger}
    const client=new sdk.Client({...options,cache:sdk.DefaultCache && new sdk.DefaultCache()})
    const info=await client.request({method:'GET',url:'/open-apis/bot/v3/info',timeout:10000})
    if (!current(app)) return
    const self=info?.bot?.open_id
    if (info?.code!==0 || !valid(self)) throw unconfirmed(info)
    const {seen}=app
    let ws
    const liveSocket=()=>current(app) && ws && app.ws===ws
    function update(next,error) {
      if (!liveSocket()) return
      if (next==='idle') state(app,'idle')
      if (next==='failed' || next==='idle') return failed(app,error)
      if (next==='connected') app.failures=0
      if (['connected','connecting','reconnecting'].includes(next)) state(app,next)
    }
    function inspect() {
      if (!liveSocket()) return
      try { update(ws.getConnectionStatus().state) }
      catch { failed(app) }
    }
    const dispatcher=new sdk.EventDispatcher({logger}).register({
      'im.message.receive_v1':data=>{
        if (!liveSocket()) return
        report('event received')
        const event=parseEvent(data,app,self,reject)
        if (!event) return
        if (seen.has(event.messageId)) return reject('duplicate')
        seen.add(event.messageId)
        if (seen.size>4096) seen.delete(seen.values().next().value)
        const binding=app.groups.get(event.chatId)
        const active=()=>current(app) && app.groups.get(event.chatId)===binding
        const card=cardWriter(client,event,active,report)
        // Return immediately so SDK acknowledgement never waits for the task.
        setImmediate(async()=>{
          if (!active()) return
          try { await onMessage(event,card) }
          catch { /* The task owner handles failures. Never log SDK errors or retry a task. */ }
        })
      }
    })
    // SDK 1.78 start() resolves before the handshake. Leave reconnecting
    // sockets to the SDK. Only terminal failures get a fresh client.
    ws=app.ws=new sdk.WSClient({...options,onReady:()=>update('connected'),
      onReconnecting:()=>update('reconnecting'),onReconnected:()=>update('connected'),
      onError:error=>update('failed',error)})
    await ws.start({eventDispatcher:dispatcher})
    if (liveSocket() && typeof ws.getConnectionStatus==='function') {
      inspect()
      if (liveSocket()) {
        app.monitor=setInterval(inspect,checkMs)
        app.monitor.unref?.()
      }
    }
  }
  async function sync(bots) {
    if (closed) return
    let wanted
    try { wanted=groupBots(bots) }
    catch {
      for (const app of live.values()) stop(app)
      throw Error('飞书群配置无效或重复')
    }
    for (const app of live.values()) {
      const next=wanted.get(app.appId)
      if (next?.appSecret!==app.appSecret) stop(app)
      else {
        // Keep outstanding cards only for continuously bound groups.
        for (const [chatId,binding] of app.groups) {
          if (next.groups.get(chatId)?.id===binding.id) next.groups.set(chatId,binding)
        }
        app.groups=next.groups
      }
    }
    const jobs=[]
    for (const config of wanted.values()) {
      let app=live.get(config.appId)
      if (!app) {
        app={...config,seen:new Set(),failures:0}
        live.set(app.appId,app)
        launch(app)
      }
      if (!app.retry) jobs.push(app.ready)
    }
    await Promise.all(jobs)
  }
  return {sync,close(){
    closed=true
    for (const app of live.values()) stop(app)
  }}
}
