import { pathToFileURL } from 'node:url'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const exec = promisify(execFile)
const sqlite = '/usr/bin/sqlite3'
const defaultBuffer = 8 * 1024 * 1024

export function profileDatabase(root = process.env.ORCA_USER_DATA_PATH || path.join(os.homedir(),'Library/Application Support/orca')) {
  const database = id=>path.join(root,'profiles',id,'profile-state.db')
  try {
    const {activeProfileId:id} = JSON.parse(fs.readFileSync(path.join(root,'orca-profile-index.json'),'utf8'))
    if (typeof id === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(id) && fs.existsSync(database(id))) {
      return database(id)
    }
  } catch { /* A missing or rotating index falls back to the local profile. */ }
  return database('local-default')
}

// Live readers must see uncheckpointed WAL frames. After a checkpoint, immutable
// mode can read the main file without creating sidecars in Orca's data directory.
function readTargets(file) {
  const immutable = pathToFileURL(file).href + '?immutable=1'
  return fs.existsSync(file+'-wal') || fs.existsSync(file+'-shm') ? [file,immutable] : [immutable]
}

export async function querySqliteJson(file,sql,{timeout=3000,maxBuffer=defaultBuffer}={}) {
  const read = async target=>{
    const {stdout} = await exec(sqlite,['-readonly','-json',target,sql],{timeout,maxBuffer})
    const rows = JSON.parse(stdout.trim() || '[]')
    if (!Array.isArray(rows)) throw Error('SQLite 查询结果格式错误')
    return rows
  }
  const [first,retry] = readTargets(file)
  if (!retry) return read(first)
  return read(first).catch(()=>read(retry))
}

export function execSqliteReadOnlySync(file,sql,timeout=2500) {
  const read = target=>execFileSync(sqlite,['-readonly','-json',target,sql],{
    encoding:'utf8',timeout,maxBuffer:defaultBuffer,stdio:['ignore','pipe','ignore']
  }).trim()
  const [first,retry] = readTargets(file)
  if (!retry) return read(first)
  try { return read(first) } catch { return read(retry) }
}

const pageSize = 100
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i

// Older shell tools can retain a running payload after their enclosing turn completed.
// Use the latest visible turn marker so stale tools cannot reactivate a finished chat.
export const currentTool = `COALESCE((
  SELECT j.ordinal > t.ordinal AND COALESCE(json_extract(t.payload_json,'$.body.state'),'')
    NOT IN ('completed','interrupted','failed','cancelled')
  FROM journal_items t WHERE t.session_id=j.session_id AND t.epoch=j.epoch
    AND t.root=1 AND t.hidden=0 AND t.kind='turn' ORDER BY t.ordinal DESC LIMIT 1),1)`

const terminalTurns=['completed','interrupted','failed','cancelled']

// Read one epoch consistently for the sidebar, worker heartbeat and transcript.
// A pointer left on a closed turn or a queued command alone is not execution.
export const journalFactsSql=`json_object(
  'hasChatState',s.session_id IS NOT NULL,
  'lastActivityAt',COALESCE(s.last_activity_at,0),
  'activeTurn',COALESCE(s.derived_turn_item_id,'')!='',
  'hasPendingQueue',EXISTS(SELECT 1 FROM journal_queue_cards q WHERE q.session_id=s.session_id AND q.epoch=s.epoch
    AND q.state NOT IN ('dispatched','withdrawn','cleared','cancelled','failed')),
  'lastTurnState',(SELECT json_extract(t.payload_json,'$.body.state') FROM journal_items t
    WHERE t.session_id=s.session_id AND t.epoch=s.epoch AND t.root=1 AND t.hidden=0 AND t.kind='turn' ORDER BY t.ordinal DESC LIMIT 1),
  'newTurn',EXISTS(SELECT 1 FROM journal_items j WHERE j.session_id=s.session_id AND j.epoch=s.epoch
    AND j.root=1 AND j.hidden=0 AND j.item_id=s.derived_turn_item_id AND j.ordinal>(
      SELECT MAX(t.ordinal) FROM journal_items t WHERE t.session_id=s.session_id AND t.epoch=s.epoch AND t.kind='turn' AND t.root=1 AND t.hidden=0)),
  'lastRole',(SELECT j.message_role FROM journal_items j WHERE j.session_id=s.session_id AND j.epoch=s.epoch
    AND j.root=1 AND j.hidden=0 AND j.subagent_row=0 AND j.kind='message' AND j.message_role IN ('user','assistant') ORDER BY j.ordinal DESC LIMIT 1),
  'hasRunningTool',EXISTS(SELECT 1 FROM journal_items j WHERE j.session_id=s.session_id AND j.epoch=s.epoch
    AND j.root=1 AND j.hidden=0 AND j.kind='tool-call' AND json_extract(j.payload_json,'$.body.state')='running' AND ${currentTool}))`

export function journalState(agent,meta) {
  if (!meta?.hasChatState) return agent.state
  const busy=['working','waiting','blocked'].includes(agent.state)
  const cliAt=Number(agent.updatedAt || 0), journalAt=Number(meta.lastActivityAt || 0)
  const quietMs=Date.now()-Math.max(cliAt,journalAt)
  const fresh=meta.fetchedAt!=null ? cliAt<=meta.fetchedAt : cliAt<=journalAt+500 || quietMs>5000
  if (!fresh) return agent.state
  const ended=terminalTurns.includes(meta.lastTurnState)
  if (meta.lastTurnState==='running' || meta.newTurn ||
      (!ended && (meta.activeTurn || meta.hasRunningTool))) return busy ? agent.state : 'working'
  if (!busy || quietMs<=2500) return agent.state
  if (!ended && (meta.hasPendingQueue || !meta.lastRole || meta.lastRole==='user') && quietMs<=5000) return agent.state
  return meta.lastRole || ended ? 'done' : 'idle'
}

// Keep the index and transcript on the same visibility and resolution rules.
// Search beyond the history window, returning only the requested fields.
const visible = alias => `${alias}.root=1 AND ${alias}.hidden=0 AND ${alias}.subagent_row=0 AND ${alias}.signed_out=0
  AND NOT EXISTS (SELECT 1 FROM journal_removed_turns r WHERE r.session_id=${alias}.session_id AND r.epoch=${alias}.epoch AND r.turn_id=${alias}.turn_id)
  AND NOT EXISTS (SELECT 1 FROM journal_item_tombstones t WHERE t.session_id=${alias}.session_id AND t.epoch=${alias}.epoch AND t.item_id=${alias}.item_id)`

export function pendingQuestionSql(session, epoch, ordinalOnly=false) {
  const questions="CASE WHEN q.kind='question' THEN json_extract(b.value,'$.questions') ELSE json_extract(b.value,'$.input.questions') END"
  return `(SELECT ${ordinalOnly ? 'q.ordinal' : `json_object('ordinal',q.ordinal,'id',coalesce(json_extract(b.value,'$.callId'),q.item_id),'questions',json(${questions}))`}
    FROM journal_items q CROSS JOIN json_each(CASE WHEN q.kind='message' THEN json_extract(q.payload_json,'$.body.blocks')
      ELSE json_array(json_extract(q.payload_json,'$.body')) END) b
    WHERE q.session_id=${session} AND q.epoch=${epoch}
      AND q.ordinal>coalesce((SELECT u.ordinal FROM journal_items u WHERE u.session_id=${session} AND u.epoch=${epoch}
        AND u.kind='message' AND u.message_role='user' AND ${visible('u')} ORDER BY u.ordinal DESC LIMIT 1),0)
      AND (q.kind IN ('question','tool-call') OR (q.kind='message' AND q.message_role='assistant'))
      AND ${visible('q')} AND b.type='object'
      AND ((q.kind='question' AND coalesce(json_extract(b.value,'$.resolution.state'),'')!='resolved')
        OR (q.kind!='question' AND (q.kind='tool-call' OR json_extract(b.value,'$.type')='tool-call')
          AND json_extract(b.value,'$.name') IN ('request_user_input_async','request_user_input','ask_question')))
      AND json_array_length(${questions})>0
    ORDER BY q.ordinal DESC,b.key DESC LIMIT 1)`
}

function normalizeQuestion(raw,epoch) {
  if (!raw) return null
  const {ordinal,id,questions}=JSON.parse(raw)
  return {ordinal,id:String(id || `q_${epoch}_${ordinal}`),questions:questions.map((q,i)=>({
    id:q.id || 'q_'+i,title:String(q.title || q.question || q.header || ''),
    multiSelect:Boolean(q.multiSelect || q.is_multi_select),
    options:(Array.isArray(q.options)?q.options:[]).map((o,j)=>({id:o?.id || 'opt_'+j,label:String(o?.label ?? o)}))
  }))}
}

// Orca CLI exposes only the newest 100 entries. Read older visible rows from
// the current local journal epoch. Never return raw tool input, output or reasoning.
export async function journalPage(sid, cursor, db) {
  if (!uuid.test(sid) || !fs.existsSync(db)) return null
  if (cursor && (!Number.isSafeInteger(cursor.before) || cursor.before<1 || !uuid.test(cursor.epoch))) {
    throw Error('历史记录位置无效，请重新打开会话')
  }
  const query = `
    WITH recent AS (SELECT j.epoch, j.ordinal, j.kind, j.message_role AS role,
      CASE WHEN j.kind='message' THEN json_extract(j.payload_json,'$.body.blocks') END AS blocks,
      CASE WHEN j.kind='tool-call' THEN substr(json_extract(j.payload_json,'$.body.name'),1,160) END AS name,
      CASE WHEN j.kind='tool-call' THEN CASE
        WHEN json_extract(j.payload_json,'$.body.state')='running' AND NOT (${currentTool}) THEN 'ended'
        ELSE substr(json_extract(j.payload_json,'$.body.state'),1,50) END END AS state
    FROM journal_items j JOIN journal_chat_state s USING(session_id,epoch)
    WHERE j.session_id='${sid}' AND ${visible('j')}
      AND (j.kind IN ('tool-call','question') OR (j.kind='message' AND j.message_role IN ('user','assistant')))
      ${cursor ? 'AND j.ordinal<'+cursor.before : ''}
    ORDER BY j.ordinal DESC LIMIT ${pageSize+1})
    SELECT recent.*${cursor?'':`, CASE WHEN ordinal=(SELECT MAX(ordinal) FROM recent)
      THEN ${pendingQuestionSql("'"+sid+"'","(SELECT epoch FROM recent LIMIT 1)")} END AS pending,
      CASE WHEN ordinal=(SELECT MAX(ordinal) FROM recent) THEN
        (SELECT ${journalFactsSql} FROM journal_chat_state s WHERE s.session_id='${sid}' AND s.epoch=recent.epoch)
      END AS facts`}
    FROM recent ORDER BY ordinal DESC`
  const fetchedAt=Date.now()
  const rows = await querySqliteJson(db,query)
  if (!rows.length) {
    if (cursor) return {epoch:cursor.epoch,entries:[],cursor:null}
    // A turn can exist before its first message or tool is visible.
    const [row]=await querySqliteJson(db,`SELECT s.epoch,${journalFactsSql} AS facts FROM journal_chat_state s WHERE s.session_id='${sid}'`)
    if (!row || !uuid.test(row.epoch)) return null
    const journal={...JSON.parse(row.facts),fetchedAt}
    const state=journalState({state:'done'},journal)
    return state==='working' ? {epoch:row.epoch,entries:[],cursor:null,journal,state,pendingQuestion:null} : null
  }
  const epoch = rows[0].epoch
  if (!uuid.test(epoch) || (cursor && epoch!==cursor.epoch)) throw Error('会话历史已变更，请重新打开')
  const entries = rows.slice(0,pageSize).reverse().map(({ordinal,kind,role,blocks,name,state})=>{
    if (kind==='tool-call') return {ordinal,kind:'tool',name,state}
    const parts = typeof blocks==='string' ? JSON.parse(blocks) : blocks
    const text = (parts || []).map(b=>b.type==='text' ? b.text : '').filter(Boolean).join('\n')
    const images=(parts || []).filter(b=>b.type==='image-ref' && typeof b.path==='string' && b.path).map(b=>({path:b.path}))
    return {ordinal,kind,role,text,...images.length?{images}:{}}
  })
  const journal=cursor?null:{...JSON.parse(rows[0].facts),fetchedAt}
  return {epoch,entries,
    ...(!cursor && {pendingQuestion:normalizeQuestion(rows[0].pending,epoch),journal,state:journalState({state:'done'},journal)}),
    cursor:rows.length>pageSize ? {before:entries[0].ordinal,epoch} : null}
}

export async function readOrcaHistory(run,sid,cursor,environment='') {
  if (!sid) return {orcaSessionId:'',state:'idle',entries:[]}
  const root = process.env.ORCA_USER_DATA_PATH || path.join(os.homedir(),'Library/Application Support/orca')
  let page
  if (!environment && process.env.CONTEXT_DOCK_DISABLE_ORCA_DB!=='1' && !process.env.ORCA_PLUGIN_CHECK) {
    try { page=await journalPage(sid,cursor,path.join(root,'agent-session-domain.db')) }
    catch { if (cursor) throw Error('无法读取更早记录，请刷新后重试') }
  }
  if (cursor && !page) throw Error('当前设备暂不支持加载更早记录')
  if (page) return {orcaSessionId:sid,...page}
  const args=['agent','read','orca_session_id:'+sid,'--limit','100']
  if (environment) args.push('--environment',environment)
  const data=await run(args,{timeoutMs:8000})
  return {orcaSessionId:sid,agent:data.agent,pendingQuestion:null,state:data.state || 'done',entries:data.entries || []}
}
