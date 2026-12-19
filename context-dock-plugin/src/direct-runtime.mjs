import fs from 'node:fs'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {acquire,append,finish,isDirectSid,listSessions,revision,transaction} from './direct-store.mjs'
import {directCapabilities,runProvider} from './direct-provider.mjs'

export {isDirectSid,directCapabilities}

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const running=new Map()
const busy=()=>Object.assign(Error('直连会话正在执行，请加入待发队列'),{notSent:true,sessionBusy:true})
const stopped='直连任务已停止'
const timedOut='直连任务超时，请核对本轮记录，未自动重试'
const failed='直连引擎执行失败，请检查本机 CLI、授权和工作目录'
const loginCode='DIRECT_LOGIN_REQUIRED'
const loginHint='直连引擎需要身份验证，请先在本机登录引擎'
function providerFailure(error) {
  // Older RPC adapters only return a formatted hint. Never store the supplied
  // message, method, numeric RPC code or arbitrary provider error fields.
  if (error?.code===loginCode || /^(?:initialize|thread\/(?:start|resume)|turn\/start|session\/(?:new|load|resume|set_config_option|set_model|prompt)) 失败(?: \(-?\d+\))?，请先在本机登录引擎$/.test(error?.message))
    return loginHint
  return failed
}
const noSession='直连引擎未返回会话标识，请核对原任务后新建会话'
const timeoutMs=()=> {
  const ms=Number(process.env.MINDFLOW_DIRECT_TIMEOUT_MS)
  return Number.isSafeInteger(ms) && ms>0 && ms<=2147483647 ? ms : 60*60*1000
}

function summary(d) {
  const {sid,agent,model,effort,state,updatedAt,lastError,failureKey,pendingQuestion:q}=d
  const last=d.entries.findLast(e=>e.role==='assistant')
  return {orcaSessionId:sid,runtime:'direct',kind:'chat',state,agent,model,effort,updatedAt,lastActivityAt:updatedAt,
    lastAssistantMessage:last?.text || '',lastError,lastErrorCode:d.lastErrorCode,failureKey,hasPendingQuestion:Boolean(q),
    ...(q && {pendingQuestionKey:sid+':'+q.ordinal,questionEpoch:d.epoch,pendingQuestion:q})}
}

export function directAgents() {
  return listSessions(summary)
}

export async function directHistory(sid,cursor) {
  return transaction(sid,d=>{
    if (cursor && (cursor.epoch!==d.epoch || !Number.isSafeInteger(cursor.before) ||
        cursor.before<1 || cursor.before>d.entries.length+1)) throw Error('直连历史位置已变更，请刷新')
    const end=cursor?cursor.before-1:d.entries.length
    const start=Math.max(0,end-100)
    return {...summary(d),epoch:d.epoch,entries:d.entries.slice(start,end),
      pendingQuestion:cursor?null:d.pendingQuestion,cursor:start?{epoch:d.epoch,before:start+1}:null}
  })
}

// A supplied request ID gives an initial launch a stable, local UUIDv8 even
// when different MCP processes race or the first caller loses the response.
function newSid(key) {
  const raw=key || randomUUID().replaceAll('-','')
  return [raw.slice(0,8),raw.slice(8,12),'8'+raw.slice(13,16),'a'+raw.slice(17,20),raw.slice(20,32)].join('-')
}

export async function directSend({node,prompt,cwd,sid,images=[],signal,requestId}) {
  if (!['codex','antigravity'].includes(node?.agent) || node.runtime && node.runtime!=='direct')
    throw Error('不支持的直连引擎')
  if (typeof prompt!=='string' || !prompt.trim() || !path.isAbsolute(cwd) || !fs.statSync(cwd).isDirectory())
    throw Error('请检查任务指令和本机工作目录')
  if (!Array.isArray(images) || images.some(i=>!i || !path.isAbsolute(i.path))) throw Error('无效的图片附件')
  if (sid && node.orcaSessionId && node.orcaSessionId!==sid) throw Error('直连会话不匹配，请刷新后重试')
  if (signal?.aborted) throw Error(stopped)
  if (requestId!=null && (typeof requestId!=='string' || requestId.length>512)) throw Error('请求标识无效')
  const agent=node.agent, model=node.model==='default'?'':node.model || '', effort=node.effort || ''
  const files=images.map(({path})=>({path}))
  const key=requestId ? hash(['direct',requestId]) : ''
  const fingerprint=hash([node.id,agent,model,effort,cwd,prompt,files])
  const create=!sid
  sid ||= newSid(key)
  const token=randomUUID()
  return transaction(sid,(existing,save,dir)=>{
    const d=existing || {version:1,sid,agent,cwd,epoch:randomUUID(),requests:{},entries:[]}
    if (key && d.requests[key]) {
      if (d.requests[key]!==fingerprint) throw Error('请求标识已用于另一条指令')
      return {orcaSessionId:sid,state:d.state}
    }
    if (existing && create) throw Error('直连会话标识冲突')
    if (d.active) throw busy()
    if (existing && (agent!==d.agent || cwd!==d.cwd)) throw Error('直连引擎或目录已变更，请新建会话')
    if (existing && !d.providerId) throw Error(noSession)
    if (!directCapabilities()[agent]) throw Error('目标设备未安装对应直连 CLI')
    const release=acquire(dir,sid)
    if (!release) throw busy()
    try {
      if (key) d.requests[key]=fingerprint
      delete d.lastError
      delete d.lastErrorCode
      delete d.failureKey
      const deadline=Date.now()+timeoutMs()
      Object.assign(d,{model,effort,state:'working',pendingQuestion:null,active:{token,deadline,pid:process.pid}})
      append(d,{kind:'message',role:'user',text:prompt,...(files.length && {images:files})})
      save(d)
      const params={sid,agent,model,effort,cwd,prompt,images:files,providerId:d.providerId}
      execute(params,token,signal,deadline,release)
      return {orcaSessionId:sid,state:'working'}
    } catch (error) { release(); throw error }
  },{create})
}

function execute(params,token,signal,deadline,release) {
  const {sid}=params
  const controller=new AbortController()
  let wait,ended=false,reason,stamp,events=[]
  function cancel(message) {
    reason ||= message
    controller.abort()
    wait?.reject(Error(reason))
    wait=null
  }
  const abort=()=>cancel(stopped)
  function sync(change) {
    if (ended) return
    transaction(sid,(d,save)=>{
      if (d.active?.token!==token) throw Error('直连任务已变更')
      if (d.active.stop) abort()
      if (Date.now()>=deadline) cancel(timedOut)
      let dirty=events.length || change
      for (const e of events) {
        const last=d.entries.at(-1)
        if (e.role==='assistant' && last?.role==='assistant') last.text+=e.text
        else append(d,e)
      }
      events=[]
      if (wait && d.active.answer) {
        wait.resolve(d.active.answer)
        wait=null
        delete d.active.answer
        dirty=true
      }
      if (change) change(d)
      if (dirty) save(d)
    })
  }
  function poll() {
    try {
      const next=revision(sid)
      if (next===stamp && !events.length) return
      stamp=next
      sync()
    } catch { cancel(failed) }
  }
  running.set(sid,poll)
  signal?.addEventListener('abort',abort,{once:true})
  const interval=setInterval(poll,150)
  const timer=setTimeout(()=>cancel(timedOut),Math.max(1,deadline-Date.now()))
  const callbacks={
    onSession(id) {
      if (typeof id!=='string' || !id.trim() || id.length>1024 || /[\x00-\x1f]/.test(id)) throw Error(noSession)
      sync(d=>{
        if (d.providerId && d.providerId!==id) throw Error('引擎会话发生意外变更')
        d.providerId=id
      })
    },
    onEvent(e) {
      if (ended || reason) return
      if (e.kind==='message' && e.role==='assistant' && typeof e.text==='string' && e.text)
        events.push({kind:'message',role:'assistant',text:e.text})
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
    let error
    try {
      sync()
      if (!reason) await runProvider({...params,...callbacks,signal:controller.signal})
      if (wait) error='审批未完成，未授权'
    } catch (cause) { error=providerFailure(cause) }
    try {
      sync(d=>{
        const message=reason || error || (!d.providerId && noSession)
        finish(d,message ? (reason===stopped?'interrupted':'failed') : 'done',message,message===loginHint?loginCode:undefined)
      })
    } catch { /* A later reader recovers an abandoned turn under its lease. */ }
    finally {
      ended=true
      clearTimeout(timer)
      clearInterval(interval)
      signal?.removeEventListener('abort',abort)
      running.delete(sid)
      release()
    }
  })
}

export async function directAnswer(sid,questionId,answer) {
  transaction(sid,(d,save)=>{
    const q=d.pendingQuestion
    if (!q || d.active?.stop || Date.now()>=d.active.deadline ||
        ![q.id,hash([sid,d.epoch,q.ordinal,q.id]).slice(0,32)].includes(questionId))
      throw Error('直连审批已过期或不匹配，未授权')
    const {title,options}=q.questions[0]
    const matches=options.filter(o=>o.label===answer || '> '+title+'\n\n'+o.label===answer)
    const [choice]=matches
    if (matches.length!==1) throw Error('请选择明确的审批选项，未授权')
    d.active.answer=choice.label
    d.pendingQuestion=null
    d.state='working'
    append(d,{kind:'message',role:'user',text:'> '+title+'\n\n'+choice.label,answerQuestion:true})
    save(d)
  })
  running.get(sid)?.()
  return {orcaSessionId:sid,mode:'steered',answerDelivery:'confirmed',delivery:'confirmed'}
}

export async function directStop(sid) {
  const mode=transaction(sid,(d,save)=>{
    if (!d.active) return 'already_done'
    d.active.stop=true
    d.pendingQuestion=null
    save(d)
    return 'requested'
  })
  running.get(sid)?.()
  return {ok:true,mode,orcaSessionId:sid}
}
