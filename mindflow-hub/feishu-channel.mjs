// Optional on the receiving host only. No SDK import until the first configured app.
import {createHash} from 'node:crypto'

const quiet=()=>{}
const logger={error:quiet,warn:quiet,info:quiet,debug:quiet,trace:quiet}
const valid=value=>typeof value==='string' && /^[a-zA-Z0-9_-]{1,256}$/.test(value)
const labels={queued:'排队中',running:'执行中',done:'已完成',failed:'失败'}

function parseEvent(data,app,self) {
  // EventDispatcher flattens the v2 header and event. Never trust a display name.
  const {sender,message:m,app_id:appId,tenant_key:tenantKey}=data || {}
  const senderId=sender?.sender_id?.open_id
  const botId=app.groups.get(m?.chat_id)?.id
  if (!botId || appId!==app.appId || !valid(tenantKey) || sender?.sender_type!=='user' ||
      !valid(senderId) || senderId===self || m.chat_type!=='group' || m.message_type!=='text' ||
      !valid(m.message_id) || !Array.isArray(m.mentions) || typeof m.content!=='string') return
  const {chat_id:chatId,message_id:messageId,root_id:rootId='',parent_id:parentId=''}=m
  if ((rootId!=='' && !valid(rootId)) || (parentId!=='' && !valid(parentId))) return
  let body
  try { body=JSON.parse(m.content)?.text } catch { return }
  if (typeof body!=='string') return
  const own=new Set(m.mentions.filter(v=>v?.id?.open_id===self).map(v=>v.key))
  let mentioned=false
  const text=body.replace(/@_user_\d+\b/g,key=>{
    if (!own.has(key)) return key
    mentioned=true
    return ''
  }).trim()
  if (mentioned && text) return {botId,appId,tenantKey,chatId,senderId,messageId,rootId,parentId,text}
}

function render({status,title='',text=''}) {
  if (!Object.hasOwn(labels,status) || typeof title!=='string' || typeof text!=='string') throw Error('卡片参数无效')
  const plain=content=>({tag:'plain_text',content})
  return JSON.stringify({config:{update_multi:true},header:{title:plain([labels[status],title].filter(Boolean).join(' · '))},
    elements:[{tag:'div',text:plain(text || labels[status])}]})
}

function cardWriter(client,{appId,messageId},active) {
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
      if (res?.code!==0 || !valid(res.data?.message_id)) throw Error('飞书回复未确认')
      id=res.data.message_id
    } else {
      const res=await api.patch({path:{message_id:id},data:{content}})
      if (res?.code!==0) throw Error('飞书更新未确认')
    }
    return id
  }
  return input=>{
    const result=tail.then(()=>write(input)).catch(()=>{throw Error('飞书卡片未确认')})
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

export function createFeishuChannel({onMessage,loadSdk=()=>import('@larksuiteoapi/node-sdk')}) {
  const live=new Map()
  let closed=false
  function stop(app) {
    if (live.get(app.appId)!==app) return
    live.delete(app.appId)
    app.groups.clear()
    app.ws?.close({force:true})
  }
  async function connect(app) {
    const current=()=>live.get(app.appId)===app
    const sdk=await loadSdk()
    if (!current()) return
    const options={appId:app.appId,appSecret:app.appSecret,logger}
    const client=new sdk.Client({...options,cache:sdk.DefaultCache && new sdk.DefaultCache()})
    const info=await client.request({method:'GET',url:'/open-apis/bot/v3/info',timeout:10000})
    if (!current()) return
    const self=info?.bot?.open_id
    if (info?.code!==0 || !valid(self)) throw Error()
    const seen=new Set()
    const dispatcher=new sdk.EventDispatcher({logger}).register({
      'im.message.receive_v1':data=>{
        const event=parseEvent(data,app,self)
        if (!event || seen.has(event.messageId)) return
        seen.add(event.messageId)
        if (seen.size>4096) seen.delete(seen.values().next().value)
        const binding=app.groups.get(event.chatId)
        const active=()=>current() && app.groups.get(event.chatId)===binding
        const card=cardWriter(client,event,active)
        // Return immediately so SDK acknowledgement never waits for the task.
        setImmediate(async()=>{
          if (!active()) return
          try { await onMessage(event,card) }
          catch { /* The task owner handles failures. Never log SDK errors or retry a task. */ }
        })
      }
    })
    app.ws=new sdk.WSClient(options)
    await app.ws.start({eventDispatcher:dispatcher})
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
        app=config
        live.set(app.appId,app)
        app.ready=connect(app).catch(()=>{
          if (live.get(app.appId)!==app) return
          stop(app)
          throw Error('飞书通道初始化失败，请检查 SDK、应用配置及机器人身份')
        })
      }
      jobs.push(app.ready)
    }
    await Promise.all(jobs)
  }
  return {sync,close(){
    closed=true
    for (const app of live.values()) stop(app)
  }}
}
