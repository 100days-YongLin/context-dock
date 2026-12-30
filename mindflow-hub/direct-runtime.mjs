import fs from 'node:fs'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {acquire,append,finish,historySnapshot,readGroupTurn,isDirectSid,listSessions,revision,transaction} from './direct-store.mjs'
import {unpackPrompt} from './prompt-decoder.mjs'
import {imageViewEntry,markMissingUploads} from './direct-image-view.mjs'
import {codexCommands} from './direct-command.mjs'
import {directCapabilities,runProvider} from './direct-provider.mjs'

export {isDirectSid,directCapabilities}
export {hasActiveDirectTasks} from './direct-store.mjs'

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
// Stable throughout a run, including questions and non-steerable phases.
// Neither the lock token nor a provider identifier leaves the executor.
const stopId=d=>d.active?.token ? hash(['stop',d.sid,d.active.token]) : undefined
const groupRequest=id=>typeof id==='string' && /^feishu:[a-f0-9]{64}$/.test(id)
export function feishuTurnResult(payload,owns) {
  const {orcaSessionId,requestId}=payload || {}
  if (!isDirectSid(orcaSessionId) || !groupRequest(requestId) || Object.keys(payload).length!==2)
    throw Object.assign(Error('飞书轮次查询参数无效'),{notSent:true})
  return {orcaSessionId,requestId,...readGroupTurn(orcaSessionId,hash(['direct',requestId]),owns)}
}

const running=new Map()
// Only the lease owner has the live stdio connection. Never persist or
// advertise provider thread/turn IDs, or infer steerability from "working".
const turns=new Map()
const refuseSteer=()=>Object.assign(Error('当前轮次不可插队，请刷新核对'),{notSent:true})
const uncertainSteer=()=>Error('插队结果未确认，请核对当前轮次，勿重复发送')
function steerable(d,turn) {
  return turn && !turn.pending && liveChannel(d,turn)
}
function liveChannel(d,turn) {
  return !turn.disabled && turn.available() &&
    d.agent===turn.agent && d.state==='working' && !d.pendingQuestion &&
    d.active?.token===turn.token && !d.active.stop && !d.active.answer &&
    d.providerId===turn.providerId && Date.now()<d.active.deadline
}

export async function directSteer({sid,expectedTurnId,node,text,requestId,signal,accessLimit,attachments,vaultDir}) {
  const turn=turns.get(sid)
  if (!turn || turn.id!==expectedTurnId || !node || node.agent!==turn.agent || node.orcaSessionId!==sid ||
      turn.nodeId && node.id!==turn.nodeId || signal?.aborted || turn.full && accessLimit==='default' ||
      typeof text!=='string' || !text.trim() || /^\s*\//.test(text) || text.includes('\0') ||
      typeof requestId!=='string' || !requestId || requestId.length>512) throw refuseSteer()
  const identity=['steer',sid,expectedTurnId,text]
  if (attachments) identity.push(attachments.identity)
  const key=hash(['direct',requestId]),fingerprint=hash(identity)
  const receipt={orcaSessionId:sid,mode:'steered',delivery:'confirmed'}
  // A transport duplicate is not another instruction. Never describe an
  // outstanding or ambiguous original as safe to submit again.
  if (turn.uncertainKey===key) throw uncertainSteer()
  if (turn.pending && turn.pendingKey===key && turn.pendingFingerprint===fingerprint)
    return turn.pending
  let sent,message={prompt:text,images:[]}
  try {
    turn.flush()
    transaction(sid,(d,save)=>{
      if (!steerable(d,turn)) throw refuseSteer()
      if (d.requests[key]===fingerprint) return
      if (d.requests[key]) throw refuseSteer()
      if (attachments) {
        // ACP accepts only a complete image batch on this live channel.
        const acp=turn.agent==='antigravity'
        if (acp && (turn.steerImages!==true || attachments.fileCount!==0 ||
            !Number.isSafeInteger(attachments.imageCount) || attachments.imageCount<1)) throw refuseSteer()
        message=attachments.save(text,vaultDir)
        if (acp && (!Array.isArray(message.images) || message.images.length!==attachments.imageCount)) throw refuseSteer()
        if (signal?.aborted || !steerable(d,turn)) throw refuseSteer()
      }
      // Reserve before writing to stdin. An ambiguous failure must never
      // become a positive receipt or allow replay through directSend.
      d.requests[key]='steer-pending'
      save(d)
      // ACP image encoding is asynchronous. Recheck the persisted lease,
      // stop flag and current device permission before writing the prompt.
      const recheck=()=>!signal?.aborted && turns.get(sid)===turn &&
        transaction(sid,row=>row.requests[key]==='steer-pending' && liveChannel(row,turn))
      sent=turn.send(message.prompt,message.images,recheck)
    })
  } catch (error) {
    if (!sent) throw refuseSteer()
    sent.catch(()=>{})
    turn.disabled=true
    turn.uncertainKey=key
    throw uncertainSteer()
  }
  if (!sent) return receipt
  turn.pendingKey=key
  turn.pendingFingerprint=fingerprint
  turn.pending=sent.then(()=>{
    transaction(sid,(d,save)=>{
      if (d.active?.token!==turn.token || d.requests[key]!=='steer-pending') throw uncertainSteer()
      d.requests[key]=fingerprint
      append(d,{kind:'message',role:'user',text:message.prompt,steer:true,
        ...(message.images.length && {images:message.images})})
      save(d)
    })
    return receipt
  }).catch(error=>{
    turn.disabled=true
    if (error.resumeRejection==='unsupported' || error.beforeAgyPrompt===true) {
      transaction(sid,(d,save)=>{
        if (d.requests[key]==='steer-pending') { delete d.requests[key]; save(d) }
      })
      if (error.beforeAgyPrompt) throw refuseSteer()
      throw Object.assign(Error('当前 Codex 不支持原生插队，未发送'),{notSent:true})
    }
    turn.uncertainKey=key
    throw uncertainSteer()
  })
  try { return await turn.pending }
  finally { turn.pending=null }
}
const busy=()=>Object.assign(Error('直连会话正在执行，请加入待发队列'),{notSent:true,sessionBusy:true})
const stopped='直连任务已停止'
const timedOut='直连任务超时，请核对本轮记录，未自动重试'
const failed='直连引擎执行失败，请检查本机 CLI、授权和工作目录'
const locationCode='DIRECT_LOCATION_UNSUPPORTED'
const locationHint='Antigravity 不支持当前地区的 API 调用，请在本机切换到可用引擎。未自动切换或重发'
const mismatchCode='DIRECT_MODEL_MISMATCH'
const mismatchHint='引擎未确认指定的模型或思考强度，已停止执行'
const loginCode='DIRECT_LOGIN_REQUIRED'
const loginHint='直连引擎需要身份验证，请先在本机登录引擎'
const resumeCode='DIRECT_RESUME_FAILED'
const resumeHint='原引擎会话无法续接，本地历史已保留。请核对最后一条指令后选择「新建接力」，未自动重发'
function providerFailure(error,providerId) {
  // Older RPC adapters only return a formatted hint. Never store the supplied
  // message, method, numeric RPC code or arbitrary provider error fields.
  if (error?.code===locationCode) return locationHint
  if (error?.code===mismatchCode) return mismatchHint
  if (error?.code===loginCode || /^(?:initialize|model\/list|thread\/(?:start|resume)|turn\/start|session\/(?:new|load|resume|set_config_option|set_model|prompt)) 失败(?: \(-?\d+\))?，请先在本机登录引擎$/.test(error?.message))
    return loginHint
  if (providerId && (error?.code===resumeCode ||
      /^(?:thread\/resume|session\/(?:load|resume)) (?:失败(?: \(-?\d+\))?|等待引擎响应超时)$/.test(error?.message) ||
      ['当前 agy 不支持续接','引擎返回的会话不匹配','引擎会话发生意外变更'].includes(error?.message)))
    return resumeHint
  return failed
}
const noSession='直连引擎未返回会话标识，请核对原任务。下一条新指令将建立引擎会话，旧指令不会重发'
const supported=new Set(codexCommands)
const commands=values=>Array.isArray(values)?[...new Set(values.filter(name=>supported.has(name)))]:[]
const unsupported='当前引擎不支持该原生指令，请查看可用指令'
const commandFailed='原生指令执行失败，请核对引擎状态和指令支持情况'
function validateCommand(command) {
  if (typeof command!=='string' || /[\r\n\0]/.test(command)) throw Error(unsupported)
  const name=command.split(/\s/,1)[0]
  if (!name.startsWith('/') || !supported.has(name.slice(1)) || (name!=='/goal' && command!==name))
    throw Error(unsupported)
}
const timeoutMs=()=> {
  const ms=Number(process.env.MINDFLOW_DIRECT_TIMEOUT_MS)
  return Number.isSafeInteger(ms) && ms>0 && ms<=2147483647 ? ms : 60*60*1000
}

function conversationTitle(entries) {
  // The initial prompt may contain private history, team metadata or attachment paths.
  const first=entries.find(e=>e.role==='user' && !e.answerQuestion && typeof e.text==='string' && e.text.trim())
  if (!first) return ''
  const text=unpackPrompt(first.text).trim()
  if (/^【(?:上游\/前序节点接力背景|本节点挂载的输入上下文|当前节点团队拓扑|MindFlow 直属子代理待确认|当前节点任务：)/.test(text)) return ''
  const line=text.split(/[\r\n]/,1)[0].replace(/\s+/g,' ').trim()
  return Array.from(line.slice(0,128)).slice(0,64).join('')
}

function summary(d) {
  const {sid,agent,model,effort,state,updatedAt,lastError,failureKey,pendingQuestion:q}=d
  const last=d.entries.findLast(e=>e.role==='assistant')
  return {orcaSessionId:sid,runtime:'direct',kind:'chat',state,agent,model,actualModel:d.actualModel || '',effort,updatedAt,lastActivityAt:updatedAt,
    ...(state==='interrupted' && d.active && {busy:true}),
    lastAssistantMessage:last?.text || '',lastError,lastErrorCode:d.lastErrorCode,failureKey,hasPendingQuestion:Boolean(q),
    ...(q && {pendingQuestionKey:sid+':'+q.ordinal,questionEpoch:d.epoch,pendingQuestion:q})}
}

const sessionDirectory=d=>typeof d.cwd==='string' && path.isAbsolute(d.cwd) ? d.cwd : ''

export function directAgents() {
  return listSessions(d=>{
    const cwd=sessionDirectory(d)
    const turn=turns.get(d.sid)
    return {...summary(d),cwd,folderPath:cwd,title:conversationTitle(d.entries),stopTurnId:stopId(d),
      ...(steerable(d,turn) && {steerTurnId:turn.id,...(turn.steerImages===true && {steerImages:true})})}
  })
}

export async function directHistory(sid,cursor,vaultDir=process.env.CONTEXT_DOCK_VAULT,{readOnly=false}={}) {
  let metadata
  function project(d,cursor) {
    if (cursor && (cursor.epoch!==d.epoch || !Number.isSafeInteger(cursor.before) ||
        cursor.before<1 || cursor.before>d.entries.length+1)) throw Error('直连历史位置已变更，请刷新')
    const end=cursor?cursor.before-1:d.entries.length
    const start=Math.max(0,end-100)
    metadata ??= {...summary(d),epoch:d.epoch,commands:commands(d.commands),commandsKnown:Array.isArray(d.commands)}
    const page={...metadata,entries:d.entries.slice(start,end),
      pendingQuestion:cursor?null:d.pendingQuestion,cursor:start?{epoch:d.epoch,before:start+1}:null}
    return {page,cwd:sessionDirectory(d),imported:d.migration ? d.migration.entryCount-start : 0}
  }
  const {page,imported,cwd}=historySnapshot(sid,cursor,d=>project(d,cursor),{readOnly,older:project})
  // Reapply the local-only property after cloning. Never send cwd over the wire.
  Object.defineProperty(page,'cwd',{value:cwd})
  page.entries=markMissingUploads(page.entries,imported,vaultDir)
  return page
}

// A supplied request ID gives an initial launch a stable, local UUIDv8 even
// when different MCP processes race or the first caller loses the response.
function newSid(key) {
  const raw=key || randomUUID().replaceAll('-','')
  return [raw.slice(0,8),raw.slice(8,12),'8'+raw.slice(13,16),'a'+raw.slice(17,20),raw.slice(20,32)].join('-')
}

export async function directSend({accessLimit,node,prompt,cwd,sid,images=[],signal,requestId,command,vaultDir,browserPrompt=''}) {
  // Only the router knows which text is an explicit user command. Context,
  // prompts, queued payloads and approval answers are never scanned here.
  if (command!=null && command!=='') validateCommand(command)
  // Advertising agy's goal command does not imply Codex lifecycle controls.
  if (node?.agent==='antigravity' && command && /^\/goal(?:\s+(?:pause|resume|clear))?\s*$/i.test(command))
    throw Object.assign(Error('Antigravity 仅支持 /goal 目标文本，不支持目标控制指令'),{code:'DIRECT_COMMAND_UNSUPPORTED',notSent:true})
  const text=command || prompt
  if (!['codex','antigravity'].includes(node?.agent) || node.runtime && node.runtime!=='direct')
    throw Error('不支持的直连引擎')
  if (typeof text!=='string' || !text.trim() || !path.isAbsolute(cwd) || !fs.statSync(cwd).isDirectory())
    throw Error('请检查任务指令和本机工作目录')
  if (!Array.isArray(images) || images.some(i=>!i || !path.isAbsolute(i.path))) throw Error('无效的图片附件')
  if (command && images.length) throw Error('原生指令不能携带附件')
  if (sid && node.orcaSessionId && node.orcaSessionId!==sid) throw Error('直连会话不匹配，请刷新后重试')
  if (signal?.aborted) throw Error(stopped)
  if (requestId!=null && (typeof requestId!=='string' || requestId.length>512)) throw Error('请求标识无效')
  const agent=node.agent, model=node.model==='default'?'':node.model || '', effort=node.effort || ''
  const files=images.map(({path})=>({path}))
  const key=requestId ? hash(['direct',requestId]) : ''
  const fingerprint=hash([node.id,agent,model,effort,cwd,command?{command}:prompt,files])
  const create=!sid
  sid ||= newSid(key)
  const token=randomUUID()
  const result=transaction(sid,(existing,save,dir)=>{
    const d=existing || {version:1,sid,agent,cwd,epoch:randomUUID(),requests:{},entries:[]}
    if (key && d.requests[key]) {
      if (d.requests[key]!==fingerprint) throw Error('请求标识已用于另一条指令')
      return {orcaSessionId:sid,state:d.state}
    }
    if (existing && create) throw Error('直连会话标识冲突')
    if (existing && (agent!==d.agent || cwd!==d.cwd)) throw Error('直连引擎或目录已变更，请新建会话')
    if (d.state==='interrupted' && (d.active || d.pendingQuestion || d.pendingApproval || d.sessionOccupied)) throw busy()
    if (d.active) {
      // Never open a second writer to pause a live goal. Signal its owner,
      // which retains the lease through provider cancellation and cleanup.
      if (d.agent!=='codex' || command!=='/goal pause' || !d.active.goal || d.active.stop) throw busy()
      if (key) d.requests[key]=fingerprint
      append(d,{kind:'message',role:'user',text})
      requestStop(d,save,'goal-pause')
      return {orcaSessionId:sid,state:d.state,mode:'requested'}
    }
    // A failed initialization or a sessionless native command can leave only
    // local history. Start the next explicit request without replaying it.
    if (!directCapabilities()[agent]) throw Error('目标设备未安装对应直连 CLI')
    const pending=Boolean(!command && d.migration && !d.migrationContextApplied)
    if (pending) {
      const count=d.migration.entryCount
      if (!Number.isSafeInteger(count) || count<0 || count>d.entries.length)
        throw Object.assign(Error('迁移历史范围无效，请核对本机记录'),{notSent:true})
    }
    // Even a session-creating native command must start clean after import.
    if (d.migration && (d.entries.length===d.migration.entryCount || d.providerId===d.migration.sourceSid))
      delete d.providerId
    const release=acquire(dir,sid)
    if (!release) throw busy()
    try {
      if (key) d.requests[key]=fingerprint
      delete d.actualModel
      delete d.lastError
      delete d.lastErrorCode
      delete d.failureKey
      const idleMs=timeoutMs(), deadline=Date.now()+idleMs
      const goal=Boolean(command && /^\/goal[ \t]+\S/.test(command) && !/^\/goal\s+(pause|clear)\s*$/.test(command))
      Object.assign(d,{model,effort,state:'working',pendingQuestion:null,active:{token,deadline,pid:process.pid,goal,start:d.entries.length}})
      if (agent==='codex' && !command && groupRequest(requestId)) {
        d.active.groupKey=key
        d.groupTurns ??= {}
        d.groupTurns[key]={fingerprint,state:'working'}
      }
      append(d,{kind:'message',role:'user',text,...(files.length && {images:files})})
      save(d)
      const params={accessLimit,sid,agent,model,effort,cwd,images:files,providerId:d.providerId,vaultDir,
        browserPrompt:!command && typeof browserPrompt==='string'?browserPrompt:'',
        ...(command?{command,prompt:''}:{prompt})}
      execute(params,token,signal,deadline,idleMs,release,pending,node.id,!!d.active.groupKey)
      return {orcaSessionId:sid,state:'working'}
    } catch (error) { release(); throw error }
  },{create})
  if (result.mode==='requested') running.get(sid)?.()
  return result
}

function execute(params,token,signal,deadline,idleMs,release,pending,nodeId,group) {
  let groupText
  const {sid}=params
  const controller=new AbortController()
  let wait,ended=false,reason,stamp,events=[],hasReply=false
  // One lease per dispatch, including every native turn of a Goal. The timer
  // wakes at the old boundary; streaming deltas need not allocate new timers.
  let timer,renewed=false
  function watch() {
    if (reason || ended) return
    const remaining=deadline-Date.now()
    if (remaining<=0) return cancel(timedOut)
    timer=setTimeout(watch,Math.min(remaining,2147483647))
  }
  function progress() {
    if (ended || reason || wait || !confirmed) return
    const now=Date.now()
    if (now>=deadline) return cancel(timedOut)
    deadline=now+idleMs
    renewed=true
  }
  function cancel(message) {
    reason ||= message
    controller.abort()
    wait?.reject(Error(reason))
    wait=null
  }
  const abort=()=>cancel(stopped)
  function sync(change) {
    if (ended) return
    return transaction(sid,(d,save)=>{
      if (d.active?.token!==token) throw Error('直连任务已变更')
      if (d.active.stop) abort()
      if (Date.now()>=deadline) cancel(timedOut)
      let dirty=events.length || change
      for (const e of events) {
        const last=d.entries.at(-1)
        if (e.role==='assistant' && last?.role==='assistant' && !e.imageOperation && !last.imageOperation) last.text+=e.text
        else append(d,e)
      }
      events=[]
      if (wait && d.active.answer) {
        wait.resolve(d.active.answer)
        wait=null
        progress()
        delete d.active.answer
        dirty=true
      }
      if (renewed && !reason) {
        d.active.deadline=deadline
        renewed=false
        dirty=true
      }
      if (change) change(d)
      if (dirty) save(d)
      return d
    })
  }
  function poll() {
    try {
      const next=revision(sid)
      if (next===stamp && !events.length && !renewed) return
      stamp=next
      sync()
    } catch { cancel(failed) }
  }
  running.set(sid,poll)
  signal?.addEventListener('abort',abort,{once:true})
  const interval=setInterval(poll,150)
  watch()
  let confirmed=false
  const callbacks={
    ...(group && {onGroupFinal(text) { groupText=text }}),
    onSteer(channel) {
      if (ended || reason || !confirmed || params.command || !['codex','antigravity'].includes(params.agent)) return
      const turn={...channel,agent:params.agent,id:randomUUID(),token,nodeId,providerId:sync().providerId,flush:sync}
      turns.set(sid,turn)
      return async()=>{
        turns.delete(sid)
        // A terminal notification may precede the matching steer receipt.
        await turn.pending?.catch(()=>{})
      }
    },
    beforeRetry() {
      // A stop may have been persisted by another process since the last poll.
      const record=sync()
      if (ended || reason || confirmed || wait || record.pendingQuestion || record.active.answer ||
          record.providerId!==params.providerId) throw Error('续接状态已变化')
    },
    onModel(id) {
      if (reason || typeof id!=='string' || !id.trim() || id.trim()==='default' ||
          id.length>512 || /[\x00-\x1f\x7f]/.test(id)) return
      sync(d=>{ if (!reason) d.actualModel=id.trim() })
    },
    onCommands(names) {
      if (!reason && Array.isArray(names)) sync(d=>{ d.commands=commands(names) })
    },
    onSession(id) {
      if (typeof id!=='string' || !id.trim() || id.length>1024 || /[\x00-\x1f]/.test(id)) throw Error(noSession)
      sync(d=>{
        if (d.providerId && d.providerId!==id) throw Error('引擎会话发生意外变更')
        d.providerId=id
        confirmed=true
      })
    },
    onProgress:progress,
    onEvent(e) {
      if (ended || reason) return
      // Repeated running notifications and empty chunks are not progress.
      if (e.kind==='imageView' || e.kind==='tool' && e.state==='completed') progress()
      if (e.kind==='imageView') events.push(imageViewEntry(e.item,params))
      if (e.kind==='message' && e.role==='assistant' && typeof e.text==='string' && e.text) {
        if (e.text.trim()) { hasReply=true; progress() }
        events.push({kind:'message',role:'assistant',text:e.text})
      }
      if (e.kind==='tool') events.push({kind:'tool',name:String(e.name || '').slice(0,160),state:String(e.state || '').slice(0,40)})
    },
    async onQuestion({title,options}) {
      if (ended || reason || wait || typeof title!=='string' || !title.trim() || !Array.isArray(options) ||
          !options.length || options.some(o=>typeof o!=='string' || !o.trim()) || new Set(options).size!==options.length)
        throw Error('审批请求无效，未授权')
      sync(d=>{
        if (reason) throw Error(reason)
        const id=randomUUID()
        const ordinal=append(d,{kind:'question',text:title})
        d.pendingQuestion={id,ordinal,questions:[{id,title,multiSelect:false,options:options.map((label,i)=>({id:String(i),label}))}]}
        d.state='waiting'
      })
      return new Promise((resolve,reject)=>{ wait={resolve,reject} })
    }
  }
  // Keep the lease until the adapter settles, even after requesting cancellation.
  setImmediate(async()=>{
    let error,reset=false
    try {
      if (pending) {
        const {migrationPrompt}=await import('./direct-migration-context.mjs')
        const record=sync()
        if (!reason) params.prompt=migrationPrompt(record,params.prompt)
      } else sync()
      if (!reason) await runProvider({...params,...callbacks,signal:controller.signal})
      if (wait) error='审批未完成，未授权'
      else if (params.command && !hasReply) error=commandFailed
    } catch (cause) {
      error=providerFailure(cause,params.providerId)
      // A command or a failed first turn may have created an empty thread.
      // Only detach after a rejected resume, never on timeout or after dispatch.
      if (pending && !confirmed && !cause?.resumeRejection && error===resumeHint && (cause?.code===resumeCode ||
          /^(?:thread\/resume|session\/(?:load|resume)) 失败(?: \(-?\d+\))?$/.test(cause?.message))) {
        reset=true
        error='迁移后的临时引擎会话续接失败，未自动重发。请核对记录，下一条普通消息将携带迁移背景重新开始'
      }
      if (params.command && error!==locationHint && error!==loginHint && error!==mismatchHint && error!==resumeHint)
        error=cause?.code==='DIRECT_COMMAND_UNSUPPORTED'?unsupported:commandFailed
    }
    try {
      sync(d=>{
        const message=reason || error || (!params.command && (!d.providerId || pending && !confirmed) && noSession)
        if (!reason && reset && d.providerId===params.providerId) delete d.providerId
        if (pending && !message) d.migrationContextApplied=true
        const code=message===loginHint?loginCode:message===mismatchHint?mismatchCode:
          message===locationHint?locationCode:
          message===resumeHint?resumeCode:
          message===unsupported?'DIRECT_COMMAND_UNSUPPORTED':
          message===commandFailed?'DIRECT_COMMAND_FAILED':undefined
        finish(d,message ? (reason===stopped?'interrupted':'failed') : 'done',message,code,groupText)
      })
    } catch { /* A later reader recovers an abandoned turn under its lease. */ }
    finally {
      ended=true
      clearTimeout(timer)
      clearInterval(interval)
      signal?.removeEventListener('abort',abort)
      running.delete(sid)
      turns.delete(sid)
      release()
    }
  })
}

export async function directAnswer(sid,questionId,answer) {
  // Only a pre-commit failure may release the relay's durable reply claim.
  // A save or lock-release error can occur after the answer became visible.
  let committing=false
  try {
    transaction(sid,(d,save)=>{
      const q=d.pendingQuestion
      if (!q?.id || !d.active || d.active.stop || d.active.answer || !Number.isFinite(d.active.deadline) ||
          Date.now()>=d.active.deadline || q.questions?.length!==1 ||
          ![q.id,hash([sid,d.epoch,q.ordinal,q.id]).slice(0,32)].includes(questionId))
        throw Error('直连审批已过期或不匹配，未授权')
      const {title,options}=q.questions[0]
      const matches=options.filter(o=>o.label===answer || '> '+title+'\n\n'+o.label===answer)
      if (typeof answer!=='string' || !answer.trim() || matches.length!==1)
        throw Error('请选择明确的审批选项，未授权')
      d.active.answer=matches[0].label
      d.pendingQuestion=null
      d.state='working'
      append(d,{kind:'message',role:'user',text:'> '+title+'\n\n'+d.active.answer,answerQuestion:true})
      committing=true
      save(d)
    })
  } catch (error) {
    if (!committing) error.notSent=true
    throw error
  }
  running.get(sid)?.()
  return {orcaSessionId:sid,mode:'steered',answerDelivery:'confirmed',delivery:'confirmed'}
}

function requestStop(d,save,source) {
  if (!d.active.stop) d.lastStop={source,at:Date.now()}
  d.active.stop=true
  d.pendingQuestion=null
  d.state='working'
  save(d)
}

export async function directStop(sid,{expectedStopTurnId,stopSource}={}) {
  const mode=transaction(sid,(d,save)=>{
    if (expectedStopTurnId!==undefined && (typeof expectedStopTurnId!=='string' ||
        expectedStopTurnId!==stopId(d))) throw Error('停止目标轮次已变化，请刷新')
    if (!d.active) return 'already_done'
    requestStop(d,save,['button','keyboard','mobile','plan'].includes(stopSource)?stopSource:'unknown')
    return 'requested'
  })
  running.get(sid)?.()
  return {ok:true,mode,orcaSessionId:sid}
}
