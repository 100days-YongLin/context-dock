import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {saveIncomingImages} from './images.mjs'

const types=new Map([['.jpg','jpeg'],['.jpeg','jpeg'],['.png','png'],['.webp','webp'],['.gif','gif']])
const missing=()=>({kind:'imageView',role:'assistant',text:'Viewed image',imageOperation:'view',imageUnavailable:true})

const uploadRoot=()=>path.join(os.homedir(),'.mindflow-mobile-images')
export function isPhoneUploadPath(file,root=uploadRoot()) {
  return typeof file==='string' && file.startsWith(root+path.sep) &&
    /^[a-f0-9]{64}\.(png|jpg)$/.test(file.slice(root.length+1))
}

// A page contains at most 100 entries. Check at most four phone uploads per
// message, once per distinct name, and never stat a path supplied by the PC.
export function markMissingUploads(entries,imported) {
  const root=uploadRoot()
  const checked=new Map()
  let ready
  const owned=s=>!(s.mode & 0o077) && (!process.getuid || s.uid===process.getuid())
  function present(file) {
    try {
      if (ready===undefined) {
        ready=false
        const dir=fs.lstatSync(root)
        ready=dir.isDirectory() && owned(dir)
      }
      if (!ready) return false
      const st=fs.lstatSync(file)
      return st.isFile() && owned(st) && st.nlink===1 && st.size>0 && st.size<=1024*1024
    } catch { return false }
  }
  return entries.map((entry,i)=>{
    if (entry?.kind!=='message' || entry.role!=='user' || entry.answerQuestion ||
        !Array.isArray(entry.images) || !entry.images.length) return entry
    let images
    entry.images.forEach((image,index)=>{
      const file=image?.path
      if (typeof file!=='string' || !file.includes('/.mindflow-mobile-images/') || image.unavailable) return
      if (i>=imported && index<4 && isPhoneUploadPath(file,root)) {
        if (!checked.has(file)) checked.set(file,present(file))
        if (checked.get(file)) return
      }
      images ??= entry.images.slice()
      images[index]={...image,unavailable:true}
    })
    return images ? {...entry,images} : entry
  })
}

// Capture once on item/completed. The UI receives only the immutable attachment
// reference, never a new permission to read a model-supplied filesystem path.
export function imageViewEntry(item,{cwd,vaultDir}={}) {
  try {
    if (item?.type!=='imageView' || (item.status && item.status!=='completed') ||
        !path.isAbsolute(cwd) || !path.isAbsolute(vaultDir) ||
        typeof item.path!=='string' || !item.path || item.path.length>4096) return missing()
    const type=types.get(path.extname(item.path).toLowerCase())
    if (!type || item.path.split(path.sep).includes('..')) return missing()
    const root=fs.realpathSync(cwd)
    if (root===path.parse(root).root) return missing()
    const file=path.resolve(cwd,item.path)
    const relative=path.relative(cwd,file)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative) ||
        relative.split(path.sep).some(part=>part.startsWith('.'))) return missing()
    const target=path.join(root,relative)
    if (fs.realpathSync(file)!==target) return missing()
    const fd=fs.openSync(target,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
    try {
      const st=fs.fstatSync(fd)
      if (!st.isFile() || st.nlink!==1 || st.size>5*1024*1024 || fs.realpathSync(target)!==target) return missing()
      const bytes=Buffer.alloc(st.size)
      if (fs.readSync(fd,bytes)!==st.size) return missing()
      const dataUrl='data:image/'+type+';base64,'+bytes.toString('base64')
      const images=saveIncomingImages([{name:path.basename(file),dataUrl}],{attachmentDir:path.join(vaultDir,'attachments')})
      return {kind:'imageView',role:'assistant',text:'Viewed image',imageOperation:'view',images}
    } finally { fs.closeSync(fd) }
  } catch { return missing() }
}
