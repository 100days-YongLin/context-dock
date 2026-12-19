import {createHmac} from 'node:crypto'
import path from 'node:path'
export {limit as mobileFileLimit,supported as supportedMobileFile,unsafe as unsafeMobilePath} from './direct-delivery-files.mjs'
import {deliveryItem,deliveryBytes,fingerprint,supported,unsafe} from './direct-delivery-files.mjs'

// A transcript, prompt, attachment or user-supplied path is never a grant.
// Require both the live node output and the owning session's local archive.
export async function mobileFiles(page,node,scope,device,wanted) {
  const files=[],sid=node.orcaSessionId
  const outputs=(Array.isArray(node.outputs)?node.outputs:[]).filter(o=>
    typeof o?.filePath==='string' && supported.test(o.filePath) && !unsafe.test(path.basename(o.filePath)))
  if (!outputs.length || !/^[\w-]+$/.test(sid || '') || node.planId) return {files}
  const host=node.sessionHost || node.launchedHost || node.host
  if (scope.enabled ? !scope.workerId || host!==scope.workerId : host!=='local') {
    return {files,fileHint:'文件在其他设备，请到执行任务的电脑领取。'}
  }
  const root=node.workDir || page.workDir || ''
  const vault=scope.vault && path.resolve(scope.vault)
  const runs=new Map()
  const unavailable='部分文件无法领取。请在 Mac 核对归档、工作目录和文件大小（上限 16 MB）。'
  let fileHint=outputs.length>40?unavailable:''
  for (const out of outputs.slice(0,40)) {
    try {
      const item=await deliveryItem({vault,sid,root,out,inputs:node.inputs || [],runs})
      const id=createHmac('sha256',device.hash).update(JSON.stringify([page.id,node.id,sid,host,out.id,fingerprint(item.stat)])).digest('base64url')
      const name=path.basename(out.filePath)
      if (wanted===id) {
        const buffer=await deliveryBytes(item,scope.token)
        return {buffer,name}
      }
      files.push({id,name,size:item.stat.size})
    } catch { fileHint=unavailable }
  }
  return {files,fileHint}
}
