// Read tab metadata only. Empty structured chats can be absent from agent list.
import path from 'node:path'
import os from 'node:os'
import { canHaveQuestion, parseJournalFacts, pendingQuestionSql, journalFactsSql, journalState, profileDatabase, querySqliteJson } from './history.mjs'

const query = `
SELECT domain, '' AS part_key, payload FROM profile_state_documents
 WHERE domain IN ('repos','projectGroups','folderWorkspaces')
UNION ALL
SELECT domain, part_key, payload FROM profile_state_document_parts
 WHERE domain='workspaceSession' AND part_key LIKE '["unifiedTabs",%';`

const lineageQuery = `
SELECT r.session_id AS sid,s.epoch AS epoch,
       EXISTS(SELECT 1 FROM journal_queue_cards q WHERE q.session_id=s.session_id AND q.epoch=s.epoch
         AND q.state IN ('waiting','pending')) AS waiting,
       json_extract(r.record_json, '$.options.model') AS model,
       json_extract(r.record_json, '$.options.effort') AS effort,
       json_extract(r.record_json,'$.createdAt') AS created_at,
       ${pendingQuestionSql('s.session_id','s.epoch')} AS pending_question,
       ${journalFactsSql} AS facts,
       (SELECT json_group_array(body) FROM (
          SELECT substr(json_extract(j.payload_json,'$.body.blocks[0].text'),1,3200) AS body
          FROM journal_items j WHERE j.session_id=r.session_id AND j.epoch=s.epoch
            AND j.root=1 AND j.hidden=0 AND j.subagent_row=0 AND j.kind='message' AND j.message_role='user'
          ORDER BY j.ordinal LIMIT 3)) AS messages
  FROM agent_session_records r LEFT JOIN journal_chat_state s ON s.session_id=r.session_id;`

// Keep successful reads isolated by database, including across active profile changes.
const cache = new Map()
async function readIndex(file,empty,load) {
  const previous = cache.get(file)
  if (previous && Date.now() < previous.expires) return previous.value
  try {
    const value = await load()
    cache.set(file,{value,expires:Date.now()+3000})
    return value
  } catch {
    if (previous) previous.expires = Date.now()+1000
    return previous?.value ?? empty
  }
}
const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
const coordinator = new RegExp(String.raw`Your coordinator's Orca session ID is:\s*orca_session_id:(${uuid})`,'i')
const delegated = new RegExp(String.raw`(?:【来自上级主控「[^」]*」|上级主控节点[：:]\s*「[^」]*」)\s*\(orca_session_id:(${uuid})\)`,'i')
const mail = new RegExp(String.raw`^────\s*From:\s*ORCA_SESSION_ID:[0-9a-f-]+\s*\(orca_session_id:(${uuid})\)(?:\s*\(([^)\n]+)\))?\s*────(?:\r?\nSubject:\s*([^\r\n]*))?`,'im')

function parentEvidence(raw,selfSid) {
  const messages = Array.isArray(raw) ? raw : String(raw || '').split(/\r?\n<<<MF_MSG>>>\r?\n/)
  let humanTask = false
  for (const message of messages.slice(0,3)) {
    const text = String(message || '').trim()
    if (!text) continue
    const header = text.match(mail)
    if (header && (/^(status|reply|worker_done)$/i.test(header[2]) || /^re:/i.test(header[3]))) continue
    const hard = text.match(coordinator)
    const id = hard?.[1] || text.match(delegated)?.[1] || (!humanTask && header?.[1])
    if (id && id.toLowerCase() !== selfSid.toLowerCase()) {
      return {parentSessionId:id.toLowerCase(),coordinator:Boolean(hard)}
    }
    if (!header && (!/^【(?:本节点挂载的输入上下文|上游\/前序节点接力背景)】/.test(text) || text.includes('【当前节点任务：'))) humanTask = true
  }
  return {parentSessionId:''}
}

export function extractParentOrcaSessionId(rawMessages,selfSid='') {
  return parentEvidence(rawMessages,selfSid).parentSessionId
}

async function sessionLineageMap() {
  if (process.env.CONTEXT_DOCK_DISABLE_ORCA_DB === '1' || process.env.ORCA_PLUGIN_CHECK) return new Map()
  const root = process.env.ORCA_USER_DATA_PATH || path.join(os.homedir(),'Library/Application Support/orca')
  const file = path.join(root,'agent-session-domain.db')
  // Profile metadata is cacheable, current turn evidence is not.
  try {
    const fetchedAt=Date.now() // Timestamp the read, never a cache hit.
    const rows = await querySqliteJson(file,lineageQuery,{timeout:1800,maxBuffer:16777216})
    const map = new Map()
    for (const row of rows) {
      if (!row?.sid) continue
      const model = typeof row.model === 'string' ? row.model.trim() : ''
      const facts=parseJournalFacts(row.facts)
      const pending=canHaveQuestion(facts) && JSON.parse(row.pending_question || 'null')
      const question=pending?.questions?.[0]
      map.set(row.sid,{epoch:row.epoch,fetchedAt,model,effort:row.effort,...parentEvidence(JSON.parse(row.messages),row.sid),createdAt:row.created_at,
        questionTitle:String(question?.title || question?.question || question?.header || '').slice(0,320),questionOrdinal:pending?.ordinal,...facts,
        // Returned cards stay visible for review but are no longer waiting to run.
        hasPendingQueue:Boolean(row.waiting)})
    }
    return map
  } catch { return new Map() }
}

async function profileRows() {
  if (process.env.CONTEXT_DOCK_DISABLE_ORCA_DB === '1' || process.env.ORCA_PLUGIN_CHECK) return []
  const file = profileDatabase()
  return readIndex(file,[],()=>querySqliteJson(file,query,{timeout:1800}))
}

export async function indexOrca(projects,agents,rows,lineageOverride) {
  const explicitRows = rows !== undefined
  rows ??= await profileRows()
  const lineage = lineageOverride ?? (explicitRows ? new Map() : await sessionLineageMap())
  const repos = new Map(), groups = new Map(), tabs = new Map()
  const folders = new Map()
  for (const row of rows.filter(r => r.domain === 'folderWorkspaces')) {
    try {
      for (const f of JSON.parse(row.payload)) {
        if (!f.id || f.isArchived || f.connectionId || !path.isAbsolute(f.folderPath || '')) continue
        const id = 'folder:' + f.id
        const title = f.name || path.basename(f.folderPath)
        folders.set(id,{id,title,fullName:title,workDir:f.folderPath,displayWorkDir:f.folderPath})
        repos.set(id,{projectGroupId:f.projectGroupId,projectGroupOrder:f.sortOrder})
      }
    } catch { /* Older profiles can lack folder metadata. */ }
  }
  projects = [...projects,...[...folders.values()].filter(f => !projects.some(p => p.workDir === f.workDir))]
  const allowed = new Set([...projects.map(p=>p.id),...folders.keys()])
  // Read repository metadata before tabs regardless of SQLite row order.
  const ordered=[...rows.filter(r=>r.domain==='repos'),...rows.filter(r=>r.domain!=='repos')]
  for (const row of ordered) {
    try {
      const data = JSON.parse(row.payload)
      if (!Array.isArray(data)) continue
      if (row.domain === 'repos') for (const repo of data) repos.set(repo.id,repo)
      if (row.domain === 'projectGroups') for (const group of data) groups.set(group.id,group)
      if (row.domain !== 'workspaceSession') continue
      const worktreeId = JSON.parse(row.part_key)[1].replace(/^local\|/,'')
      const repoId=worktreeId.split('::')[0]
      if (!allowed.has(repoId) && !repos.has(repoId)) continue
      for (const tab of data) {
        if (tab.contentType !== 'agent-session' || !tab.id?.startsWith('structured-agent-session-')) continue
        const orcaSessionId = tab.id.slice('structured-agent-session-'.length)
        if (!orcaSessionId) continue
        tabs.set(orcaSessionId,{orcaSessionId,worktreeId,kind:'chat',agent:tab.agentSessionAgent,
          title:tab.customLabel || tab.label,updatedAt:tab.lastFocusedAt || 0,state:'idle'})
      }
    } catch { /* Ignore an incompatible profile row, retain CLI results. */ }
  }
  const catalog = projects.map(project=>{
    const repo = repos.get(project.id)
    const group = groups.get(repo?.projectGroupId)
    return {...project,groupId:group?.id || '',groupName:group?.name || '',groupOrder:group?.tabOrder ?? 999,
      projectOrder:repo?.projectGroupOrder ?? 999}
  })
  const merged = agents.map(a=>{
    const tab = tabs.get(a.orcaSessionId)
    if (!tab) return a
    tabs.delete(a.orcaSessionId)
    return {...tab,...a,worktreeId:a.worktreeId || tab.worktreeId,title:tab.title || a.title}
  })
  const indexed = [...merged,...tabs.values()].map(a => {
    const folder = folders.get(a.worktreeId)
    const meta = lineage.get(a.orcaSessionId)
    const model = a.model || meta?.model || ''
    const parentSessionId = a.parentSessionId || meta?.parentSessionId || ''
    const state=journalState(a,meta)
    const repo=repos.get(String(a.worktreeId || '').split('::')[0])
    return {
      ...a,
      ...(meta?.createdAt ? {sessionCreatedAt:meta.createdAt} : {}),
      ...(meta?.lastActivityAt ? {lastActivityAt:meta.lastActivityAt} : {}),
      ...(state!=='failed' && meta?.questionOrdinal ? {hasPendingQuestion:true,questionEpoch:meta.epoch,pendingQuestionTitle:meta.questionTitle,pendingQuestionKey:a.orcaSessionId+':'+meta.questionOrdinal} : {}),
      state,
      ...(meta?.sessionOccupied && {sessionOccupied:true}),
      ...(meta?.hasPendingQueue && {hasPendingQueue:true}),
      ...(state==='failed' && {lastError:meta?.lastError || a.lastError || '执行失败',
        failureKey:meta?.failureKey ? meta.epoch+':'+meta.failureKey : a.failureKey}),
      ...(repo?.hiddenAt ? {repoHidden:true} : {}),
      ...(folder ? {folderPath:folder.workDir} : {}),
      ...(meta?.effort ? {effort:meta.effort} : {}),
      ...(model && !a.model ? {model} : {}),
      ...(parentSessionId && !a.parentSessionId ? {parentSessionId} : {})
    }
  })
  const byId = new Map(indexed.map(a=>[a.orcaSessionId,a]))
  for (const a of indexed) {
    const b = byId.get(a.parentSessionId)
    if (!b || b.parentSessionId !== a.orcaSessionId) continue
    const left = lineage.get(a.orcaSessionId), right = lineage.get(b.orcaSessionId)
    const dropA = !!left?.coordinator !== !!right?.coordinator ? !left?.coordinator :
      Number(a.createdAt || left?.createdAt || 0) > Number(b.createdAt || right?.createdAt || 0)
    delete (dropA ? a : b).parentSessionId
  }
  // A private Git worktree may also appear as an Orca folder with an opaque ID.
  const shared=row=>!JSON.stringify(row).includes('/.mindflow-custom-')
  const hidden=new Set(catalog.filter(p=>!shared(p)).map(p=>p.id))
  return {projects:catalog.filter(p=>!hidden.has(p.id)),
    agents:indexed.filter(a=>shared(a) && !hidden.has(a.worktreeId) && !hidden.has(a.worktreeId?.split('::')[0]))}
}
