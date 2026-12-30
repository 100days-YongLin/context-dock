import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {mkdtemp,rm} from 'node:fs/promises'
import {realpathSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {cliEnvironment,executable} from './direct-catalog-cli.mjs'
import {withRpc} from './direct-rpc.mjs'
import {nativeWorker} from './direct-worker-mcp.mjs'

const run=promisify(execFile)
const testing=!!process.env.NODE_TEST_CONTEXT
// Allow RPC child cleanup, then settle each engine before the 17 s local RPC deadline.
const timeout=15000,probeLimit=timeout+1200
const signedOut=/please (?:sign|log) in|not (?:signed|logged) in|unauthorized|authentication required|please run agy login|请先在本机登录引擎/i
const unsupported=/unknown (?:command|flag)|unrecognized (?:command|option)|method not found|not supported/i
const result=(status,windows=[])=>({status,windows,checkedAt:Date.now()})
const quota=(label,percent,reset)=>({label,remainingPercent:Math.round(percent*100)/100,
  ...(Number.isSafeInteger(reset) && reset>0 && reset<=8640000000000000 && {resetsAt:reset})})

function codexWindows(data) {
  // The compatibility view and the keyed view normally repeat the same limits.
  const limits=data?.rateLimitsByLimitId?.codex ?? data?.rateLimits
  const windows=[]
  for (const key of ['primary','secondary']) {
    const w=limits?.[key]
    if (!Number.isFinite(w?.usedPercent) || w.usedPercent<0 || w.usedPercent>100) continue
    const mins=w.windowDurationMins
    const label=!Number.isSafeInteger(mins) || mins<=0 ? (key==='primary'?'主窗口':'次窗口') :
      mins%1440===0?mins/1440+' 天':mins%60===0?mins/60+' 小时':mins+' 分钟'
    windows.push(quota(label,100-w.usedPercent,Number.isSafeInteger(w.resetsAt)?w.resetsAt*1000:undefined))
  }
  return windows
}

async function codexQuota(file,cwd,env) {
  let windows
  await withRpc({file,args:['app-server','--stdio'],cwd,env,signal:AbortSignal.timeout(timeout)},async rpc=>{
    await rpc.call('initialize',{clientInfo:{name:'mindflow',version:'1.0.0'}})
    rpc.notify('initialized',{})
    windows=codexWindows(await rpc.call('account/rateLimits/read',{}))
  })
  return result(windows.length?'ready':'unsupported',windows)
}

const durations=new Map([['weekly','7 天'],['5h','5 小时'],['daily','每日'],['monthly','每月']])
const groupNames=new Map([['Gemini Models','Gemini'],['Claude and GPT models','Claude / GPT']])
async function agyQuota(file,cwd,env) {
  const {stdout}=await run(file,['usage','--json'],{cwd,env,timeout,killSignal:'SIGKILL',maxBuffer:512*1024})
  // Never interpret top-level usage (inference tokens), response prose or
  // model context as account quota. No free-form CLI strings leave the host.
  let data
  try { data=JSON.parse(stdout) }
  catch {
    if (signedOut.test(stdout)) return result('signed-out')
    if (unsupported.test(stdout)) return result('unsupported')
    return result('error')
  }
  if (data?.status && data.status!=='SUCCESS')
    return result(signedOut.test(data.response)?'signed-out':'error')
  const command=data?.command
  const groups=command?.data?.groups
  if (command?.name!=='usage' || !Array.isArray(groups)) return result('unsupported')
  const windows=[]
  for (const [i,group] of groups.slice(0,32).entries()) {
    if (!Array.isArray(group?.buckets)) continue
    const name=groupNames.get(group.name) ?? '额度组 '+(i+1)
    for (const bucket of group.buckets) {
      const duration=durations.get(bucket?.window)
      const fraction=bucket?.remaining_fraction
      if (!duration || !Number.isFinite(fraction) || fraction<0 || fraction>1) continue
      const reset=bucket.reset_time
      const ms=typeof reset==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(reset)?
        Date.parse(reset):undefined
      windows.push(quota(name+' · '+duration,fraction*100,ms))
      if (windows.length===32) return result('ready',windows)
    }
  }
  return result(windows.length?'ready':'unsupported',windows)
}

// A CLI timeout alone cannot bound inherited pipes or awaited filesystem
// cleanup. A stuck probe must neither mask its peer nor pin the shared cache.
async function probe(file,read) {
  let timer
  try {
    const deadline=new Promise(resolve=>{timer=setTimeout(()=>resolve(result('error')),probeLimit)})
    return await Promise.race([readEngine(file,read),deadline])
  } finally { clearTimeout(timer) }
}

async function readEngine(file,read) {
  if (!file) return result('missing')
  let cwd
  try {
    cwd=await mkdtemp(path.join(os.tmpdir(),'mindflow-quota-'))
    return await read(file,cwd,cliEnvironment(cwd))
  } catch (error) {
    const hint=[error.message,error.stdout,error.stderr].join(' ')
    if (signedOut.test(hint)) return result('signed-out')
    if (error.resumeRejection==='unsupported' || unsupported.test(hint)) return result('unsupported')
    return result('error')
  } finally {
    if (cwd) await rm(cwd,{recursive:true,force:true}).catch(()=>{})
  }
}

function binary(name) {
  const file=executable(name)
  if (!file || !(testing || process.env.NODE_TEST_CONTEXT)) return file
  // Tests may only launch private fixtures, even with a real CLI on PATH.
  try {
    const home=realpathSync(process.env.HOME)
    if (home.startsWith(realpathSync(os.tmpdir())+path.sep) && realpathSync(file).startsWith(home+path.sep)) return file
  } catch {}
}

// A local panel may request just one engine. Coalesce with an existing
// probe for that engine only, never resolve or launch the other executable.
const engines=new Map()
export async function readEngineQuota(agent) {
  if (!['codex','antigravity'].includes(agent)) throw Error('无效的额度引擎')
  const restricted=nativeWorker()
  if (restricted && agent==='antigravity') return result('unsupported')
  const codex=agent==='codex',file=binary(codex?'codex':'agy')
  const key=JSON.stringify([process.env.HOME,process.env.CODEX_HOME,file,restricted])
  let entry=engines.get(agent)
  if (entry?.key!==key || Date.now()>=entry.expires) {
    entry={key,expires:Date.now()+probeLimit}
    entry.pending=probe(file,codex?codexQuota:agyQuota).then(row=>{
      entry.expires=Date.now()+(row.status==='error'?3000:15000)
      return row
    })
    engines.set(agent,entry)
  }
  return structuredClone(await entry.pending)
}

let cache
// Only called by an explicit device request. No timers, heartbeat polling or
// disk cache. Concurrent callers share the probe but never a mutable response.
export async function readDirectQuota() {
  const codex=binary('codex'),restricted=nativeWorker()
  const agy=restricted?undefined:binary('agy')
  const key=JSON.stringify([process.env.HOME,process.env.CODEX_HOME,codex,agy,restricted])
  if (cache?.key!==key || Date.now()>=cache.expires) {
    const entry=cache={key,expires:Date.now()+probeLimit}
    entry.pending=Promise.all([probe(codex,codexQuota),restricted?result('unsupported'):probe(agy,agyQuota)])
      .then(([codex,antigravity])=>{
        entry.expires=Date.now()+([codex,antigravity].some(r=>r.status==='error')?3000:15000)
        return {codex,antigravity}
      })
  }
  return structuredClone(await cache.pending)
}
