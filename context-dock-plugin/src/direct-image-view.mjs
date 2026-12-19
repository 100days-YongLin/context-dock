import fs from 'node:fs'
import path from 'node:path'
import {saveIncomingImages} from './images.mjs'

const types=new Map([['.jpg','jpeg'],['.jpeg','jpeg'],['.png','png'],['.webp','webp'],['.gif','gif']])
const missing=()=>({kind:'imageView',role:'assistant',text:'Viewed image',imageOperation:'view',imageUnavailable:true})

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
