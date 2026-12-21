import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const limit=1024*1024
const privateEntry=st=>st.uid===process.getuid() && !(st.mode & 0o077)
const text=value=>typeof value==='string' && value.trim() && !/[\x00-\x1f\x7f]/.test(value)

function confirmedRows() {
  const home=os.homedir()
  const root=path.join(home,'.mindflow-catalog-v1')
  const dir=fs.lstatSync(root)
  if (!dir.isDirectory() || !privateEntry(dir)) return []
  const file=path.join(root,'desktop-projects.json')
  const before=fs.lstatSync(file)
  const safe=st=>st.isFile() && privateEntry(st) && st.nlink===1 && st.size<=limit
  if (!safe(before)) return []
  const {O_RDONLY,O_NOFOLLOW,O_NONBLOCK}=fs.constants
  const fd=fs.openSync(file,O_RDONLY|O_NOFOLLOW|O_NONBLOCK)
  try {
    const st=fs.fstatSync(fd)
    const parent=fs.lstatSync(root)
    if (!safe(st) || st.dev!==before.dev || st.ino!==before.ino ||
        dir.dev!==parent.dev || dir.ino!==parent.ino || !privateEntry(parent)) return []
    const bytes=Buffer.alloc(st.size)
    if (fs.readSync(fd,bytes)!==bytes.length) return []
    const rows=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes))
    return Array.isArray(rows) ? rows : []
  } finally { fs.closeSync(fd) }
}

function directory(value) {
  if (!text(value) || !path.isAbsolute(value) || value.split('/').some(p=>p==='.' || p==='..')) return
  return path.resolve(value)
}

function actualDirectory(dir) {
  try {
    return dir!=='/' && fs.lstatSync(dir).isDirectory() &&
      fs.realpathSync.native(dir).normalize('NFC')===dir.normalize('NFC')
  } catch { return false }
}

function confirmedProjects(projects,workerId) {
  if (!Array.isArray(projects) || !text(workerId)) return projects
  let rows
  try { rows=confirmedRows() } catch { return projects }
  if (!rows.length) return projects
  const local=new Map(),ids=new Set()
  projects.forEach((p,i)=>{
    if (p?.hostId!==workerId) return
    ids.add(p.id)
    const key=directory(p.workDir)?.normalize('NFC')
    if (key) local.set(key,i)
  })
  const seen=new Set()
  let result=projects
  for (const row of rows) {
    if (row?.hostId!==workerId || !text(row.id) || !text(row.title)) continue
    const dir=directory(row.workDir)
    const key=dir?.normalize('NFC')
    if (!key || seen.has(key) || !actualDirectory(dir)) continue
    const index=local.get(key)
    if (index===undefined && ids.has(row.id)) continue
    const display={title:row.title}
    for (const field of ['fullName','groupName','groupId']) {
      if (text(row[field]) || row[field]==='') display[field]=row[field]
    }
    for (const field of ['groupOrder','projectOrder']) {
      if (Number.isFinite(row[field])) display[field]=row[field]
    }
    if (result===projects) result=projects.slice()
    if (index!==undefined) result[index]={...projects[index],...display}
    else {
      ids.add(row.id)
      result.push({id:row.id,hostId:workerId,workDir:dir,...display,desktopOnly:true})
    }
    seen.add(key)
  }
  return result
}

// Apply page redirects after the local overlay so it cannot resurrect merged tabs.
// This projection never changes the Hub catalog or worker authorization.
export function desktopProjects(projects,workerId,pages=[]) {
  const display=confirmedProjects(projects,workerId)
  if (!Array.isArray(display)) return display
  const key=(host,dir)=>JSON.stringify([host || 'local',dir.normalize('NFC').replace(/\/+$/,'')])
  const hidden=new Set()
  for (const page of pages) {
    if (!Array.isArray(page?.mergedProjects)) continue
    for (const entry of page.mergedProjects) {
      if (typeof entry!=='string') continue
      let pair
      try { pair=JSON.parse(entry) } catch { continue }
      if (Array.isArray(pair) && pair.length===2 && text(pair[0]) && text(pair[1]))
        hidden.add(key(pair[0],pair[1]))
    }
  }
  if (!hidden.size) return display
  const visible=display.filter(p=>!text(p?.workDir) || !hidden.has(key(p.hostId,p.workDir)))
  return visible.length===display.length ? display : visible
}
