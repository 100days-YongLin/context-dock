import { unpackPrompt } from './prompt-decoder.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {querySqliteJson} from './history.mjs'
const root=path.join(os.homedir(),'.codex')
const nativeDir=path.join(root,'mindflow')
const uuid=/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i
const prefix='codex-native:'
const state=sql=>querySqliteJson(path.join(root,'state_5.sqlite'),sql)
const history=sql=>querySqliteJson(path.join(root,'thread_history_1.sqlite'),sql)
function read(name) {
  try {return JSON.parse(fs.readFileSync(path.join(nativeDir,name),'utf8'))} catch {return null}
}
const desktop="originator='Codex Desktop' AND source='vscode' AND archived=0"
const columns="id,coalesce(nullif(name,''),substr(title,1,100)) title,cwd,model,updated_at_ms updatedAt"
async function thread(sid) {
  const id=String(sid).slice(prefix.length)
  if (typeof sid!=='string' || !sid.startsWith(prefix) || !uuid.test(id)) throw Error('无效的 Codex 会话')
  const run=read(id+'.bound')?.run
  const [row]=await state(`SELECT ${columns} FROM threads WHERE id='${id}' AND archived=0 AND (${desktop}${run?" OR source='exec'":''})`)
  if (!row && run && Date.now()-run.started<60000) return {id,cwd:run.cwd,title:run.title,model:run.model}
  if (!row) throw Error('找不到本机 Codex 历史')
  return row
}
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
  const at=1000*(turn?.completed_at || turn?.started_at || 0)
  const status=({inProgress:'working',completed:'done',interrupted:'interrupted',failed:'failed'})[turn?.status] || 'idle'
  const run=read(t.id+'.bound')?.run
  const cliCurrent=run && !desktopAfter(run,turn,previous,at)
  if (cliCurrent) {
    const current=run.ended ? run.state : 'interrupted'
    const recorded=turn && turn.turn_id!==run.previousTurn && turn.started_at>=Math.floor(run.started/1000)
    return {state:current,run,turn,nativeTurn:run.runId,updatedAt:run.ended || run.started,
      reply:run.reply || (recorded?turn.reply:''),
      fallback:current==='done' && run.reply && (!recorded || !turn.reply),
      error:run.lastError || (recorded?turn.error:null)}
  }
  return {state:status,turn,nativeTurn:turn?.turn_id,reply:turn?.reply,error:turn?.error,
    updatedAt:Math.max(t.updatedAt || 0,at)}
}

export async function nativeHistory(sid,cursor) {
  const t=await thread(sid)
  if (!read(t.id+'.bound')) throw Error('缺少原有的 Codex 会话绑定，无法读取历史')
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
  return {orcaSessionId:sid,agent:'codex-native',epoch:1,entries,state:state==='working'?'offline':state,readOnly:true,nativeTurn,updatedAt,
    ...(state==='failed' && {lastError:error || '执行失败',failureKey:nativeTurn}),
    cursor:rows.length>80?{before:entries[0].ordinal,epoch:1}:null}
}

// Persisted bindings can outlive agent selection changes. Never reinterpret a
// legacy thread as an Orca session, even when the current agent says "codex".
const retired=value=>/^codex-(native|desktop)(?:::|$)/i.test(String(value || '').trim())
export function isCodexThread(node) {
  return retired(node?.agent) || retired(node?.launchedAgent) || retired(node?.value) ||
    /^(?:orca_session_id:)?codex-native:/i.test(String(node?.orcaSessionId || '').trim())
}

export function requireManaged(node) {
  const parent=String(node?.parentSessionId || '').replace(/^structured-agent-session-/,'')
  if (node?.agent==='codex-app' || isCodexThread(node) || isCodexThread({orcaSessionId:parent}) ||
      retired(node?.modelQuery) || retired(node?.model)) {
    throw Error('独立 Codex 已停用，旧节点仅供只读查看历史，请新建 Orca 托管任务')
  }
  if (node?.computerTarget!==undefined || node?.computerExecution) throw Error('旧电脑操控通道已停用')
}

export function requireCurrentPrompt(text) {
  if (unpackPrompt(String(text || '')).trimStart().startsWith('【使用 Orca 电脑操控】')) {
    throw Error('旧电脑操控通道已停用，请重新填写任务')
  }
}
