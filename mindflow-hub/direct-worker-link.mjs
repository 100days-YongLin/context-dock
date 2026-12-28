import {createHash} from 'node:crypto'

// Reading a page already sends its own result. It must not trigger another
// vault scan, cancel heartbeat backoff, or compete with the next page.
const reads=new Set(['readChat','readTaskFile','readImage','downloadTaskFile','listWorkspaceFiles'])
export const heartbeatAfterJob=type=>!reads.has(type)

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')

// Hub retains omitted shelf and per-session output lists. Only omit exact
// acknowledged copies. Never suppress live agents, approvals or selections.
export function heartbeatTelemetry() {
  let shelfHash,outputs=new Map(),refreshAt=0,generation=0,deferUntil=0
  function reset(reason) {
    generation++
    shelfHash=undefined
    outputs.clear()
    refreshAt=0
    deferUntil=reason==='headers-timeout'?Date.now()+10000:0
  }
  const deferred=()=>Date.now()<deferUntil
  function sample({shelf,outputsBySession,shelfAuthoritative},seeded) {
    const fields={}
    // Keep bootstrap atomic. After a timeout prioritize live state, then
    // resample rather than replaying the failed payload.
    if (seeded && deferred()) return {fields,ack(){}}
    const full=Date.now()>=refreshAt || !seeded
    const version=generation
    const hash=Array.isArray(shelf) && shelfAuthoritative!==false?digest(shelf):undefined
    if (hash && (full || hash!==shelfHash)) Object.assign(fields,{shelf,shelfAuthoritative:true})
    const next=new Map()
    for (const [sid,rows] of Object.entries(outputsBySession || {})) {
      if (!Array.isArray(rows)) continue
      const stamp=digest(rows)
      next.set(sid,stamp)
      if (full || outputs.get(sid)!==stamp) (fields.outputsBySession ??= Object.create(null))[sid]=rows
    }
    return {fields,ack(){
      if (generation!==version) return
      shelfHash=hash
      outputs=next
      if (full) refreshAt=Date.now()+60000
    }}
  }
  return {sample,reset,deferred}
}

// Only registration and long polling use this scheduler. Never retain or retry
// a request body: each heartbeat must sample current state and acknowledgements.
export function workerLink({hubUrl,workerId,headers,heartbeat,failed,transport,unregistered,
  interval=4500,log=line=>console.warn(line)}) {
  const beat={name:'heartbeat',failures:0}, poll={name:'poll',failures:0}
  let stopped=false,pending,tick,watch,lastTick
  function report(channel,detail) {
    log(new Date().toISOString()+' [MindFlow Worker] '+channel.name+' '+detail)
  }
  function schedule(channel,fn,delay) {
    clearTimeout(channel.timer)
    channel.timer=setTimeout(()=>{channel.timer=null;void fn()},delay)
  }
  function recover(channel) {
    if (channel.failures) report(channel,'recovered failures='+channel.failures)
    channel.failures=0
  }
  function retry(channel,fn) {
    const count=++channel.failures
    const delay=channel.permanent?10000:Math.min(500*2**Math.min(count-1,4),5000)
    if (count<=3 || count%12===0)
      report(channel,channel.reason+' failures='+count+' retryMs='+delay+
        (channel===beat && channel.bytes!=null?' bytes='+channel.bytes+' prepareMs='+channel.prepareMs:''))
    schedule(channel,fn,delay)
  }
  async function receive(channel,options) {
    const ctrl=new AbortController()
    channel.ctrl=ctrl
    let timer
    function budget(ms,phase) {
      clearTimeout(timer)
      channel.deadline=Date.now()+ms
      channel.expire=()=>{
        channel.reason=phase+'-timeout'
        ctrl.abort()
      }
      timer=setTimeout(channel.expire,ms)
    }
    try {
      budget(channel===beat?7000:20000,'headers')
      channel.reason='network'
      const path=channel===beat?'heartbeat':'poll?workerId='+encodeURIComponent(workerId)
      const res=await fetch(hubUrl+'/api/worker/'+path,{...options,redirect:'error',signal:ctrl.signal})
      if (!res.ok) {
        channel.reason='HTTP '+res.status
        channel.permanent=res.status<500 && ![408,429].includes(res.status)
        void res.body?.cancel().catch(()=>{})
        throw Error(channel.reason)
      }
      // Claimed jobs may contain attachments. Give the body its own budget.
      budget(30000,'body')
      channel.reason='invalid-response'
      const data=await res.json()
      if (!data || data.ok===false) throw Error(channel.reason)
      channel.reason='local'
      return data
    } finally {
      clearTimeout(timer)
      channel.ctrl=null
    }
  }
  function send() {
    if (stopped) return Promise.resolve()
    if (pending) return pending
    clearTimeout(beat.timer)
    beat.timer=null
    beat.permanent=false
    beat.reason='local'
    beat.bytes=null
    const started=Date.now()
    pending=heartbeat(options=>{
      beat.prepareMs=Date.now()-started
      beat.bytes=typeof options.body==='string'?Buffer.byteLength(options.body):null
      return receive(beat,options)
    }).then(()=>{
      if (!stopped) recover(beat)
    },()=>{
      if (stopped) return
      retry(beat,send)
      failed(beat.reason)
    }).finally(()=>{pending=null})
    return pending
  }
  async function listen() {
    if (stopped) return
    poll.permanent=false
    poll.reason='local'
    try {
      const data=await receive(poll,{method:'GET',headers:headers()})
      if (stopped) return
      if (data.unregistered) {
        unregistered?.()
        if (!beat.timer) void send()
        poll.reason='unregistered'
        retry(poll,listen)
        return
      }
      recover(poll)
      transport.flush()
      if (Array.isArray(data.jobs)) for (const job of data.jobs) void transport.accept(job)
      schedule(poll,listen,0)
    } catch {
      if (!stopped) retry(poll,listen)
    }
  }
  function start() {
    tick=setInterval(()=>{if (!beat.timer) void send()},interval)
    tick.unref?.()
    // On macOS sleep can pause monotonic timers. Check real deadlines after
    // a wall-clock gap without cancelling a still-valid attachment transfer.
    lastTick=Date.now()
    watch=setInterval(()=>{
      const now=Date.now(),gap=now-lastTick
      lastTick=now
      if (gap<5000) return
      report(beat,'clock-gap gapMs='+gap)
      for (const channel of [beat,poll]) {
        if (channel.ctrl && channel.deadline<=now) channel.expire()
      }
      if (!beat.permanent) void send()
    },1000)
    watch.unref?.()
    const first=send()
    void first.then(listen)
    return first
  }
  function stop() {
    stopped=true
    clearInterval(tick)
    clearInterval(watch)
    for (const channel of [beat,poll]) {
      clearTimeout(channel.timer)
      channel.ctrl?.abort()
    }
  }
  return {start,send,stop,get pending(){return pending}}
}
