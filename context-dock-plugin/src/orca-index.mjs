// Read tab metadata only. Empty structured chats can be absent from agent list.
import path from 'node:path'
import os from 'node:os'
import { pendingQuestionSql, currentTool, profileDatabase, querySqliteJson } from './history.mjs'

const query = `
SELECT domain, '' AS part_key, payload FROM profile_state_documents
 WHERE domain IN ('repos','projectGroups','folderWorkspaces')
UNION ALL
SELECT domain, part_key, payload FROM profile_state_document_parts
 WHERE domain='workspaceSession' AND part_key LIKE '["unifiedTabs",%';`

const lineageQuery = `
SELECT r.session_id AS sid,
       json_extract(r.record_json, '$.options.model') AS model,
       json_extract(r.record_json, '$.options.effort') AS effort,
       json_extract(r.record_json,'$.createdAt') AS created_at,
       ${pendingQuestionSql('s.session_id','s.epoch')} AS pending_question,
       s.session_id IS NOT NULL AS has_chat_state,
       COALESCE(s.derived_turn_item_id,'') != '' AS active_turn,
       COALESCE(s.last_activity_at,0) AS last_activity_at,
       EXISTS (SELECT 1 FROM journal_queue_cards q WHERE q.session_id=r.session_id AND q.epoch=s.epoch
               AND q.state NOT IN ('dispatched','withdrawn','cleared','cancelled','failed')) AS has_pending_queue,
       EXISTS (SELECT 1 FROM journal_items j WHERE j.session_id=r.session_id AND j.epoch=s.epoch
               AND j.root=1 AND j.hidden=0 AND j.kind='tool-call'
               AND json_extract(j.payload_json,'$.body.state')='running' AND ${currentTool}) AS has_running_tool,
       (SELECT json_extract(t.payload_json,'$.body.state') FROM journal_items t
         WHERE t.session_id=r.session_id AND t.epoch=s.epoch AND t.root=1 AND t.hidden=0
           AND t.kind='turn' ORDER BY t.ordinal DESC LIMIT 1) AS last_turn_state,
       (SELECT jm.message_role FROM journal_items jm WHERE jm.session_id=r.session_id AND jm.epoch=s.epoch
         AND jm.root=1 AND jm.hidden=0 AND jm.subagent_row=0 AND jm.kind='message'
         AND jm.message_role IN ('user','assistant') ORDER BY jm.ordinal DESC LIMIT 1) AS last_role,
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
  return readIndex(file,new Map(),async()=>{
    const fetchedAt=Date.now() // Timestamp the read, never a cache hit.
    const rows = await querySqliteJson(file,lineageQuery,{timeout:1800,maxBuffer:16777216})
    const map = new Map()
    for (const row of rows) {
      if (!row?.sid) continue
      const model = typeof row.model === 'string' ? row.model.trim() : ''
      const pending=JSON.parse(row.pending_question || 'null'), question=pending?.questions?.[0]
      map.set(row.sid,{fetchedAt,lastTurnState:row.last_turn_state,model,effort:row.effort,...parentEvidence(JSON.parse(row.messages),row.sid),createdAt:row.created_at,
        questionTitle:String(question?.title || question?.question || question?.header || '').slice(0,320),questionOrdinal:pending?.ordinal,hasChatState:!!row.has_chat_state,activeTurn:!!row.active_turn,hasPendingQueue:!!row.has_pending_queue,
        hasRunningTool:!!row.has_running_tool,lastRole:row.last_role,lastActivityAt:row.last_activity_at})
    }
    return map
  })
}

async function profileRows() {
  if (process.env.CONTEXT_DOCK_DISABLE_ORCA_DB === '1' || process.env.ORCA_PLUGIN_CHECK) return []
  const file = profileDatabase()
  return readIndex(file,[],()=>querySqliteJson(file,query,{timeout:1800}))
}

function journalState(agent,meta) {
  if (!meta?.hasChatState) return agent.state
  const busy=['working','waiting','blocked'].includes(agent.state)
  const running=meta.activeTurn || meta.hasRunningTool
  if (!busy) {
    const ended=['completed','interrupted','failed','cancelled'].includes(meta.lastTurnState)
    return running && !ended ? 'working' : agent.state
  }
  if (running || meta.hasPendingQueue || meta.lastTurnState==='running') return agent.state
  const cliAt=Number(agent.updatedAt || 0), journalAt=Number(meta.lastActivityAt || 0)
  const quietMs=Date.now()-Math.max(cliAt,journalAt)
  // Focusing or renaming a tab can advance CLI time long after the last message.
  const fresh=meta.fetchedAt!=null ? cliAt<=meta.fetchedAt : cliAt<=journalAt+500 || quietMs>5000
  if (fresh && quietMs>2500 && (meta.lastRole==='assistant' || meta.lastTurnState || quietMs>5000)) {
    return meta.lastRole ? 'done' : 'idle'
  }
  return agent.state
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
    const repo=repos.get(String(a.worktreeId || '').split('::')[0])
    return {
      ...a,
      ...(meta?.lastActivityAt ? {lastActivityAt:meta.lastActivityAt} : {}),
      ...(meta?.questionOrdinal ? {hasPendingQuestion:true,pendingQuestionTitle:meta.questionTitle,pendingQuestionKey:a.orcaSessionId+':'+meta.questionOrdinal} : {}),
      state:journalState(a,meta),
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
  return {projects:catalog,agents:indexed}
}
