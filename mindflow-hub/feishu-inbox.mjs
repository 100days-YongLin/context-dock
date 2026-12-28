import {runnerCard} from './feishu-runner.mjs'
import fs from 'node:fs'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {freshHeartbeat,isWorkerOnline} from './hub-worker-routing.mjs'
import {runtimeOf} from './direct-worker.mjs'
import {groupTarget,validGroupInput,runGroupTurn} from './feishu-mindflow.mjs'
import {inboxBindings,pinInboxSession} from './feishu-bot.mjs'

const hash=(...parts)=>createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const id=v=>typeof v==='string' && !!v.trim() && v.length<=256 && !/[\x00-\x20\x7f]/.test(v)
const validText=(v,n)=>typeof v==='string' && !!v.trim() && v.length<=n && !v.includes('\0')
const only=rows=>rows?.length===1?rows[0]:null
const groupUnavailable='请核对群授权、共享节点以及指定设备的直连能力。'
const runnerUnavailable='未执行。请核对群授权和指定设备的 Runner 专用能力。'
const unavailable='未执行。请检查上游绑定、设备在线状态及受限问答能力。'
const failed='未能确认本次回答，未自动重发。请联系管理员核对。'
const warn=()=>console.warn('飞书群问答不可用，请检查通道和存储。')

// No message text, card IDs or private task identifiers in the graph, poll
// metadata or file names. Claims survive a crash and are never auto-replayed.
function inboxStore(dataDir) {
  const dir=path.join(dataDir,'feishu-inbox')
  function file(key) {
    fs.mkdirSync(dir,{mode:0o700,recursive:true})
    const st=fs.lstatSync(dir)
    if (!st.isDirectory() || st.mode&0o077 || process.getuid && st.uid!==process.getuid()) throw Error()
    return path.join(dir,key)
  }
  function load(key) {
    const name=file(key),st=fs.lstatSync(name,{throwIfNoEntry:false})
    if (!st) return
    if (!st.isFile() || st.nlink!==1 || st.size>512*1024 || st.mode&0o077) throw Error()
    return JSON.parse(fs.readFileSync(name,'utf8'))
  }
  function save(key,value) {
    const name=file(key),tmp=name+'.'+randomUUID()
    fs.writeFileSync(tmp,JSON.stringify(value),{flag:'wx',mode:0o600})
    fs.renameSync(tmp,name)
  }
  function reserve(key) {
    const name=file('event-'+key)
    try { fs.writeFileSync(name,'1',{flag:'wx',mode:0o600});return true }
    catch (e) { if (e.code==='EEXIST') return false;throw e }
  }
  function topic(scope,event) {
    const alias=value=>'ref-'+hash(scope,value)
    const refs=[event.rootId,event.parentId].filter(Boolean)
    const known=refs.map(v=>load(alias(v))).filter(Boolean)
    const key=known[0] || hash(scope,refs[0] || event.messageId)
    if (!/^[a-f0-9]{64}$/.test(key) || known.some(v=>v!==key)) throw Error()
    function bind(value) {
      if (!id(value)) throw Error()
      const name=alias(value),prior=load(name)
      if (prior && prior!==key) throw Error()
      if (!prior) save(name,key)
    }
    for (const value of [...refs,event.messageId]) bind(value)
    const name='thread-'+hash(scope,key)
    return {name,bind,history:()=>load(name) || [],commit:rows=>save(name,rows.slice(-12))}
  }
  return {reserve,topic}
}

const runnerOnly=b=>b.executionPolicy==='runner-only'
const openId=value=>typeof value==='string' && /^ou_[a-zA-Z0-9_-]{1,147}$/.test(value)

// The private grant is checked by inboxBindings. A missing policy on an
// older projection must never turn a restricted route into a general one.
function policyAllowed(state,b) {
  const stored=state.botTargets?.find(bot=>bot.id===b.id)
  if (stored && ((stored.executionPolicy ?? '')!==(b.executionPolicy ?? '') ||
      (stored.allowAllMembers===true)!==(b.allowAllMembers===true))) return false
  if (![undefined,false,true].includes(b.allowAllMembers)) return false
  if (!runnerOnly(b)) return [undefined,''].includes(b.executionPolicy) && !b.allowAllMembers
  return b.inboxMode==='mindflow' && validText(b.presetPrompt,400) &&
    Array.isArray(b.allowedOpenIds) && b.allowedOpenIds.length>0 && b.allowedOpenIds.every(openId)
}

function destination(state,binding) {
  const page=only(state.pages.filter(p=>p.id===binding.pageId))
  const node=only(page?.nodes.filter(n=>n.id===binding.nodeId))
  if (!node || page.archived || node.archived || node.kind==='resource' || node.planId ||
      node.executionTarget || node.readOnly || node.agent!=='codex' || runtimeOf(node)!=='direct') return
  const hosts=[node.host,node.sessionHost,node.launchedHost].filter(v=>v && !['local','auto'].includes(v))
  const host=hosts[0]
  if (!id(host) || hosts.some(h=>h!==host)) return
  if (runnerOnly(binding)) {
    if (host!==node.host || node.runtime!=='direct' || node.hidden || node.parentPlanId ||
        node.executionPending || node.executionUnconfirmed || node.sessionBlocked || node.queuePaused ||
        [node.accessMode,node.accessLimit].some(v=>v!==undefined && v!=='default')) return
    // No general session, model, prompt, files or graph context in this route.
    return {host,scope:hash(node.orcaSessionId,node.workDir || page.workDir,node.accessLimit)}
  }
  return binding.inboxMode==='mindflow'?groupTarget(state,page,node):{host}
}

export function createFeishuInbox({dataDir,file,read,workers,submit,runNode,channelFactory,
  bindings=inboxBindings,secrets=[],pendingJobs=new Map(),log=console.info}) {
  function report(line) {
    try { log('[feishu] '+line) } catch { /* Keep logging independent of dispatch. */ }
  }
  const store=inboxStore(dataDir),lanes=new Map(),checks=new Map(),runnerChecks=new Map()
  const shutdown=new AbortController()
  let channel,started=false,closed=false,scheduled=false,version='',active=0
  function targets(state) {
    const list=bindings(state,file)
    // A chat with two competing upstream bindings is not routable.
    return list.filter(b=>policyAllowed(state,b) && [undefined,'text','mindflow'].includes(b.inboxMode) &&
      (b.inboxMode!=='mindflow' || list.filter(x=>x.pageId===b.pageId && x.nodeId===b.nodeId).length===1) &&
      list.filter(x=>x.appId===b.appId && x.chatId===b.chatId).length===1)
  }
  function lookup(e,diagnose=false) {
    if (closed) return
    const state=read()
    const b=only(targets(state).filter(b=>b.id===e.botId && b.appId===e.appId && b.chatId===e.chatId))
    if (!b || !Array.isArray(b.allowedOpenIds) || (runnerOnly(b) && !openId(e.senderId)) ||
        !(runnerOnly(b) && b.allowAllMembers===true || b.allowedOpenIds.includes(e.senderId))) {
      if (diagnose) report(b?'reject reason=member':'reject reason=group')
      return
    }
    const target=destination(state,b)
    const pin=hash(b.id,b.appId,b.chatId,b.pageId,b.nodeId,b.appSecret,b.presetPrompt,
      runnerOnly(b)?[b.executionPolicy,b.allowAllMembers===true,b.allowedOpenIds,target]:
        b.inboxMode==='mindflow'?[b.inboxMode,b.allowedOpenIds,target?.host,target?.dir]:target)
    return {b,target,pin}
  }
  function ready(e,pin) {
    const current=lookup(e)
    if (!current?.target || current.pin!==pin) throw Error()
    const w=workers.get(current.target.host)
    if (!isWorkerOnline(w) || !freshHeartbeat(w) || w.feishuInbox!==true) throw Error()
  }
  async function runRunner({e,pin,target,requestId,presetPrompt,text,post,sensitive}) {
    const check=(notSent=true)=>{
      const current=lookup(e)
      const worker=workers.get(target.host)
      if (current?.pin!==pin || !runnerOnly(current.b) || !current.target ||
          !isWorkerOnline(worker) || !freshHeartbeat(worker) || worker.feishuRunnerOnly!==true)
        throw Object.assign(Error(runnerUnavailable),{notSent})
    }
    check()
    await post({status:'running',title:'正在处理 Runner 请求',text:'仅使用指定设备的 Runner 专用操作。'})
    check()
    const payload=Object.freeze({requestId,presetPrompt,text})
    runnerChecks.set(requestId,(host,job)=>{
      if (host!==target.host || job!==payload) throw Error(runnerUnavailable)
      check()
    })
    let result
    try { result=await submit(target.host,'feishuRunnerOnly',payload,120000,true) }
    finally { runnerChecks.delete(requestId) }
    check(false)
    if (result?.requestId!==requestId || Object.keys(result).length!==2 ||
        !validText(result.text,8000) || sensitive(result.text) || !validGroupInput(result.text) ||
        result.text.includes(requestId)) throw Error()
    await post({...runnerCard(result.text),text:result.text})
  }
  async function onMessage(e,card) {
    if (!e || ![e.botId,e.appId,e.tenantKey,e.chatId,e.senderId,e.messageId].every(id) ||
        [e.rootId,e.parentId].some(v=>v && !id(v))) return report('reject reason=type')
    let attempted=false,claimed=false,posting=false,groupPin,runner=false
    try {
      const found=lookup(e,true)
      if (!found) return
      const {b,target,pin}=found
      runner=runnerOnly(b)
      const deep=b.inboxMode==='mindflow'
      if (deep) groupPin=pin
      const requestId=hash(e.appId,e.tenantKey,e.chatId,e.messageId)
      if (!store.reserve(requestId)) return report('reject reason=duplicate')
      claimed=true
      const post=async input=>{
        posting=true
        const messageId=await card(input)
        posting=false
        return messageId
      }
      if (active>=32) {
        report('reject reason=busy')
        return await post({status:'failed',title:'问答繁忙',text:'当前排队人数较多，请稍后重新提问。'})
      }
      const text=typeof e.text==='string'?e.text.trim():''
      const presetPrompt=b.presetPrompt || ''
      const sensitive=v=>[...secrets,b.appSecret].some(k=>k && v.includes(k))
      if (deep && !validGroupInput(text) || !validText(text,4000) || sensitive(text) || sensitive(presetPrompt) || presetPrompt.length>4000) {
        report('reject reason=content')
        return await post({status:'failed',title:'未受理',text:'请检查提问内容和长度。'})
      }
      report('accepted')
      const thread=deep?{name:'node-'+hash(b.pageId,b.nodeId)}:store.topic(hash(pin,e.tenantKey,e.senderId),e)
      // Reserve order synchronously. A slow card request must not reorder turns.
      const previous=lanes.get(thread.name)
      const lineage=previous?.lineage || {sid:target?.sid}
      active++
      const turn=(async()=>{
        const waiting=runner?'正在等待 Runner 专用任务。':deep?'正在等待群共享任务。':'正在等待受限问答。'
        const messageId=await post({status:'queued',title:'已排队',text:waiting})
        if (!deep) thread.bind(messageId)
        await previous
        if (runner) {
          if (!target) throw Error()
          attempted=true
          return runRunner({e,pin,target,requestId,presetPrompt,text,post,sensitive})
        }
        if (deep) {
          const lookupTarget=()=>{
            const current=lookup(e)
            return current?.pin===pin?current.target:null
          }
          const live=lookupTarget()
          if (!live || !target || live.sid!==(target.sid || lineage.sid)) throw Error()
          attempted=true
          return runGroupTurn({binding:b,target:live,requestId:'feishu:'+requestId,text,card:post,
            lookup:lookupTarget,workers,runNode,submit,checks,sensitive,signal:shutdown.signal,
            sessionTaken:sid=>read().pages.some(page=>page.nodes.some(n=>n.orcaSessionId===sid)),
            pinSession:sid=>{
              if (pinInboxSession(read(),file,b,sid)!==true) throw Error()
              lineage.sid=sid
            }})
        }
        ready(e,pin)
        await card({status:'running',title:'正在回答',text:'仅使用本话题的文字，不读取私人任务或文件。'})
        ready(e,pin)
        const history=thread.history()
        if (!Array.isArray(history) || history.length>12 || history.length%2 || history.some((row,i)=>
          row?.role!==(i%2?'assistant':'user') || !validText(row.text,i%2?8000:4000) ||
          Object.keys(row).length!==2 || sensitive(row.text))) throw Error()
        // The bound node selects the device only. Its private CLI settings
        // must neither select the Responses model nor reset the group thread.
        const payload={requestId,model:'default',effort:'',presetPrompt,history,text}
        checks.set(requestId,()=>ready(e,pin))
        attempted=true
        let result
        try { result=await submit(target.host,'feishuInbox',payload,120000,true) }
        finally { checks.delete(requestId) }
        if (lookup(e)?.pin!==pin || !validText(result?.text,8000) || sensitive(result.text)) throw Error()
        await card({status:'done',title:'回答完成',text:result.text})
        if (lookup(e)?.pin===pin) thread.commit([...history,{role:'user',text},{role:'assistant',text:result.text}])
      })()
      const tail=turn.catch(()=>previous)
      tail.lineage=lineage
      lanes.set(thread.name,tail)
      try { await turn }
      finally {
        active--
        await tail
        if (lanes.get(thread.name)===tail) lanes.delete(thread.name)
      }
    } catch (err) {
      // A lost initial reply may already exist. Never create a second card.
      if (!claimed || posting) return warn()
      if (!closed) try {
        if (groupPin && lookup(e)?.pin!==groupPin) return
        const reason=attempted && !err?.notSent?failed:runner?runnerUnavailable:groupPin?groupUnavailable:unavailable
        await card({status:'failed',title:'问答未完成',text:reason})
      } catch { warn() }
    }
  }
  async function start() {
    if (closed || started) return
    started=true
    try {
      const factory=channelFactory || (await import('./feishu-channel.mjs')).createFeishuChannel
      if (closed) return
      channel=factory({onMessage,log})
      sync()
    } catch { started=false;warn() }
  }
  function sync() {
    if (!channel || scheduled || closed) return
    scheduled=true
    queueMicrotask(async()=>{
      scheduled=false
      if (closed) return
      try {
        const bots=targets(read()).map(({id,appId,appSecret,chatId})=>({id,appId,appSecret,chatId}))
        const next=hash(bots)
        if (next===version) return
        version=next
        await channel.sync(bots)
      } catch { version='';warn() }
    })
  }
  function guard(host,type,payload) {
    if (type==='feishuRunnerOnly') {
      const check=runnerChecks.get(payload?.requestId)
      if (closed || !check) throw Error(runnerUnavailable)
      return check(host,payload)
    }
    if (type!=='feishuTurnResult' && !String(payload?.requestId).startsWith('feishu:')) return
    const check=checks.get(payload.requestId)
    if (closed || !check) throw Error(unavailable)
    check(host,payload)
    return type==='runNode'
  }
  function allow(job,host) {
    try {
      guard(host,job.type,job.payload)
      if (job.payload?.node && String(job.payload.requestId).startsWith('feishu:') &&
          (job.type!=='direct:restricted' || job.payload.accessLimit!=='default')) return false
    } catch { return false }
    if (job.type!=='feishuInbox') return true
    const check=checks.get(job.payload.requestId)
    if (!check || closed) return false
    try { check();return true } catch { return false }
  }
  function checkClaims(jobs,host) {
    return jobs.filter(job=>{
      if (allow(job,host)) return true
      const entry=pendingJobs.get(job.jobId)
      if (entry) {
        clearTimeout(entry.timer)
        pendingJobs.delete(job.jobId)
        entry.reject(Error(unavailable))
      }
      return false
    })
  }
  function close() {
    if (closed) return
    closed=true
    shutdown.abort()
    for (const [jobId,entry] of pendingJobs) {
      if (!['feishuInbox','feishuTurnResult','feishuRunnerOnly'].includes(entry.type)) continue
      clearTimeout(entry.timer)
      pendingJobs.delete(jobId)
      entry.target.queue=entry.target.queue.filter(job=>job.jobId!==jobId)
      entry.reject(Error(failed))
    }
    try { Promise.resolve(channel?.close()).catch(warn) } catch { warn() }
  }
  return {start,sync,checkClaims,guard,close}
}

export function attachFeishuInbox(server,options) {
  if (process.env.MINDFLOW_FEISHU_INBOX!=='1') return
  const inbox=createFeishuInbox(options)
  server.once('listening',inbox.start)
  server.once('close',inbox.close)
  return inbox
}
