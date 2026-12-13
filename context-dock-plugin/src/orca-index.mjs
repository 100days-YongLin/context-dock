// Read tab metadata only. Empty structured chats can be absent from agent list.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'

const run = promisify(execFile)
const query = `
SELECT domain, '' AS part_key, payload FROM profile_state_documents
 WHERE domain IN ('repos','projectGroups')
UNION ALL
SELECT domain, part_key, payload FROM profile_state_document_parts
 WHERE domain='workspaceSession' AND part_key LIKE '["unifiedTabs",%';`
let cached, expires = 0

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

export async function indexOrca(projects,agents,rows) {
  rows ??= await profileRows()
  const repos = new Map(), groups = new Map(), tabs = new Map()
  const allowed = new Set(projects.map(p=>p.id))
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
  const merged = agents.map(a=>{
    const tab = tabs.get(a.orcaSessionId)
    if (!tab) return a
    tabs.delete(a.orcaSessionId)
    return {...tab,...a,title:tab.title || a.title}
  })
  return {projects:catalog,agents:[...merged,...tabs.values()]}
}
