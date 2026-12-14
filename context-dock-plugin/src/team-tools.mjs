import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import os from 'node:os'
import path from 'node:path'
import { matchChildByRole, resolveNodeTeam, formatTeamRosterBlock } from './team.mjs'
import { unpackPrompt } from './prompt-decoder.mjs'

const selector = {
  parentSessionId:{type:'string',description:'主控 Orca 会话 ID，可带 orca_session_id: 前缀'},
  nodeId:{type:'string',description:'主控在 MindFlow 画布上的节点 ID'},
  cwd:{type:'string',description:'主控工作目录，仅无会话标识时按唯一根节点定位'}
}
const role = {type:'string',description:'直属子节点的角色名、节点 ID 或 Orca 会话 ID'}
const schema = (properties,required=[])=>({type:'object',properties:{...selector,...properties},required})
export const teamTools = [
  {name:'list_child_agents',description:'查看当前主控的直属角色、模型、设备、队列、进展和产出。',inputSchema:schema({})},
  {name:'dispatch_to_child_agent',description:'按角色委派给已有子卡片。未启动时首次拉起，忙时默认排队。',
    inputSchema:schema({role,prompt:{type:'string',minLength:1},steer:{type:'boolean',default:false,description:'立即插队'},
      targetWorkDir:{type:'string',description:'跨机首次启动时指定目标设备上已有的 Orca 项目目录'}},['role','prompt'])},
  {name:'read_child_agent',description:'按角色读取直属子节点近期对话、运行状态及产出。',
    inputSchema:schema({role,limit:{type:'integer',minimum:1,maximum:100,default:8}},['role'])}
]

const sessionCache = new Map()
export async function providerSessionId(env=process.env) {
  if (!env.ANTIGRAVITY_SOURCE_METADATA || env.CONTEXT_DOCK_DISABLE_ORCA_DB === '1' || env.ORCA_PLUGIN_CHECK) return ''
  try {
    const {conversationId} = JSON.parse(env.ANTIGRAVITY_SOURCE_METADATA)
    if (typeof conversationId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,256}$/.test(conversationId)) return ''
    const root = env.ORCA_USER_DATA_PATH || path.join(os.homedir(),'Library/Application Support/orca')
    const db = path.join(root,'agent-session-domain.db')
    const key = JSON.stringify([db,conversationId])
    if (sessionCache.has(key)) return sessionCache.get(key)
    // Limit the lookup to native provider IDs. Titles and message excerpts can quote other IDs.
    const sql = `SELECT DISTINCT r.session_id FROM agent_session_records r,
      json_each(r.record_json,'$.providerHandleChain') h
      WHERE json_extract(h.value,'$.handle.nativeId')='${conversationId}' LIMIT 2`
    const {stdout} = await promisify(execFile)('/usr/bin/sqlite3',['-readonly','-json',db,sql],{timeout:900})
    const rows = JSON.parse(stdout || '[]')
    if (rows.length !== 1) return ''
    sessionCache.set(key,rows[0].session_id)
    return rows[0].session_id
  } catch { return '' }
}

async function currentTeam(dispatch,selector) {
  const snapshot = await dispatch('mindflow.getSnapshot',{})
  if (snapshot.remoteUnavailable) throw Error('MindFlow Hub 暂不可用')
  const team = resolveNodeTeam(snapshot,selector)
  if (!team) throw Error('无法唯一定位主控节点，请提供 parentSessionId 或 nodeId')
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
  const team = await currentTeam(dispatch,selector)
  if (name === 'list_child_agents') return {nodeId:team.selfNode.id,children:team.children}
  const child = matchChildByRole(team.children,args.role)
  const {nodeId,pageId,orcaSessionId,roleName} = child
  if (name === 'read_child_agent') {
    if (!orcaSessionId) return {...child,message:'角色尚未启动',entries:[]}
    const chat = await dispatch('mindflow.readChat',{pageId,nodeId,expectedSessionId:orcaSessionId})
    const limit = Math.min(100,Math.max(1,Math.floor(Number(args.limit) || 8)))
    const entries = (chat.entries || []).filter(e=>['user','assistant'].includes(e.role) && (!e.kind || e.kind==='message'))
      .slice(-limit).map(({role,text=''})=>({role,text:role==='user' ? unpackPrompt(text) : text}))
    return {...child,state:chat.state || child.state,entries}
  }
  if (name !== 'dispatch_to_child_agent' || typeof args.prompt !== 'string' || !args.prompt.trim()) throw Error('请填写委派任务')
  const parent = team.selfNode
  const sid = parent.orcaSessionId ? ' (orca_session_id:'+parent.orcaSessionId+')' : ''
  const text = '【来自上级主控「'+parent.title+'」'+sid+' · 按角色「'+roleName+'」委派】\n'+args.prompt
  if (orcaSessionId && ['working','waiting','blocked'].includes(child.state) && !args.steer) {
    await dispatch('mindflow.queue',{op:'enqueue',pageId,nodeId,text,images:[],files:[]})
    return {message:'已排入角色「'+roleName+'」待发队列',roleName,nodeId,orcaSessionId}
  }
  const snapshot = await dispatch('mindflow.runNode',{pageId,nodeId,promptOverride:text,steer:Boolean(args.steer),
    ...(args.targetWorkDir ? {targetWorkDir:args.targetWorkDir} : {})})
  const updated = resolveNodeTeam(snapshot,{pageId,nodeId:parent.id})?.children.find(c=>c.nodeId===nodeId)
  if (!updated?.orcaSessionId) throw Error('任务已派发，尚未确认绑定，请先刷新角色名册')
  return {roleName,nodeId,orcaSessionId:updated.orcaSessionId,agent:updated.agent,model:updated.model,host:updated.host}
}
