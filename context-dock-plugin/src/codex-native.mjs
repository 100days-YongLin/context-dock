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
async function thread(sid) {
  const id=String(sid).slice(prefix.length)
  if (!sid.startsWith(prefix) || !uuid.test(id)) throw Error('无效的 Codex 会话')
  const run=read(id+'.bound')?.run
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
export async function authorizeImport(sid) {
  const t=await thread(sid)
  if (!read(t.id+'.bound')) write(t.id+'.bound',{id:t.id})
  return t
}
export function saveRun(id,run) {
  if (!uuid.test(id)) throw Error('无效的线程 ID')
  write(id+'.bound',{id,run})
}
export async function resumeTarget(sid) {
  const t=await thread(sid)
  if (!read(t.id+'.bound')) throw Error('请先导入本机会话')
  const {state,turn,run}=await latest(t)
  if (state==='working') throw Error('当前会话仍在运行')
  return {...t,previousTurn:turn?.turn_id}
}
async function latest(t) {
  const [turn]=await history(`SELECT turn_id,status,started_at,completed_at,duration_ms,
    substr(json_extract(error_json,'$.message'),1,300) error FROM thread_turns
    WHERE thread_id='${t.id}' ORDER BY rollout_ordinal DESC LIMIT 1`)
  const hook=read(t.id+'.event')
  const at=1000*(turn?.completed_at || turn?.started_at || 0)
  let status=({inProgress:'working',completed:'done',interrupted:'interrupted',failed:'failed'})[turn?.status] || 'idle'
  if (hook && hook.at>at && Date.now()-hook.at<8000 && hook.status!=='idle' &&
      (hook.status==='working' ? !turn?.completed_at || hook.at>at+1000 : status==='working')) status=hook.status
  const run=read(t.id+'.bound')?.run
  if (run && (!run.ended || (turn?.started_at || 0)*1000<=run.ended && !(hook?.status==='working' && hook.at>run.ended))) {
    let current=run.state
    if (!run.ended) {
      try { process.kill(run.pid,0) } catch { current=at>=run.started && status!=='working'?status:'interrupted' }
    }
    return {state:current,run,turn:current==='failed'?{turn_id:run.runId,error:run.lastError}:turn,updatedAt:run.ended || run.started}
  }
  return {state:status,turn,updatedAt:Math.max(t.updatedAt || 0,at,hook?.at || 0)}
}
export async function nativeHistory(sid,cursor) {
  const t=await thread(sid)
  if (!read(t.id+'.bound')) throw Error('请先关联 Codex 桌面会话')
  const {state,turn,run}=await latest(t)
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
  if (!cursor && run?.reply && state==='done' && (!turn || turn.turn_id===run.previousTurn)) {
    entries.push({ordinal:(entries.at(-1)?.ordinal || 0)+1,kind:'message',role:'assistant',text:run.reply})
  }
  if (!cursor && state==='failed') entries.push({ordinal:(entries.at(-1)?.ordinal || 0)+1,kind:'error',text:turn?.error || '执行失败',durationMs:turn?.duration_ms})
  return {orcaSessionId:sid,agent:'codex-native',epoch:1,entries,state,
    ...(state==='failed' && {lastError:turn?.error || '执行失败',failureKey:turn?.turn_id}),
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
    const {turn,state,updatedAt,run}=await latest(t)
    const [last]=await history(`SELECT turn_id,substr(json_extract(item_json,'$.text'),1,4000) text FROM thread_items
      WHERE thread_id='${t.id}' AND item_type='agentMessage' ORDER BY rollout_ordinal DESC LIMIT 1`)
    const fresh=last?.turn_id && last.turn_id===turn?.turn_id && last.turn_id!==run?.previousTurn
    const reply=run ? run.reply || (fresh?last.text:'') : last?.text
    agents.push({orcaSessionId:sid,agent:'codex-native',model:run?.model || t.model || 'desktop',kind:'chat',folderPath:t.cwd,title:t.title,
      state,updatedAt,lastAssistantMessage:reply || '',nativeTurn:run?.runId || (fresh?turn.turn_id:null),
      ...(state==='failed' && {lastError:turn?.error || '执行失败',failureKey:turn?.turn_id})})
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
  if (node?.agent!=='codex-native' || (node.sessionHost || node.host)!==local) throw Error('请从所属 Mac 的本机面板打开 Codex')
  if (node.orcaSessionId && (!uuid.test(node.orcaSessionId.slice(prefix.length)) || !read(node.orcaSessionId.slice(prefix.length)+'.bound'))) throw Error('请先导入本机 Codex 会话')
  const id=node.orcaSessionId?(await thread(node.orcaSessionId)).id:'new'
  await run('/usr/bin/open',['-b','com.openai.codex','codex://threads/'+id])
  return {opened:true}
}
