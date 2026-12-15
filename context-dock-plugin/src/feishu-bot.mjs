import fs from 'node:fs'
import { webhookSource } from './context.mjs'
import { mutateResources } from './team.mjs'
import crypto from 'node:crypto'

const hash = value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex')
const trim = value=>typeof value==='string'?value.trim():''
const mask = value=>'••••'+(value.length>=8?value.slice(-4):'')
const prefix='https://open.feishu.cn/open-apis/bot/v2/hook/'
const unknown='发送结果未知，请先查看群消息，避免重复发送'

export function parseWebhook(value) {
  const raw=trim(value)
  const full=webhookSource(raw)
  const token=full ? full.split('/').pop() : raw
  if (!/^[a-zA-Z0-9._~-]{1,512}$/.test(token) || /^\.{1,2}$/.test(token)) throw Error('请填写有效的飞书或 Lark Webhook 或裸 Token')
  return {webhookUrl:full || prefix+token,maskedToken:mask(token)}
}

export function botSignature(timestamp,secret) {
  return crypto.createHmac('sha256',timestamp+'\n'+secret).update('').digest('base64')
}

export function publicBots(state) {
  return (state.botTargets || []).map(({id,name,mode,maskedToken,hasSignSecret,appId,chatId,notifyOnDone,notifyOnQuestion,status,lastSentAt,lastError})=>
    ({id,name,mode,maskedToken,hasSignSecret,appId,chatId,notifyOnDone,notifyOnQuestion,status,lastSentAt,lastError}))
}

function load(file) {
  try { return JSON.parse(fs.readFileSync(file,'utf8')) }
  catch (err) {
    if (err.code==='ENOENT') return {}
    throw Error('机器人凭据无法读取')
  }
}

function store(file,data) {
  const temp=file+'.'+crypto.randomUUID()
  try {
    fs.writeFileSync(temp,JSON.stringify(data),{mode:0o600,flag:'wx'})
    fs.renameSync(temp,file)
  } catch {
    fs.rmSync(temp,{force:true})
    throw Error('机器人凭据保存失败')
  }
}

function configure(data,old,prior={}) {
  const name=trim(data.name ?? old?.name)
  const mode=data.mode || old?.mode || 'webhook'
  if (!name || name.length>40 || /[\r\n]|https?:\/\//i.test(name)) throw Error('请填写 1 至 40 字的群名称，不要填写链接')
  const id=old?.id || (/^bot_[0-9a-f]{32}$/.test(data.createId)?data.createId:'bot_'+crypto.randomUUID())
  const bot={id,name,mode,notifyOnDone:(data.notifyOnDone ?? old?.notifyOnDone)!==false,
    notifyOnQuestion:(data.notifyOnQuestion ?? old?.notifyOnQuestion)!==false,
    status:'untested',lastError:'',lastSentAt:0,hasSignSecret:false,appId:'',chatId:''}
  let secret
  if (mode==='webhook') {
    const {webhookUrl,maskedToken}=parseWebhook(trim(data.webhookUrl)||trim(data.hookToken)||prior.webhookUrl)
    const signSecret=data.clearSignSecret?'':trim(data.signSecret)||prior.signSecret||''
    secret={webhookUrl,signSecret}
    Object.assign(bot,{maskedToken,hasSignSecret:Boolean(signSecret)})
  } else if (mode==='app') {
    bot.appId=trim(data.appId ?? old?.appId)
    bot.chatId=trim(data.chatId ?? old?.chatId)
    bot.maskedToken=mask(bot.chatId)
    secret={appSecret:trim(data.appSecret)||prior.appSecret}
    if (!secret.appSecret || ![bot.appId,bot.chatId].every(v=>/^[\w.-]{1,150}$/.test(v))) throw Error('请填写应用 ID、应用密钥和接收会话 ID')
  } else throw Error('请选择机器人类型')
  const sensitive=[secret.webhookUrl?.split('/').pop(),secret.signSecret,secret.appSecret].filter(Boolean)
  if ([name,bot.appId,bot.chatId].some(v=>sensitive.some(s=>v===s || (s.length>=6 && v.includes(s))))) throw Error('公开字段不能包含机器人凭据')
  if (old && old.appId===bot.appId && old.chatId===bot.chatId && hash(prior)===hash(secret)) {
    Object.assign(bot,{status:old.status,lastSentAt:old.lastSentAt,lastError:old.lastError})
  }
  return {bot,secret}
}

function redact(value,secret) {
  let text=String(value || '')
  for (const v of [secret.webhookUrl,secret.webhookUrl?.split('/').pop(),secret.signSecret,secret.appSecret]) if (v) text=text.replaceAll(v,'[已隐藏]')
  return text.replace(/https?:\/\/\S+\/hook\/\S+|(?:bearer|token|secret|password|api[_ -]?key|密钥|密码)\s*[:=：]?\s*\S+|\b[\w-]{32,}\b/gi,'[已隐藏]')
    .replace(/(?:~?\/)(?:Users|home|var|tmp)\/\S+/g,'[路径]').replace(/\s+/g,' ').trim()
}

function cardFor(event,bot,secret) {
  const {page,node,type}=event
  const question=type==='question', test=type==='test'
  const title=test?'MindFlow 测试 · 机器人「'+bot.name+'」连接验证成功':
    (question?'⏳ 待你确认':'✅ 任务完成')+' · '+page.title+' / '+node.title
  const rows=test?['这是一条 MindFlow 连接测试消息。']:[
    [node.launchedModel || node.model,node.sessionHost || node.host].filter(Boolean).join(' · '),
    redact(question?node.pendingQuestionTitle:node.lastAssistantMessage,secret).slice(0,320),
    question?'请返回 MindFlow 选择答案。':event.files?.length?'新产出 · '+event.files.slice(0,5).join('、'):''
  ]
  return {header:{template:test?'blue':question?'orange':'green',title:{tag:'plain_text',content:redact(title,secret).slice(0,180)}},
    elements:rows.filter(Boolean).map(row=>({tag:'div',text:{tag:'plain_text',content:redact(row,secret).slice(0,500)}}))}
}

class Rejected extends Error {}
async function post(fetcher,url,payload,token) {
  const res=await fetcher(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(7000),
    headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(payload)})
  if (res.status!==200) throw new Rejected('飞书接口拒绝请求，请检查配置或应用权限')
  const body=await res.json()
  if (body?.code!==0) throw new Rejected(body?.code===19021?'签名校验失败，请核对加签密钥和系统时间':'飞书未接受消息，请检查 Token、签名、群策略或应用权限')
  return body
}

async function deliver(fetcher,bot,secret,event) {
  try {
    if (!secret) throw new Rejected('配置失效，请重新保存机器人')
    const card=cardFor(event,bot,secret)
    if (bot.mode==='webhook') {
      const data={msg_type:'interactive',card}
      if (secret.signSecret) {
        data.timestamp=String(Math.floor(Date.now()/1000))
        data.sign=botSignature(data.timestamp,secret.signSecret)
      }
      await post(fetcher,parseWebhook(secret.webhookUrl).webhookUrl,data)
    } else {
      const root='https://open.feishu.cn/open-apis/'
      const auth=await post(fetcher,root+'auth/v3/tenant_access_token/internal',{app_id:bot.appId,app_secret:secret.appSecret})
      if (!auth.tenant_access_token) throw new Rejected('应用授权失败，请检查应用 ID 和密钥')
      await post(fetcher,root+'im/v1/messages?receive_id_type=chat_id',{receive_id:bot.chatId,
        msg_type:'interactive',content:JSON.stringify(card)},auth.tenant_access_token)
    }
    return {status:'ready',lastSentAt:Date.now(),lastError:''}
  } catch (e) {
    return {status:'failed',lastError:e instanceof Rejected?e.message:unknown}
  }
}

// A missing worker session is not a completion, even when the UI falls back to done.
function observations(snapshot) {
  const sessions=new Map(snapshot.orcaSessions?.map(s=>[s.orcaSessionId,s]))
  const bots=new Map(snapshot.botTargets.map(b=>[b.id,b]))
  const result=[]
  for (const page of snapshot.pages) {
    const children=new Map(),bindings=new Map()
    for (const n of page.nodes) {
      if (n.kind==='resource') {
        if (n.resourceType==='feishu-bot') bindings.set(n.id,bots.get(n.botId))
        continue
      }
      if (!children.has(n.parentId)) children.set(n.parentId,[])
      children.get(n.parentId).push(n)
    }
    for (const node of page.nodes) {
      const targets=new Set(node.downstreamIds?.map(id=>bindings.get(id)).filter(Boolean))
      if (!targets.size || node.kind==='resource') continue
      const stack=[node],seen=new Set(),versions=[]
      let active=false,blocked=false,missing=false,failed=false
      while (stack.length) {
        const n=stack.pop()
        if (seen.has(n.id)) continue
        seen.add(n.id)
        stack.push(...(children.get(n.id)||[]))
        const session=sessions.get(n.orcaSessionId)
        missing ||= n.liveState==='offline' || Boolean(snapshot.orcaSessions && n.orcaSessionId && !session)
        active ||= ['working','waiting','blocked'].includes(n.liveState) || ['sending','running'].includes(n.planStepState)
        blocked ||= Boolean(n.messageQueue?.length || n.hasPendingQuestion)
        failed ||= [n.liveState,n.planStepState].some(v=>['error','failed','cancelled','aborted','stopped'].includes(v))
        if (n.orcaSessionId || n.lastAssistantMessage || n.planStepState==='done') {
          versions.push([n.id,n.orcaSessionId,session?.messageVersion || n.lastAssistantMessage || '',n.planStepState==='done'])
        }
      }
      const files=(node.outputs || []).map(o=>String(o.filePath || o.title || '').split(/[\\/]/).pop()).filter(Boolean)
      for (const bot of targets) result.push({page,node,bot,active,blocked,failed,missing,files,
        key:JSON.stringify([page.id,node.id,bot.id]),version:hash(versions.sort(([a],[b])=>a.localeCompare(b))),
        question:node.hasPendingQuestion?node.pendingQuestionKey || '':''})
    }
  }
  return result
}

export function createBotService({file,read,save,changed=()=>{},fetcher=globalThis.fetch}) {
  const tested=new Map()
  const fingerprint=({bot,secret})=>hash([bot.mode,bot.appId,bot.chatId,secret])
  function prepare(data,state=read()) {
    const id=data.botId || data.id
    const old=id && state.botTargets?.find(b=>b.id===id)
    if (id && !old) throw Error('机器人已移除')
    return configure(data,old,old?load(file)[old.id]:undefined)
  }
  function mutate(state,op,data,uid) {
    const targets=state.botTargets ??= []
    const secrets=load(file)
    if (op==='removeBotTarget') {
      const id=data.botId || data.id
      if (!targets.some(b=>b.id===id)) throw Error('机器人不存在')
      state.botTargets=targets.filter(b=>b.id!==id)
      delete secrets[id]
      for (const key of Object.keys(state.botDeliveryLedger || {})) {
        if (key.endsWith(','+JSON.stringify(id)+']')) delete state.botDeliveryLedger[key]
      }
      for (const page of state.pages) {
        const removed=new Set(page.nodes.filter(n=>n.resourceType==='feishu-bot' && n.botId===id).map(n=>n.id))
        page.nodes=page.nodes.filter(n=>!removed.has(n.id))
        for (const n of page.nodes) if (n.downstreamIds) n.downstreamIds=n.downstreamIds.filter(key=>!removed.has(key))
      }
    } else {
      const config=prepare(data,state)
      const {bot,secret}=config
      const test=tested.get(fingerprint(config))
      if (test) { Object.assign(bot,test); tested.delete(fingerprint(config)) }
      const index=targets.findIndex(b=>b.id===bot.id)
      if (index>=0 && !data.botId && !data.id) throw Error('机器人已存在')
      if (index===-1) targets.push(bot)
      else targets[index]=bot
      // Validate the graph before committing the private credential file. Notification
      // sinks never modify task inputs or require an Orca selection update.
      if (data.connectToTaskId || data.placeOnCanvas===true || data.offset) {
        const page=state.pages.find(p=>p.id===(data.pageId || state.activePageId))
        if (!page) throw Error('目标工作区不存在，请重新选择')
        mutateResources(page,'addResourceNode',{
          resourceType:'feishu-bot',botId:bot.id,offset:data.offset,
          connectToTaskId:data.connectToTaskId,connectDirection:'downstream'
        },uid,null,state.deployTargets,targets)
      }
      secrets[bot.id]=secret
      for (const p of state.pages) for (const n of p.nodes) if (n.resourceType==='feishu-bot' && n.botId===bot.id) n.title=bot.name
    }
    store(file,secrets)
    return state
  }

  async function test(data) {
    const config=prepare(data)
    const status=await deliver(fetcher,config.bot,config.secret,{type:'test'})
    const key=fingerprint(config)
    tested.set(key,status)
    if (tested.size>50) tested.delete(tested.keys().next().value)
    if (data.botId) {
      const saved=prepare({botId:data.botId})
      if (key===fingerprint(saved)) {
        save(s=>{Object.assign(s.botTargets.find(b=>b.id===data.botId),status);return s})
        changed()
      }
    }
    if (status.lastError) throw Error(status.lastError)
    return status
  }

  async function evaluateBotNotifications(snapshot) {
    const state=read(), previous=state.botDeliveryLedger || {}, next={}, jobs=[]
    for (const observation of observations(snapshot)) {
      const {key,node,bot,active,version,blocked,failed,question,missing,files}=observation
      const old=previous[key]
      if (missing) { if (old) next[key]=old; continue }
      const cursor=next[key]={...old,version,question,files,active:active || Boolean(old?.active && blocked)}
      if (!old) continue
      let type
      if (question && question!==old.lastQuestion && question!==old.question && bot.notifyOnQuestion) type='question'
      if (question) cursor.lastQuestion=question
      if (failed) cursor.active=false
      if (active || blocked) cursor.version=old.version
      if (!active && !blocked && !failed && node.liveState==='done' && (old.active || old.version!==version) && bot.notifyOnDone) type='done'
      if (active || blocked) cursor.files=old.files
      if (!type) continue
      const deliveryId=hash([key,type,type==='question'?question:version,(old.sequence || 0)+1])
      Object.assign(cursor,{deliveryId,sequence:(old.sequence||0)+1,status:'sending'})
      jobs.push({...observation,type,deliveryId,files:files.filter(f=>!old.files.includes(f))})
    }
    if (JSON.stringify(previous)===JSON.stringify(next)) return
    // Claim before starting I/O. Never retry an uncertain or interrupted request on heartbeat.
    save(s=>{s.botDeliveryLedger=next;return s})
    await Promise.all(jobs.map(async job=>{
      const secrets=load(file),secret=secrets[job.bot.id]
      const result=await deliver(fetcher,job.bot,secret,job)
      const state=read()
      if (state.botDeliveryLedger?.[job.key]?.deliveryId!==job.deliveryId ||
          hash(load(file)[job.bot.id] || null)!==hash(secret || null)) return
      save(s=>{
        s.botDeliveryLedger[job.key].status=result.lastError===unknown?'unconfirmed':result.status
        const bot=s.botTargets.find(b=>b.id===job.bot.id)
        if (bot) Object.assign(bot,result)
        return s
      })
      tested.delete(fingerprint({bot:job.bot,secret}))
      changed()
    }))
  }
  return {mutate,test,evaluateBotNotifications}
}
