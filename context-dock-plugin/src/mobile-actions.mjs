import {historyHandle,historyPosition,olderToken,attachImages,imageBinding,imageData,imageHandle,queuedImages,unavailableImage} from './mobile-chat-images.mjs'
import {restricted,staleItem,steerFields,steerMutation} from './mobile-steer.mjs'
import {activeOverview} from './mobile-overview.mjs'
import {canvasId,canvasTitle,pageTitle} from './mobile-canvases.mjs'
import {manageTask,checkManageTask,taskControls,taskMutation} from './mobile-manage-task.mjs'
import {queueAction,checkQueue,queueControls,resolveQueue,verifyQueueResult} from './mobile-queue.mjs'
import {catalog,configure,checkExecution,engine,pendingSelection,matchesExpectedEngine,executionFields,executionOptions,workerHandle} from './mobile-execution.mjs'
import {hubDeliveries,hubBytes} from './mobile-hub-files.mjs'
import {mobileFiles} from './mobile-files.mjs'
import {createHash,randomUUID} from 'node:crypto'
import {unpackPrompt} from './prompt-decoder.mjs'
import {codexCommands,nativeCommands} from './direct-command.mjs'
import {isCodexThread} from './codex-native.mjs'

export function deny(message='手机端不支持该操作',statusCode=403) {
  throw Object.assign(Error(message),{statusCode,mobileSafe:true})
}
const claim='mindflow.claimDelivery'
const snapshot='mindflow.getSnapshot', read='mindflow.readChat', send='mindflow.runNode', stop='mindflow.stopNode'
const valid=(s,max=256)=>typeof s==='string' && s.length>0 && s.length<=max
const states=new Set(['working','idle','done','failed','interrupted','waiting','blocked','offline','paused'])
const state=value=>states.has(value)?value:'idle'
const value=x=>typeof x==='string'?x:''
const text=(x,max=32000)=>value(x).slice(0,max)
const allowed=n=>n.kind!=='resource' && !isCodexThread(n) && !n.readOnly
const runtime=n=>n.runtime==='direct'?'direct':'orca'

// Keep the wire representation intact. Reject paths and extra attachment
// fields before the first RPC, and never include a filename or URL in errors.
const MiB=1024*1024
function photoInput(input) {
  const {images,promptOverride}=input
  const invalid=()=>deny('请使用有效的 PNG 或 JPEG 图片',400)
  if (!Array.isArray(images) || images.length>4) deny('每条消息最多添加 4 张图片',400)
  if (!images.length) return input
  if (!valid(input.pageId) || !valid(input.nodeId) || !valid(input.requestId,128) ||
      typeof input.expectedSessionId!=='string') deny('请核对图片所属任务和会话')
  if (input.answerQuestion || input.steer || input.questionId!==undefined ||
      promptOverride!==undefined && typeof promptOverride!=='string' ||
      /^\/|^【后台浏览器/.test(value(promptOverride).trim())) deny('图片只能随普通消息发送',400)
  let total=0
  const checked=[]
  for (const item of images) {
    if (!item || typeof item!=='object' || Array.isArray(item) ||
        Object.keys(item).some(k=>!['dataUrl','name','mimeType'].includes(k))) invalid()
    const {dataUrl,name,mimeType}=item
    const png=mimeType==='image/png'
    if (!png && mimeType!=='image/jpeg') invalid()
    if (!valid(name,120) || !/^[\p{L}\p{N}_-][\p{L}\p{N} ._()-]*\.(?:png|jpe?g)$/iu.test(name) ||
        name.includes('..') || png!==/\.png$/i.test(name)) invalid()
    const prefix='data:'+mimeType+';base64,'
    if (typeof dataUrl!=='string' || !dataUrl.startsWith(prefix)) invalid()
    const encoded=dataUrl.slice(prefix.length)
    if (encoded.length>4*Math.ceil(MiB/3)) deny('单张图片不能超过 1 MiB',413)
    const bytes=Buffer.from(encoded,'base64')
    total+=bytes.length
    if (bytes.length>MiB || total>2*MiB) deny('单张图片上限 1 MiB，合计上限 2 MiB',413)
    if (bytes.toString('base64')!==encoded ||
        bytes.toString('hex',0,png?8:3)!==(png?'89504e470d0a1a0a':'ffd8ff')) invalid()
    checked.push({dataUrl,name,mimeType})
  }
  return {...input,images:checked,promptOverride:value(promptOverride).trim() || '请查看图片'}
}

const pending=n=>!!(n.hasPendingQuestion || n.pendingQuestionKey || n.pendingQuestion)
const blocked=n=>!!(n.executionUnconfirmed || n.sessionBlocked || n.sessionOccupied || n.blocked)
const backlog=n=>Array.isArray(n.messageQueue)?n.messageQueue:[]
const failedQueue=n=>!!n.queueFailure || backlog(n).some(item=>item?.sendError || staleItem(n,item))
const needsQueue=n=>n.liveState==='working' || backlog(n).length>0

// Index once per snapshot. A duplicated session identifier cannot prove
// which device owns a write, even if both workers report the same label.
function lookup(snap) {
  const hub=snap.hubMode==='standalone' || snap.hubMode==='remote-bridged'
  const hosts=new Map()
  for (const h of snap.catalog?.hosts || []) {
    if (valid(h?.id)) hosts.set(h.id,hosts.has(h.id)?null:h)
  }
  const sessions=new Map()
  for (const a of snap.orcaSessions || []) {
    if (a?.orcaSessionId) sessions.set(a.orcaSessionId,sessions.has(a.orcaSessionId)?null:a)
  }
  return n=>{
    const host=n.sessionHost || n.launchedHost || n.host
    const live=sessions.get(n.orcaSessionId)
    const device=hosts.get(host)
    const conflict=live===null || device===null || (live && host && live.host && live.host!==host)
    const mismatch=conflict || (hub && n.launchedHost && n.launchedHost!==host)
    // Only handoff follows the Hub's legacy placeholder rule. Never infer a
    // queue destination or a session owner from a placeholder.
    const legacy=hub && runtime(n)==='orca' && valid(n.sessionHost) &&
      !['local','auto'].includes(n.sessionHost) && ['local','auto'].includes(n.launchedHost)
    const executionConflict=conflict || (mismatch && !legacy) ||
      (hub && n.orcaSessionId && n.host && !['local','auto',host].includes(n.host))
    // A standalone Hub supplies both registries. Older local snapshots may
    // lack them, but an ambiguous or conflicting binding is never actionable.
    const unverified=hub && (!valid(host) || host==='auto' || device?.online!==true || !live || live.host!==host)
    return {host,device,hub,mismatch,executionConflict,session:mismatch?undefined:live,uncertain:mismatch || unverified ||
      (Array.isArray(snap.orcaSessions) && !live) || device?.online===false}
  }
}

// A missing runtime is legacy history. Only the Hub can replace that
// binding through a confirmed handoff, never via the ordinary send queue.
function native(n,owner) {
  return !owner.mismatch && runtime(n)==='direct' && !n.executionPending && !n.executionUnconfirmed &&
    (!owner.session?.runtime || owner.session.runtime==='direct')
}

function canQueue(n,owner) {
  const {host,session,uncertain}=owner
  if (restricted(n) || restricted(session) || !native(n,owner) || uncertain || host && n.host && n.host!==host && !['local','auto'].includes(n.host)) return false
  if (session && (pending(session) || blocked(session) ||
      (session.agent && n.agent && session.agent!==n.agent) ||
      !['working','idle','done',undefined].includes(session.state))) return false
  return valid(n.orcaSessionId) && needsQueue(n) && ['working','idle','done'].includes(n.liveState) &&
    !n.planId && !pending(n) && !blocked(n) && !n.queuePaused && !failedQueue(n) &&
    !n.handoffFrom && backlog(n).length<20
}

function photoTarget(n,owner,scope) {
  if (n.canSendImages===false) return false
  if (n.executionPending) return scope.execution===true && !!handoffSelection(n,owner) && configurable(n,owner)
  if (!native(n,owner)) return false
  if (n.orcaSessionId && owner.hub && owner.uncertain) return false
  return owner.device?.pasteImages!==false && !n.planId && !blocked(n) && !pending(n) && !n.queuePaused &&
    !failedQueue(n) && !['offline','waiting','paused','blocked'].includes(n.liveState) &&
    (!needsQueue(n) || canQueue(n,owner))
}

// Queue cards may be delegations, attachment wrappers or generated context.
// Never use an error, attachment name, prompt fallback or sender as a preview.
function queuePreview(n,items=backlog(n)) {
  const result=[]
  for (const q of items) {
    if (!q || staleItem(n,q) || q.dispatchedBy || q.supersedesItemId || /^q_mcp_/i.test(q.id) ||
        q.workflow || q.subagentLaunch || q.questionRelay || q.answerQuestion ||
        q.hidden || q.private || q.targetWorkDir || q.questionId ||
        q.role && q.role!=='user' || q.kind && q.kind!=='message' ||
        [q.images,q.files,q.fileMeta,q.imageMeta].some(a=>a?.length)) continue
    const message=value(q.text).trim()
    if (!message || /^【|^────|【(?:附件文件|附图|上游|本节点|当前节点)|orca_session_id:|[\\/]|\b(?:bearer|token|password|secret|api[_-]?key)\b/i.test(message)) continue
    if (/(?:q_|node_|page_|worker_)[a-z0-9_-]{4,}|[a-f0-9]{8}-[a-f0-9-]{27}|%2f|%5c|(?:session|question|item|request|device)Id\s*[:=]/i.test(message) ||
        [q.id,n.orcaSessionId].some(id=>valid(id) && (message===id || id.length>=8 && message.includes(id)))) continue
    result.push([...message.replace(/[\p{C}\s]+/gu,' ').slice(0,160)].slice(0,80).join(''))
    if (result.length===20) break
  }
  return result
}

const queueText=(node,item)=>queuePreview(node,[item])[0]

export function mobileSteerMutation(snap,input,device) {
  const node=findTask(findMobilePage(snap,input.pageId),input.nodeId)
  return steerMutation(node,lookup(snap)(node),input,device)
}

export function mobileQueueMutation(snap,input,device) {
  const page=findMobilePage(snap,input.pageId)
  const node=findTask(page,input.nodeId)
  return resolveQueue(input,node,queueControls(node,lookup(snap)(node),page.id,device,queueText))
}

function isoTime(...values) {
  for (const v of values) {
    const ms=typeof v==='number'?v:typeof v==='string' && /^\d{4}-\d\d-\d\dT/.test(v)?Date.parse(v):0
    if (ms>0 && ms<=8640000000000000) return new Date(ms).toISOString()
  }
  return ''
}

// Keep the device ceiling in the catalog. A Hub-computed task restriction
// can narrow a known mode, never supply a missing mode or grant access.
function taskAccess(n,device) {
  const mode=device?.accessMode
  if (mode!=='default' && mode!=='full') return {}
  return {accessMode:n.effectiveAccessLimit==='default'?'default':mode}
}

function accessInfo(n,{hub,host,device,session,uncertain}) {
  if (n.executionPending || !hub || runtime(n)!=='direct' || n.planId || uncertain || host!==n.sessionHost ||
      n.host!==host || session?.runtime!=='direct' || session.agent!==n.agent ||
      session.state==='offline' || n.liveState==='offline') return {}
  return taskAccess(n,device)
}

function queueStatus(n) {
  return {queueCount:backlog(n).length,queuePaused:!!n.queuePaused,queueFailed:failedQueue(n),
    blocked:blocked(n) || n.liveState==='blocked'}
}

function nodeInfo(n,owner) {
  const {host,session,device}=owner
  const label=text(device?.label || session?.hostLabel || n.hostLabel,96).trim()
  return {
    ...accessInfo(n,owner),
    host:label && label!==host && !/[\\/\p{C}]/u.test(label)?label:host==='local'?'本机':host==='auto'?'自动选择':'',
    lastActivityAt:isoTime(session?.lastActivityAt,n.lastActivityAt,n.lastProgress?.lastActivityAt,session?.updatedAt,n.updatedAt),
    ...queuedImages(n,owner),...queueStatus(n),
    queuePreview:owner.mismatch || owner.executionConflict || restricted(n) || restricted(session)?[]:queuePreview(n),canQueue:canQueue(n,owner)
  }
}

// Never forward raw errors or queue metadata to the phone.
function guidance(n) {
  if (n.executionUnconfirmed) return '接手结果未确认，请核对目标设备，勿重复发送。'
  if (blocked(n)) {
    if (n.sessionBlockCause==='occupied') return '会话被占用。请在 Mac 退出占用窗口，核对待发消息后恢复。'
    if (n.sessionBlockCause==='returned') return '消息已退回。请在 Mac 核对原会话和待发消息后恢复。'
    return '投递未确认。请在 Mac 核对原会话后恢复，勿重复发送。'
  }
  if (n.liveState==='offline') return '设备离线。请唤醒执行电脑并检查网络，再刷新。'
  if (failedQueue(n) || n.queuePaused) return '待发队列已暂停，请在 Mac 核对并恢复。'
  if (n.messageQueue?.length) return '消息正在排队，请等待送达，勿重复发送。'
  if (n.liveState==='failed') {
    const error=value(n.lastError)
    if (/登录|认证|unauthori[sz]ed|sign in/i.test(error)) return '请在执行电脑重新登录对应引擎，再核对任务。'
    if (/限流|额度|quota|rate limit/i.test(error)) return '请在执行电脑检查额度或限流，稍后重试。'
    if (/超时|timeout|timed out/i.test(error)) return '执行超时，请在电脑核对结果，勿重复发送。'
  }
  return ''
}

function visibleQuestion(q) {
  if (!q || !valid(q.id,512) || !Array.isArray(q.questions)) return null
  return {id:q.id,ordinal:Number(q.ordinal),questions:q.questions.map(item=>({
    id:text(item.id,512),title:text(item.title),multiSelect:!!item.multiSelect,
    options:(item.options || []).map(o=>({id:text(o.id,512),label:text(o.label)}))
  }))}
}

export function findMobilePage(snap,pageId) {
  if (!snap || snap.remoteUnavailable) deny('当前画布暂不可用，请在 Mac 检查连接',503)
  const pages=snap.pages?.filter(p=>p.id===pageId)
  if (!canvasId(pageId) || pages?.length!==1) deny('请在 Mac 重新选择画布')
  return pages[0]
}

function taskParents(n,visibleIds) {
  const visible=id=>id!==n.id && visibleIds.has(id)
  const parentId=visible(n.parentId)?n.parentId:null
  const extra=Array.isArray(n.extraParentIds)?n.extraParentIds:[]
  const extraParentIds=[...new Set(extra.filter(id=>visible(id) && id!==parentId))]
  return {parentId,extraParentIds}
}

function taskLayout(n,visibleIds) {
  // Offsets are relative to the automatic tree, not absolute screen positions.
  const {x,y}=n.offset || {}
  const placed=[x,y].every(v=>Number.isFinite(v) && Math.abs(v)<=100000)
  return {...taskParents(n,visibleIds),...(placed && {offset:{x,y}})}
}

function configurable(n,owner) {
  return !owner.executionConflict && !n.planId && !n.parentPlanId && !n.handoffFrom && !n.recovery &&
    !blocked(n) && !pending(n) && !n.pendingApproval && !n.queuePaused && !failedQueue(n) && !needsQueue(n) &&
    !['waiting','blocked','paused'].includes(n.liveState) && (runtime(n)==='direct' || !!n.orcaSessionId)
}

function engineIdle(n,owner) {
  const {host,session}=owner
  const idle=row=>!row || (!restricted(row) && !pending(row) && !blocked(row) && !row.hasPendingApproval &&
    !row.pendingApproval && !row.hasPendingQueue && !row.journal?.hasPendingQueue && !row.queueResumeKey &&
    !row.steerTurnId && !row.dispatchAt && !row.running && !row.busy && !row.working && !row.dispatching && !row.launching &&
    (['idle','done','interrupted','cancelled','stopped'].includes(row.liveState || row.state || 'idle') ||
      ((row.liveState || row.state)==='failed' && row.runtime==='direct' && row.agent==='antigravity' &&
        row.lastErrorCode==='DIRECT_LOCATION_UNSUPPORTED')))
  return configurable(n,owner) && valid(n.orcaSessionId) && valid(host) && !['local','auto'].includes(host) &&
    !owner.uncertain && owner.device?.online===true && (!n.workDirHost || n.workDirHost===host) &&
    (!n.executionPending || n.executionWorkerId===host) && idle(n) && idle(session) &&
    (!session?.agent || session.agent===n.agent) && (!session?.runtime || session.runtime==='direct') &&
    (!n.launchedAgent || n.launchedAgent===n.agent) && runtime(n)==='direct' && engine(n.agent)
}

function handoffSelection(n,owner,requireIdle=true) {
  if (!valid(n.executionWorkerId)) return null
  const selection=pendingSelection(n)
  if (!selection) return null
  // Older Hubs also attached the full Codex tuple to ordinary transfers.
  // Only an explicit engine choice can ever target Antigravity.
  const explicit=n.executionEngineSwitch ?? (selection.agent==='antigravity')
  if (typeof explicit!=='boolean' || !explicit && selection.agent!=='codex') return null
  if (explicit && (!n.executionAgent || n.executionAgent===n.agent || n.executionWorkerId!==owner.host ||
      runtime(n)!=='direct' || (requireIdle && !engineIdle(n,owner)))) return null
  return {...selection,explicit}
}

function confirmEngine(input,receipt,current,owner,original) {
  const pending=original!==input.agent
  const selected=pending?handoffSelection(current,owner):current
  if (!receipt || !engineIdle(current,owner) || current.agent!==original ||
      !!current.executionPending!==pending || selected?.agent!==input.agent || pending && !selected.explicit ||
      selected.model!==input.model || (selected.effort ?? '')!==input.effort ||
      receipt.agent!==input.agent || receipt.model!==input.model || receipt.effort!==input.effort ||
      receipt.backgroundBrowser!==input.backgroundBrowser ||
      (!pending && !!current.backgroundBrowser!==input.backgroundBrowser))
    deny('引擎切换未确认，请刷新核对',409)
}

// The old binding remains authoritative until the Hub confirms the new thread.
// Only the selected destination supplies the pending card's display metadata.
function executionView(n,pageId,snap,source,scope,device,receipt) {
  if (scope?.execution!==true) return {}
  const fields={canConfigureExecution:configurable(n,source),...(n.executionUnconfirmed && {executionUnconfirmed:true})}
  if (!n.executionPending) return fields
  // Preserve a verified destination while the original session is temporarily
  // busy. Its readiness controls writes, not the identity shown on refresh.
  const selection=handoffSelection(n,source,false)
  if (!selection) return {...fields,executionPending:true,executionUnconfirmed:true,canConfigureExecution:false,
    canQueue:false,blocked:true,sessionBlocked:true,guidance:'接手目标未确认，请刷新核对。'}
  if (!handoffSelection(n,source)) fields.canConfigureExecution=false
  const target={pageId,nodeId:n.id,expectedSessionId:value(n.orcaSessionId)}
  const workerId=workerHandle(target,device,n.executionWorkerId)
  const hosts=snap.catalog?.hosts?.filter(w=>w.id===n.executionWorkerId) || []
  const host=hosts.length===1?hosts[0]:null
  const label=value(host?.label).trim()
  const selected=receipt?.nodeId===n.id && receipt.workerId===workerId?receipt:null
  const {agent,model,effort}=selection
  return {...fields,executionPending:true,workerId,runtime:'direct',agent,canQueue:false,
    // Legacy and cross-device Codex transfers use the original catalog.
    ...(selection.explicit && {executionAgent:agent,executionModel:model,executionEffort:effort}),
    host:label && label!==host?.id && !/[\\/\p{C}]/u.test(label)?label.slice(0,96):'目标设备',
    ...executionFields(n.executionAgent ? selection : selected || selection),
    ...(selected && {backgroundBrowser:selected.backgroundBrowser}),
    ...(host?.online && taskAccess(n,host)),
    ...(fields.canConfigureExecution && n.liveState==='offline' && {liveState:'idle'}),
    ...(fields.canConfigureExecution && {guidance:'已选择接手设备。发送普通消息后将新建 '+(agent==='codex'?'Codex':'Antigravity')+' 会话，保留原历史。'})}
}

// Only snapshot reads may include the overview. The cloud connector supplies
// directory pages exclusively after checking an explicit all-pages grant.
export function mobileSnapshot(snap,pageId,scope,device,pages=[findMobilePage(snap,pageId)]) {
  const owner=lookup(snap)
  const overview=activeOverview(snap,pages,(page,activity)=>{
    if (restricted(page)) return []
    const rows=new Map(),seen=new Set()
    for (const n of page.nodes) {
      if (!canvasId(n?.id)) continue
      if (seen.has(n.id)) {
        rows.delete(n.id)
        continue
      }
      seen.add(n.id)
      if (!allowed(n) || restricted(n) || n.orcaSessionId && !canvasId(n.orcaSessionId)) continue
      const source=owner(n),session=activity(n,page)
      if (session===null || restricted(source.session) || restricted(session)) continue
      const flags=queueStatus(n)
      if (scope.execution===true && n.executionPending && !handoffSelection(n,source,false)) flags.blocked=true
      rows.set(n.id,{source:n,session,id:n.id,title:canvasTitle(n.title,'未命名任务'),
        liveState:state(n.liveState),...flags,hasPendingQuestion:pending(n),
        orcaSessionId:value(n.orcaSessionId)})
    }
    for (const row of rows.values()) Object.assign(row,taskParents(row.source,rows))
    return [...rows.values()]
  })
  return {...view(snap,pageId,scope,device,undefined,owner),activeOverview:overview}
}

// Project every response, including mutation receipts. Never serialize Hub
// configuration, tools, file paths, upstream inputs or unrelated sessions.
function view(snap,pageId,scope,device,receipt,owner=lookup(snap)) {
  const page=findMobilePage(snap,pageId)
  const visible=page.nodes.filter(allowed)
  const visibleIds=new Set(visible.map(n=>n.id).filter(id=>valid(id)))
  const nodes=visible.map(n=>({
    id:value(n.id),...nodeInfo(n,owner(n)),...taskLayout(n,visibleIds),title:text(n.title,256),
    agent:value(n.agent),...executionFields(n),runtime:runtime(n),liveState:state(n.liveState),
    orcaSessionId:value(n.orcaSessionId),hasPendingQuestion:pending(n),
    pendingQuestionKey:value(n.pendingQuestionKey),pendingQuestionTitle:text(n.pendingQuestionTitle,300),
    guidance:guidance(n),sessionBlocked:blocked(n),planId:value(n.planId),lastAssistantMessage:text(n.lastAssistantMessage,1200),
    canSendImages:photoTarget(n,owner(n),scope),
    ...steerFields(n,owner(n),pageId,device),
    ...queueControls(n,owner(n),pageId,device,queueText),
    ...taskControls(n,scope,visibleIds),
    ...executionView(n,pageId,snap,owner(n),scope,device,receipt)
  }))
  return {...(scope.execution===true && {canConfigureExecution:true}),activePageId:pageId,pages:[{id:pageId,title:pageTitle(snap,page),nodes}]}
}

const commands=new Set(codexCommands)
// Tool labels can contain commands (including ACP titles). Only emit fixed
// descriptions derived from known event kinds, names and lifecycle states.
const tools=new Map([
  ['ask_question','提问'],['request_user_input','提问'],['request_user_input_async','提问'],
  ['exec_command','命令'],['write_stdin','命令交互'],['apply_patch','修改文件'],
  ['imageGeneration','生成图片'],['collabAgentToolCall','协作代理'],['dynamicToolCall','工具'],
  ['dispatch_to_child_agent','派发子任务'],['read_child_agent','查看子任务'],
  ['browser_navigate','打开网页'],['browser_snapshot','查看网页'],['browser_click','点击网页'],
  ['browser_type','填写网页'],['browser_close','关闭浏览器'],['browser_take_screenshot','网页截图'],
  ['shell','命令'],['commandExecution','命令'],['execute','命令'],
  ['read','读取文件'],['read_file','读取文件'],['edit','编辑文件'],['write','写入文件'],
  ['fileChange','修改文件'],['webSearch','搜索'],['search','搜索'],['mcpToolCall','工具']
])
function progress(e,running) {
  if (e.role && !['assistant','tool','system'].includes(e.role)) return
  if (e.kind==='error') return e.state==='interrupted' || e.text==='直连任务已停止'?'本轮已停止':'本轮执行失败'
  if (e.kind==='question') return '引擎发起提问'
  if (e.kind==='imageView' || e.imageOperation==='view') return '查看图片'
  if (!['tool','tool-call','stage','phase','status','progress','turn'].includes(e.kind)) return
  const tool=e.kind==='tool' || e.kind==='tool-call'
  if (tool && !e.name && !e.state) return
  const name=value(e.name).replace(/^mcp__(?:mindflow_browser|context_dock)__/,'')
  const label=tool?tools.get(name) || '工具':e.kind==='turn'?'本轮任务':'任务阶段'
  const status=['running','in_progress','inProgress','started'].includes(e.state)?(running?'执行中':'记录'):
    ['done','completed','success','succeeded'].includes(e.state)?'已完成':
    ['error','failed','failure'].includes(e.state)?'失败':
    ['cancelled','interrupted','ended'].includes(e.state)?'已结束':
    ['waiting','pending','blocked'].includes(e.state)?'等待中':'记录'
  return label+' · '+status
}

function publicEntry(e) {
  if (e && (!e.kind || e.kind==='message') &&
      (e.toolCallId || e.tool_call_id || e.tool_calls || e.toolResult || e.toolInput || e.arguments || e.args)) return false
  return e && !e.hidden && !e.private && !e.reasoning && !e.subagentRow && !e.subagent_row &&
    (!e.channel || e.channel==='final' || e.channel==='commentary') &&
    (!e.type || ['text','message','input_text','output_text','tool','tool-call','status','error','progress','stage','phase','turn','question','imageView'].includes(e.type))
}

// question-relay sends these envelopes as user turns. Match the complete
// envelope after unpacking, never the heading alone or a quoted fragment.
const relayHeading='【MindFlow 直属子代理待确认】'
// The prose changes across relay versions. Identify tool calls and their
// routing payloads, keeping the match anchored to one whole user turn.
function relayNotice(body,target) {
  if (!body.startsWith(relayHeading)) return false
  const lines=body.slice(relayHeading.length).split(/\r?\n/)
  try {
    let args,childId
    if (lines.length===1) {
      // Approval labels and policy instructions vary. Keep the approval
      // marker and the final dispatch call distinct from ordinary tool mentions.
      args=/^[^{}？?。]+待审批。[^{}]*\bdispatch_to_child_agent\s+(\{.*\})$/u.exec(lines[0])?.[1]
    } else {
      if (lines.length!==5 || !lines[0] || !lines[3]) return false
      const sourceJson=/^来源\s+(\{.*\})$/u.exec(lines[1])?.[1]
      const dispatch=lines[4]
      if (!sourceJson) return false
      const start=dispatch.indexOf('{'),end=dispatch.lastIndexOf('}')
      if (start<0 || end<=start || !/\bcontext_dock\b.*\bdispatch_to_child_agent\b/u.test(dispatch.slice(0,start))) return false
      const suffix=dispatch.slice(end+1)
      if (!suffix.includes('prompt') || !/\bread_child_agent\b[^。]*。$/u.test(suffix)) return false
      args=dispatch.slice(start,end+1)
      const source=JSON.parse(sourceJson),questions=JSON.parse(lines[2])
      childId=source.nodeId
      if (!valid(source.sessionId) || source.sessionId===target.expectedSessionId || !valid(childId) ||
          !Array.isArray(questions) || !questions.length ||
          !questions.every(q=>typeof q.题干==='string' && ['单选','多选','自由回答'].includes(q.类型) && Array.isArray(q.选项))) return false
    }
    if (!args) return false
    const {nodeId,parentSessionId,role,questionId}=JSON.parse(args)
    return nodeId===target.nodeId && valid(parentSessionId) && parentSessionId===target.expectedSessionId &&
      valid(role) && role.trim()!=='' && role!==nodeId && (!childId || childId===role) &&
      typeof questionId==='string' && /^[a-f0-9]{32}$/.test(questionId) &&
      args===JSON.stringify({nodeId,parentSessionId,role,questionId})
  } catch { return false }
}

function chatEntry(e,running,target) {
  if (!publicEntry(e)) return
  const ordinal=Number.isSafeInteger(e.ordinal)?e.ordinal:null
  const summary=progress(!e.kind && e.type?{...e,kind:e.type}:e,running)
  if (e.role==='assistant' && (e.kind==='imageView' || e.imageOperation==='view' && (!e.kind || e.kind==='message')))
    return {ordinal,kind:'message',role:'assistant',text:'查看图片'}
  if (summary) return {ordinal,kind:'progress',role:'assistant',text:summary}
  if (!['user','assistant'].includes(e.role) || (e.kind && e.kind!=='message') ||
      (e.type && !['text','message','input_text','output_text'].includes(e.type))) return
  let body=value(e.text)
  if (e.role==='user') {
    body=unpackPrompt(body)
    if (relayNotice(body,target)) return
    if (/^【(?:本节点挂载的输入上下文|当前节点团队拓扑|上游\/前序节点接力背景)】/.test(body)) body='[已隐藏挂载上下文]'
  }
  return {ordinal,kind:'message',role:e.role,text:text(body)}
}

function chatView(chat,target,binding) {
  const sid=target.expectedSessionId
  if (!chat || (chat.orcaSessionId && chat.orcaSessionId!==sid)) deny('会话已切换，请刷新')
  const raw=Array.isArray(chat.entries)?chat.entries:[]
  const lastUser=raw.findLastIndex(e=>e?.role==='user')
  const running=chat.state==='working' && !chat.pendingQuestion
  const entries=[]
  for (let i=raw.length-1;i>=0 && entries.length<100;i--) {
    const row=chatEntry(raw[i],running && i>lastUser,target)
    if (!row) continue
    attachImages(row,raw[i],i,binding)
    entries.push(row)
  }
  entries.reverse()
  if (chat.state==='failed' && !raw.some(e=>e?.kind==='error'))
    entries.push({ordinal:Number.isSafeInteger(chat.journal?.errorEntry?.ordinal)?chat.journal.errorEntry.ordinal:null,kind:'progress',role:'assistant',text:'本轮执行失败'})
  return {orcaSessionId:sid,state:state(chat.state),entries,pendingQuestion:visibleQuestion(chat.pendingQuestion),
    commandsKnown:Array.isArray(chat.commands) && chat.commandsKnown!==false,
    commands:Array.isArray(chat.commands)?[...new Set(chat.commands.filter(c=>commands.has(c)))]:[]}
}

// Only follow explicit Hub links. Never manufacture a missing previous index
// or reuse a prior thread's cursor, image handles, questions or deliveries.
async function prependArchives(entries,head,target,call) {
  const bound=page=>page?.orcaSessionId===target.expectedSessionId &&
    (page.pageId===undefined || page.pageId===target.pageId) &&
    (page.nodeId===undefined || page.nodeId===target.nodeId) &&
    (page.source===undefined || page.source?.pageId===target.pageId && page.source?.nodeId===target.nodeId)
  if (!bound(head)) deny()
  let cursor=head.cursor
  const older=[]
  let bytes=4*MiB-Buffer.byteLength(JSON.stringify(entries))
  for (let hop=0;hop<8 && entries.length+older.length<100 && bytes>0;hop++) {
    const previous=cursor?.previous
    if (!Number.isSafeInteger(previous) || previous<0 || Object.keys(cursor).length!==1) break
    const prior=await call(read,{...target,cursor:{previous}})
    if (!bound(prior) || prior.readOnly!==true || prior.offline!==true) deny()
    const rows=chatView(prior,target).entries
    for (let i=rows.length-1;i>=0 && entries.length+older.length<100;i--) {
      const row={...rows[i],ordinal:-1-older.length}
      bytes-=Buffer.byteLength(JSON.stringify(row))+1
      if (bytes<0) break
      older.push(row)
    }
    cursor=prior.cursor
    if (!previous || cursor?.previous!==previous-1) break
  }
  entries.unshift(...older.reverse())
}

function findTask(page,id) {
  const matches=page.nodes.filter(n=>n.id===id)
  if (!valid(id) || matches.length!==1 || !allowed(matches[0])) deny()
  return matches[0]
}

// Both gateway and mapped relay derive the permitted cursor from a live head.
export function mobileHistoryCursor(snap,head,input,device) {
  const node=findTask(findMobilePage(snap,input.pageId),input.nodeId)
  const binding=imageBinding(node,lookup(snap)(node),head,input,device)
  const cursor=historyPosition(binding,input.historyToken)
  if (!olderToken(binding,head.cursor) || cursor.before>head.cursor.before) deny('历史位置已变化，请刷新对话',409)
  return cursor
}

async function earlierPage(snap,node,target,input,device,scope,call) {
  try {
    const cursor=mobileHistoryCursor(snap,await call(read,target),input,device)
    const query={...target,cursor}
    if (input.imageId!==undefined) return previewImage(snap,node,target,input,device,scope,call,query)
    const raw=await call(read,query)
    const fresh=await call(snapshot,{})
    const current=findTask(findMobilePage(fresh,target.pageId),target.nodeId)
    const binding=imageBinding(current,lookup(fresh)(current),raw,target,device)
    historyPosition(binding,input.historyToken)
    const {entries}=chatView(raw,target,binding)
    const next=olderToken(binding,raw.cursor,cursor.before)
    return {orcaSessionId:target.expectedSessionId,entries,...(next && {olderToken:next})}
  } catch (err) {
    if (err?.mobileSafe && err.statusCode===401) throw err
    deny('历史位置已变化，请刷新对话',409)
  }
}

// Redeem only a handle from the same visible page, never a text-derived path.
export function mobileImageMutation(snap,chat,input,device) {
  const {pageId,nodeId,expectedSessionId,imageId}=input
  if (!imageHandle(imageId)) unavailableImage()
  const node=findTask(findMobilePage(snap,pageId),nodeId)
  const target={pageId,nodeId,expectedSessionId}
  const binding=imageBinding(node,lookup(snap)(node),chat,target,device)
  if (!binding) unavailableImage()
  if (input.historyToken!==undefined) historyPosition(binding,input.historyToken)
  chatView(chat,target,binding)
  const path=binding.paths.get(imageId)
  if (!path) unavailableImage()
  return {...target,path}
}

async function previewImage(snap,node,target,input,device,scope,call,query=target) {
  try {
    const {imageId}=input
    const request=mobileImageMutation(snap,await call(read,query),input,device)
    const result=await call('mindflow.readImage',request)
    const dataUrl=imageData(result,target,lookup(snap)(node).host || 'local',scope)
    const chat=await call(read,query)
    const fresh=await call(snapshot,{})
    if (mobileImageMutation(fresh,chat,input,device).path!==request.path) unavailableImage()
    return {pageId:target.pageId,nodeId:target.nodeId,orcaSessionId:target.expectedSessionId,imageId,dataUrl}
  } catch (error) {
    if (error?.mobileSafe && error.statusCode===401) throw error
    unavailableImage()
  }
}

// Apply the same public-message boundary when issuing and redeeming handles.
// Never fall back to an earlier turn by filtering hidden rows out of the chat.
function currentFiles(page,node,chat,device) {
  if (!Array.isArray(chat?.entries) || blocked(node) || pending(node)) return []
  const last=chat.entries.findLast(e=>e?.kind!=='tool' || e.state==='running')
  if (!publicEntry(last) || last.role!=='assistant' || last.imageOperation ||
      (last.type && !['text','message','output_text'].includes(last.type))) return []
  return hubDeliveries(page,node,chat,device)
}

async function claimHubFile(page,node,target,id,device,scope,call) {
  if (!scope.enabled || !/^hub\.[\w-]{43}$/.test(id)) deny()
  const unavailable='交付已变化或无法下载，请到执行任务的原设备领取。'
  try {
    const match=(owner,task,chat)=>currentFiles(owner,task,chat,device).find(f=>f.id===id)
    const item=match(page,node,await call(read,target))
    if (!item) deny(unavailable,409)
    const result=await call('mindflow.downloadTaskFile',item.input)
    const buffer=hubBytes(result,scope,item.input)
    if (!buffer) deny(unavailable,409)
    // A worker download can outlive the turn, its owner or the phone grant.
    const chat=await call(read,target)
    const fresh=findMobilePage(await call(snapshot,{}),page.id)
    if (!match(fresh,findTask(fresh,node.id),chat)) deny(unavailable,409)
    return {buffer,name:item.name}
  } catch (error) {
    if (error?.mobileSafe && error.statusCode===401) throw error
    deny(unavailable,409)
  }
}

// A retry may reach the opposite route after the node becomes idle or busy.
// Older servers return no replay metadata. Never turn an unresolved receipt
// or a withdrawal into a new success.
function queuedReceipt(result,legacyQueued) {
  if (result.dispatchReplay===undefined) return result.dispatchQueued===undefined?legacyQueued:result.dispatchQueued===true
  if (result.dispatchReplay==='queued') return true
  if (result.dispatchReplay==='sent') return false
  deny('此请求已处理或结果未确认，请刷新核对原会话，勿重复发送',409)
}

// Only the projection can construct this restricted queue mutation. The Hub
// accepts q_ plus 6–48 alphanumeric/underscore characters as a durable receipt.
async function enqueue(call,target,message,host,scope,device) {
  const {requestId,images}=message
  const itemId='q_mobile_'+createHash('sha256').update(requestId).digest('hex').slice(0,40)
  const result=await call('mindflow.queue',{...target,op:'enqueue',itemId,...message})
  const snap=result?.snapshot
  const node=findTask(findMobilePage(snap,target.pageId),target.nodeId)
  if (node.orcaSessionId!==target.expectedSessionId || (node.sessionHost || node.launchedHost || node.host)!==host)
    deny('会话已变化，请核对原待发队列，勿重复发送',409)
  const queued=images && backlog(node).find(q=>q.id===itemId)
  if (queued && queued.imageMeta?.length!==images.length) deny('图片入队未确认，请核对原会话，勿重复发送',409)
  return {...view(snap,target.pageId,scope,device),dispatchQueued:queuedReceipt(result,true)}
}

// Keep overlapping preflights in arrival order for one share and binding.
// Only the Hub stores messages. A slow direct send releases the preflight
// immediately, but overlapping calls must still prove they can enqueue.
const writes=new WeakMap()
async function orderedWrite(owner,pageId,name,input,call,project) {
  let tasks=writes.get(owner)
  if (!tasks) writes.set(owner,tasks=new Map())
  const key=JSON.stringify([pageId,input.nodeId,input.expectedSessionId])
  const current=tasks.get(key)
  const exclusive=name===manageTask || name===queueAction || name===stop || name===configure || input.answerQuestion===true || input.steer===true
  if (current && (current.exclusive || (exclusive && name!==stop)))
    deny('正在处理上一条指令，请稍后核对',429)
  const lane=name===stop || !current?{active:0,exclusive}:current
  const previous=lane.tail
  const {promise,resolve}=Promise.withResolvers()
  lane.tail=promise
  lane.active++
  tasks.set(key,lane)
  try {
    if (previous) await previous
    const guarded=(action,args)=>{
      if (tasks.get(key)!==lane) deny('任务已停止，请刷新核对',409)
      if (action===send) {
        if (previous) deny('请刷新后核对原会话，勿重复发送',409)
        resolve()
      }
      return call(action,args)
    }
    return await project(guarded)
  } finally {
    resolve()
    if (--lane.active===0 && tasks.get(key)===lane) tasks.delete(key)
  }
}

export async function mobileAction(body,pageId,call,device,scope={},owner=device) {
  if (!body || typeof body!=='object' || Array.isArray(body) ||
      Object.keys(body).some(k=>!['name','input'].includes(k))) deny()
  const {name,input={}}=body
  if (name===catalog || name===configure) {
    if (scope.execution!==true || input?.pageId!==pageId) deny()
    checkExecution(body)
    if (name===configure)
      return orderedWrite(owner,pageId,name,input,call,guarded=>projectAction(name,input,pageId,guarded,device,scope))
    return projectAction(name,input,pageId,call,device,scope)
  }
  if (name===manageTask) {
    if (scope.execution!==true || input?.pageId!==pageId) deny()
    checkManageTask(body)
    return orderedWrite(owner,pageId,name,input,call,guarded=>projectAction(name,input,pageId,guarded,device,scope))
  }
  if (name===queueAction) {
    checkQueue(input)
    if (input.pageId!==pageId) deny()
    return orderedWrite(owner,pageId,name,input,call,guarded=>projectAction(name,input,pageId,guarded,device,scope))
  }
  if (![snapshot,read,send,stop,claim].includes(name) || !input || typeof input!=='object' || Array.isArray(input)) deny()
  if (input.pageId!==undefined && input.pageId!==pageId) deny()
  const keys=name===snapshot?['pageId']:['pageId','nodeId','expectedSessionId']
  if (name===claim) keys.push('fileId')
  if (name===read && Object.hasOwn(input,'historyToken')) {
    if (!historyHandle(input.historyToken) || input.pageId!==pageId || !valid(input.expectedSessionId)) deny()
    keys.push('historyToken')
  }
  if (name===read && Object.hasOwn(input,'imageId')) {
    if (!imageHandle(input.imageId) || input.pageId!==pageId || !valid(input.expectedSessionId)) deny()
    keys.push('imageId')
  }
  if (name===send) keys.push('expectedEngine','promptOverride','requestId','runtime','answerQuestion','questionId','steer','steerToken','images')
  if (Object.keys(input).some(k=>!keys.includes(k))) deny()
  if (name===send && input.steerToken!==undefined && (input.steer!==true || input.answerQuestion===true)) deny()
  if (name===send || name===stop) {
    const checked=name===send && Object.hasOwn(input,'images')?photoInput(input):input
    return orderedWrite(owner,pageId,name,checked,call,guarded=>projectAction(name,checked,pageId,guarded,device,scope))
  }
  return projectAction(name,input,pageId,call,device,scope)
}

async function projectAction(name,input,pageId,call,device,scope) {
  const snap=await call(snapshot,{})
  if (name===snapshot) return mobileSnapshot(snap,pageId,scope,device)
  const page=findMobilePage(snap,pageId)
  const node=findTask(page,input.nodeId)
  const sid=value(node.orcaSessionId)
  if (input.expectedSessionId!==undefined && input.expectedSessionId!==sid) deny('会话已切换，请刷新')
  const target={pageId,nodeId:node.id,expectedSessionId:sid}
  if (name===manageTask) {
    if (input.op==='sibling' && node.parentId) findTask(page,node.parentId)
    const result=await call(name,taskMutation(node,input,device,scope))
    const updated=findMobilePage(result?.snapshot,pageId)
    const original=findTask(updated,node.id)
    const task=findTask(updated,result.taskId)
    const parentId=input.op==='child'?node.id:node.parentId || null
    if (!valid(result.taskId) || value(original.orcaSessionId)!==sid ||
        (input.op==='rename' ? task!==original : task===original ||
          (task.parentId || null)!==parentId || task.extraParentIds?.length ||
          input.op==='sibling' && ((original.parentId || null)!==parentId || !original.canCreateSibling))) deny('任务已变化，请刷新核对',409)
    return {snapshot:view(result.snapshot,pageId,scope,device),taskId:result.taskId}
  }
  if (name===queueAction) {
    const mutation=mobileQueueMutation(snap,input,device)
    const result=await call(queueAction,mutation)
    const after=findTask(findMobilePage(result?.snapshot,pageId),node.id)
    const withdrawnText=verifyQueueResult(mutation,node,after,result.withdrawn,
      mutation.op==='withdraw'?lookup(result.snapshot)(after):undefined)
    return {snapshot:view(result.snapshot,pageId,scope,device),...(mutation.op==='withdraw' && {withdrawnText})}
  }
  if (name===catalog || name===configure) {
    const source=lookup(snap)(node),original=node.agent
    if (!configurable(node,source)) deny()
    if (input.agent && (snap.nativeOnly!==true || !engineIdle(node,source) ||
        node.executionPending && !handoffSelection(node,source))) deny()
    const binding=input.agent?{...target,agent:input.agent}:target
    const query=input.includeChildren?{...target,includeChildren:true}:binding
    const options=executionOptions(await call(catalog,query),binding,device)
    if (input.agent && options.view.workerId!==workerHandle(target,device,source.host)) deny()
    if (name===catalog) return options.view
    const result=await call(configure,options.resolve(input))
    const receipt=result?.workers?executionOptions(result,binding,device).view:null
    if (receipt && receipt.workerId!==input.workerId) deny('执行设备已变化，请刷新核对',409)
    const updated=result?.snapshot ?? (result?.pages?result:await call(snapshot,{}))
    const current=findTask(findMobilePage(updated,pageId),node.id)
    if (value(current.orcaSessionId)!==sid) deny('会话已切换，请刷新',409)
    if (input.agent) {
      const after=lookup(updated)(current)
      if (updated.nativeOnly!==true || after.host!==source.host || result?.effective?.agent!==input.agent ||
          result.effective.effort!==input.effort || result.effective.backgroundBrowser!==input.backgroundBrowser)
        deny('执行目标已变化，请刷新核对',409)
      confirmEngine(input,receipt,current,after,original)
    }
    return {...view(updated,pageId,scope,device,{...receipt,nodeId:node.id}),
      ...(input.agent && {agent:input.agent}),
      ...(receipt && {affectedCount:receipt.affectedCount})}
  }
  if (name===claim) {
    if (!sid || input.expectedSessionId!==sid || input.pageId!==pageId || !valid(input.fileId,64)) deny()
    if (input.fileId.startsWith('hub.')) return claimHubFile(page,node,target,input.fileId,device,scope,call)
    const file=await mobileFiles(page,node,scope,device,input.fileId)
    if (!file.buffer) deny('文件已变更或不可领取，请刷新后在 Mac 核对。',409)
    return file
  }
  if (name===read) {
    if (input.historyToken!==undefined) return earlierPage(snap,node,target,input,device,scope,call)
    if (input.imageId!==undefined) return previewImage(snap,node,target,input,device,scope,call)
    const raw=await call(read,target)
    const binding=imageBinding(node,lookup(snap)(node),raw,target,device)
    const chat=chatView(raw,target,binding)
    const owner=lookup(snap)(node)
    const catalog=node.agent==='codex' && !owner.uncertain && owner.device?.directCommandCatalog?.codex
    if (Array.isArray(catalog)) {
      chat.commandsKnown=true
      chat.commands=codexCommands.filter(k=>catalog.includes(k))
    } else if (owner.hub || node.agent!=='codex') chat.commands=chat.commands.filter(k=>nativeCommands.includes(k))
    const next=olderToken(binding,raw.cursor)
    if (next) chat.olderToken=next
    if (scope.execution===true && node.executionPending && chat.state==='offline' &&
        configurable(node,lookup(snap)(node))) chat.state='idle'
    if (scope.execution===true && sid && raw.orcaSessionId===sid && raw.cursor?.previous!==undefined)
      await prependArchives(chat.entries,raw,target,call)
    const archive=await mobileFiles(page,node,scope,device)
    const current=scope.enabled?currentFiles(page,node,raw,device):[]
    if (!current.length) return {...chat,...archive}
    const files=current.map(({id,name})=>({id,name,source:'hub'}))
    return {...chat,files:[...files,...archive.files]}
  }
  const source=lookup(snap)(node)
  const transfer=node.executionPending===true
  if (name===stop) {
    if (!native(node,source) && !(transfer && scope.execution===true && node.executionUnconfirmed===true &&
        valid(node.executionWorkerId) && sid && input.expectedSessionId===sid)) deny('请核对当前执行会话',409)
    if (!sid && !node.planId) deny('没有可停止的会话')
    const result=await call(stop,{...target,stopSource:'mobile',
      ...(!transfer && !node.planId && node.stopTurnId && {expectedStopTurnId:node.stopTurnId})})
    return {mode:text(result.mode,32),snapshot:view(result.snapshot,pageId,scope,device)}
  }
  const prompt=value(input.promptOverride).trim()
  if (!valid(prompt,12000)) deny('请输入 1 至 12000 字的消息',400)
  if (!transfer && !native(node,source))
    deny('请先选择 Codex 执行机，原会话仅保留历史',409)
  const photos=input.images?.length?{images:input.images}:{}
  if (photos.images && (input.expectedSessionId!==sid || !photoTarget(node,source,scope)))
    deny('当前任务不能发送图片，请核对原会话和设备')
  const destination=transfer && handoffSelection(node,source)
  const destinationHost=node.executionWorkerId
  // A PC can cancel a switch without changing the source SID. Carry the
  // phone's exact selection to the Hub for a final check before dispatch.
  const {expectedEngine}=input
  if (Object.hasOwn(input,'expectedEngine') && (snap.nativeOnly!==true || !valid(input.requestId,128) ||
      input.pageId!==pageId || !matchesExpectedEngine(expectedEngine,destination)))
    deny('接手引擎或模型已变化，请刷新核对',409)
  if (transfer && (scope.execution!==true || !destination || !sid ||
      !configurable(node,source) || input.answerQuestion || input.steer ||
      input.questionId!==undefined || /^\/|^【后台浏览器/.test(prompt))) deny('接手首发仅支持普通消息，请刷新核对',409)
  if (node.planId || blocked(node) || (!transfer && node.liveState==='offline') ||
      (input.runtime!==undefined && input.runtime!=='direct')) deny('请先在 Mac 核对任务状态')
  if (sid && input.expectedSessionId!==sid) deny('请先核对原会话')
  if (['answerQuestion','steer'].some(k=>input[k]!==undefined && typeof input[k]!=='boolean')) deny()
  const answer=input.answerQuestion===true
  const steering=input.steer===true && !answer?steerMutation(node,source,input,device):null
  if (answer) {
    if (!sid || input.expectedSessionId!==sid || !valid(input.questionId,512)) deny('请刷新后重新确认提问')
    const q=chatView(await call(read,target),target).pendingQuestion
    if (q?.id!==input.questionId || (node.pendingQuestionKey && node.pendingQuestionKey!==sid+':'+q.ordinal)) deny('提问已变化，请刷新')
  } else if (!steering) {
    if (input.questionId!==undefined || pending(node)) deny('请先处理当前提问')
    if (['waiting','blocked','paused'].includes(node.liveState) || node.queuePaused || failedQueue(node))
      deny('请先在电脑核对任务和队列状态',409)
    if (needsQueue(node) && (!canQueue(node,source) || !input.requestId || /^\/|^【后台浏览器/.test(prompt)))
      deny('当前仅可向原会话排队发送普通消息，请刷新核对',409)
  }
  const id=input.requestId ?? randomUUID()
  if (!valid(id,128) || !id.trim() || /[\x00-\x1f\x7f]/.test(id) || device.sent.has(id))
    deny('请求已处理或标识无效，请刷新核对',409)
  // Reserve before the only write. Never retry a missing receipt as a direct send.
  device.sent.add(id)
  const requestId='mobile:'+device.id+':'+id
  if (!answer && !steering && needsQueue(node)) return enqueue(call,target,{text:prompt,requestId,...photos},
    node.sessionHost || node.launchedHost || node.host,scope,device)
  const result=await call(send,steering || {...target,runtime:'direct',promptOverride:prompt,...photos,
    requestId,...(expectedEngine && {expectedEngine}),...(answer && {answerQuestion:true,questionId:input.questionId,steer:true})})
  if (steering) {
    const next=findTask(findMobilePage(result,pageId),node.id)
    if (next.orcaSessionId!==sid || next.runtime!=='direct' || next.agent!==node.agent ||
        (next.sessionHost || next.launchedHost || next.host)!==source.host || result.dispatchQueued ||
        queuedReceipt(result,false)) deny('插队结果未确认，请核对原会话，勿重复发送',409)
  }
  if (transfer) {
    const next=findTask(findMobilePage(result,pageId),node.id)
    if (next.executionPending || next.executionUnconfirmed || !valid(next.orcaSessionId) || next.orcaSessionId===sid ||
        runtime(next)!=='direct' || next.agent!==destination.agent || queuedReceipt(result,false) ||
        (destination.model && (next.model!==destination.model || (next.effort ?? '')!==destination.effort)) ||
        lookup(result)(next).executionConflict ||
        (next.sessionHost || next.launchedHost || next.host)!==destinationHost)
      deny('接手结果未确认，请刷新核对，勿重复发送',409)
  }
  return {...view(result,pageId,scope,device),dispatchQueued:queuedReceipt(result,false),
    ...(answer && {answerDelivery:result.answerDelivery==='confirmed'?'confirmed':'requested'})}
}
