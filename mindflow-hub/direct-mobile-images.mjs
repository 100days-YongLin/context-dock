import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {validateIncomingImages} from './images.mjs'

const MiB=1024*1024
const fail=message=>{throw Object.assign(Error(message),{notSent:true})}
export const mobileRequest=id=>typeof id==='string' && id.startsWith('mobile:')

// A phone supplies bytes, never a file reference. Keep desktop limits separate.
export function phoneImages(images) {
  if (!Array.isArray(images) || images.length>4) fail('手机每次最多发送 4 张图片')
  for (const item of images) {
    if (!item || !['image/png','image/jpeg'].includes(item.mimeType) ||
        typeof item.name!=='string' || !item.name.trim() || item.name.length>120 ||
        !/^[\p{L}\p{N}_-][\p{L}\p{N} ._()-]*\.(?:png|jpe?g)$/iu.test(item.name) || item.name.includes('..') ||
        (item.mimeType==='image/png')!==/\.png$/i.test(item.name) || typeof item.dataUrl!=='string' ||
        Object.keys(item).some(k=>!['dataUrl','name','mimeType'].includes(k)))
      fail('手机图片仅支持 PNG 或 JPEG 数据')
    if (item.dataUrl.length>4*Math.ceil(MiB/3)+23) fail('手机单张图片不能超过 1 MiB')
  }
  const checked=validateIncomingImages(images)
  if (checked.some(i=>i.bytes.length>MiB) || checked.reduce((n,i)=>n+i.bytes.length,0)>2*MiB)
    fail('手机单张图片不能超过 1 MiB，合计不能超过 2 MiB')
  return checked
}

// directSend fingerprints local paths. Re-delivery must refer to the same
// immutable bytes after a restart, without putting paths in the model prompt.
export function savePhoneImages(checked,requestId) {
  if (!checked.length) return []
  if (typeof requestId!=='string' || !requestId || requestId.length>512) fail('图片请求标识无效')
  const dir=path.join(os.homedir(),'.mindflow-mobile-images')
  try {
    fs.mkdirSync(dir,{recursive:true,mode:0o700})
    const privateEntry=s=>!(s.mode & 0o077) && (!process.getuid || s.uid===process.getuid())
    const root=fs.lstatSync(dir)
    if (!root.isDirectory() || !privateEntry(root)) throw Error()
    return checked.map(({bytes,ext,name},i)=>{
      const id=createHash('sha256').update(JSON.stringify([requestId,i,name])).update(bytes).digest('hex')
      const file=path.join(dir,id+'.'+ext)
      const tmp=path.join(dir,randomUUID()+'.tmp')
      try {
        fs.writeFileSync(tmp,bytes,{flag:'wx',mode:0o600})
        try { fs.linkSync(tmp,file) }
        catch (e) { if (e.code!=='EEXIST') throw e }
      } finally { fs.rmSync(tmp,{force:true}) }
      const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
      try {
        const st=fs.fstatSync(fd)
        if (!st.isFile() || !privateEntry(st) || st.nlink!==1 || st.size!==bytes.length ||
            !fs.readFileSync(fd).equals(bytes)) throw Error()
      } finally { fs.closeSync(fd) }
      return {path:file}
    })
  } catch { fail('手机图片保存失败，请检查执行机的私有目录') }
}
