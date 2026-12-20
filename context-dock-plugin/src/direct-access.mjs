// Device policy belongs to the OS user, never a workspace, session or job.
// Workers re-read it for each launch. Reading a missing policy creates nothing.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const invalid=()=>Error('本机直连权限设置不安全，请检查私有目录和文件权限')
const owned=st=>typeof process.getuid==='function' && st.uid===process.getuid()
const safeFile=st=>st.isFile() && owned(st) && st.nlink===1 && (st.mode & 0o7777)===0o600 && st.size<=128

export function accessFile(create=false) {
  const home=os.homedir()
  if (!path.isAbsolute(home)) throw invalid()
  const parent=fs.lstatSync(home)
  if (!parent.isDirectory() || !owned(parent) || parent.mode & 0o022) throw invalid()
  const dir=path.join(home,'.mindflow-access-v1')
  if (create) {
    try {fs.mkdirSync(dir,{mode:0o700})}
    catch (e) {if (e.code!=='EEXIST') throw e}
  }
  const st=fs.lstatSync(dir,{throwIfNoEntry:false})
  if (!st && !create) return
  if (!st?.isDirectory() || !owned(st) || (st.mode & 0o7777)!==0o700) throw invalid()
  const file=path.join(dir,'mode.json')
  const entry=fs.lstatSync(file,{throwIfNoEntry:false})
  if (entry && !safeFile(entry)) throw invalid()
  return file
}

export function readAccessMode() {
  let fd
  try {
    const file=accessFile()
    if (!file) return 'default'
    const {O_RDONLY,O_NOFOLLOW,O_NONBLOCK}=fs.constants
    fd=fs.openSync(file,O_RDONLY|O_NOFOLLOW|O_NONBLOCK)
    if (!safeFile(fs.fstatSync(fd))) return 'default'
    // Only accept the canonical v1 record. Extra fields, duplicated keys,
    // partial writes and future formats cannot silently broaden access.
    const data=Buffer.alloc(129)
    const size=fs.readSync(fd,data)
    if (data.toString('utf8',0,size)==='{"version":1,"mode":"full"}\n') return 'full'
  } catch { /* No readable, private grant. */ }
  finally {if (fd!==undefined) fs.closeSync(fd)}
  return 'default'
}
