import {randomUUID} from 'node:crypto'
import {nativeOnly,standalone,legacyReadOnly} from './standalone.mjs'
import {isDirectSid} from './direct-runtime.mjs'
import {dispatchQueueInput,questionParent,validateDispatchRequestId} from './parents.mjs'
import {questionRef} from './question-relay.mjs'
import { querySqliteJson } from './history.mjs'
import os from 'node:os'
import path from 'node:path'
import { matchChildByRole, resolveNodeTeam, formatTeamRosterBlock } from './team.mjs'
import { unpackPrompt } from './prompt-decoder.mjs'

const selector = {
  parentSessionId:{type:'string',description:'主控 MindFlow 会话 ID，可带 orca_session_id: 前缀'},
  nodeId:{type:'string',description:'主控在 MindFlow 画布上的节点 ID'},
  cwd:{type:'string',description:'主控工作目录，仅无会话标识时按唯一根节点定位'}
}
const role = {type:'string',description:'直属子节点的角色名、唯一职责、节点 ID 或 MindFlow 会话 ID'}
const schema = (properties,required=[])=>({type:'object',properties:{...selector,...properties},required})
export const teamTools = [
  {name:'send_feishu_bot_notification',description:'仅在用户明确要求向飞书群发送结论时使用。只发送到当前任务连线的机器人，多目标时须指定名称或 ID。遵守群汇报规范，禁止私聊称呼和过程话术。',
    inputSchema:schema({headline:{type:'string'},conclusion:{type:'string',minLength:1},
      highlights:{type:'array',items:{type:'string'},maxItems:3},botId:{type:'string'},botName:{type:'string'}},['conclusion'])},
  {name:'list_child_agents',description:'查看当前主控的直属角色、模型、设备、队列、进展和产出。',inputSchema:schema({})},
  {name:'dispatch_to_child_agent',description:'按角色委派给已有子卡片，普通任务忙时默认排队。回答子代理问题必须传 questionId，通过专用回执直达原会话，失败不得改为普通委派。',
    inputSchema:schema({role,supersedesRequestId:{type:'string',minLength:1,maxLength:512,description:'仅在明确替代同一角色尚未送达的旧委派时填写旧请求标识，同时提供新的 requestId。不可用于插队或答复。'},requestId:{type:'string',minLength:1,maxLength:512,description:'每次委派使用唯一标识，忙时排队也适用。重试沿用原标识，有意再次发送请换新标识。'},questionId:{type:'string',description:'回复直属子代理问题时传通知或 read_child_agent 中的 questionId。prompt 填明确答复，多题传 JSON 字符串数组。已授权且依据明确的常规工程问题可直接答，否则先询问用户，禁止盲目代选。'},prompt:{type:'string',minLength:1},steer:{type:'boolean',default:false,description:'立即插队'},
      targetWorkDir:{type:'string',description:'跨设备首次启动时指定目标设备上已有目录的绝对路径。直连可直接填写，Orca 需选择已登记的项目目录。不会同步本机文件。'}},['role','prompt'])},
  {name:'read_child_agent',description:'按角色读取直属子节点近期对话、运行状态及产出。',
    inputSchema:schema({role,limit:{type:'integer',minimum:1,maximum:100,default:8}},['role'])}
]

const sessionCache = new Map()
function sessionDB(env) {
  if (env.CONTEXT_DOCK_DISABLE_ORCA_DB === '1' || env.ORCA_PLUGIN_CHECK) return ''
  const root = env.ORCA_USER_DATA_PATH || path.join(os.homedir(),'Library/Application Support/orca')
  return path.join(root,'agent-session-domain.db')
}

const querySessions = (db,sql)=>querySqliteJson(db,sql,{timeout:1000})

export async function providerSessionId(env=process.env) {
  const db = sessionDB(env)
  if (!db) return ''
  let meta
  try { meta = JSON.parse(env.ANTIGRAVITY_SOURCE_METADATA || '{}') } catch {}
  const ids = [env.ANTIGRAVITY_CONVERSATION_ID,meta?.tool?.conversationId || meta?.conversationId,env.CODEX_THREAD_ID]
  for (const id of new Set(ids)) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,256}$/.test(id)) continue
    const key = JSON.stringify([db,id])
    if (sessionCache.has(key)) return sessionCache.get(key)
    const chain = `EXISTS (SELECT 1 FROM json_each(r.record_json,'$.providerHandleChain') h
      WHERE '${id}' IN (json_extract(h.value,'$.handle.nativeId'),json_extract(h.value,'$.handle.sessionId'),
        json_extract(h.value,'$.handle.threadId'),json_extract(h.value,'$.nativeId'),
        json_extract(h.value,'$.sessionId'),json_extract(h.value,'$.threadId')))`
    const lookup = where=>querySessions(db,`SELECT session_id FROM agent_session_records r WHERE ${where} LIMIT 2`)
    try {
      const rows = await lookup(`r.adopted_native_id='${id}' OR ${chain}`).catch(()=>lookup(chain))
      if (rows.length !== 1) continue
      sessionCache.set(key,rows[0].session_id)
      return rows[0].session_id
    } catch { /* Provider records may be unavailable in older installations. */ }
  }
  return ''
}

const uuid = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i
const normalize = value=>String(value || '').normalize('NFC').replace(/\/+$/,'')
export async function resolveCallerSessionId(toolName,args={},env=process.env) {
  const explicit = String(args.parentSessionId || '').trim().replace(/^orca_session_id:/i,'') ||
    String(args.nodeId || '').match(/^session\/structured-agent-session-([^/]+)$/)?.[1]
  const managed=env.CONTEXT_DOCK_SESSION_ID
  if (isDirectSid(managed)) {
    if (explicit && explicit!==managed) throw Error('当前直连会话与指定会话不匹配')
    return managed
  }
  if (nativeOnly || env.MINDFLOW_NATIVE_ONLY==='1') return ''
  if (explicit) return explicit
  if (standalone || env.MINDFLOW_STANDALONE==='1') return ''
  for (const raw of [env.ORCA_AGENT_SESSION_ID,env.CONTEXT_DOCK_TAB_ID,env.ORCA_SESSION_ID]) {
    const hit = String(raw || '').match(uuid)
    if (hit) return hit[0].toLowerCase()
  }
  const db = sessionDB(env)
  if (!db) return ''
  const native = await providerSessionId(env)
  if (native) return native

  // Never cache tool/turn attribution: one shared process serves unrelated Codex sessions.
  const cwd = normalize(args.cwd)
  const inWorkspace = row=>normalize(row.workspace_id).includes(cwd)
  const running = await querySessions(db,`
    SELECT j.session_id,s.workspace_id,s.last_activity_at,json_extract(j.payload_json,'$.body.name') AS name
    FROM journal_chat_state s JOIN journal_items j ON j.session_id=s.session_id AND j.epoch=s.epoch
    WHERE j.root=1 AND j.kind='tool-call' AND json_extract(j.payload_json,'$.body.state')='running'
    ORDER BY s.last_activity_at DESC`).catch(()=>[])
  const calls = running.filter(({name})=>name===toolName || name?.endsWith('/'+toolName) || name?.endsWith('_'+toolName))
  if (toolName==='send_feishu_bot_notification') {
    const matches=cwd?calls.filter(inWorkspace):calls
    const unique=new Set(matches.map(c=>c.session_id))
    return unique.size===1?[...unique][0]:''
  }
  if (calls.length) return ((cwd && calls.find(inWorkspace)) || calls[0]).session_id

  let turns = await querySessions(db,`
    SELECT s.session_id,s.workspace_id,json_extract(r.record_json,'$.provider') AS provider
    FROM journal_chat_state s JOIN agent_session_records r USING(session_id)
    WHERE s.derived_turn_item_id IS NOT NULL AND s.derived_turn_item_id != ''`).catch(()=>[])
  const codex = turns.filter(row=>row.provider==='codex')
  if (codex.length) turns = codex
  if (cwd) turns = turns.filter(inWorkspace)
  return turns.length === 1 ? turns[0].session_id : ''
}

async function currentTeam(dispatch,selector) {
  const snapshot = await dispatch('mindflow.getSnapshot',{})
  if (snapshot.remoteUnavailable) throw Error('MindFlow Hub 暂不可用')
  const team = resolveNodeTeam(snapshot,selector)
  if (!team) throw Error('无法唯一定位主控节点，请提供 parentSessionId 或 nodeId')
  if (nativeOnly && (!isDirectSid(selector.parentSessionId) ||
      team.selfNode.orcaSessionId!==selector.parentSessionId)) throw Error('主控会话已变更')
  const nodes=new Map(team.page.nodes.map(n=>[n.id,n]))
  for (const child of team.children) {
    const node=nodes.get(child.nodeId)
    if (node?.runtime || isDirectSid(child.orcaSessionId)) child.runtime=node?.runtime || 'direct'
  }
  return team
}

export async function rosterMarkdown(dispatch,selector) {
  let timer
  try {
    const team = await Promise.race([currentTeam(dispatch,selector),
      new Promise(resolve=>{timer=setTimeout(()=>resolve(null),1800)})])
    const block = team && formatTeamRosterBlock(team)
    return block ? '\n\n## MindFlow 当前节点团队拓扑\n'+block.split('\n').slice(1).join('\n').trimEnd() : ''
  } catch { return '' }
  finally { clearTimeout(timer) }
}

export async function callTeamTool(dispatch,name,args,selector) {
  if (name==='send_feishu_bot_notification') {
    const {headline,conclusion,highlights,botId,botName}=args
    return dispatch('mindflow.sendBotNotification',{...selector,headline,conclusion,highlights,botId,botName})
  }
  const team = await currentTeam(dispatch,selector)
  if (name === 'list_child_agents') return {nodeId:team.selfNode.id,children:team.children}
  if (selector?.parentSessionId && selector.parentSessionId.replace(/^orca_session_id:/i,'')!==team.selfNode.orcaSessionId) throw Error('主控会话已变更')
  const child = matchChildByRole(team.children,args.role)
  const {nodeId,pageId,orcaSessionId,roleName} = child
  if (name === 'read_child_agent') {
    if (!orcaSessionId) return {...child,message:'角色尚未启动',entries:[]}
    const chat = await dispatch('mindflow.readChat',{pageId,nodeId,expectedSessionId:orcaSessionId})
    const limit = Math.min(100,Math.max(1,Math.floor(Number(args.limit) || 8)))
    const entries = (chat.entries || []).filter(e=>e.kind==='error' || ['user','assistant'].includes(e.role) && (!e.kind || e.kind==='message'))
      .slice(-limit).map(({role,text='',kind,durationMs,detail})=>kind==='error'
        ? {kind,text,durationMs,detail} : {role,text:role==='user' ? unpackPrompt(text) : text})
    const owner=questionParent(team.page,team.page.nodes.find(n=>n.id===nodeId))
    const questionId=owner===team.selfNode && questionRef(orcaSessionId,chat)
    return {...child,...(questionId && {questionId,pendingQuestion:chat.pendingQuestion}),state:chat.state || child.state,lastError:(chat.state || child.state)==='failed' ? chat.lastError || child.lastError : undefined,entries}
  }
  if (name !== 'dispatch_to_child_agent' || typeof args.prompt !== 'string' || !args.prompt.trim()) throw Error('请填写委派任务')
  if (standalone && (child.runtime!=='direct' || (orcaSessionId && !isDirectSid(orcaSessionId)))) throw Error(legacyReadOnly)
  const parent = team.selfNode
  if (args.supersedesRequestId!==undefined && (args.steer || args.questionId!==undefined || !args.requestId))
    throw Error('替代委派须提供新请求标识且不能插队或答复')
  if (args.questionId!==undefined) {
    if (!args.questionId || !orcaSessionId || !parent.orcaSessionId) throw Error('请核对子代理待确认问题')
    return dispatch('mindflow.replyChildQuestion',{pageId,nodeId,parentSessionId:parent.orcaSessionId,
      expectedSessionId:orcaSessionId,questionId:args.questionId,prompt:args.prompt})
  }
  const dispatchedBy={nodeId:parent.id,sessionId:parent.orcaSessionId || ''}
  const requestId=args.requestId===undefined ? randomUUID() : args.requestId
  const queued={message:'已排入角色「'+roleName+'」待发队列',roleName,nodeId,orcaSessionId,requestId}
  const sid = parent.orcaSessionId ? ' (orca_session_id:'+parent.orcaSessionId+')' : ''
  const text = '【来自上级主控「'+parent.title+'」'+sid+' · 按角色「'+roleName+'」委派】\n'+args.prompt
  const input={pageId,nodeId,promptOverride:text,expectedSessionId:orcaSessionId,
    requestId,
    supersedesRequestId:args.supersedesRequestId,
    ...(args.targetWorkDir ? {targetWorkDir:args.targetWorkDir} : {})}
  const replay=status=>({...queued,...(child.runtime && {runtime:child.runtime}),dispatchReplay:status,
    message:({archived:'该委派已归档，未再次派发',sent:'该委派已发送，未重复派发',withdrawn:'该委派已撤回，未再次派发',
      unconfirmed:'该委派正在发送或送达结果未确认，请核对原会话，未重复派发'})[status] || '该委派已处理或撤回，未重复派发'})
  function queueResult(snapshot,itemId) {
    const pending=snapshot?.pages?.find(p=>p.id===pageId)?.nodes.find(n=>n.id===nodeId)?.messageQueue
    return itemId && snapshot?.pages && !pending?.some(q=>q.id===itemId)?replay('unconfirmed'):queued
  }
  if ((args.supersedesRequestId!==undefined || child.queuedCount || child.hasPendingQuestion || ['working','waiting','blocked'].includes(child.state)) && !args.steer) {
    const entry=dispatchQueueInput(input,dispatchedBy)
    const result=await dispatch('mindflow.queue',entry)
    if (result?.dispatchReplay && result.dispatchReplay!=='queued') return replay(result.dispatchReplay)
    return queueResult(result?.snapshot,entry.itemId)
  }
  validateDispatchRequestId(args.requestId)
  const snapshot = await dispatch('mindflow.runNode',{...input,dispatchedBy,steer:Boolean(args.steer),
    ...(child.runtime && {runtime:child.runtime})})
  if (snapshot.dispatchReplay) return snapshot.dispatchReplay==='queued'?queued:replay(snapshot.dispatchReplay)
  if (snapshot.dispatchQueued) return queueResult(snapshot,dispatchQueueInput(input,dispatchedBy).itemId)
  const updated = resolveNodeTeam(snapshot,{pageId,nodeId:parent.id})?.children.find(c=>c.nodeId===nodeId)
  if (!updated?.orcaSessionId) throw Error('任务已派发，尚未确认绑定，请先刷新角色名册')
  return {roleName,nodeId,requestId,orcaSessionId:updated.orcaSessionId,...(child.runtime && {runtime:child.runtime}),agent:updated.agent,model:updated.model,host:updated.host}
}
