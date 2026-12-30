// Quota is a desktop-only, on-demand read. Never add it to catalog snapshots,
// heartbeats or task history. Treat both the engine and remote replies as untrusted.
export function quotaHost(input) {
  const host=input?.host
  if (Array.isArray(input) || Object.keys(input || {}).length!==1 || !Object.hasOwn(input,'host') ||
      typeof host!=='string' || !/^[\w-][\w.-]{0,127}$/.test(host) || host==='auto')
    throw Error('请选择具体执行设备')
  return host
}

const empty=(status='error')=>({status,windows:[],checkedAt:Date.now()})
const windowLabel=/^(?:(?:Gemini|Claude \/ GPT|额度组 \d{1,4}) · )?(?:\d{1,6} ?(?:h|d|m|小时|分钟|天)|主窗口|次窗口|每周|每日|每月)$/
const statuses=new Set(['ready','unsupported','signed-out','error','missing'])
const timestamp=n=>Number.isSafeInteger(n) && n>=1e12 && n<1e13
function engine(row,allowCount=false) {
  if (!statuses.has(row?.status)) return empty()
  const result={status:row.status,windows:[],checkedAt:timestamp(row.checkedAt)?row.checkedAt:Date.now()}
  if (result.status!=='ready') return result
  if (!Array.isArray(row.windows)) return empty()
  for (const w of row.windows.slice(0,32)) {
    if (!w || typeof w!=='object' || Array.isArray(w)) continue
    const count=Object.hasOwn(w,'remainingCount')
    if (count===Object.hasOwn(w,'remainingPercent')) continue
    const n=count?w.remainingCount:w.remainingPercent
    if (count ? !allowCount || !Number.isSafeInteger(n) || n<0 : !Number.isFinite(n) || n<0 || n>100) continue
    // Never pass through an arbitrary account name, diagnostic or provider ID.
    const label=typeof w.label==='string' && windowLabel.test(w.label)
      ?w.label:'窗口 '+(result.windows.length+1)
    const item=count?{label,remainingCount:n}:{label,remainingPercent:n}
    if (timestamp(w.resetsAt)) item.resetsAt=w.resetsAt
    result.windows.push(item)
  }
  return result.windows.length ? result : empty()
}
export function safeQuota(value) {
  return {codex:engine(value?.codex),antigravity:engine(value?.antigravity,true)}
}

// Allow the CLI to finish and clean up before timing out the Worker, then
// reserve time for job polling and both network hops inside the 35s UI limit.
const probeTimeout=17000,jobTimeout=22000
export const quotaBridgeTimeout=26000

// The engine owns the short cache, keyed by CLI, account home and native scope.
export async function localQuota(agent) {
  let timer
  try {
    const probe=import('./direct-quota.mjs').then(async m=>agent===undefined
      ? m.readDirectQuota() : {[agent]:await m.readEngineQuota(agent)})
    const deadline=new Promise(resolve=>{timer=setTimeout(resolve,probeTimeout)})
    return safeQuota(await Promise.race([probe,deadline]))
  } catch { return safeQuota() }
  finally { clearTimeout(timer) }
}

const inFlight=new WeakMap()
export async function hubQuota(req,token,input,workers,online,submit) {
  if (!token || req.headers.authorization!=='Bearer '+token)
    throw Object.assign(Error('需要 Hub 管理连接'),{statusCode:403})
  const host=quotaHost(input)
  if (host==='local') throw Error('请选择 Hub 执行设备')
  const worker=workers.get(host)
  if (!worker || !online(worker)) return {host,...safeQuota()}
  if (!worker.getQuota) return {host,codex:empty('unsupported'),antigravity:empty('unsupported')}
  if (!inFlight.has(worker)) {
    const query=Promise.resolve().then(()=>submit(host,'getQuota',{},jobTimeout,true))
      .then(value=>safeQuota(workers.get(host)===worker && worker.getQuota ? value : null))
      .catch(()=>safeQuota()).finally(()=>inFlight.delete(worker))
    inFlight.set(worker,query)
  }
  return {host,...await inFlight.get(worker)}
}
