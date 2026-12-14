// Read tab metadata only. Empty structured chats can be absent from agent list.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'

const run = promisify(execFile)
const query = `
SELECT domain, '' AS part_key, payload FROM profile_state_documents
 WHERE domain IN ('repos','projectGroups','folderWorkspaces')
UNION ALL
SELECT domain, part_key, payload FROM profile_state_document_parts
 WHERE domain='workspaceSession' AND part_key LIKE '["unifiedTabs",%';`

const lineageQuery = `
SELECT r.session_id AS sid,
       json_extract(r.record_json, '$.options.model') AS model,
       substr((SELECT json_extract(j.payload_json, '$.body.blocks[0].text')
                 FROM journal_items j
                WHERE j.session_id = r.session_id AND j.kind = 'message' AND j.message_role = 'user'
                ORDER BY j.ordinal ASC LIMIT 1), 1, 380) AS first_msg
  FROM agent_session_records r;`

let cached, expires = 0
let cachedLineage, lineageExpires = 0

export function extractParentOrcaSessionId(firstMsg, selfSid = '') {
  const text = String(firstMsg || '')
  if (!text) return ''
  const coordMatch = text.match(/Your coordinator's Orca session ID is:\s*orca_session_id:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)
  const fromMatch = !coordMatch && text.match(/^────\s*From:\s*ORCA_SESSION_ID:[0-9a-f-]+\s*\(orca_session_id:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)/im)
  const hit = (coordMatch?.[1] || fromMatch?.[1] || '').toLowerCase()
  if (!hit || hit === String(selfSid || '').toLowerCase()) return ''
  return hit
}

async function sessionLineageMap() {
  if (process.env.CONTEXT_DOCK_DISABLE_ORCA_DB === '1' || process.env.ORCA_PLUGIN_CHECK) return new Map()
  const root = process.env.ORCA_USER_DATA_PATH || path.join(os.homedir(),'Library/Application Support/orca')
  const file = path.join(root,'agent-session-domain.db')
  if (!fs.existsSync(file)) return new Map()
  if (Date.now() < lineageExpires && cachedLineage) return cachedLineage
  try {
    const {stdout} = await run('/usr/bin/sqlite3',['-readonly','-json',file,lineageQuery],{timeout:1800,maxBuffer:16777216})
    const map = new Map()
    for (const row of JSON.parse(stdout || '[]')) {
      if (!row?.sid) continue
      const model = typeof row.model === 'string' ? row.model.trim() : ''
      const parentSessionId = extractParentOrcaSessionId(row.first_msg, row.sid)
      if (model || parentSessionId) map.set(row.sid, { model, parentSessionId })
    }
    cachedLineage = map
    lineageExpires = Date.now() + 3000
    return map
  } catch { return new Map() }
}

async function profileRows() {
  if (process.env.CONTEXT_DOCK_DISABLE_ORCA_DB === '1' || process.env.ORCA_PLUGIN_CHECK) return []
  const root = process.env.ORCA_USER_DATA_PATH || path.join(os.homedir(),'Library/Application Support/orca')
  const file = path.join(root,'profiles/local-default/profile-state.db')
  if (!fs.existsSync(file)) return []
  if (Date.now() < expires) return cached
  try {
    const {stdout} = await run('/usr/bin/sqlite3',['-readonly','-json',file,query],{timeout:1800,maxBuffer:8388608})
    cached = JSON.parse(stdout)
    expires = Date.now()+3000
    return cached
  } catch { return [] }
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
  for (const row of rows) {
    try {
      const data = JSON.parse(row.payload)
      if (!Array.isArray(data)) continue
      if (row.domain === 'repos') for (const repo of data) repos.set(repo.id,repo)
      if (row.domain === 'projectGroups') for (const group of data) groups.set(group.id,group)
      if (row.domain !== 'workspaceSession') continue
      const worktreeId = JSON.parse(row.part_key)[1].replace(/^local\|/,'')
      if (!allowed.has(worktreeId.split('::')[0])) continue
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
  const merged = agents.filter(a=>!repos.get(String(a.worktreeId || '').split('::')[0])?.hiddenAt).map(a=>{
    const tab = tabs.get(a.orcaSessionId)
    if (!tab) return a
    tabs.delete(a.orcaSessionId)
    return {...tab,...a,title:tab.title || a.title}
  })
  return {projects:catalog,agents:[...merged,...tabs.values()].map(a => {
    const folder = folders.get(a.worktreeId)
    const meta = lineage.get(a.orcaSessionId)
    const model = a.model || meta?.model || ''
    const parentSessionId = a.parentSessionId || meta?.parentSessionId || ''
    return {
      ...a,
      ...(folder ? {folderPath:folder.workDir} : {}),
      ...(model && !a.model ? {model} : {}),
      ...(parentSessionId && !a.parentSessionId ? {parentSessionId} : {})
    }
  })}
}
