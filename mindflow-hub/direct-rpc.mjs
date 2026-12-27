import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {setTimeout as delay} from 'node:timers/promises'

// One stdio process per turn. Server requests have their own ID namespace.
export async function withRpc({file,args,cwd,env,signal,onLaunchFailure},run) {
  const child=spawn(file,args,{cwd,env,detached:true,stdio:['pipe','pipe','ignore']})
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity})
  const pending=new Map()
  const failed=Promise.withResolvers()
  const exited=new Promise(resolve=>child.once('close',resolve))
  let sequence=0,closed=false,cancelling,observed=false
  const fail=error=>failed.reject(error)
  const disconnected=()=>fail(Error('直连引擎连接中断，请检查安装与登录状态'))
  let spawnError
  child.on('error',error=>{spawnError=error;disconnected()})
  child.stdin.on('error',disconnected)
  lines.on('error',disconnected)
  lines.on('close',disconnected)
  // A descendant may inherit stdout and prevent EOF after the engine exits.
  // Allow buffered replies to drain. Never arm this guard on a live process.
  let drainTimer
  child.once('exit',()=>{
    if (!closed) drainTimer=setTimeout(disconnected,200)
  })
  function send(data) {
    if (!closed && child.stdin.writable) child.stdin.write(JSON.stringify({jsonrpc:'2.0',...data})+'\n')
  }
  const rpc={
    notify:(method,params)=>send({method,params}),
    // Only retry an explicitly rejected resume of the same session.
    // Server requests (including approvals) and notifications veto recovery.
    async resume(method,params,{allowResume=false,beforeRetry}={}) {
      try { return await rpc.call(method,params) }
      catch (error) {
        const fallback=method==='session/load' && allowResume && error.resumeRejection==='unsupported'
        const overloaded=method==='thread/resume' && error.resumeRejection==='overloaded'
        if ((!fallback && !overloaded) || observed || closed) throw error
        if (overloaded) await delay(250,undefined,{signal})
        if (closed || observed || child.exitCode!==null || child.signalCode) throw error
        signal?.throwIfAborted()
        beforeRetry?.()
        signal?.throwIfAborted()
        try { return await rpc.call(fallback?'session/resume':method,params) }
        catch (last) {
          // An unsuccessful recovery must not detach a migration's saved thread.
          last.resumeRejection ??= 'recovery-failed'
          throw last
        }
      }
    },
    call(method,params,timeout=60000) {
      if (closed) return Promise.reject(Error('引擎已关闭'))
      const id=++sequence
      const request=Promise.withResolvers()
      const timer=timeout && setTimeout(()=>request.reject(Error(method+' 等待引擎响应超时')),timeout)
      pending.set(id,{...request,method})
      send({id,method,params})
      return request.promise.finally(()=>{clearTimeout(timer);pending.delete(id)})
    }
  }
  async function receive(line) {
    if (closed || !line.trim()) return
    let msg
    try { msg=JSON.parse(line) } catch { throw Error('直连引擎协议数据无效') }
    const {method,id,params={}}=msg
    if (method) observed=true
    if (method && id!=null) {
      const result=await rpc.request?.(method,params)
      send(result===undefined?{id,error:{code:-32601,message:'Unsupported request'}}:{id,result})
    } else if (method) rpc.event?.(method,params)
    else {
      const request=pending.get(id)
      if (!request) return
      if (msg.error) {
        // Do not forward stderr, raw server messages or provider IDs to Hub history.
        const hint=/authenticat|login|unauthorized|sign in/i.test(msg.error.message)?'，请先在本机登录引擎':''
        const code=Number.isInteger(msg.error.code)?' ('+msg.error.code+')':''
        const error=Error(request.method+' 失败'+code+hint)
        // Codex also uses -32600 for missing threads. Match the rejected
        // method itself, never the numeric code alone or the expected list.
        if (/^(?:thread\/goal\/(get|set|clear)|hooks\/list|plugin\/installed|mcpServerStatus\/list|account\/usage\/read|skills\/list|thread\/compact\/start|thread\/read|model\/list)$/.test(request.method) && !('result' in msg) &&
            (msg.error.code===-32601 || (msg.error.code===-32600 &&
             typeof msg.error.message==='string' &&
             msg.error.message.startsWith('Invalid request: unknown variant `'+request.method+'`'))))
          error.code='DIRECT_COMMAND_UNSUPPORTED'
        if (!hint && !('result' in msg) && msg.error.data==null && typeof msg.error.message==='string') {
          if (msg.error.code===-32601) error.resumeRejection='unsupported'
          if (msg.error.code===-32001 && /^server overloaded[;,] retry later\.?$/i.test(msg.error.message))
            error.resumeRejection='overloaded'
        }
        request.reject(error)
      } else request.resolve(msg.result)
    }
  }
  lines.on('line',line=>receive(line).catch(fail))
  function abort() {
    cancelling=rpc.cancel?.()
    fail(signal.reason || Error('已停止'))
  }
  signal?.addEventListener('abort',abort,{once:true})
  try {
    await Promise.race([run(rpc),failed.promise])
  } finally {
    signal?.removeEventListener('abort',abort)
    // A native goal needs a bounded pause acknowledgement before interrupt.
    if (cancelling) await cancelling.catch(()=>{})
    closed=true
    clearTimeout(drainTimer)
    for (const request of pending.values()) request.reject(Error('引擎已关闭'))
    child.stdin.end()
    // Let the interrupt reach the engine before reaping its private process group.
    await Promise.race([exited,delay(signal?.aborted?600:200,undefined,{ref:false})])
    // Inspect only external termination before our own cleanup signals.
    if (!signal?.aborted && (spawnError || child.signalCode))
      onLaunchFailure?.(spawnError || {signal:child.signalCode})
    if (child.pid) {
      try { process.kill(-child.pid,'SIGTERM') } catch {}
      if (child.exitCode===null && !child.signalCode) {
        await Promise.race([exited,delay(500,undefined,{ref:false})])
        if (child.exitCode===null && !child.signalCode) {
          try { process.kill(-child.pid,'SIGKILL') } catch {}
        }
      }
    }
    child.stdout.destroy()
  }
}
