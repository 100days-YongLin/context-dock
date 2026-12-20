import {createHmac} from 'node:crypto'

const list=value=>Array.isArray(value)?value:[]
// Page IDs are opaque routing values, not display labels. In particular
// legacy IDs can contain slashes, percent escapes and the "page:" prefix.
const absolute=/^(?:[\\/]|[a-z]:[\\/]|~[\\/]|file:\/)/i
export const canvasId=id=>typeof id==='string' && !!id.trim() && id.length<=256 && !absolute.test(id.trim())

const internal=/[\\\p{C}]|%(?:2f|5c)|(?:^|[\s"'(（])(?:group|items|project|page|custom|folder):|\[\s*"/iu
const pathInLabel=/(?:^|[\s"'“‘(（[【=:：])(?:[a-z]:|~|\.{1,2})?\/\S|\/\//iu

const directory=value=>typeof value==='string'
  ?value.trim().replace(/^(['"])([\s\S]*)\1$/,'$2').trim().normalize('NFC').replace(/\/+$/,''):''

export function canvasTitle(value,fallback='',privateKeys=[],paths=[]) {
  if (typeof value!=='string') return fallback
  const title=value.trim()
  if (!title || absolute.test(title) || internal.test(title) || pathInLabel.test(title) ||
      privateKeys.includes(title)) return fallback
  if (title.includes('/')) {
    const normalized=title.normalize('NFC')
    for (const path of paths) if (normalized.includes(path)) return fallback
  }
  return title.slice(0,256)
}

// A relative workspace path may look exactly like a short slash title.
// Normalize once per directory and match before truncating display text.
function knownPaths(snap,pages) {
  const paths=new Set()
  for (const source of [...pages,...list(snap.catalog?.projects)]) {
    for (const path of [source?.workDir,source?.displayWorkDir]) {
      const dir=directory(path)
      if (dir.includes('/')) paths.add(dir)
    }
  }
  return paths
}

export function pageTitle(snap,page,title=page.title,fallback='') {
  const paths=typeof title==='string' && title.includes('/')?knownPaths(snap,[page]):[]
  return canvasTitle(title,fallback,[page.projectHost],paths)
}

function rank(keys) {
  const ordered=list(keys)
  const order=new Map(ordered.map((key,i)=>[key,i]))
  return (a,b)=>(order.get(a.editKey)??ordered.length)-(order.get(b.editKey)??ordered.length) || a.order-b.order
}

// PC uses parent directories to disambiguate tabs. Only number duplicates
// among visible siblings here, never expose a folder or a worker key.
function uniqueTitles(rows) {
  const counts=new Map(),used=new Set()
  for (const row of rows) counts.set(row.title,(counts.get(row.title) || 0)+1)
  return rows.map((row,i)=>{
    const suffix=counts.get(row.title)>1?' · '+(row.hostLabel || i+1):''
    const base=row.title.slice(0,256-suffix.length)+suffix
    let label=base
    for (let j=2;used.has(label);j++) {
      const end=' ('+j+')'
      label=base.slice(0,256-end.length)+end
    }
    used.add(label)
    return label
  })
}

// Match mindflow-ui/projects.js projectGroups, with no empty groups, no
// catalog-only tabs and no ability to create pages from a phone.
export function canvasDirectory(snap,pages,secret) {
  const {tabGroups:assign={},tabLabels:labels={},tabOrders:orders={}}=snap
  const paths=knownPaths(snap,pages)
  const display=(value,fallback,keys)=>canvasTitle(value,fallback,keys,paths)
  const groups=new Map(),items=[]
  function register(key,title,order,hostLabel='',privateKeys=[]) {
    if (groups.has(key)) return
    const editKey='group:'+key
    groups.set(key,{key,editKey,title:display(labels?.[editKey],title,privateKeys),order,hostLabel,items:[]})
  }
  list(snap.customGroups).forEach((g,i)=>{
    if (g?.id) register('custom:'+g.id,display(g.title,'未分组',[g.id]),950+i,'自建',[g.id])
  })
  register('custom','其他工作区',1000,'自建')
  const projects=list(snap.catalog?.projects).filter(p=>p && typeof p==='object')
  const remaining=new Set(pages),counts=new Map(),candidates=new Map()
  for (const p of projects) {
    const dir=directory(p.workDir)
    counts.set(dir,(counts.get(dir) || 0)+1)
  }
  for (const page of pages) {
    if (page.customPage || assign?.['page:'+page.id]) continue
    const dir=directory(page.workDir)
    if (!candidates.has(dir)) candidates.set(dir,[])
    candidates.get(dir).push(page)
  }
  for (const p of projects) {
    const host=p.hostId || 'local',dir=directory(p.workDir)
    const group=JSON.stringify([host,p.groupId || p.groupName || ''])
    const privateKeys=[host,p.groupId,p.id]
    const hostLabel=display(p.hostLabel,'',privateKeys).slice(0,96)
    const title=display(p.groupName,hostLabel || '未分组',[host,p.groupId])
    register(group,title.split(' - ')[0].trim() || '未分组',p.groupOrder??999,hostLabel,privateKeys)
    if (!dir) continue
    const matches=(candidates.get(dir) || []).filter(page=>remaining.has(page) &&
      (page.projectHost?page.projectHost===host:counts.get(dir)===1 || page.nodes[0]?.host===host))
    const page=matches.find(page=>page.title===p.title) || matches[0]
    if (!page) continue
    remaining.delete(page)
    const editKey='project:'+JSON.stringify([host,p.id || dir])
    const name=display(p.title,display(page.title,'画布',privateKeys),privateKeys)
    items.push({page,group,editKey,order:p.projectOrder??999,title:display(labels?.[editKey],name,privateKeys)})
  }
  for (const page of remaining) {
    const editKey='page:'+page.id
    items.push({page,editKey,group:'custom',order:999,title:display(labels?.[editKey],display(page.title,'画布'))})
  }
  for (const item of items) {
    const group=groups.get(assign?.[item.editKey]) || groups.get(item.group)
    group.items.push(item)
  }
  const sorted=[...groups.values()].filter(g=>g.items.length).sort(rank(orders?.groups))
  const titles=uniqueTitles(sorted),canvasIndex=[],canvasGroups=[]
  for (const [i,g] of sorted.entries()) {
    g.items.sort(rank(orders?.['items:'+g.key]))
    const names=uniqueTitles(g.items)
    const pageIds=g.items.map(({page},j)=>{
      canvasIndex.push({id:page.id,title:names[j]})
      return page.id
    })
    if (secret) {
      const id=createHmac('sha256',secret).update(JSON.stringify(['canvas-group',g.key])).digest('hex')
      canvasGroups.push({id,title:titles[i],pageIds})
    }
  }
  return {canvasIndex,...(canvasGroups.length && {canvasGroups})}
}
