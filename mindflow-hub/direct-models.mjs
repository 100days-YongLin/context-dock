import {codexCommands} from './direct-command.mjs'
import {validModelId} from './direct-catalog.mjs'
// Device-scoped data only. Never merge this with Orca models or infer support
// from another worker with the same engine.
const engines=['codex','antigravity']
const states=['ready','signed-out','missing','error','unknown']
const valid=(value,max=256)=>typeof value==='string' && value.length>0 && value.length<=max &&
  value===value.trim() && !/[\x00-\x1f\x7f]/.test(value)
const fail=message=>{throw Object.assign(Error(message),{notSent:true})}

export function modelCatalog(source) {
  const directModels={},directStatus={}
  for (const agent of engines) {
    const status=source?.directStatus?.[agent]
    directStatus[agent]=states.includes(status)?status:'unknown'
    const rows=source?.directModels?.[agent]
    const models=directModels[agent]=[]
    if (!Array.isArray(rows)) continue
    const seen=new Set()
    for (const row of rows) {
      if (!validModelId(row?.id) || seen.has(row.id) || row.id==='default') continue
      seen.add(row.id)
      const efforts=Array.isArray(row.efforts)?[...new Set(row.efforts.filter(v=>valid(v,64)))]:[]
      models.push({id:row.id,label:valid(row.label)?row.label:row.id,efforts,
        ...(efforts.includes(row.defaultEffort) && {defaultEffort:row.defaultEffort}),
        ...(typeof row.isDefault==='boolean' && {isDefault:row.isDefault})})
    }
  }
  const names=source?.directCommandCatalog?.codex
  const directCommandCatalog=Array.isArray(names)?{codex:codexCommands.filter(name=>names.includes(name))}:{}
  return {directModels,directStatus,directCommandCatalog}
}

export function validateDirectModel(worker,{agent,model,effort}) {
  if (!engines.includes(agent) || worker?.directEngines?.[agent]!==true)
    fail('目标设备不支持该直连引擎，请更新 Worker 并检查 CLI')
  const status=worker.directStatus?.[agent]
  if (status==='signed-out') fail('请先在目标设备登录直连引擎')
  if (status==='missing') fail('目标设备未检测到直连引擎，请检查 CLI')
  const useDefault=model==null || model==='' || model==='default'
  const hasEffort=effort!==undefined && effort!==''
  // Older workers advertise only CLI presence. Allow the original default
  // path, but never turn a specific model or effort into a default.
  if (useDefault && !hasEffort) return
  // A local login check can time out independently of model/list. An exact
  // catalog match allows the CLI to authenticate, never a default fallback.
  const rows=modelCatalog(worker).directModels[agent]
  if (status!=='ready' && !(status==='unknown' && rows.length))
    fail('目标设备的直连模型目录尚不可用，请刷新或更新 Worker')
  const selected=rows.find(m=>useDefault?m.isDefault:m.id===model)
  if (!selected) fail('目标设备未列出该直连模型，请重新选择')
  if (hasEffort && !selected.efforts.includes(effort)) fail('目标设备的直连模型不支持该思考强度')
}

export function directSelection(node,input,worker) {
  if (!['model','agent','host','effort','runtime'].some(key=>input[key]!==undefined)) return
  if (input.effort!==undefined) node.effort=input.effort
  validateDirectModel(worker,node)
}

export function directQuery(worker,settings,query) {
  if (!query || query==='default') return
  if (!valid(query,280)) fail('直连模型标识无效')
  const [engine,id,...extra]=query.split('::')
  if (extra.length || id==='' || (id && !engines.includes(engine))) fail('请使用 引擎::模型ID')
  if (engines.includes(engine)) {
    settings.agent=engine
    settings.model=id || 'default'
    return
  }
  const matches=engines.filter(agent=>worker.directModels?.[agent]?.some(m=>m.id===query))
  if (matches.length!==1) fail('请使用目标设备的完整直连引擎和模型 ID')
  settings.agent=matches[0]
  settings.model=query
}

// Old Workers can still execute CLI-default jobs. Do not send unknown jobs
// to them or replace another host's directory on missing/late receipts.
export async function refreshWorkers(input,workers,online,submit,onChange) {
  const targets=input.host && input.host!=='auto'?[workers.get(input.host)]:[...workers.values()].filter(w=>online(w) && w.refreshDirect)
  await Promise.all(targets.map(async worker=>{
    if (!online(worker)) fail('目标设备已离线')
    if (!worker.refreshDirect) fail('请更新目标设备 Worker 后刷新直连模型')
    const result=await submit(worker.id,'refreshDirectCatalog',{},25000,true)
    if (workers.get(worker.id)!==worker || !worker.refreshDirect || !result?.directStatus || !result?.directModels)
      fail('设备或目录已变化，请重新刷新')
    const next=modelCatalog(result)
    next.directEngines={codex:result.directEngines?.codex===true,antigravity:result.directEngines?.antigravity===true}
    // A later heartbeat normally repeats this catalog, so it won't trigger a push.
    const changed=onChange && Object.keys(next).some(key=>JSON.stringify(worker[key])!==JSON.stringify(next[key]))
    Object.assign(worker,next)
    if (changed) onChange()
  }))
}
