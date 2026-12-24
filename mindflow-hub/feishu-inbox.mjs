import fs from 'node:fs'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {freshHeartbeat,isWorkerOnline} from './hub-worker-routing.mjs'
import {runtimeOf} from './direct-worker.mjs'
import {inboxBindings} from './feishu-bot.mjs'

const hash=(...parts)=>createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const id=v=>typeof v==='string' && !!v.trim() && v.length<=256 && !/[\x00-\x20\x7f]/.test(v)
const validText=(v,n)=>typeof v==='string' && !!v.trim() && v.length<=n && !v.includes('\0')
const only=rows=>rows?.length===1?rows[0]:null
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

function destination(state,binding) {
  const page=only(state.pages.filter(p=>p.id===binding.pageId))
  const node=only(page?.nodes.filter(n=>n.id===binding.nodeId))
  if (!node || page.archived || node.archived || node.kind==='resource' || node.planId ||
      node.executionTarget || node.readOnly || node.agent!=='codex' || runtimeOf(node)!=='direct') return
  const hosts=[node.host,node.sessionHost,node.launchedHost].filter(v=>v && !['local','auto'].includes(v))
  const host=hosts[0]
  if (!id(host) || hosts.some(h=>h!==host)) return
  return {host}
}

export function createFeishuInbox({dataDir,file,read,workers,submit,channelFactory,
  bindings=inboxBindings,secrets=[],pendingJobs=new Map()}) {
  const store=inboxStore(dataDir),lanes=new Map(),checks=new Map()
  let channel,closed=false,scheduled=false,version='',active=0
  function targets(state) {
    const list=bindings(state,file)
    // A chat with two competing upstream bindings is not routable.
    return list.filter(b=>list.filter(x=>x.appId===b.appId && x.chatId===b.chatId).length===1)
  }
  function lookup(e) {
    if (closed) return
    const state=read()
    const b=only(targets(state).filter(b=>b.id===e.botId && b.appId===e.appId && b.chatId===e.chatId))
    if (!b || !Array.isArray(b.allowedOpenIds) || !b.allowedOpenIds.includes(e.senderId)) return
    const target=destination(state,b)
    const pin=hash(b.id,b.appId,b.chatId,b.pageId,b.nodeId,b.appSecret,b.presetPrompt,target)
    return {b,target,pin}
  }
  function ready(e,pin) {
    const current=lookup(e)
    if (!current?.target || current.pin!==pin) throw Error()
    const w=workers.get(current.target.host)
    if (!isWorkerOnline(w) || !freshHeartbeat(w) || w.feishuInbox!==true) throw Error()
  }
  async function onMessage(e,card) {
    if (!e || ![e.botId,e.appId,e.tenantKey,e.chatId,e.senderId,e.messageId].every(id) ||
        [e.rootId,e.parentId].some(v=>v && !id(v))) return
    let attempted=false,claimed=false,posting=false
    try {
      const found=lookup(e)
      if (!found) return
      const {b,target,pin}=found
      const requestId=hash(e.appId,e.tenantKey,e.chatId,e.messageId)
      if (!store.reserve(requestId)) return
      claimed=true
      const post=async input=>{
        posting=true
        const messageId=await card(input)
        posting=false
        return messageId
      }
      if (active>=32) return await post({status:'failed',title:'问答繁忙',text:'当前排队人数较多，请稍后重新提问。'})
      const text=typeof e.text==='string'?e.text.trim():''
      const presetPrompt=b.presetPrompt || ''
      const sensitive=v=>[...secrets,b.appSecret].some(k=>k && v.includes(k))
      if (!validText(text,4000) || sensitive(text) || sensitive(presetPrompt) || presetPrompt.length>4000)
        return await post({status:'failed',title:'未受理',text:'请检查提问内容和长度。'})
      const thread=store.topic(hash(pin,e.tenantKey,e.senderId),e)
      // Reserve order synchronously. A slow card request must not reorder turns.
      const previous=lanes.get(thread.name)
      active++
      const turn=(async()=>{
        const messageId=await post({status:'queued',title:'已排队',text:'正在等待受限问答。'})
        thread.bind(messageId)
        await previous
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
      if (!closed) try { await card({status:'failed',title:'问答未完成',text:attempted && !err?.notSent?failed:unavailable}) } catch { warn() }
    }
  }
  async function start() {
    try {
      const factory=channelFactory || (await import('./feishu-channel.mjs')).createFeishuChannel
      if (closed) return
      channel=factory({onMessage})
      sync()
    } catch { warn() }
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
  function allow(job) {
    if (job.type!=='feishuInbox') return true
    const check=checks.get(job.payload.requestId)
    if (!check || closed) return false
    try { check();return true } catch { return false }
  }
  function checkClaims(jobs) {
    return jobs.filter(job=>{
      if (allow(job)) return true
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
    closed=true
    for (const [jobId,entry] of pendingJobs) {
      if (entry.type!=='feishuInbox') continue
      clearTimeout(entry.timer)
      pendingJobs.delete(jobId)
      entry.target.queue=entry.target.queue.filter(job=>job.jobId!==jobId)
      entry.reject(Error(failed))
    }
    try { Promise.resolve(channel?.close()).catch(warn) } catch { warn() }
  }
  return {start,sync,checkClaims,close}
}

export function attachFeishuInbox(server,options) {
  if (process.env.MINDFLOW_FEISHU_INBOX!=='1') return
  const inbox=createFeishuInbox(options)
  server.once('listening',inbox.start)
  server.once('close',inbox.close)
  return inbox
}
