import fs from 'node:fs'
import path from 'node:path'
import {timingSafeEqual} from 'node:crypto'
import {parentIds} from './parents.mjs'

// Hub-private binding survives object spreads but cannot be supplied over JSON.
export const taskScope=Symbol('task access scope')

export function taskLimited(page,node) {
  const byId=new Map(page.nodes.map(n=>[n.id,n]))
  const seen=new Set(),pending=[node]
  while (pending.length) {
    const current=pending.pop()
    if (!current || seen.has(current.id)) continue
    if (current.accessLimit==='default') return true
    seen.add(current.id)
    for (const id of parentIds(current)) pending.push(byId.get(id))
  }
  return false
}

const valid=mode=>mode==='default' || mode==='full'
const denied=()=>Object.assign(Error('需要独立的 Hub 管理授权'),{statusCode:403})
const same=(a,b)=>{
  if (!a || typeof b!=='string') return false
  const x=Buffer.from(a),y=Buffer.from(b)
  return x.length===y.length && timingSafeEqual(x,y)
}

// Keep restrictions outside the mutable graph and last-seen Worker records.
// A damaged policy must never silently revert to unrestricted operation.
export function hubAccess({dataDir,write,authToken,adminToken,fresh,known}) {
  const file=path.join(dataDir,'access-limits.json')
  let limits=new Map()
  try {
    const {version,hosts}=JSON.parse(fs.readFileSync(file,'utf8'))
    if (version!==1 || !Array.isArray(hosts) || hosts.some(h=>typeof h!=='string' || !h))
      throw Error('Hub 权限上限文件无效')
    limits=new Map(hosts.map(h=>[h,true]))
  } catch (e) { if (e.code!=='ENOENT') throw Error('请先核对 Hub 权限上限文件') }

  function set(req,input) {
    if (!authToken || !adminToken || adminToken===authToken ||
        !same('Bearer '+authToken,req.headers.authorization) ||
        !same(adminToken,req.headers['x-mindflow-admin'])) throw denied()
    const {host,mode}=input
    if (!valid(mode) || typeof host!=='string' || !host || !known(host) ||
        Object.keys(input).some(k=>!['host','mode'].includes(k))) throw Error('请核对设备和权限上限')
    const next=new Map(limits)
    if (mode==='default') next.set(host,true)
    else next.delete(host)
    write(file,{version:1,hosts:[...next.keys()]})
    limits=next
    return {host,mode}
  }

  function report(worker,capabilities) {
    const mode=capabilities?.accessLimit===true && valid(capabilities.accessMode)
      ? capabilities.accessMode : undefined
    const changed=worker.accessMode!==mode || (mode!==undefined && !fresh(worker))
    worker.accessMode=mode
    return changed
  }

  function view(worker) {
    if (!fresh(worker) || !valid(worker.accessMode)) return {}
    return {accessMode:limits.has(worker.id)?'default':worker.accessMode}
  }

  // Re-evaluate at claim as well as submission. Never loosen an in-flight
  // restriction. Old Workers cannot interpret the dedicated wire type.
  function restrict(job,worker,limited=false) {
    const steer=job.type==='direct:steer'
    if (!steer && !['direct:runNode','direct:command','direct:handoff','direct:restricted'].includes(job.type)) return
    // An existing turn may have started with more permissions than the
    // current request. Preserve the strictest ceiling through pickup so the
    // Worker can refuse a full-access lease without starting another turn.
    const narrow=steer && (worker.accessMode!=='full' || job.payload.accessLimit==='default')
    if (job.payload.answerQuestion || (!narrow && !limited && !limits.has(worker.id) && job.type!=='direct:restricted')) return
    if (!fresh(worker) || !valid(worker.accessMode))
      throw Object.assign(Error('目标设备未确认支持 Hub 权限上限，请更新 Worker 并等待心跳'),{notSent:true})
    if (!steer) job.type='direct:restricted'
    job.payload.accessLimit='default'
  }
  // Preserve explicit task and Hub ceilings through queueing. Inherit still
  // delegates the device policy to the executing Worker's local settings.
  function queueLimited(page,node,host) {
    return taskLimited(page,node) || limits.has(host)
  }
  return {set,report,view,restrict,queueLimited}
}

// The executor only needs the selected instruction, never the pending FIFO.
export function executionPayload(payload) {
  const {messageQueue,queueRevision,queuePaused,queueFailure,queueResumeKey,accessMode,accessLimit,...node}=payload.node
  const {accessLimit:ignored,accessMode:mode,...rest}=payload
  if (payload.expectedTurnId!==undefined) delete rest.sessionReviewed
  return {...rest,node}
}
