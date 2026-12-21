import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {isDirectSid} from './direct-store.mjs'
import {isPhoneUploadPath,isDesktopUploadPath} from './direct-image-view.mjs'
import {digest,privateDirectory,validId} from './direct-orca-archive.mjs'

const denied=()=>{ throw Error('迁移图片不可用') }

// A preview must never acquire an executor lease or recover a stale turn.
// Direct records are atomically replaced, so read one private inode throughout.
function privateBytes(file,limit=Infinity,base=os.homedir()) {
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
  try {
    const stat=fs.fstatSync(fd)
    if (!stat.isFile() || stat.nlink!==1 || stat.size>limit ||
        (process.getuid && (stat.uid!==process.getuid() || stat.mode & 0o077))) denied()
    // O_NOFOLLOW protects the final component. Check parent resolution and
    // descriptor identity too in case a directory changed during open.
    const expected=path.join(fs.realpathSync(base),path.relative(base,file))
    const current=fs.lstatSync(file)
    if (fs.realpathSync(file)!==expected || current.dev!==stat.dev || current.ino!==stat.ino) denied()
    const bytes=Buffer.alloc(stat.size)
    if (fs.readSync(fd,bytes)!==stat.size || fs.fstatSync(fd).size!==stat.size) denied()
    return bytes
  } finally { fs.closeSync(fd) }
}

// Check the container and require actual image data, not just a magic prefix.
function checkUpload(bytes,png) {
  if (png) {
    if (bytes.toString('hex',0,16)!=='89504e470d0a1a0a0000000d49484452' ||
        !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20)) denied()
    let data=false
    for (let p=33;p+12<=bytes.length;) {
      const size=bytes.readUInt32BE(p),kind=bytes.toString('latin1',p+4,p+8)
      p+=size+12
      if (kind==='IDAT' && size) data=true
      if (kind==='IEND' && !size && data && p===bytes.length &&
          bytes.readUInt32BE(p-4)===0xae426082) return
    }
  } else if (bytes.toString('hex',0,3)==='ffd8ff' && bytes.subarray(-2).toString('hex')==='ffd9') {
    let frame=false
    for (let p=2;p+4<=bytes.length;) {
      if (bytes[p++]!==0xff) denied()
      while (bytes[p]===0xff) p++
      const marker=bytes[p++],size=bytes.readUInt16BE(p)
      if (size<2 || p+size>=bytes.length-2) denied()
      if (marker>=0xc0 && marker<=0xc3 && size>=11 &&
          bytes.readUInt16BE(p+3) && bytes.readUInt16BE(p+5)) frame=true
      if (marker===0xda && frame && size>=8) return
      p+=size
    }
  }
  denied()
}

// Only structured references created after import can authorize a local
// upload. Text, including a syntactically valid attachment footer, cannot.
function requireImageReference(requested,sid,phone) {
  if (!isDirectSid(sid)) denied()
  const root=path.join(os.homedir(),'.mindflow-direct-v1')
  privateDirectory(root)
  const data=JSON.parse(privateBytes(path.join(root,sid+'.json')))
  const imported=data.migration ? data.migration.entryCount : 0
  if (data.version!==1 || data.sid!==sid || !Array.isArray(data.entries) ||
      !Number.isSafeInteger(imported) || imported<0 ||
      !data.entries.some((e,i)=>{
        if (i<imported || !e || e.answerQuestion || e.hidden || e.removed || e.deleted ||
            e.imageUnavailable || !Array.isArray(e.images)) return false
        const view=!phone && e.kind==='imageView' && e.role==='assistant' && e.imageOperation==='view'
        if (!view && (e.kind!=='message' || e.role!=='user')) return false
        return e.images.slice(0,phone?4:10).some(image=>image?.path===requested &&
          !image.unavailable && !image.imageUnavailable)
      })) denied()
}

export function desktopImageBytes(requested,sid,vaultDir) {
  if (!isDesktopUploadPath(requested,vaultDir)) denied()
  requireImageReference(requested,sid,false)
  const folder=fs.lstatSync(path.dirname(requested))
  if (!folder.isDirectory() || folder.mode & 0o022) denied()
  return privateBytes(requested,5*1024*1024,vaultDir)
}

export function uploadedImageBytes(requested,sid) {
  const name=path.basename(requested)
  if (!isPhoneUploadPath(requested)) denied()
  requireImageReference(requested,sid,true)
  privateDirectory(path.join(os.homedir(),'.mindflow-mobile-images'))
  const bytes=privateBytes(requested,1024*1024)
  checkUpload(bytes,name.endsWith('.png'))
  return bytes
}

export function migratedImageBytes(requested,sid,host) {
  if (!isDirectSid(sid) || !host) denied()
  const name=path.basename(requested)
  if (!/^[a-f0-9]{64}(?:\.[a-zA-Z0-9]{1,12})?$/.test(name)) denied()
  const root=path.join(os.homedir(),'.mindflow-direct-v1')
  const session=path.join(root,sid)
  const folder=path.join(session,'attachments')
  if (requested!==path.join(folder,name)) denied()
  for (const dir of [root,session,folder]) privateDirectory(dir)
  const data=JSON.parse(privateBytes(path.join(root,sid+'.json')))
  const meta=data.migration
  if (data.version!==1 || data.sid!==sid || !Array.isArray(data.entries) ||
      meta?.host!==host || !validId(meta.sourceSid) || isDirectSid(meta.sourceSid) ||
      !validId(meta.epoch) || !Number.isSafeInteger(meta.entryCount) ||
      meta.entryCount<1 || meta.entryCount>data.entries.length ||
      !Array.isArray(meta.files) || !meta.files.includes(name)) denied()
  const bytes=privateBytes(requested,8*1024*1024)
  if (digest(bytes)!==name.slice(0,64)) denied()
  return bytes
}
