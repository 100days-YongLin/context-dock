import {createHash} from 'node:crypto'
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

export async function querySqliteJson(file,sql,{timeout=3000,maxBuffer=defaultBuffer,liveOnly=false,waitForWriter=false}={}) {
  const read = async target=>{
    const wait=waitForWriter ? ['-cmd','.timeout 600'] : []
    const {stdout} = await exec(sqlite,['-readonly','-json',...wait,target,sql],{timeout,maxBuffer})
    const rows = JSON.parse(stdout.trim() || '[]')
    if (!Array.isArray(rows)) throw Error('SQLite 查询结果格式错误')
    return rows
  }
  if (liveOnly) return read(file)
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

const visible = alias => `${alias}.root=1 AND ${alias}.hidden=0 AND ${alias}.subagent_row=0 AND ${alias}.signed_out=0
  AND NOT EXISTS (SELECT 1 FROM journal_removed_turns r WHERE r.session_id=${alias}.session_id AND r.epoch=${alias}.epoch AND r.turn_id=${alias}.turn_id)
  AND NOT EXISTS (SELECT 1 FROM journal_item_tombstones tomb WHERE tomb.session_id=${alias}.session_id AND tomb.epoch=${alias}.epoch AND tomb.item_id=${alias}.item_id)`

// Orca closes failed turns as completed + outcome=failure. Status rows have no
// turn_id, so never look past the next user message or turn for their details.
const failedTurn=a=>`(json_extract(${a}.payload_json,'$.body.state')='failed' OR json_extract(${a}.payload_json,'$.body.outcome')='failure')`
const failureSql=a=>`json_object('ordinal',${a}.ordinal,
  'durationMs',coalesce(json_extract(${a}.payload_json,'$.body.durationMs'),
    json_extract(${a}.payload_json,'$.body.completedAt')-json_extract(${a}.payload_json,'$.body.startedAt')),
  'reason',substr(coalesce(json_extract(${a}.payload_json,'$.body.error.message'),
    json_extract(${a}.payload_json,'$.body.errorMessage'),
    CASE WHEN json_type(${a}.payload_json,'$.body.error')='text' THEN json_extract(${a}.payload_json,'$.body.error') END),1,300),
  'status',json((SELECT json_object('text',substr(json_extract(x.payload_json,'$.body.text'),1,300),
    'detail',CASE WHEN json_extract(x.payload_json,'$.body.failure.detail.audience')='person'
      THEN substr(json_extract(x.payload_json,'$.body.failure.detail.text'),1,900)
      WHEN json_valid(json_extract(x.payload_json,'$.body.providerFrame.payload.head'))
      THEN substr(json_extract(json_extract(x.payload_json,'$.body.providerFrame.payload.head'),'$.error.message'),1,900) END)
    FROM journal_items x WHERE x.session_id=${a}.session_id AND x.epoch=${a}.epoch AND x.ordinal>${a}.ordinal
      AND x.kind='status' AND ${visible('x')} AND json_extract(x.payload_json,'$.body.tone')='error'
      AND x.ordinal < coalesce((SELECT min(b.ordinal) FROM journal_items b WHERE b.session_id=${a}.session_id
        AND b.epoch=${a}.epoch AND b.root=1 AND b.ordinal>${a}.ordinal AND (b.kind='turn' OR b.message_role='user')),9223372036854775807)
    ORDER BY x.ordinal LIMIT 1)))`

function failureEntry(info) {
  const clean=value=>typeof value==='string'?value.replace(/https?:\/\/[^\s]+|Bearer\s+\S+|(?:token|api[_-]?key|secret|password)\s*[:=]\s*\S+|sk-[\w-]{10,}/gi,'[已隐藏]').trim():''
  const text=clean(info.status?.text) || clean(info.reason) || 'Agent 未能完成此回复'
  const detail=clean(info.status?.detail)
  return {kind:'error',ordinal:info.ordinal,text,detail:detail===text?'':detail,durationMs:Math.max(0,Number(info.durationMs)||0)}
}

export function parseJournalFacts(raw) {
  const {failure,...facts}=JSON.parse(raw)
  if (failure) {
    facts.errorEntry=failureEntry(failure)
    facts.lastError=facts.errorEntry.text
    facts.failureKey=String(failure.ordinal)
  }
  if (facts.conflictOrdinal!=null) {
    facts.sessionOccupied=true
    facts.failureKey=String(facts.conflictOrdinal)
    facts.lastError='会话被其他窗口或进程占用'
  }
  return facts
}

// Read one epoch consistently for the sidebar, worker heartbeat and transcript.
// A pointer left on a closed turn or a queued command alone is not execution.
export const journalFactsSql=`json_object(
  'conflictOrdinal',(SELECT j.ordinal FROM journal_items j WHERE j.session_id=s.session_id AND j.epoch=s.epoch
    AND j.kind='status' AND ${visible('j')}
    AND j.ordinal>coalesce((SELECT max(m.ordinal) FROM journal_items m WHERE m.session_id=s.session_id AND m.epoch=s.epoch
      AND (m.kind='turn' OR m.message_role IN ('assistant','user')) AND ${visible('m')}),-1)
    AND (lower(j.payload_json) LIKE '%conversationopenelsewhere%' OR lower(j.payload_json) LIKE '%active writer%'
      OR lower(j.payload_json) LIKE '%another codex window%') ORDER BY j.ordinal DESC LIMIT 1),
  'hasChatState',s.session_id IS NOT NULL,
  'lastActivityAt',COALESCE(s.last_activity_at,0),
  'activeTurn',COALESCE(s.derived_turn_item_id,'')!='',
  'hasPendingQueue',EXISTS(SELECT 1 FROM journal_queue_cards q WHERE q.session_id=s.session_id AND q.epoch=s.epoch
    AND q.state NOT IN ('dispatched','withdrawn','cleared','cancelled','failed')),
  'failure',json((SELECT CASE WHEN ${failedTurn('t')} THEN ${failureSql('t')} END FROM journal_items t
    WHERE t.session_id=s.session_id AND t.epoch=s.epoch AND ${visible('t')} AND t.kind='turn' ORDER BY t.ordinal DESC LIMIT 1)),
  'lastTurnState',(SELECT CASE WHEN ${failedTurn('t')} THEN 'failed' ELSE json_extract(t.payload_json,'$.body.state') END FROM journal_items t
    WHERE t.session_id=s.session_id AND t.epoch=s.epoch AND ${visible('t')} AND t.kind='turn' ORDER BY t.ordinal DESC LIMIT 1),
  'newTurn',EXISTS(SELECT 1 FROM journal_items j WHERE j.session_id=s.session_id AND j.epoch=s.epoch
    AND j.root=1 AND j.hidden=0 AND j.item_id=s.derived_turn_item_id AND j.ordinal>(
      SELECT MAX(t.ordinal) FROM journal_items t WHERE t.session_id=s.session_id AND t.epoch=s.epoch AND t.kind='turn' AND t.root=1 AND t.hidden=0)),
  'lastRole',(SELECT j.message_role FROM journal_items j WHERE j.session_id=s.session_id AND j.epoch=s.epoch
    AND j.root=1 AND j.hidden=0 AND j.subagent_row=0 AND j.kind='message' AND j.message_role IN ('user','assistant') ORDER BY j.ordinal DESC LIMIT 1),
  'hasRunningTool',EXISTS(SELECT 1 FROM journal_items j WHERE j.session_id=s.session_id AND j.epoch=s.epoch
    AND j.root=1 AND j.hidden=0 AND j.kind='tool-call' AND json_extract(j.payload_json,'$.body.state')='running' AND ${currentTool}))`

export function journalState(agent,meta,question=meta?.questionOrdinal) {
  if (meta?.sessionOccupied) return 'failed'
  if (!meta?.hasChatState) return agent.state
  const busy=['working','waiting','blocked'].includes(agent.state)
  const cliAt=Number(agent.updatedAt || 0), journalAt=Number(meta.lastActivityAt || 0)
  const quietMs=Date.now()-Math.max(cliAt,journalAt)
  const fresh=meta.fetchedAt!=null ? cliAt<=meta.fetchedAt : cliAt<=journalAt+500 || quietMs>5000
  if (!fresh) return agent.state
  const ended=terminalTurns.includes(meta.lastTurnState)
  // Orca keeps the turn and ask_question tool running while the user decides.
  // Only the current journal read can establish pending input, not a cached agent.
  if (question && canHaveQuestion(meta)) return 'waiting'
  if (agent.state==='waiting' && agent.hasPendingQuestion && !question && meta.lastTurnState==='running') return 'working'
  if (meta.lastTurnState==='running' || meta.newTurn ||
      (!ended && (meta.activeTurn || meta.hasRunningTool))) return busy ? agent.state : 'working'
  if (meta.lastTurnState==='failed') return 'failed'
  // A terminal journal update at or after the CLI sample supersedes a busy
  // label immediately. Keep the grace period for a newer dispatch.
  if (ended && busy && journalAt>0 && journalAt>=Math.max(cliAt,Number(agent.dispatchAt || 0))) return 'done'
  if (!busy || quietMs<=2500) return agent.state
  if (!ended && (meta.hasPendingQueue || !meta.lastRole || meta.lastRole==='user') && quietMs<=5000) return agent.state
  return meta.lastRole || ended ? 'done' : 'idle'
}

// Keep the index and transcript on the same visibility and resolution rules.
// Search beyond the history window, returning only the requested fields.
export function pendingQuestionSql(session, epoch, ordinalOnly=false) {
  const questions="CASE WHEN q.kind='question' THEN json_extract(b.value,'$.questions') ELSE json_extract(b.value,'$.input.questions') END"
  return `(SELECT ${ordinalOnly ? 'q.ordinal' : `json_object('ordinal',q.ordinal,'id',coalesce(json_extract(b.value,'$.callId'),q.item_id),'questions',json(${questions}))`}
    FROM journal_items q CROSS JOIN json_each(CASE WHEN q.kind='message' THEN json_extract(q.payload_json,'$.body.blocks')
      ELSE json_array(json_extract(q.payload_json,'$.body')) END) b
    WHERE q.session_id=${session} AND q.epoch=${epoch}
      AND q.ordinal>coalesce((SELECT u.ordinal FROM journal_items u WHERE u.session_id=${session} AND u.epoch=${epoch}
        AND u.kind='message' AND u.message_role='user' AND ${visible('u')}
      AND json_type(u.payload_json,'$.body.blocks')='array' ORDER BY u.ordinal DESC LIMIT 1),0)
      AND q.ordinal>coalesce((SELECT t.ordinal FROM journal_items t
        WHERE t.session_id=${session} AND t.epoch=${epoch} AND t.kind='turn' AND ${visible('t')}
        ORDER BY t.ordinal DESC LIMIT 1),0)
      AND (q.kind IN ('question','tool-call') OR (q.kind='message' AND q.message_role='assistant'))
      AND ${visible('q')} AND b.type='object'
      -- A resolved native card supersedes its preceding tool call too.
      AND q.ordinal>=coalesce((SELECT c.ordinal FROM journal_items c WHERE c.session_id=${session} AND c.epoch=${epoch}
        AND c.kind='question' AND ${visible('c')} ORDER BY c.ordinal DESC LIMIT 1),0)
      AND ((q.kind='question' AND coalesce(json_extract(b.value,'$.resolution.state'),'pending')='pending')
        OR (q.kind!='question' AND (q.kind='tool-call' OR json_extract(b.value,'$.type')='tool-call')
          AND coalesce(json_extract(b.value,'$.state'),'') NOT IN ('failed','cancelled','interrupted')
          AND json_extract(b.value,'$.name') IN ('request_user_input_async','request_user_input','ask_question')))
      AND json_array_length(${questions})>0
    ORDER BY q.ordinal DESC,b.key DESC LIMIT 1)`
}

export function canHaveQuestion(facts) {
  return !facts.sessionOccupied && (facts.newTurn || !terminalTurns.includes(facts.lastTurnState))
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

// Never evaluate shell text. Recognize only a single resize with literal paths.
// Both the command and the destination must match the recorded operation.
function resizeSource(command,output) {
  if (typeof command!=='string' || command.length>8192 || /[\x00-\x1f\x7f]/.test(command)) return
  const wrapped=command.match(/^\/bin\/zsh -lc "([^"]+)"$/)
  const match=(wrapped?.[1] || command).match(/^(?:\/usr\/bin\/)?sips -Z [1-9]\d{0,4} '(\/[^'"$`\\;|&<>]+)' --out (\/[\w./-]+)(?: >\/dev\/null)?$/)
  if (!match || match[2]!==output || match[1]===output || path.normalize(output)!==output) return
  return match[1]
}

function listedImage(blocks,source,dir) {
  if (typeof source!=='string' || !path.isAbsolute(source) || !Array.isArray(blocks) || !/\.(png|jpe?g|gif|webp)$/i.test(source) || path.normalize(source)!==source) return false
  for (const b of blocks) {
    if (b.type==='image-ref' && b.path===source) return true
    // Text alone never authorizes a new directory. Restrict the envelope to
    // uploads already readable from the native attachment store.
    if (b.type!=='text' || typeof b.text!=='string' || path.dirname(source)!==dir) continue
    const section=b.text.split('\n\n【附图】\n')
    if (section.length!==2) continue
    const lines=section[1].split('\n\n【附件文件】\n')[0].trimEnd().split('\n')
    const paths=lines.map((line,i)=>line.match(/^- \[附图 (\d+): [^\]\r\n]+\] (\/.+)$/))
    if (paths.every((m,i)=>m && m[1]===String(i+1)) && paths.some(m=>m[2]===source)) return true
  }
  return false
}

async function restoreViews(db,sid,epoch,views,attachmentDir) {
  if (!views.size) return
  const ordinals=[...views.keys()].filter(Number.isSafeInteger)
  if (!ordinals.length) return
  const turn=a=>`json_extract(${a}.payload_json,'$.turnScope.turnItemId')`
  // The prompt may be split across multiple user rows or an older page.
  // Join by actual turn identity and ordinal, never by nearest visible row.
  const rows=await querySqliteJson(db,`
    SELECT v.ordinal,json_extract(v.payload_json,'$.body.blocks[1].path') AS output,
      json_extract(t.payload_json,'$.body.input.command') AS command,
      json_extract(u.payload_json,'$.body.blocks') AS inputs
    FROM journal_items v LEFT JOIN journal_items t ON t.session_id=v.session_id AND t.epoch=v.epoch
      AND t.ordinal=v.ordinal-1 AND ${turn('v')}=${turn('t')} AND t.kind='tool-call' AND ${visible('t')}
      AND json_extract(t.payload_json,'$.body.name')='shell'
      AND json_extract(t.payload_json,'$.body.state')='completed'
      AND json_type(t.payload_json,'$.body.exitCode')='integer' AND json_extract(t.payload_json,'$.body.exitCode')=0
      AND json_type(t.payload_json,'$.body.input.command')='text'
      AND length(json_extract(t.payload_json,'$.body.input.command'))<=8192
    JOIN journal_items u ON u.session_id=v.session_id AND u.epoch=v.epoch AND u.ordinal<v.ordinal
      AND u.kind='message' AND u.message_role='user' AND ${visible('u')}
      AND json_type(u.payload_json,'$.body.blocks')='array'
    WHERE v.session_id='${sid}' AND v.epoch='${epoch}' AND v.ordinal IN (${ordinals.join(',')})
      AND v.kind='message' AND v.message_role='assistant' AND ${visible('v')}
      AND json_type(v.payload_json,'$.turnScope.turnItemId')='text' AND ${turn('v')}!=''
      AND ${turn('v')}=${turn('u')}`).catch(()=>[])
  const dir=attachmentDir || path.join(path.dirname(db),'agent-session-attachments')
  for (const {ordinal,output,command,inputs} of rows) {
    const view=views.get(ordinal)
    if (!view || output!==view.output) continue
    const blocks=JSON.parse(inputs || '[]')
    const source=resizeSource(command,output)
    if (source && listedImage(blocks,source,dir)) {
      view.entry.images=[{path:source}]
      view.entry.imagePreparationOrdinal=ordinal-1
    } else if (!source && listedImage(blocks,output,dir)) {
      view.entry.images=[{path:output}]
    } else continue
    delete view.entry.imageUnavailable
  }
}

function unavailableView(entry) {
  const {images,...rest}=entry
  return {...rest,imageOperation:'view',imageUnavailable:true}
}

// Orca CLI exposes only the newest 100 entries. Read older visible rows from
// the current local journal epoch. Never return raw tool input, output or reasoning.
export async function journalPage(sid, cursor, db, attachmentDir) {
  if (!uuid.test(sid) || !fs.existsSync(db)) return null
  if (cursor && (!Number.isSafeInteger(cursor.before) || cursor.before<1 || !uuid.test(cursor.epoch))) {
    throw Error('历史记录位置无效，请重新打开会话')
  }
  const query = `
    WITH recent AS (SELECT j.epoch, j.ordinal, j.kind, j.message_role AS role, CASE WHEN j.kind='turn' THEN ${failureSql('j')} END AS failure,
      CASE WHEN j.kind='message' THEN json_extract(j.payload_json,'$.body.blocks') END AS blocks,
      CASE WHEN j.kind='tool-call' THEN substr(json_extract(j.payload_json,'$.body.name'),1,160) END AS name,
      CASE WHEN j.kind='tool-call' THEN CASE
        WHEN json_extract(j.payload_json,'$.body.state')='running' AND NOT (${currentTool}) THEN 'ended'
        ELSE substr(json_extract(j.payload_json,'$.body.state'),1,50) END END AS state
    FROM journal_items j JOIN journal_chat_state s USING(session_id,epoch)
    WHERE j.session_id='${sid}' AND ${visible('j')}
      AND ((j.kind='turn' AND ${failedTurn('j')}) OR j.kind IN ('tool-call','question') OR (j.kind='message' AND j.message_role IN ('user','assistant')))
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
    const journal={...parseJournalFacts(row.facts),fetchedAt}
    const state=journalState({state:'done'},journal)
    if (journal.sessionOccupied) return {epoch:row.epoch,entries:[],cursor:null,journal,state,pendingQuestion:null,
      sessionOccupied:true,lastError:journal.lastError,failureKey:row.epoch+':'+journal.failureKey}
    return state==='working' ? {epoch:row.epoch,entries:[],cursor:null,journal,state,pendingQuestion:null} : null
  }
  const epoch = rows[0].epoch
  if (!uuid.test(epoch) || (cursor && epoch!==cursor.epoch)) throw Error('会话历史已变更，请重新打开')
  const views=new Map()
  const entries = rows.slice(0,pageSize).reverse().map(({ordinal,kind,role,blocks,name,state,failure})=>{
    if (kind==='turn') return failureEntry(JSON.parse(failure))
    if (kind==='tool-call') return {ordinal,kind:'tool',name,state}
    const parts = typeof blocks==='string' ? JSON.parse(blocks) : blocks
    const text = (parts || []).map(b=>b.type==='text' ? b.text : '').filter(Boolean).join('\n')
    const images=(parts || []).filter(b=>b.type==='image-ref' && typeof b.path==='string' && b.path).map(b=>({path:b.path}))
    if (role==='assistant' && text==='Viewed image' && (images.length || parts[0]?.presentation==='image-operation')) {
      const entry=unavailableView({ordinal,kind,role,text})
      if (parts.length===2 && parts[0].type==='text' && (!parts[0].presentation || parts[0].presentation==='image-operation') && parts[1].type==='image-ref' && images.length===1)
        views.set(ordinal,{entry,output:images[0].path})
      return entry
    }
    return {ordinal,kind,role,text,...images.length?{images}:{}}
  })
  await restoreViews(db,sid,epoch,views,attachmentDir)
  const journal=cursor?null:{...parseJournalFacts(rows[0].facts),fetchedAt}
  const pendingQuestion=journal && canHaveQuestion(journal) ? normalizeQuestion(rows[0].pending,epoch) : null
  if (pendingQuestion) journal.questionOrdinal=pendingQuestion.ordinal
  // Long tool-heavy runs can push both the turn marker and its prompt off page one.
  let retryText
  if (journal?.errorEntry && !journal.newTurn && !entries.some(e=>e.role==='user' && e.ordinal<journal.errorEntry.ordinal)) {
    const [prompt]=await querySqliteJson(db,`SELECT json_extract(j.payload_json,'$.body.blocks') AS blocks
      FROM journal_items j WHERE j.session_id='${sid}' AND j.epoch='${epoch}' AND ${visible('j')}
      AND j.ordinal<${journal.errorEntry.ordinal} AND j.kind='message' AND j.message_role='user' ORDER BY j.ordinal DESC LIMIT 1`)
    retryText=JSON.parse(prompt?.blocks || '[]').filter(b=>b.type==='text').map(b=>b.text).join('\n')
  }
  return {epoch,entries,...(retryText && {retryText}),
    ...(!cursor && {pendingQuestion,journal,
      ...(journal.sessionOccupied && {sessionOccupied:true}),...(journal.lastError && (!journal.newTurn || journal.sessionOccupied) && {lastError:journal.lastError,failureKey:epoch+':'+journal.failureKey}),state:journalState({state:'done'},journal)}),
    cursor:rows.length>pageSize ? {before:entries[0].ordinal,epoch} : null}
}

// The transcript can outgrow the CLI buffer while a turn is still working.
// Recheck the exact question against the live epoch, never a checkpoint or archive.
async function liveQuestion(sid,db) {
  if (!uuid.test(sid) || !fs.existsSync(db)) return null
  const [row]=await querySqliteJson(db,`SELECT s.epoch,
    ${pendingQuestionSql('s.session_id','s.epoch')} AS pending,
    ${journalFactsSql} AS facts FROM journal_chat_state s WHERE s.session_id='${sid}'`,
    {liveOnly:true,waitForWriter:true})
  if (!row?.pending || !uuid.test(row.epoch)) return null
  const facts=parseJournalFacts(row.facts)
  if (!canHaveQuestion(facts)) return null
  return {orcaSessionId:sid,epoch:row.epoch,pendingQuestion:normalizeQuestion(row.pending,row.epoch)}
}

export async function readOrcaHistory(run,sid,cursor,environment='',{archiveHost,questionOnly=false}={}) {
  if (String(sid).startsWith('codex-native:')) return (await import('./codex-native.mjs')).nativeHistory(sid,cursor)
  if (!sid) return {orcaSessionId:'',state:'idle',entries:[]}
  if (process.env.MINDFLOW_NATIVE_ONLY==='1') {
    if (questionOnly) return null
    if (archiveHost && !environment && uuid.test(sid) && !process.env.ORCA_PLUGIN_CHECK) {
      const {readArchivedHistory}=await import('./direct-orca-archive.mjs')
      const archived=readArchivedHistory(sid,cursor,undefined,archiveHost)
      if (archived) return archived
    }
    throw Object.assign(Error('未找到所属设备的离线归档，原任务已保留'),{notSent:true})
  }
  const root = process.env.ORCA_USER_DATA_PATH || path.join(os.homedir(),'Library/Application Support/orca')
  if (questionOnly) {
    if (cursor || environment || process.env.CONTEXT_DOCK_DISABLE_ORCA_DB==='1' || process.env.ORCA_PLUGIN_CHECK) return null
    return liveQuestion(sid,path.join(root,'agent-session-domain.db'))
  }
  let page
  if (!environment && process.env.CONTEXT_DOCK_DISABLE_ORCA_DB!=='1' && !process.env.ORCA_PLUGIN_CHECK) {
    try { page=await journalPage(sid,cursor,path.join(root,'agent-session-domain.db')) }
    catch { if (cursor) throw Error('无法读取更早记录，请刷新后重试') }
  }
  // A snapshot cannot establish live delivery or replace a reset/hidden journal.
  if (archiveHost && !page && !environment && uuid.test(sid) && !process.env.ORCA_PLUGIN_CHECK &&
      !fs.existsSync(path.join(root,'agent-session-domain.db'))) {
    const {readArchivedHistory}=await import('./direct-orca-archive.mjs')
    const archived=readArchivedHistory(sid,cursor,undefined,archiveHost,root)
    if (archived) return archived
  }
  if (cursor && !page) throw Error('当前设备暂不支持加载更早记录')
  if (page) return {orcaSessionId:sid,...page}
  const args=['agent','read','orca_session_id:'+sid,'--limit','100']
  if (environment) args.push('--environment',environment)
  const data=await run(args,{timeoutMs:8000})
  if (data.orcaSessionId && data.orcaSessionId!==sid) throw Error('读取到其他会话，请核对绑定')
  const entries=(data.entries || []).map(entry=>
    entry.role==='assistant' && (entry.imageOperation==='view' || entry.text==='Viewed image' && entry.images?.length)
      ? unavailableView(entry) : entry)
  const result={orcaSessionId:sid,agent:data.agent,lastError:data.lastError,failureKey:data.failureKey,
    pendingQuestion:null,state:data.state || 'done',entries}
  // Orca agent read may report done while the final entry is a roleless error.
  const last=entries.at(-1)
  if (last?.kind==='error' && !last.role && ['idle','done','failed'].includes(result.state)) {
    const errorEntry=failureEntry({ordinal:last.ordinal,status:{text:last.text || last.message,detail:last.detail},durationMs:last.durationMs})
    const key=createHash('sha256').update(JSON.stringify([sid,data.epoch,last.id,last.ordinal,last.timestamp,entries.at(-2),errorEntry])).digest('hex')
    entries[entries.length-1]=errorEntry
    Object.assign(result,{state:'failed',lastError:errorEntry.text,failureKey:data.failureKey || 'cli:'+key,journal:{errorEntry}})
  }
  return result
}
