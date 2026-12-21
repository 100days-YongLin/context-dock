import path from 'node:path'
import {cleanWorkDirInput} from './labels.mjs'

const internal = /^mf-[0-9a-f]{24}$/i
const readable = value => typeof value==='string' && !internal.test(value.trim()) ? value.trim().normalize('NFC') : ''
const directory = value => cleanWorkDirInput(value).normalize('NFC').replace(/\/+$/,'')
const grouped = row => row.groupId || row.groupName

// Display only. Never pass these rows to worker routing, sync or snapshot authorization.
export function nativeProjectCatalog(live=[],saved=[],state,host) {
  const names=new Map()
  for (const page of state?.pages || []) {
    if (page.customPage || state.tabGroups?.['page:'+page.id] || (page.projectHost || page.nodes?.[0]?.host)!==host) continue
    const key=directory(page.workDir), title=readable(page.title)
    if (key && title) names.set(key,names.has(key) && names.get(key)!==title ? '' : title)
  }
  const rows=new Map(), activeIds=new Set()
  for (const row of live) if (row?.id) activeIds.add(row.id)
  // Keep the live routing key, even when the old catalog used another ID.
  for (const [source,list] of [live,saved].entries()) {
    for (const row of list) {
      if (typeof row?.workDir!=='string') continue
      const key=directory(row.workDir)
      if (!key) continue
      const prior=rows.get(key)
      if (!prior && source===1 && activeIds.has(row.id)) continue
      const base=readable(path.posix.basename(key))
      const title=readable(row.title)
      // A native Worker may only know the directory basename. Prefer an archived label.
      const fallback=internal.test(row.id) && title===base
      const name=(!fallback && title) || readable(row.fullName)
      if (!prior) {
        rows.set(key,{project:{id:row.id,workDir:row.workDir,displayWorkDir:row.displayWorkDir},
          name,base,group:row,fullName:readable(row.fullName)})
      } else {
        prior.name ||= name
        prior.fullName ||= readable(row.fullName)
        if (!grouped(prior.group) && grouped(row)) prior.group=row
      }
    }
  }
  return Array.from(rows,([key,{project,name,base,group,fullName}])=>{
    const {groupId,groupName,groupOrder,projectOrder}=group
    return {...project,title:name || names.get(key) || base || '',fullName:fullName || undefined,
      groupId,groupName,groupOrder,projectOrder}
  })
}
