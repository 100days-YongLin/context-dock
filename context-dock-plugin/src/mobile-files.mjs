import {createHmac} from 'node:crypto'
import {open,realpath,lstat} from 'node:fs/promises'
import {constants} from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export const mobileFileLimit=16*1024*1024
export const supportedMobileFile=/\.(?:pdf|docx?|xlsx?|pptx?|csv|tsv|md|txt|png|jpe?g|webp|gif|heic|mp[34]|mov|m4a|wav|zip|html?)$/i
export const unsafeMobilePath=/(?:^|\/)(?:\.|node_modules\/|(?:brief|result)\.md$)|[\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/i
const fingerprint=s=>[s.dev,s.ino,s.size,s.ctimeMs,s.mtimeMs].join(':')

// Resolve only the trusted root (e.g. /var on macOS). Reject redirects below it.
async function inspect(root,relative) {
  if (!relative || path.isAbsolute(relative) || unsafeMobilePath.test(relative)) throw Error()
  const file=path.join(await realpath(root),relative)
  if (await realpath(file)!==file) throw Error()
  const stat=await lstat(file)
  if (!stat.isFile() || stat.nlink!==1) throw Error()
  return {file,stat}
}

async function bytes({file,stat},max) {
  if (stat.size>max) throw Error()
  const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const same=async()=>fingerprint(await handle.stat())===fingerprint(stat)
    if (!await same() || await realpath(file)!==file) throw Error()
    const buffer=Buffer.alloc(stat.size)
    let offset=0
    while (offset<buffer.length) {
      const {bytesRead}=await handle.read(buffer,offset,buffer.length-offset,offset)
      if (!bytesRead) throw Error()
      offset+=bytesRead
    }
    if (!await same()) throw Error()
    return buffer
  } finally { await handle.close() }
}

// A transcript, prompt, attachment or user-supplied path is never a grant.
// Require both the live node output and the owning session's local archive.
export async function mobileFiles(page,node,scope,device,wanted) {
  const files=[],sid=node.orcaSessionId
  const outputs=(Array.isArray(node.outputs)?node.outputs:[]).filter(o=>
    typeof o?.filePath==='string' && supportedMobileFile.test(o.filePath) && !unsafeMobilePath.test(path.basename(o.filePath)))
  if (!outputs.length || !/^[\w-]+$/.test(sid || '') || node.planId) return {files}
  const host=node.sessionHost || node.launchedHost || node.host
  if (scope.enabled ? !scope.workerId || host!==scope.workerId : host!=='local') {
    return {files,fileHint:'文件在其他设备，请到执行任务的电脑领取。'}
  }
  const root=node.workDir || page.workDir || ''
  const vault=scope.vault && path.resolve(scope.vault)
  const owner='structured-agent-session-'+sid
  const prefix='out::session/'+owner+'::'
  const runs=new Map()
  const unavailable='部分文件无法领取。请在 Mac 核对归档、工作目录和文件大小（上限 16 MB）。'
  let fileHint=outputs.length>40?unavailable:''
  for (const out of outputs.slice(0,40)) {
    try {
      const p=out.filePath
      if (!out.id?.startsWith(prefix) || !out.id.endsWith('::'+p) || !path.isAbsolute(p) ||
          path.resolve(p)!==p || !path.isAbsolute(vault)) throw Error()
      const run=out.id.slice(prefix.length,-p.length-2)
      if (!run || run.startsWith('.') || run.includes('/') || unsafeMobilePath.test(run)) throw Error()
      const folder=path.join('sessions',owner,'outputs',run)
      if (!runs.has(run)) {
        const meta=await inspect(vault,path.join(folder,'run.json'))
        const data=JSON.parse(await bytes(meta,256*1024))
        if (data.nodeId!=='session/'+owner || data.id!==run || data.status!=='completed') throw Error()
        runs.set(run,new Set(data.files.map(f=>f?.path)))
      }
      if (!runs.get(run).has(p) || (node.inputs || []).some(i=>[i.filePath,i.path].includes(p))) throw Error()
      const archive=path.join(vault,folder)
      const inArchive=p.startsWith(archive+'/')
      if (!inArchive && (!path.isAbsolute(root) || path.resolve(root)==='/' || path.resolve(root)===os.homedir() ||
          p.startsWith(vault+'/'))) throw Error()
      if (!inArchive && !(await lstat(root)).isDirectory()) throw Error()
      const item=inArchive?await inspect(vault,path.relative(vault,p)):await inspect(root,path.relative(root,p))
      if (!inArchive && item.file.startsWith(await realpath(vault)+'/')) throw Error()
      if (item.stat.size>mobileFileLimit) throw Error()
      const id=createHmac('sha256',device.hash).update(JSON.stringify([page.id,node.id,sid,host,out.id,fingerprint(item.stat)])).digest('base64url')
      const name=path.basename(p)
      if (wanted===id) {
        const buffer=await bytes(item,mobileFileLimit)
        if (scope.token && buffer.includes(scope.token)) throw Error()
        return {buffer,name}
      }
      files.push({id,name,size:item.stat.size})
    } catch { fileHint=unavailable }
  }
  return {files,fileHint}
}
