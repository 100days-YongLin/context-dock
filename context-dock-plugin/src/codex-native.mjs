import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {execFile} from 'node:child_process'
import {querySqliteJson} from './history.mjs'
const root=path.join(os.homedir(),'.codex')
export const nativeDir=path.join(root,'mindflow')
const uuid=/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i
const prefix='codex-native:'
const state=sql=>querySqliteJson(path.join(root,'state_5.sqlite'),sql)
const history=sql=>querySqliteJson(path.join(root,'thread_history_1.sqlite'),sql)
function write(name,data) {
  fs.mkdirSync(nativeDir,{recursive:true,mode:0o700})
  const file=path.join(nativeDir,name),tmp=file+'.'+randomUUID()
  fs.writeFileSync(tmp,JSON.stringify(data),{mode:0o600})
  fs.renameSync(tmp,file)
}
function read(name) {
  try {return JSON.parse(fs.readFileSync(path.join(nativeDir,name),'utf8'))} catch {return null}
}
const desktop="originator='Codex Desktop' AND source='vscode' AND archived=0"
const columns="id,coalesce(nullif(name,''),substr(title,1,100)) title,cwd,model,updated_at_ms updatedAt"
export async function nativeSessions() {
  return (await state(`SELECT ${columns} FROM threads WHERE ${desktop} ORDER BY updated_at_ms DESC LIMIT 500`))
    .filter(t=>uuid.test(t.id)).map(t=>({...t,orcaSessionId:prefix+t.id,agent:'codex-native',workDir:t.cwd}))
}
async function thread(sid,{desktopOnly=false}={}) {
  const id=String(sid).slice(prefix.length)
  if (typeof sid!=='string' || !sid.startsWith(prefix) || !uuid.test(id)) throw Error('无效的 Codex 会话')
  const run=!desktopOnly && read(id+'.bound')?.run
  const [row]=await state(`SELECT ${columns} FROM threads WHERE id='${id}' AND archived=0 AND (${desktop}${run?" OR source='exec'":''})`)
  if (!row && run && Date.now()-run.started<60000) return {id,cwd:run.cwd,title:run.title,model:run.model}
  if (!row) throw Error('找不到本机 Codex 桌面会话')
  return row
}
export async function recordHook(event) {
  if ('ORCA_PANE_KEY' in process.env || !uuid.test(event.session_id)) return
  const status={SessionStart:'idle',UserPromptSubmit:'working',PreToolUse:'working',PostToolUse:'working',
    Stop:event.error?'failed':'done',Interrupt:'interrupted'}[event.hook_event_name]
  if (!status) return
  const at=Date.now()
  const {id}=await thread(prefix+event.session_id)
  if ((read(id+'.event')?.at || 0)<=at) write(id+'.event',{status,at})
}
export async function authorizeImport(sid,{desktopOnly=false}={}) {
  const t=await thread(sid,{desktopOnly})
  if (!read(t.id+'.bound')) write(t.id+'.bound',{id:t.id})
  const {id,cwd,title,model}=t
  return {id,cwd,title,model}
}
export function saveRun(id,run) {
  if (!uuid.test(id)) throw Error('无效的线程 ID')
  write(id+'.bound',{id,run})
}
export async function resumeTarget(sid) {
  const t=await thread(sid)
  if (!read(t.id+'.bound')) throw Error('请先导入本机会话')
  const {state,turn}=await latest(t)
  if (state==='working') throw Error('当前会话仍在运行')
  return {...t,previousTurn:turn?.turn_id}
}
// Codex stores turn timestamps in seconds. Two successive turns can share
// the CLI exit second, so also compare their order and the recorded reply.
function desktopAfter(run,turn,previous,at) {
  if (!run.ended) return false
  if (!turn || turn.turn_id===run.previousTurn) return false
  if (at>run.ended || turn.started_at*1000>run.ended) return true
  if (Math.floor(run.ended/1000)!==Math.floor(turn.started_at)) return false
  if (previous && previous.turn_id!==run.previousTurn && previous.started_at>=Math.floor(run.started/1000)) return true
  return turn.status==='completed' && run.reply && turn.reply && turn.reply!==run.reply
}

async function latest(t) {
  // Resolve the turn and its own message from one SQLite snapshot. Never use
  // a previous turn's answer as the new turn's output while it is streaming.
  const [turn,previous]=await history(`SELECT turn_id,status,started_at,completed_at,duration_ms,
    substr(json_extract(error_json,'$.message'),1,300) error,
    (SELECT substr(json_extract(i.item_json,'$.text'),1,4000) FROM thread_items i
      WHERE i.thread_id=t.thread_id AND i.turn_id=t.turn_id AND i.item_type='agentMessage'
      ORDER BY i.rollout_ordinal DESC LIMIT 1) reply FROM thread_turns t
    WHERE thread_id='${t.id}' ORDER BY rollout_ordinal DESC LIMIT 2`)
  const hook=read(t.id+'.event')
  const at=1000*(turn?.completed_at || turn?.started_at || 0)
  let status=({inProgress:'working',completed:'done',interrupted:'interrupted',failed:'failed'})[turn?.status] || 'idle'
  const run=read(t.id+'.bound')?.run
  const cliCurrent=run && !desktopAfter(run,turn,previous,at)
  const justSubmitted=hook?.status==='working' && Date.now()-hook.at<8000 && hook.at>at &&
    (!turn?.completed_at || hook.at>at+1000 || (cliCurrent && run.ended && hook.at>run.ended))
  if (justSubmitted) status='working'
  else if (hook && hook.at>at && Date.now()-hook.at<8000 && status==='working' &&
    ['done','failed','interrupted'].includes(hook.status)) status=hook.status
  if (cliCurrent && !(run.ended && justSubmitted && hook.at>run.ended)) {
    let current=run.state
    if (!run.ended) {
      try { process.kill(run.pid,0) } catch { current=at>=run.started && status!=='working'?status:'interrupted' }
    }
    const recorded=turn && turn.turn_id!==run.previousTurn && turn.started_at>=Math.floor(run.started/1000)
    return {state:current,run,turn,nativeTurn:run.runId,updatedAt:run.ended || run.started,
      reply:run.reply || (recorded?turn.reply:''),
      fallback:current==='done' && run.reply && (!recorded || !turn.reply),
      error:run.lastError || (recorded?turn.error:null)}
  }
  const pending=justSubmitted && (turn?.completed_at || cliCurrent)
  return {state:status,turn,nativeTurn:pending?null:turn?.turn_id,reply:pending?'':turn?.reply,error:turn?.error,
    updatedAt:Math.max(t.updatedAt || 0,at,hook?.at || 0,run?.ended ? run.ended+1 : 0)}
}
export async function nativeHistory(sid,cursor) {
  const t=await thread(sid)
  if (!read(t.id+'.bound')) throw Error('请先关联 Codex 桌面会话')
  const {state,turn,nativeTurn,updatedAt,reply,fallback,error,run}=await latest(t)
  const before=Number(cursor?.before)
  const rows=await history(`SELECT rollout_ordinal ordinal,item_type type,
    CASE item_type WHEN 'userMessage' THEN (SELECT group_concat(json_extract(value,'$.text'),char(10))
      FROM json_each(item_json,'$.content') WHERE json_extract(value,'$.type')='text')
      WHEN 'agentMessage' THEN json_extract(item_json,'$.text') END text,
    json_extract(item_json,'$.tool') tool,json_extract(item_json,'$.status') status
    FROM thread_items WHERE thread_id='${t.id}' ${Number.isSafeInteger(before)?'AND rollout_ordinal<'+before:''}
    AND item_type IN ('userMessage','agentMessage','commandExecution','mcpToolCall','fileChange','webSearch','dynamicToolCall')
    ORDER BY rollout_ordinal DESC LIMIT 81`)
  const entries=rows.slice(0,80).reverse().map(({ordinal,type,text,tool,status})=>type.endsWith('Message')?
    {ordinal,kind:'message',role:type==='userMessage'?'user':'assistant',text:(text || '').replace(/^【MindFlow 认领 [\da-f-]+】\s*/i,'')}:
    {ordinal,kind:'tool',name:tool || type,state:status==='inProgress'?'running':status})
  if (!cursor && fallback) {
    entries.push({ordinal:(entries.at(-1)?.ordinal || 0)+1,kind:'message',role:'assistant',text:reply})
  }
  if (!cursor && state==='failed') entries.push({ordinal:(entries.at(-1)?.ordinal || 0)+1,kind:'error',text:error || '执行失败',durationMs:run?.ended?run.ended-run.started:turn?.duration_ms})
  return {orcaSessionId:sid,agent:'codex-native',epoch:1,entries,state,nativeTurn,updatedAt,
    ...(state==='failed' && {lastError:error || '执行失败',failureKey:nativeTurn}),
    cursor:rows.length>80?{before:entries[0].ordinal,epoch:1}:null}
}
// Only explicitly imported threads and MindFlow-launched threads leave this Mac.
export async function nativeAgents() {
  if (!fs.existsSync(nativeDir) || process.env.ORCA_PLUGIN_CHECK || process.env.CONTEXT_DOCK_DISABLE_ORCA_DB==='1') return []
  const agents=[]
  for (const file of fs.readdirSync(nativeDir).filter(f=>f.endsWith('.bound'))) {
    const bound=read(file)
    if (!bound || !uuid.test(bound.id)) continue
    const sid=prefix+bound.id
    const t=await thread(sid).catch(()=>null)
    if (!t) continue
    const {state,updatedAt,run,reply,nativeTurn,error}=await latest(t)
    agents.push({orcaSessionId:sid,agent:'codex-native',model:run?.model || t.model || 'desktop',kind:'chat',folderPath:t.cwd,title:t.title,
      state,updatedAt,lastAssistantMessage:reply || '',nativeTurn,
      ...(state==='failed' && {lastError:error || '执行失败',failureKey:nativeTurn})})
  }
  return agents
}
function launch(cmd,args) {
  return new Promise((resolve,reject)=>{
    execFile(cmd,args,{timeout:6000},err=>err?reject(err):resolve())
  })
}
export async function openDesktop(snapshot,input,run=launch) {
  const page=snapshot.pages.find(p=>p.id===input.pageId), node=page?.nodes.find(n=>n.id===input.nodeId)
  const local=snapshot.hubConfig?.enabled?snapshot.hubConfig.workerId:'local'
  if (snapshot.remoteUnavailable) throw Error('请等待 Hub 恢复连接')
  const desktopOnly=node?.agent==='codex-desktop'
  const owner=node?.sessionHost || node?.host
  if ((!desktopOnly && node?.agent!=='codex-native') || !local || local==='auto' || owner!==local ||
      (desktopOnly && (node.planId || [node.host,node.launchedHost].some(h=>h && ![local,'auto','local'].includes(h)))) ||
      (snapshot.hubMode && !['local','remote-bridged'].includes(snapshot.hubMode)) ||
      (snapshot.hubMode==='remote-bridged' && !snapshot.hubConfig?.enabled)) {
    throw Error('请从所属 Mac 的本机面板打开 Codex')
  }
  const sid=node.orcaSessionId || ''
  if ((desktopOnly || input.expectedSessionId!==undefined) && input.expectedSessionId!==sid) {
    throw Error('会话已切换，请刷新后再打开 Codex')
  }
  if (Object.keys(input).some(k=>!['pageId','nodeId','expectedSessionId','prompt'].includes(k)) ||
      (input.prompt!==undefined && (typeof input.prompt!=='string' || /\0/.test(input.prompt)))) {
    throw Error('仅支持纯文本草稿')
  }
  const prompt=input.prompt || ''
  if (prompt && (!desktopOnly || sid)) throw Error('仅未绑定的桌面节点支持预填，请手动粘贴到已有会话')
  let url='codex://threads/new'
  if (sid) {
    const id=sid.slice(prefix.length)
    if (!uuid.test(id) || read(id+'.bound')?.id!==id) throw Error('请先导入本机 Codex 会话')
    if (snapshot.pages.some(p=>p.nodes.some(n=>n!==node && n.orcaSessionId?.toLowerCase()===sid.toLowerCase() && n.agent!==node.agent))) {
      throw Error('该线程已绑定到另一种执行方式，请先解除重复绑定')
    }
    await thread(sid,{desktopOnly})
    url='codex://threads/'+id
  } else if (desktopOnly) {
    const dir=node.workDir || page.workDir
    const params=[]
    if (prompt.trim()) params.push('prompt='+encodeURIComponent(prompt))
    if (typeof dir==='string' && path.isAbsolute(dir) && !dir.includes('\0') && fs.statSync(dir,{throwIfNoEntry:false})?.isDirectory()) {
      params.push('path='+encodeURIComponent(dir))
    }
    if (params.length) url+='?'+params.join('&')
  }
  // Launch Services acknowledges the link, never delivery of a message.
  try {await run('/usr/bin/open',['-b','com.openai.codex',url])}
  catch {throw Error('无法打开 Codex 桌面端，请检查本机安装及草稿长度')}
  return {opened:true,prefilled:Boolean(prompt.trim())}
}
