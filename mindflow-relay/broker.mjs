import {randomBytes} from 'node:crypto'

const actions=new Set(['mindflow.queue','mindflow.getSnapshot','mindflow.readChat','mindflow.runNode','mindflow.stopNode','mindflow.claimDelivery'])
const object=value=>value!==null && typeof value==='object' && !Array.isArray(value)
const message=(statusCode,text)=>Object.assign(Error(text),{statusCode,mobileSafe:true})
export function fail(status,text) { throw message(status,text) }
const busy=()=>fail(429,'当前请求过多，请稍后重试')
const missing=()=>fail(404,'电脑未分享或已离线')
const expired=()=>message(401,'登录已失效，请重新登录')
const lost=()=>message(504,'未收到电脑回执，请先核对执行结果，勿重复发送')

function display(value) {
  if (typeof value!=='string') fail(400,'请提供分享名称')
  const text=value.replace(/[\p{C}\s]+/gu,' ').trim()
  if (!text) fail(400,'请提供分享名称')
  return [...text].slice(0,128).join('')
}

function pictureBytes(dataUrl,mimeType,invalid,maxMiB=1) {
  const MiB=1024*1024
  const prefix='data:'+mimeType+';base64,'
  if (typeof dataUrl!=='string' || !dataUrl.startsWith(prefix)) invalid()
  const encoded=dataUrl.slice(prefix.length)
  if (encoded.length>4*Math.ceil(maxMiB*MiB/3)) fail(413,'单张图片不能超过 '+maxMiB+' MiB')
  const bytes=Buffer.from(encoded,'base64')
  if (bytes.length>maxMiB*MiB) fail(413,'单张图片不能超过 '+maxMiB+' MiB')
  const head=bytes.toString('latin1',0,12)
  const mime=bytes.toString('hex',0,8)==='89504e470d0a1a0a'?'image/png':
    bytes.toString('hex',0,3)==='ffd8ff'?'image/jpeg':
    /^GIF8[79]a/.test(head)?'image/gif':
    head.startsWith('RIFF') && head.slice(8)==='WEBP'?'image/webp':null
  if (!mime || mime!==mimeType || bytes.toString('base64')!==encoded) invalid()
  return bytes.length
}

// Reject malformed uploads before they enter the transient Mac queue.
// The projection independently checks live page, session and node rights.
function checkPhotos({images,pageId,nodeId,requestId,expectedSessionId,answerQuestion,questionId,steer}) {
  const invalid=()=>fail(400,'图片发送参数无效')
  const MiB=1024*1024
  if (!Array.isArray(images) || images.length>4) invalid()
  if (!images.length) return
  if (answerQuestion || questionId!==undefined || steer || typeof expectedSessionId!=='string' ||
      [pageId,nodeId,requestId].some(id=>typeof id!=='string' || !id.trim())) invalid()
  let total=0
  for (const item of images) {
    if (!item || typeof item!=='object' || Array.isArray(item) ||
        Object.keys(item).some(k=>!['dataUrl','name','mimeType'].includes(k))) invalid()
    const {dataUrl,name,mimeType}=item
    const png=mimeType==='image/png'
    if (!png && mimeType!=='image/jpeg') invalid()
    if (typeof name!=='string' || name.length>120 || !/^[\p{L}\p{N}_-][\p{L}\p{N} ._()-]*\.(?:png|jpe?g)$/iu.test(name) ||
        name.includes('..') || png!==/\.png$/i.test(name)) invalid()
    if ((total+=pictureBytes(dataUrl,mimeType,invalid))>2*MiB) fail(413,'单张图片上限 1 MiB，合计上限 2 MiB')
  }
}

const pageToken=t=>typeof t==='string' && /^[a-zA-Z0-9_-]{16,256}$/.test(t)
export function enginePin(pin) {
  return object(pin) && Object.keys(pin).length===3 && ['codex','antigravity'].includes(pin.agent) &&
    typeof pin.model==='string' && /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,159}$/.test(pin.model) &&
    typeof pin.effort==='string' && (pin.effort==='' || /^[a-z][a-z0-9_-]{0,31}$/.test(pin.effort))
}
export function checkBody(body) {
  if (!object(body) || !actions.has(body.name) || !object(body.input) ||
      Object.keys(body).some(k=>k!=='name' && k!=='input')) fail(403,'手机端不支持该操作')
  const keys=body.name==='mindflow.getSnapshot'?['pageId']:['pageId','nodeId','expectedSessionId']
  if (body.name==='mindflow.readChat' && Object.hasOwn(body.input,'imageId')) {
    if (!keys.every(k=>typeof body.input[k]==='string' && body.input[k].trim() && body.input[k].length<=256) ||
        typeof body.input.imageId!=='string' || !/^[a-f0-9]{64}$/.test(body.input.imageId))
      fail(403,'请核对图片所属任务和会话')
    keys.push('imageId')
  }
  if (body.name==='mindflow.readChat' && Object.hasOwn(body.input,'historyToken')) {
    if (!keys.every(k=>typeof body.input[k]==='string' && body.input[k].trim() && body.input[k].length<=256) ||
        !pageToken(body.input.historyToken)) fail(403,'请核对历史所属任务和会话')
    keys.push('historyToken')
  }
  if (body.name==='mindflow.queue') {
    const {op,itemId,dir,expectedQueueRevision:rev}=body.input
    keys.push('op','expectedQueueRevision')
    const perItem=op!=='resume' && op!=='merge'
    const binding=['pageId','nodeId']
    if (op!=='merge' || Object.hasOwn(body.input,'expectedSessionId')) binding.push('expectedSessionId')
    if (perItem) keys.push('itemId')
    if (op==='reorder') keys.push('dir')
    if (!['resume','merge','remove','withdraw','reorder','sendNow'].includes(op) || !Number.isSafeInteger(rev) || rev<0 || rev>=Number.MAX_SAFE_INTEGER ||
        !binding.every(k=>typeof body.input[k]==='string' && body.input[k].trim() && body.input[k].length<=256) ||
        (perItem && (typeof itemId!=='string' || !/^[0-9a-f]{64}$/.test(itemId))) ||
        (op==='reorder' && !['up','down'].includes(dir))) fail(403,'请核对待发操作')
  }
  if (body.name==='mindflow.claimDelivery') keys.push('fileId')
  if (body.name==='mindflow.runNode') {
    keys.push('promptOverride','requestId','runtime','answerQuestion','questionId','steer')
    if (Object.hasOwn(body.input,'images')) {
      checkPhotos(body.input)
      keys.push('images')
    }
    const {steer,steerToken,answerQuestion,questionId,images,runtime,promptOverride}=body.input
    if (Object.hasOwn(body.input,'expectedEngine')) {
      if (!enginePin(body.input.expectedEngine) || steer || answerQuestion || questionId!==undefined ||
          runtime!==undefined && runtime!=='direct' || !['pageId','nodeId','expectedSessionId','requestId'].every(k=>
            typeof body.input[k]==='string' && body.input[k].trim() && body.input[k].length<=(k==='requestId'?128:256)))
        fail(403,'请核对接手引擎和原会话')
      keys.push('expectedEngine')
    }
    if (steer===true && answerQuestion!==true) {
      if (typeof steerToken!=='string' || !/^[a-f0-9]{64}$/.test(steerToken) ||
          questionId!==undefined || images!==undefined || runtime!==undefined && runtime!=='direct' ||
          typeof promptOverride!=='string' || !promptOverride.trim() || promptOverride.trim().length>12000 ||
          /^\/|^【后台浏览器|\0/.test(promptOverride.trim()) ||
          !['pageId','nodeId','expectedSessionId','requestId'].every(k=>typeof body.input[k]==='string' &&
            body.input[k].trim() && body.input[k].length<=(k==='requestId'?128:256))) fail(403,'请核对插队请求')
      keys.push('steerToken')
    }
  }
  if (Object.keys(body.input).some(k=>!keys.includes(k) ||
      (k!=='images' && k!=='expectedEngine' && typeof body.input[k]==='object'))) fail(403,'手机端不支持该操作')
}

// A single-image read never accepts an ordinary history response, a path
// or a different binding, even from a paired Mac running an older gateway.
export function checkImageResult(body,output) {
  if (body.name!=='mindflow.readChat') return
  if (body.input.imageId===undefined) {
    if (body.input.historyToken!==undefined && (!object(output) || output.orcaSessionId!==body.input.expectedSessionId ||
        !Array.isArray(output.entries) || output.entries.length>100 ||
        Object.keys(output).some(k=>!['orcaSessionId','entries','olderToken'].includes(k)) ||
        output.olderToken!==undefined && (!pageToken(output.olderToken) || output.olderToken===body.input.historyToken)))
      fail(409,'历史位置已变化，请刷新对话')
    return
  }
  const invalid=()=>fail(409,'图片不可用，请刷新原会话')
  const {pageId,nodeId,expectedSessionId,imageId}=body.input
  if (!object(output) || Object.keys(output).length!==5 || output.pageId!==pageId ||
      output.nodeId!==nodeId || output.orcaSessionId!==expectedSessionId || output.imageId!==imageId ||
      typeof output.dataUrl!=='string') invalid()
  const mime=/^data:(image\/(?:png|jpeg|gif|webp));base64,/.exec(output.dataUrl)
  if (!mime) invalid()
  pictureBytes(output.dataUrl,mime[1],invalid,5)
}

function checkResponse(response,download) {
  if (object(response) && typeof response.ok==='boolean') {
    const key=!response.ok?'error':download?'base64':'output'
    if (Object.keys(response).length===2 && Object.hasOwn(response,key)) {
      if (!response.ok && typeof response.error==='string' && response.error.length<=512 && response.error.trim()) return
      if (response.ok && (!download || (typeof response.base64==='string' &&
          response.base64.length%4===0 && /^[A-Za-z0-9+/]*={0,2}$/.test(response.base64)))) return
    }
  }
  fail(400,'电脑回执格式不正确')
}

// No durable queue. An operation leaves the FIFO before its poll is answered.
// A broken socket can lose an acknowledgement but must never replay a write.
export function createBroker({pollMs=15000,requestMs=45000,offlineMs=35000}={}) {
  const shares=new Map(),jobs=new Map(),grants=new Map()
  // Only opaque ids survive a disconnect. Retired ids stay fenced for this
  // login, even after the same Mac starts sharing another identically named page.
  function grant(owner,shareId) {
    if (typeof shareId!=='string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(shareId))
      fail(400,'分享标识无效，请重新开启分享')
    let state=grants.get(owner.key)
    if (!state) {
      if (grants.size>=4096) busy()
      state={expiresAt:owner.expiresAt,retired:new Set(),order:0}
      grants.set(owner.key,state)
    }
    return state
  }
  function retire(state,shareId) {
    if (state.current===shareId) {
      offline(shares.get(state.deviceId))
      state.current=null
    }
    // Fail closed rather than evicting a tombstone a delayed poll may reuse.
    if (state.retired.size<512) state.retired.add(shareId)
  }
  function finish(job,error,response) {
    if (!jobs.delete(job.id)) return
    clearTimeout(job.timer)
    job.signal.removeEventListener('abort',job.cancel)
    job.share.jobs.delete(job)
    if (error) job.reject(error)
    else job.resolve(response)
  }
  function offline(share) {
    if (!share) return
    shares.delete(share.deviceId)
    share.poll?.(null)
    for (const job of share.jobs) finish(job,job.claimed?lost():message(503,'电脑已下线，未发送'))
  }
  function sweep() {
    const now=Date.now()
    for (const [key,state] of grants) if (now>=state.expiresAt) grants.delete(key)
    for (const share of shares.values()) {
      if (now>=share.expiresAt || now>=share.until) offline(share)
    }
    for (const job of jobs.values()) {
      if (now>=job.owner.expiresAt) finish(job,expired())
      else if (now>=job.deadline) finish(job,job.claimed?lost():message(504,'电脑未领取，已取消发送'))
    }
  }
  function deliver(share) {
    if (!share.poll) return
    for (const job of share.jobs) {
      if (job.claimed) continue
      job.claimed=true
      const {id,body}=job
      job.body=null
      share.poll({id,body})
      return
    }
  }
  function poll(owner,{name,label,shareId},signal,order) {
    const {key,username,expiresAt}=owner
    name=display(name)
    label=display(label)
    const state=grant(owner,shareId)
    if (order<state.order && state.current!==shareId) retire(state,shareId)
    if (state.retired.has(shareId) || order<state.order) fail(409,'分享已结束，请重新开启')
    if (state.current!==shareId) {
      if (state.retired.size>=512) fail(429,'分享次数已达上限，请重新登录')
      if (state.current) retire(state,state.current)
      state.current=shareId
      state.deviceId=randomBytes(16).toString('hex')
    }
    state.order=order
    const {deviceId}=state
    let share=shares.get(deviceId)
    if (share && (share.name!==name || share.label!==label)) fail(409,'分享信息已变化，请重新开启')
    if (!share) {
      if (shares.size>=256 || [...shares.values()].filter(s=>s.username===username).length>=8) busy()
      share={key,deviceId,username,expiresAt,name,label,order,jobs:new Set()}
      shares.set(deviceId,share)
    }
    share.poll?.(null)
    share.until=Date.now()+offlineMs
    return new Promise(resolve=>{
      const timer=setTimeout(()=>end(null),Math.min(pollMs,expiresAt-Date.now()))
      const cancel=()=>end(null)
      function end(job) {
        clearTimeout(timer)
        signal.removeEventListener('abort',cancel)
        share.poll=null
        resolve({ok:true,job})
      }
      share.poll=end
      signal.addEventListener('abort',cancel,{once:true})
      deliver(share)
    })
  }
  function request(owner,{deviceId,body},signal,flushed,order) {
    checkBody(body)
    const share=shares.get(deviceId)
    if (!share || share.username!==owner.username || order<share.order) missing()
    // Older phones omit runtime. Pin the route before a Mac polls the job
    // so an older gateway cannot fall back to the historical engine.
    if (body.name==='mindflow.runNode') {
      if (body.input.runtime!==undefined && body.input.runtime!=='direct') fail(409,'请使用原生执行会话')
      body={...body,input:{...body.input,runtime:'direct'}}
    }
    if (share.jobs.size>=8 || jobs.size>=128 ||
        [...jobs.values()].filter(job=>job.owner.username===owner.username).length>=16) busy()
    return new Promise((resolve,reject)=>{
      const id=randomBytes(16).toString('hex')
      const job={id,share,body,owner,signal,resolve,reject,flushed,deadline:Date.now()+requestMs,
        preview:body.name==='mindflow.readChat' && (body.input.imageId || body.input.historyToken)?{name:body.name,input:{...body.input}}:null,
        download:body.name==='mindflow.claimDelivery'}
      job.cancel=()=>finish(job,message(499,'连接已断开'))
      job.timer=setTimeout(()=>finish(job,job.claimed?lost():message(504,'电脑未领取，已取消发送')),requestMs)
      jobs.set(id,job)
      share.jobs.add(job)
      signal.addEventListener('abort',job.cancel,{once:true})
      deliver(share)
    })
  }
  function result(owner,{id,response}) {
    const job=jobs.get(id)
    if (!job?.claimed || job.share.key!==owner.key || job.share.username!==owner.username)
      fail(404,'请求不存在或已失效')
    checkResponse(response,job.download)
    if (response.ok && job.preview) {
      try { checkImageResult(job.preview,response.output) }
      catch (error) { finish(job,error); throw error }
    }
    finish(job,null,response)
    return job.flushed
  }
  function devices(owner) {
    return {ok:true,devices:[...shares.values()].filter(s=>s.username===owner.username)
      .map(({deviceId:id,name,label})=>({id,name,label}))}
  }
  function unshare(owner,{shareId}) { retire(grant(owner,shareId),shareId) }
  function logout(owner) {
    offline(shares.get(grants.get(owner.key)?.deviceId))
    grants.delete(owner.key)
    for (const job of jobs.values()) if (job.owner.key===owner.key) finish(job,expired())
  }
  function close() { for (const share of shares.values()) offline(share) }
  return {poll,request,result,devices,unshare,logout,sweep,close}
}
