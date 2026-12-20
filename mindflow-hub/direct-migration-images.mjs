import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {isDirectSid} from './direct-store.mjs'
import {digest,privateDirectory,validId} from './direct-orca-archive.mjs'

const denied=()=>{ throw Error('迁移图片不可用') }

// A preview must never acquire an executor lease or recover a stale turn.
// Direct records are atomically replaced, so read one private inode throughout.
function privateBytes(file,limit=Infinity) {
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
  try {
    const stat=fs.fstatSync(fd)
    if (!stat.isFile() || stat.nlink!==1 || stat.size>limit ||
        (process.getuid && (stat.uid!==process.getuid() || stat.mode & 0o077))) denied()
    // O_NOFOLLOW protects the final component. Check parent resolution and
    // descriptor identity too in case a directory changed during open.
    const expected=path.join(fs.realpathSync(os.homedir()),path.relative(os.homedir(),file))
    const current=fs.lstatSync(file)
    if (fs.realpathSync(file)!==expected || current.dev!==stat.dev || current.ino!==stat.ino) denied()
    const bytes=Buffer.alloc(stat.size)
    if (fs.readSync(fd,bytes)!==stat.size || fs.fstatSync(fd).size!==stat.size) denied()
    return bytes
  } finally { fs.closeSync(fd) }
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
