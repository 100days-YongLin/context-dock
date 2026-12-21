import {createHmac} from 'node:crypto'

export const catalog='mindflow.executionCatalog',configure='mindflow.configureExecution'
const binding=['pageId','nodeId','expectedSessionId']
const choices=['workerId','model','effort','backgroundBrowser','includeChildren']
export const engine=v=>v==='codex' || v==='antigravity'
const validLimit=v=>v==='default' || v==='inherit'
const record=v=>v && typeof v==='object' && !Array.isArray(v)
const exact=(obj,keys)=>record(obj) && Object.keys(obj).length===keys.length && keys.every(k=>Object.hasOwn(obj,k))
const clean=v=>typeof v==='string' && v.length<=256 && !/[\p{C}]/u.test(v)
const id=v=>clean(v) && !!v.trim()
const model=v=>typeof v==='string' && /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,159}$/.test(v)
const effort=v=>typeof v==='string' && /^[a-z][a-z0-9_-]{0,31}$/.test(v)
const label=v=>clean(v) && /^[\p{L}\p{N} ._()+-]{1,96}$/u.test(v) && v.trim()?v:''
const reject=()=>{throw Object.assign(Error('请刷新并核对可选设备、模型和当前会话'),{statusCode:403,mobileSafe:true})}

export function checkExecution(body) {
  if (!exact(body,['name','input'])) reject()
  const {name,input}=body
  const fields=name===configure?[...binding,...choices]:[...binding]
  if (record(input) && Object.hasOwn(input,'agent')) {
    if (!engine(input.agent) || !id(input.expectedSessionId) || Object.hasOwn(input,'accessLimit') ||
        name===configure && (input.includeChildren!==false || input.agent==='antigravity' && input.backgroundBrowser)) reject()
    fields.push('agent')
  }
  if (name===configure && record(input) && Object.hasOwn(input,'accessLimit')) {
    if (!validLimit(input.accessLimit)) reject()
    fields.push('accessLimit')
  }
  if (![catalog,configure].includes(name) || !exact(input,fields) ||
      !id(input.pageId) || !id(input.nodeId) || !clean(input.expectedSessionId)) reject()
  if (name===configure && (!id(input.workerId) || !/^[0-9a-f]{64}$/.test(input.workerId) || !model(input.model) || input.effort!=='' && !effort(input.effort) ||
      typeof input.backgroundBrowser!=='boolean' || typeof input.includeChildren!=='boolean')) reject()
}

export function executionFields(n) {
  return {model:model(n.model)?n.model:'',effort:effort(n.effort)?n.effort:'',
    backgroundBrowser:n.backgroundBrowser===true}
}

const engineFields=['agent','model','effort']
export function matchesExpectedEngine(pin,selection) {
  return selection?.explicit===true && exact(pin,engineFields) &&
    engineFields.every(key=>typeof pin[key]==='string' && pin[key]===selection[key])
}

export function pendingSelection(n) {
  // Old handoffs predate the explicit engine/model tuple and only supported Codex.
  if (n.executionAgent===undefined && n.executionModel===undefined && n.executionEffort===undefined)
    return {agent:'codex',...executionFields(n.executionEffective || {})}
  if (!engine(n.executionAgent) || !model(n.executionModel) ||
      n.executionEffort!=='' && !effort(n.executionEffort)) return null
  return {agent:n.executionAgent,model:n.executionModel,effort:n.executionEffort,
    backgroundBrowser:n.executionAgent==='codex' && n.executionBackgroundBrowser===true}
}

const reasons=new Set(['设备离线或心跳过期','未检测到直连 Codex','Codex 尚未登录','Codex 模型目录未就绪',
  '未检测到直连 Antigravity','Antigravity 尚未登录','Antigravity 模型目录未就绪'])
export function workerHandle(target,device,key) {
  if (!id(device?.hash) || !id(key)) reject()
  return createHmac('sha256',device.hash)
    .update(JSON.stringify(['execution',...binding.map(k=>target[k]),key])).digest('hex')
}

function models(rows) {
  if (!Array.isArray(rows)) return []
  const choices=new Map()
  for (const row of rows) {
    const key=row?.id ?? row?.model
    if (!model(key)) continue
    const efforts=Array.isArray(row.efforts)?[...new Set(row.efforts.filter(effort))]:[]
    choices.set(key,choices.has(key)?null:{model:key,label:label(row.label) || key,efforts,
      ...(efforts.includes(row.defaultEffort) && {defaultEffort:row.defaultEffort}),
      ...(row.isDefault===true && {isDefault:true})})
  }
  return [...choices.values()].filter(Boolean)
}

// Resolve handles only against the fresh Hub catalog for this authenticated
// share, canvas, card and session. No worker registry is sent to the phone.
export function executionOptions(raw,target,device) {
  if (!Array.isArray(raw?.workers) || !id(device?.hash) || raw.allowed===false ||
      binding.some(k=>raw[k]!==undefined && raw[k]!==target[k])) reject()
  const {agent}=target
  const current=raw.effective ?? raw.current ?? raw
  // The catalog is scoped by the query. effective.agent describes the
  // selected engine, which may differ from the catalog being browsed.
  if (agent!==undefined && (!engine(agent) || !engine(raw.effective?.agent) ||
      raw.agent!==agent || raw.affectedCount!==1)) reject()
  const handles=new Map()
  const workers=[]
  for (const w of raw.workers) {
    const key=w?.workerId ?? w?.id
    if (agent && key!==current.workerId) continue
    if (!id(key) || w.selectable===false || w.disabled===true) continue
    const workerId=workerHandle(target,device,key)
    if (handles.has(workerId)) reject()
    const safe=label(w.label)
    const online=w.online===true
    const available=online && w.ready!==false?models(w.models):[]
    const ready=available.length>0 && (w.ready===true || w.ready===undefined)
    const reason=ready?'':reasons.has(w.reason)?w.reason:online?'设备未就绪':'设备离线或心跳过期'
    const row={workerId,label:safe && safe!==key?safe:'设备 '+(workers.length+1),online,ready,reason,
      models:ready?available:[],backgroundBrowser:agent!=='antigravity' && ready && w.backgroundBrowser===true,
      ...(['default','full'].includes(w.accessMode) && {accessMode:w.accessMode})}
    handles.set(workerId,key)
    workers.push(row)
  }
  const workerId=workers.find(w=>handles.get(w.workerId)===current.workerId)?.workerId || ''
  const affectedCount=Number.isSafeInteger(raw.affectedCount) && raw.affectedCount>0?raw.affectedCount:1
  // Only the task catalog declares support. Device accessMode is display-only.
  const supported=Object.hasOwn(raw,'accessLimit') && validLimit(raw.accessLimit)
  if (agent && !workerId) reject()
  const selected=agent && current.agent!==agent?{}:current
  return {view:{workers,workerId,...(agent && {agent}),...executionFields(selected),affectedCount,
    ...(supported && {accessLimit:raw.accessLimit})},resolve(input){
    if (input.agent!==agent || agent && (input.workerId!==workerId || input.includeChildren!==false ||
        Object.hasOwn(input,'accessLimit'))) reject()
    const specified=Object.hasOwn(input,'accessLimit')
    if (specified && (!supported || !validLimit(input.accessLimit))) reject()
    const worker=workers.find(w=>w.workerId===input.workerId)
    if (!worker?.ready || input.backgroundBrowser && !worker.backgroundBrowser) reject()
    const option=worker.models.find(m=>m.model===input.model) ||
      (input.model==='default' && worker.models.find(m=>m.isDefault))
    if (!option || (input.effort && !option.efforts.includes(input.effort))) reject()
    return {...target,workerId:handles.get(worker.workerId),model:input.model,effort:input.effort,
      backgroundBrowser:input.backgroundBrowser,includeChildren:input.includeChildren,
      ...(specified && {accessLimit:input.accessLimit})}
  }}
}
