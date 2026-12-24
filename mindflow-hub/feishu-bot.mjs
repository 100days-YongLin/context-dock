import {parentIds} from './parents.mjs'
import fs from 'node:fs'
import { webhookSource, botPreset } from './context.mjs'
import { exclusiveInbox, mutateResources, resolveNodeTeam } from './team.mjs'
import {posix as path} from 'node:path'
import crypto from 'node:crypto'
import {isDirectSid} from './direct-store.mjs'

export const DEFAULT_BOT_PRESET=botPreset()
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
  return (state.botTargets || []).map(bot=>{
    const {id,name,mode,presetPrompt,maskedToken,hasSignSecret,appId,chatId,notifyOnDone,notifyOnQuestion,status,lastSentAt,lastError}=bot
    const inboxEnabled=Boolean(inboxRoute(state,bot))
    return {id,name,mode,presetPrompt:botPreset(presetPrompt),maskedToken,hasSignSecret,appId,chatId,notifyOnDone,notifyOnQuestion,status,lastSentAt,lastError,
      inboxEnabled,inboxMode:bot.inboxMode==='mindflow'?'mindflow':'text',allowedOpenIds:inboxEnabled?[...bot.allowedOpenIds]:[],
      ...inboxPolicy(bot)}
  })
}

const identifier=(value,pattern)=>typeof value==='string' && pattern.test(value)
const members=list=>Array.isArray(list) && list.length>0 &&
  list.every(id=>identifier(id,/^ou_[a-zA-Z0-9_-]{1,147}$/)) && new Set(list).size===list.length
// Omit both fields on legacy routes so existing private grants remain valid.
function inboxPolicy(bot) {
  return bot.executionPolicy==='runner-only'
    ? {executionPolicy:'runner-only',allowAllMembers:bot.allowAllMembers===true} : {}
}
function validPolicy(bot) {
  if (bot.executionPolicy===undefined) return bot.allowAllMembers===undefined || bot.allowAllMembers===false
  return bot.executionPolicy==='runner-only' && bot.inboxMode==='mindflow' &&
    typeof bot.allowAllMembers==='boolean' && !!trim(bot.presetPrompt) && bot.presetPrompt===botPreset(bot.presetPrompt)
}
const inboxConfig=b=>b.mode==='app' && b.inboxEnabled===true && validPolicy(b) && identifier(b.appId,/^[\w.-]{1,150}$/) &&
  (b.inboxMode===undefined || b.inboxMode==='text' || b.inboxMode==='mindflow') &&
  identifier(b.chatId,/^oc_[a-zA-Z0-9_-]{1,147}$/) && members(b.allowedOpenIds)

function inboxTask(n) {
  return n && (!n.kind || n.kind==='task') && n.runtime==='direct' && n.agent==='codex' &&
    identifier(n.host,/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/) && !['auto','local'].includes(n.host) &&
    (!n.orcaSessionId || isDirectSid(n.orcaSessionId)) && (!n.launchedAgent || n.launchedAgent==='codex') &&
    [n.sessionHost,n.launchedHost].every(host=>!host || host===n.host) &&
    !n.executionTarget && !n.executionPending && !n.executionUnconfirmed && !n.handoffFrom && !n.planId && !n.parentPlanId &&
    !n.archived && !n.hidden && !n.readOnly
}

function taskScope(state,page,node) {
  const workDir=node.workDir || page.workDir
  const owner=node.workDir ? node.workDirHost : page.projectHost
  if (typeof workDir!=='string' || !path.isAbsolute(workDir) || workDir==='/' ||
      workDir.trim()!==workDir || /[\x00-\x1f\x7f]/.test(workDir) || path.normalize(workDir)!==workDir ||
      owner && owner!==node.host || node.executionAttempt || node.sessionBlocked ||
      [node.accessLimit,node.accessMode].some(v=>v!==undefined && v!=='default')) return
  if (node.orcaSessionId && state.pages.some(p=>p.nodes.some(n=>n!==node && n.orcaSessionId===node.orcaSessionId))) return
  return {inboxMode:'mindflow',workDir,sessionId:node.orcaSessionId || '',accessLimit:node.accessLimit || ''}
}

function inboxRoute(state,bot) {
  if (!inboxConfig(bot)) return
  let route
  for (const page of state.pages || []) {
    for (const resource of page.nodes) {
      if (resource.kind!=='resource' || resource.resourceType!=='feishu-bot' || resource.botId!==bot.id) continue
      for (const node of page.nodes) {
        if (!Array.isArray(node.upstreamIds) || !node.upstreamIds.includes(resource.id)) continue
        if (route || page.archived || !inboxTask(node) || ![page.id,node.id,resource.id].every(id=>trim(id) && trim(id)===id) ||
            state.pages.filter(p=>p.id===page.id).length!==1 ||
            [node.id,resource.id].some(id=>page.nodes.filter(n=>n.id===id).length!==1)) return
        route={pageId:page.id,nodeId:node.id,resourceId:resource.id,host:node.host}
        if (!exclusiveInbox(page,node,bot,state.botTargets)) return
        if (bot.inboxMode==='mindflow') {
          const scope=taskScope(state,page,node)
          if (!scope) return
          Object.assign(route,scope)
          // Domain-separate dedicated consent from grants issued for general sessions.
          if (bot.executionPolicy==='runner-only') Object.assign(route,inboxPolicy(bot),{confirmRunnerOnly:true})
        }
      }
    }
  }
  return route
}

// Keep the original text grant byte-for-byte. Only the confirmed deep route
// carries the additional scope, so toggling a public mode cannot upgrade it.
const grant=(bot,route)=>hash([bot.id,bot.appId,bot.chatId,bot.allowedOpenIds,botPreset(bot.presetPrompt),route])
const firstLaunch=new WeakMap()

function privateGrants(file) {
  try { return load(file) } catch { return }
}

export function inboxBindings(state,file) {
  const routes=new Map()
  let secrets
  for (const bot of state.botTargets || []) {
    const route=inboxRoute(state,bot)
    if (!route || state.botTargets.filter(b=>b.id===bot.id).length!==1) continue
    secrets ??= privateGrants(file)
    if (!secrets) return []
    const secret=secrets?.[bot.id]
    if (!trim(secret?.appSecret) || secret.inboxGrant!==grant(bot,route)) continue
    const {id,appId,chatId,allowedOpenIds,presetPrompt}=bot
    const key=JSON.stringify([appId,chatId])
    const binding={id,appId,appSecret:secret.appSecret,chatId,inboxMode:bot.inboxMode ?? 'text',
      pageId:route.pageId,nodeId:route.nodeId,allowedOpenIds:[...allowedOpenIds],presetPrompt:botPreset(presetPrompt),...inboxPolicy(bot)}
    if (route.inboxMode==='mindflow' && !route.executionPolicy && !route.sessionId)
      firstLaunch.set(binding,{file,id,prior:secret.inboxGrant,appSecret:secret.appSecret})
    routes.set(key,routes.has(key)?null:binding)
  }
  return [...routes.values()].filter(Boolean)
}

// Called only by the Hub after a confirmed first launch, never by snapshot
// hydration. An edited graph or a serialized binding is not a launch receipt.
export function pinInboxSession(state,file,binding,sid) {
  const pin=firstLaunch.get(binding)
  if (!pin || pin.file!==file || !isDirectSid(sid)) return false
  const bots=state.botTargets?.filter(b=>b.id===pin.id)
  if (bots?.length!==1) return false
  const [bot]=bots,route=inboxRoute(state,bot)
  if (route?.sessionId!==sid || grant(bot,{...route,sessionId:''})!==pin.prior) return false
  const secrets=privateGrants(file),secret=secrets?.[pin.id]
  if (secret?.inboxGrant!==pin.prior || secret.appSecret!==pin.appSecret) return false
  firstLaunch.delete(binding)
  secret.inboxGrant=grant(bot,route)
  store(file,secrets)
  return true
}

function load(file) {
  // Apply the same check before an unrelated save can copy an untrusted
  // grant into a fresh 0600 file. Validate the opened descriptor itself.
  let fd
  try {
    fd=fs.openSync(file,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    const stat=fs.fstatSync(fd)
    if (!stat.isFile() || stat.nlink!==1 || ![0o400,0o600].includes(stat.mode&0o7777) ||
        process.getuid && stat.uid!==process.getuid()) throw Error()
    const secrets=JSON.parse(fs.readFileSync(fd,'utf8'))
    if (!secrets || typeof secrets!=='object' || Array.isArray(secrets)) throw Error()
    return secrets
  } catch (err) {
    if (err.code==='ENOENT') return {}
    throw Error('机器人凭据无法读取')
  } finally { if (fd!==undefined) fs.closeSync(fd) }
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

const privateValues=secret=>[secret.webhookUrl,secret.webhookUrl?.split('/').pop(),secret.signSecret,secret.appSecret].filter(Boolean)
function configure(data,old,prior={},otherSecrets=[]) {
  const name=trim(data.name ?? old?.name)
  const mode=data.mode || old?.mode || 'webhook'
  if (!name || name.length>40 || /[\r\n]|https?:\/\//i.test(name)) throw Error('请填写 1 至 40 字的群名称，不要填写链接')
  const id=old?.id || (/^bot_[0-9a-f]{32}$/.test(data.createId)?data.createId:'bot_'+crypto.randomUUID())
  const bot={id,name,mode,presetPrompt:botPreset(data.presetPrompt ?? old?.presetPrompt),notifyOnDone:(data.notifyOnDone ?? old?.notifyOnDone)!==false,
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
  if (data.inboxEnabled!==undefined && typeof data.inboxEnabled!=='boolean') throw Error('入口开关无效')
  if (data.inboxMode!==undefined && !['text','mindflow'].includes(data.inboxMode)) throw Error('群入口模式无效')
  bot.inboxEnabled=data.inboxEnabled ?? (old?.inboxEnabled===true && mode==='app')
  bot.inboxMode=bot.inboxEnabled ? data.inboxMode ?? old?.inboxMode ?? 'text' : 'text'
  if (data.executionPolicy!==undefined && !['','runner-only'].includes(data.executionPolicy))
    throw Error('群入口执行策略无效')
  if (data.allowAllMembers!==undefined && typeof data.allowAllMembers!=='boolean')
    throw Error('全群授权开关无效')
  if (old?.executionPolicy==='runner-only' && data.inboxEnabled!==false &&
      (data.executionPolicy!=='runner-only' || data.allowAllMembers===undefined))
    throw Error('Runner 入口不可直接切换，请先停用解绑并重新配置')
  if (data.executionPolicy==='runner-only') {
    // Never send both confirmations. Older Hubs only understand the general one.
    if (data.inboxEnabled!==true || data.inboxMode!=='mindflow' ||
        data.confirmRunnerOnly!==true || data.confirmMindflow===true)
      throw Error('请单独确认 Runner 受限执行权限')
    if (!trim(data.presetPrompt) || trim(data.presetPrompt).length>400 || bot.presetPrompt===DEFAULT_BOT_PRESET)
      throw Error('请填写 1 至 400 字的 Runner 固定职责')
    Object.assign(bot,inboxPolicy(data))
  } else if (data.allowAllMembers===true || data.confirmRunnerOnly===true)
    throw Error('仅 Runner 专属入口可确认受限执行或开放全群')
  bot.allowedOpenIds=[]
  if (bot.inboxEnabled) {
    const ids=data.allowedOpenIds ?? (data.inboxEnabled===undefined?old?.allowedOpenIds:undefined)
    if (!Array.isArray(ids)) throw Error('请明确指定入口成员白名单')
    bot.allowedOpenIds=[...new Set(ids)]
    if (!inboxConfig(bot)) throw Error('入口仅支持飞书应用、单个群 chat_id 和非空成员 open_id 白名单')
    if (bot.allowAllMembers && old?.inboxEnabled && old.appId===bot.appId && old.chatId===bot.chatId &&
        old.allowedOpenIds?.some(id=>!bot.allowedOpenIds.includes(id)))
      throw Error('全群开放时请保留原白名单，供回退使用')
    if (old && old.appId!==bot.appId && !trim(data.appSecret)) throw Error('更换入口应用需重新填写密钥')
  }
  const sensitive=[...privateValues(secret),...otherSecrets]
  if (/open-apis\/bot\/v2\/hook\//i.test(bot.presetPrompt) || /\b(?:signSecret|appSecret|hookToken)\b/i.test(bot.presetPrompt)) throw Error('群汇报规范不能包含机器人地址或凭据')
  if ([id,name,bot.appId,bot.chatId,bot.presetPrompt,...bot.allowedOpenIds].some(v=>sensitive.some(s=>v===s || (s.length>=6 && v.includes(s))))) throw Error('公开字段不能包含机器人凭据')
  if (old && old.mode===mode && old.appId===bot.appId && old.chatId===bot.chatId && hash(privateValues(prior))===hash(privateValues(secret))) {
    Object.assign(bot,{status:old.status,lastSentAt:old.lastSentAt,lastError:old.lastError})
  }
  return {bot,secret}
}

function redact(value,secret={}) {
  let text=String(value || '')
  for (const v of secret.values || privateValues(secret)) {
    if (v) text=text.replaceAll(v,'[已隐藏]')
  }
  text=text.replace(/https?:\/\/\S+\/hook\/\S+|(?:bearer|token|secret|password|api[_ -]?key|密钥|密码)\s*[:=：]?\s*\S+|\b[\w-]{32,}\b/gi,'[已隐藏]')
    .replace(/(?:~?\/)(?:Users|home|var|tmp)\/\S+/g,'[路径]')
    .replace(/<[^>]*>/g,'').replace(/!?\[([^\]]*)\]\([^)]*\)/g,'$1')
    .replace(/(?:汇报|报告)?(?:\*\*)?老板(?:\*\*)?[，,：:！!。 \t]*/g,'').replace(/[ \t]+/g,' ').trim()
  for (const label of secret.metadata || []) {
    if (!label || label==='auto' || label==='local') continue
    const escaped=label.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
    text=text.replace(new RegExp('(?<![\\w-])'+escaped+'(?![\\w-])','gi'),'')
  }
  return text.replace(/^[ ·•]+$/gm,'').trim()
}

function reportLines(raw,secret) {
  const text=redact(raw,secret).replace(/```[\s\S]*?(?:```|$)/g,'\n')
  const lines=[]
  for (const line of text.split(/\r?\n/)) {
    if (line.includes('|')) continue
    const content=line.replace(/^(?:\s*(?:>|#{1,6}|[-*•](?=\s)|\d+[.)、]))+\s*/,'')
      .replace(/\*\*([^*]+)\*\*/g,(_,part)=>'**'+part.trim()+'**')
      .replace(/^(?:(?:好的|收到|明白|您好|你好)[，,：:！!。\s]*)+/,'')
      .replace(/^(?:\*\*)?(?:已(?:经)?(?:发送|推送|同步|发)(?:至|到|给)?[^。！？!；]*?(?:飞书|机器人|群)[^。！？!；*]*|已(?:发送|推送)(?:至|到)?$|发送成功)(?:\*\*)?[。！？!；\s>]*/,'')
      .trim()
    if (content && !/^[*，,。！!\s]+$/.test(content)) lines.push(content)
  }
  return lines
}

export function cleanConclusionForTeam(raw,secret={}) {
  const lines=reportLines(raw,secret)
  const result=[]
  let sentences=0
  for (const line of lines) {
    if (result.length===2 || sentences===3) break
    const parts=line.match(/[^。！？；!?]+(?:[。！？；!?]+(?:\*\*)?|$)/g) || []
    let paragraph=''
    for (const part of parts) {
      if (sentences===3 || result.join('\n').length+paragraph.length+part.length>219) break
      paragraph+=part
      sentences++
    }
    if (paragraph) {
      if ((paragraph.match(/\*\*/g) || []).length%2) paragraph+='**'
      result.push(paragraph.trim())
    }
    if (paragraph.length<line.length && result.length) return result.join('\n')+'…'
  }
  return result.join('\n')
}

function cardFor(event,bot,secret) {
  const {page,node,type}=event
  const question=type==='question',test=type==='test',failure=type==='failure'
  secret={...secret,metadata:[node?.model,node?.launchedModel,node?.sessionHost,node?.host]}
  const plain=value=>redact(value,secret).replace(/[|`*#>\r\n]/g,' ').trim()
  const name=plain(node?.title) || '任务'
  const title=failure?name+' · 执行失败':test?'连接验证 · '+plain(bot.name):question?name+' · 待确认事项':
    plain(event.headline) || name+' · 结论汇报'
  const conclusion=failure?(cleanConclusionForTeam(node.lastError,secret) || '当前回合执行失败，请返回 MindFlow 查看详情。'):test?'这是一条 MindFlow 连接测试消息。':question?
    cleanConclusionForTeam(node.pendingQuestionTitle,secret) || '有新的问题等待确认。':
    cleanConclusionForTeam(event.conclusion ?? node.lastAssistantMessage,secret)
  if (!conclusion) return null
  const points=question?['请返回 MindFlow 选择答案。']:Array.isArray(event.highlights)?
    event.highlights.map(item=>cleanConclusionForTeam(item,secret)).filter(Boolean).slice(0,3):[]
  const content=[conclusion,...points.map(s=>'• '+s)].join('\n')
  const files=[...new Set((event.files || []).map(plain).filter(Boolean))]
  const note=test?'MindFlow · 连接测试':[plain(page.title),name,files.length?'产出 '+files.slice(0,3).join('、'):''].filter(Boolean).join(' · ')
  return {
    config:{wide_screen_mode:true},
    header:{template:failure?'red':test?'wathet':question?'orange':'turquoise',title:{tag:'plain_text',content:title.slice(0,180)}},
    elements:[{tag:'div',text:{tag:'lark_md',content}},{tag:'note',elements:[{tag:'plain_text',content:note.slice(0,500)}]}]
  }
}

const outputKey=o=>hash([o.id,o.filePath,o.title,o.summary])
const outputName=o=>String(o.filePath || o.title || '').split(/[\\/]/).pop()
function completionEvent(page,node,outputs,secret,{preview=false}={}) {
  if (preview && cleanConclusionForTeam(node.lastAssistantMessage,secret)) return {type:'done',page,node,files:[]}
  const output=outputs.findLast(o=>trim(o.summary) && cleanConclusionForTeam(o.summary,secret))
  const title=trim(output?.title)
  const headline=/\.[a-z0-9]{1,10}$|[\\/]/i.test(title)?'':title
  const files=preview?(output?[outputName(output)]:[]):outputs.map(outputName)
  return {type:'done',page,node,headline,conclusion:output?.summary,files}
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
    const card=event.card || cardFor(event,bot,secret)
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
  const bots=new Map((snapshot.botTargets || []).map(b=>[b.id,b]))
  const result=[]
  for (const page of snapshot.pages) {
    const children=new Map(),bindings=new Map()
    for (const n of page.nodes) {
      if (n.kind==='resource') {
        if (n.resourceType==='feishu-bot') bindings.set(n.id,bots.get(n.botId))
        continue
      }
      for (const id of parentIds(n)) {
        if (!children.has(id)) children.set(id,[])
        children.get(id).push(n)
      }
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
        failed ||= [n.liveState,n.planStepState].some(v=>['error','failed','cancelled','aborted','stopped','interrupted'].includes(v))
        const content=trim(n.lastAssistantMessage).replace(/\s+/gu,'') || session?.messageVersion || ''
        const clock=Number(session?.lastActivityAt || session?.updatedAt)
        const done=n.planStepState==='done'
        const legacy=n.orcaSessionId || n.lastAssistantMessage || done
          ? [n.id,n.orcaSessionId,session?.messageVersion || n.lastAssistantMessage || '',done] : null
        versions.push({id:n.id,sid:n.orcaSessionId,content,done,legacy,
          clock:Number.isFinite(clock) && clock>0?clock:0})
      }
      const files=(node.outputs || []).map(outputName).filter(Boolean)
      const outputKeys=(node.outputs || []).map(outputKey)
      versions.sort((a,b)=>a.id.localeCompare(b.id))
      const binding=hash(versions.map(v=>[v.id,v.sid]))
      // Preserve the pre-upgrade cursor too, so rolling back doesn't replay every report.
      const version=hash(versions.map(v=>v.legacy).filter(Boolean))
      const signature=hash(versions.map(v=>[v.id,v.content,v.done]))
      const clocks=versions.map(v=>v.clock)
      for (const bot of targets) result.push({page,node,bot,active,blocked,failed,missing,files,outputKeys,
        key:JSON.stringify([page.id,node.id,bot.id]),binding,version,signature,clocks,
        question:node.hasPendingQuestion?node.pendingQuestionKey || '':''})
    }
  }
  return result
}

export function createBotService({file,read,save,changed=()=>{},fetcher=globalThis.fetch,settleMs=0,now=Date.now}) {
  const tested=new Map()
  const fingerprint=({bot,secret})=>hash([bot.mode,bot.appId,bot.chatId,secret])
  // Never forward another configured destination's credentials in a report.
  const redactions=secrets=>Object.values(secrets).flatMap(privateValues).sort((a,b)=>b.length-a.length)
  function prepare(data,state=read()) {
    const id=data.botId || data.id
    const old=id && state.botTargets?.find(b=>b.id===id)
    if (id && !old) throw Error('机器人已移除')
    const secrets=load(file)
    return configure(data,old,old?secrets[old.id]:undefined,redactions(secrets))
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
        for (const n of page.nodes) for (const field of ['upstreamIds','downstreamIds'])
          if (n[field]) n[field]=n[field].filter(key=>!removed.has(key))
      }
    } else {
      const config=prepare(data,state)
      const {bot,secret}=config
      const test=tested.get(fingerprint(config))
      if (test) { Object.assign(bot,test); tested.delete(fingerprint(config)) }
      const index=targets.findIndex(b=>b.id===bot.id)
      if (index>=0 && !data.botId && !data.id) throw Error('机器人已存在')
      const enable=data.inboxEnabled===true,upstream=data.connectDirection==='upstream'
      if (bot.executionPolicy!=='runner-only' &&
          (bot.inboxMode==='mindflow' || data.inboxMode==='mindflow' && data.inboxEnabled!==false) &&
          (!enable || data.inboxMode!=='mindflow' || data.confirmMindflow!==true))
        throw Error('请明确确认群成员将共享该任务的上下文和执行权限')
      if (enable && (data.connectDirection!=='upstream' || !trim(data.connectToTaskId)) ||
          upstream && data.inboxEnabled===undefined) throw Error('请明确启用入口并指定唯一上游任务')
      if (enable) for (const other of targets) {
        if (other.id===bot.id || other.appId!==bot.appId || !inboxRoute(state,other)) continue
        if (other.chatId===bot.chatId) throw Error('同一应用在该群已绑定入口，请先解除原绑定')
        if (secrets[other.id]?.appSecret!==secret.appSecret) throw Error('同一应用的凭据不一致，请核对其他群的入口')
      }
      if (bot.inboxEnabled && !enable) {
        const route=inboxRoute(state,bot)
        if (!route || grant(bot,route)!==secrets[bot.id]?.inboxGrant || secret.appSecret!==secrets[bot.id]?.appSecret)
          throw Error('请重新核对并明确授权机器人上游入口')
        secret.inboxGrant=secrets[bot.id].inboxGrant
      }
      // Validate the graph before committing the private credential file. Notification
      // sinks never modify task inputs or require an Orca selection update.
      if ((!upstream || enable) && (data.connectToTaskId || data.placeOnCanvas===true || data.offset)) {
        const page=state.pages.find(p=>p.id===(data.pageId || state.activePageId))
        if (!page) throw Error('目标工作区不存在，请重新选择')
        if (enable) {
          const tasks=page.nodes.filter(n=>n.id===data.connectToTaskId)
          if (page.archived || tasks.length!==1 || !inboxTask(tasks[0])) throw Error('入口仅支持已明确指定执行机的 Codex 直连任务')
          if (bot.inboxMode==='mindflow' && !taskScope(state,page,tasks[0]))
            throw Error('请核对专属任务的执行机、工作目录和权限，不能开放完全访问')
          for (const p of state.pages) for (const r of p.nodes) {
            if (r.resourceType==='feishu-bot' && r.botId===bot.id &&
                p.nodes.some(n=>n.upstreamIds?.includes(r.id) && (p!==page || n!==tasks[0])))
              throw Error('机器人只能绑定一个上游任务，请先解除原绑定')
          }
        }
        mutateResources(page,'addResourceNode',{
          resourceType:'feishu-bot',botId:bot.id,offset:data.offset,
          connectToTaskId:data.connectToTaskId,connectDirection:enable?'upstream':'downstream'
        },uid,null,state.deployTargets,[...targets.filter(b=>b.id!==bot.id),bot],enable?bot:undefined)
        if (enable) {
          const route=inboxRoute(state,bot)
          if (!route || route.pageId!==page.id || route.nodeId!==data.connectToTaskId)
            throw Error('机器人只能绑定一个上游任务，请先解除原绑定')
          secret.inboxGrant=grant(bot,route)
        }
      }
      if (!bot.inboxEnabled && targets[index]?.inboxEnabled) for (const page of state.pages) {
        const ids=new Set(page.nodes.filter(n=>n.resourceType==='feishu-bot' && n.botId===bot.id).map(n=>n.id))
        for (const n of page.nodes) if (n.upstreamIds) n.upstreamIds=n.upstreamIds.filter(id=>!ids.has(id))
      }
      if (index===-1) targets.push(bot)
      else targets[index]=bot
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

  function preview({pageId,taskId,nodeId,botId},snapshot=read()) {
    const id=taskId || nodeId
    const pages=snapshot.pages.filter(p=>!pageId || p.id===pageId)
    if (!id && botId && pageId) pages.push(...snapshot.pages.filter(p=>p.id!==pageId))
    const source=pages.flatMap(page=>page.nodes.filter(n=>n.kind!=='resource' && (id?n.id===id:
      botId && page.nodes.some(r=>r.botId===botId && n.downstreamIds?.includes(r.id)))).map(node=>({page,node})))[0]
    const secret={values:redactions(load(file))}
    const event=source && completionEvent(source.page,source.node,source.node.outputs || [],secret,{preview:true})
    const example={type:'done',page:{title:'示例项目'},node:{title:'服务压测'},
      conclusion:'老板，压测完成。 **建议生产环境限流 5 QPS，极限吞吐约 6 QPS。 **\n| 请求速率 | 成功率 |\n|---|---|'}
    const card=event && cardFor(event,null,secret)
    return {card:card || cardFor(example,null,secret),sample:!card}
  }

  async function deliverClaim(job,secret) {
    const result=await deliver(fetcher,job.bot,secret,job)
    const state=read()
    if (state.botDeliveryLedger?.[job.key]?.deliveryId===job.deliveryId &&
        hash(load(file)[job.bot.id] || null)===hash(secret || null)) {
      save(s=>{
        s.botDeliveryLedger[job.key].status=result.lastError===unknown?'unconfirmed':result.status
        const bot=s.botTargets.find(b=>b.id===job.bot.id)
        if (bot) Object.assign(bot,result)
        return s
      })
      tested.delete(fingerprint({bot:job.bot,secret}))
      changed()
    }
    return result
  }

  function markSuppressed(ledger,bindings,at,stopped=false) {
    for (const binding of bindings) {
      const cursor=ledger[binding.key] ??= {}
      // Local MCP may only have the raw graph. Keep the last observed live version
      // so a stale, idle heartbeat cannot consume this turn's suppression.
      const version=binding.node.liveState?binding.version:cursor.version ?? binding.version
      Object.assign(cursor,{version,files:binding.files,outputKeys:binding.outputKeys,
        active:stopped || binding.active || Boolean(cursor.active),manualTurnSuppression:true,lastManualAt:at})
      if (stopped) cursor.stoppedTurn=true
      delete cursor.candidateVersion
      delete cursor.candidateAt
    }
  }

  function suppressTurn({pageId,nodeId},snapshot=read()) {
    const bindings=observations(snapshot).filter(o=>o.page.id===pageId && o.node.id===nodeId)
    if (bindings.length) save(state=>{
      markSuppressed(state.botDeliveryLedger ??= {},bindings,now(),true)
      return state
    })
  }

  // A fast follow-up can complete between heartbeats, without an observed working state.
  function beginTurn({pageId,nodeId},state=read()) {
    const keys=(state.botTargets || []).map(bot=>JSON.stringify([pageId,nodeId,bot.id]))
      .filter(key=>state.botDeliveryLedger?.[key]?.stoppedTurn)
    if (keys.length) save(s=>{
      for (const key of keys) {
        const cursor=s.botDeliveryLedger[key]
        delete cursor.stoppedTurn
        delete cursor.manualTurnSuppression
        delete cursor.manualHash
        cursor.active=false
      }
      return s
    })
  }

  async function sendManual(data,snapshot=read()) {
    const {pageId,nodeId,parentSessionId,headline,highlights,conclusion}=data
    const workDir=data.workDir || data.cwd
    if (!nodeId && !parentSessionId && workDir) {
      const roots=snapshot.pages.filter(p=>p.workDir===workDir).flatMap(p=>p.nodes.filter(n=>!n.parentId && n.kind!=='resource'))
      if (roots.length!==1) throw Error('无法唯一定位任务，请提供 nodeId 或 parentSessionId')
    }
    const team=resolveNodeTeam(snapshot,{pageId,nodeId,parentSessionId,workDir})
    if (!team || (nodeId && team.selfNode.id!==nodeId) ||
        (parentSessionId && team.selfNode.orcaSessionId!==trim(parentSessionId).replace(/^orca_session_id:/i,''))) {
      throw Error('任务或会话不匹配，请核对当前任务')
    }
    const bindings=observations(snapshot).filter(o=>o.page.id===team.page.id && o.node.id===team.selfNode.id)
    if (!bindings.length) throw Error('请先在画布连接下游飞书机器人')
    const id=trim(data.botId),name=trim(data.botName)
    if ((data.botId!=null && !id) || (data.botName!=null && !name)) throw Error('请指定有效的机器人名称或 ID')
    const matches=bindings.filter(({bot})=>(!id || bot.id===id) && (!name || bot.name===name))
    if (matches.length!==1) throw Error('请指定唯一的已连接机器人名称或 ID，可选：'+bindings.map(o=>o.bot.name).join('、'))
    const selected=matches[0],{key,bot}=selected
    const secrets=load(file),secret=secrets[bot.id]
    if (!secret) throw Error('机器人配置失效')
    const card=cardFor({...selected,type:'manual',headline,conclusion:trim(conclusion),highlights,files:[]},bot,{values:redactions(secrets)})
    if (!card) throw Error('请填写有效的群汇报结论')
    const at=now(),deliveryId=crypto.randomUUID(),manualHash=hash(card)
    save(s=>{
      const ledger=s.botDeliveryLedger ??= {}
      if (ledger[key]?.manualTurnSuppression && ledger[key].manualHash===manualHash) throw Error('本轮已提交相同汇报，请勿重复发送')
      // An explicit destination supersedes automatic completion on every sibling bot.
      markSuppressed(ledger,bindings,at)
      Object.assign(ledger[key],{deliveryId,manualHash,status:'sending'})
      return s
    })
    const result=await deliverClaim({bot,key,deliveryId,card},secret)
    if (result.lastError) throw Error(result.lastError)
    return {botId:bot.id,botName:bot.name,status:'sent'}
  }

  async function evaluateBotNotifications(snapshot) {
    const previous=read().botDeliveryLedger || {},next={},jobs=[]
    const at=now()
    let secrets,protectedFields
    for (const observation of observations(snapshot)) {
      const {key,node,bot,active,binding,version,signature,clocks,blocked,failed,question,missing,files,outputKeys}=observation
      let old=previous[key]
      if (missing) {
        if (old || active) {
          next[key]={...old,...(active && {active:true})}
          delete next[key].candidateAt
          delete next[key].candidateVersion
        }
        continue
      }
      // The offline converter also protects unpatched Hubs. Only remove the
      // synthetic guard, never a real manual delivery or stop.
      if (old?.migrationBaseline) {
        old={...old}
        delete old.migrationBaseline
        if (!old.manualHash && !old.stoppedTurn) delete old.manualTurnSuppression
      }
      const reset=old?.binding!==binding || !old.signature
      const prior=reset?[]:old.clocks || []
      const recent=reset?[]:old.recent || [old.signature]
      const stale=clocks.some((v,i)=>v && v<prior[i])
      if (stale && !failed && !question) {
        next[key]=old
        continue
      }
      const cursor=next[key]={...old,binding,version,signature,question,files,outputKeys,
        clocks:clocks.map((v,i)=>v || prior[i] || 0),
        recent:[signature,...recent.filter(v=>v!==signature)].slice(0,16),
        active:active || Boolean(old?.active && blocked)}
      const failure=node.liveState==='failed' ? (node.failureKey || hash([node.orcaSessionId,node.lastError])) : ''
      cursor.failure=failure || old?.failure || ''
      if (!old) continue
      delete cursor.candidateAt
      delete cursor.candidateVersion
      // Absorb stopped replies even if a paused queue still holds messages.
      // Keep absorbing trailing text until a new active turn is observed.
      if (old.stoppedTurn) {
        if (!active && (failed || ['done','idle'].includes(node.liveState))) {
          cursor.active=false
          cursor.stoppedTurn='settled'
          delete cursor.manualTurnSuppression
          delete cursor.manualHash
          continue
        }
        if (active && old.stoppedTurn==='settled') delete cursor.stoppedTurn
        else continue
      }
      // Seed historical failures silently on upgrade, even with a pending queue.
      let type
      if (failure && failure!==old.failure && old.failure!==undefined && bot.notifyOnDone!==false) type='failure'
      if (!failure && question && question!==old.lastQuestion && question!==old.question && bot.notifyOnQuestion!==false) type='question'
      if (question) cursor.lastQuestion=question
      const done=!active && !blocked && !failed && node.liveState==='done'
      // Old cursors folded the SID and raw assistant text into one opaque hash.
      // Seed idle upgrades and changed subtrees silently. A real active edge
      // always wins, including equal replies and completion across restart.
      const advanced=clocks.some((v,i)=>prior[i] && v>prior[i])
      const replay=!advanced && recent.includes(signature)
      const candidate=done && (old.active || (!reset && old.signature!==signature && !replay))
      if (done && old.manualTurnSuppression && !candidate) continue
      const pending=candidate && (bot.notifyOnDone!==false || old.manualTurnSuppression)
      if (pending && settleMs>0) {
        const candidateAt=old.candidateVersion===signature?old.candidateAt:at
        if (at-candidateAt<settleMs) Object.assign(cursor,{candidateVersion:signature,candidateAt})
      }
      if (active || blocked || cursor.candidateVersion) {
        Object.assign(cursor,{version:old.version,files:old.files,outputKeys:old.outputKeys,
          binding:old.binding,signature:old.signature,clocks:old.clocks,recent:old.recent})
        if (cursor.candidateVersion) cursor.active=old.active
      }
      if (failed || (done && !cursor.candidateVersion)) {
        cursor.active=false
        delete cursor.manualTurnSuppression
        delete cursor.manualHash
        if (pending && !old.manualTurnSuppression) type='done'
      }
      if (!type) continue
      secrets ??= load(file)
      protectedFields ??= {values:redactions(secrets)}
      const secret=secrets[bot.id]
      const fresh=(node.outputs || []).filter(o=>old.outputKeys?!old.outputKeys.includes(outputKey(o)):!old.files?.includes(outputName(o)))
      const event=type==='done'?completionEvent(observation.page,node,fresh,protectedFields):{...observation,type,files:[]}
      const card=cardFor(event,bot,protectedFields)
      if (!card) continue
      const deliveryId=hash([key,type,type==='question'?question:version,(old.sequence || 0)+1])
      Object.assign(cursor,{deliveryId,sequence:(old.sequence||0)+1,status:'sending'})
      jobs.push({key,bot,card,deliveryId,secret})
    }
    if (JSON.stringify(previous)===JSON.stringify(next)) return
    // Claim before starting I/O. Never retry an uncertain or interrupted request on heartbeat.
    save(s=>{s.botDeliveryLedger=next;return s})
    await Promise.all(jobs.map(job=>deliverClaim(job,job.secret)))
  }
  return {mutate,test,preview,sendManual,suppressTurn,beginTurn,evaluateBotNotifications}
}
