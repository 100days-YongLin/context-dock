import {createHash} from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import {maxChatFiles,maxChatImages} from './attachments-local.mjs'
import {validateIncomingImages,validateIncomingFiles,saveIncomingImages,saveIncomingFiles,formatPromptWithAttachments} from './images.mjs'
import {mobileRequest,phoneImages,savePhoneImages} from './direct-mobile-images.mjs'

const invalid=()=>{throw Object.assign(Error('插队附件无效，请核对图片和文件，路径引用请改为上传内容'),{notSent:true})}
const data=item=>typeof item==='string'?item:item?.dataUrl
const digest=({bytes,name,mimeType})=>[name,mimeType,createHash('sha256').update(bytes).digest('hex')]

// A steer is bound to the current thread, not a grant to read local files.
// Validate the complete batch before writing anything; never downgrade an
// invalid image to an ordinary file or deliver only the remaining text.
export function steerAttachments({images=[],files=[],requestId}) {
  if (!Array.isArray(images) || !Array.isArray(files) ||
      images.length>maxChatImages || files.length>maxChatFiles) invalid()
  if (!images.length && !files.length) return
  const mobile=mobileRequest(requestId)
  if (mobile && files.length) invalid()
  const pictures=[...images],documents=[],fileKinds=[]
  for (const item of [...images,...files]) {
    if (typeof data(item)!=='string' || item.localPath!==undefined || item.path!==undefined ||
        item.filePath!==undefined || item.host!==undefined) invalid()
  }
  let checked,uploads
  try {
    for (const item of files) {
      const image=/^data:image\//i.test(data(item)) || [item.mimeType,item.type].some(t=>/^image\//i.test(t)) ||
        item.isImage===true || /\.(png|jpe?g|gif|webp)$/i.test(item.name)
      fileKinds.push(image)
      if (image) pictures.push(item)
      else documents.push(item)
    }
    checked=mobile?phoneImages(pictures):validateIncomingImages(pictures)
    uploads=validateIncomingFiles(documents)
    for (const [i,{bytes}] of uploads.entries()) {
      const url=data(documents[i])
      if (url.slice(url.indexOf(',')+1)!==bytes.toString('base64')) invalid()
    }
  } catch { invalid() }
  return {
    // Keep the original upload fields distinct even for image-like files.
    imageCount:images.length,fileCount:files.length,
    // Bind order and content before allocating random local filenames.
    identity:[fileKinds,checked.map(digest),uploads.map(digest)],
    save(text,vaultDir) {
      const options={attachmentDir:path.join(vaultDir || os.tmpdir(),'attachments')}
      const saved=mobile?savePhoneImages(checked,requestId):saveIncomingImages(pictures,options)
      const savedFiles=saveIncomingFiles(documents,options)
      return {prompt:formatPromptWithAttachments(text,mobile?[]:saved,savedFiles),
        images:saved.map(({path})=>({path}))}
    }
  }
}
