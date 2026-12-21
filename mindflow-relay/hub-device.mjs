import fs from 'node:fs'
import {createHash,createHmac} from 'node:crypto'
import {checkBody,checkImageResult,enginePin,fail} from './broker.mjs'

const snapshot='mindflow.getSnapshot',read='mindflow.readChat',send='mindflow.runNode'
const stop='mindflow.stopNode',claim='mindflow.claimDelivery',queue='mindflow.queue'
const image='mindflow.readImage'
const manageTask='mindflow.manageTask'
const catalog='mindflow.executionCatalog',configure='mindflow.configureExecution'
const maxBody=48*1024*1024
const configError=()=>{throw Error('中继 Hub 授权配置无效')}
const valid=(s,n=256)=>typeof s==='string' && s.trim() && s.length<=n && !/[\x00-\x1f\x7f]/.test(s)
const record=x=>!!x && typeof x==='object' && !Array.isArray(x)
const forbidden=()=>fail(403,'请核对设备、画布和会话')
const unavailable=()=>fail(503,'Hub 暂不可用，请核对连接')
const packaged=new URL('./mobile/',import.meta.url)
const projection=fs.existsSync(packaged)?packaged:new URL('../context-dock-plugin/src/',import.meta.url)

function settings(file) {
  try {
    const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW)
    try {
      const stat=fs.fstatSync(fd)
      if (!stat.isFile() || stat.size>65536 || stat.mode&0o077 ||
          (process.getuid && stat.uid!==process.getuid())) configError()
      const {url,token,accounts}=JSON.parse(fs.readFileSync(fd,'utf8'))
      const u=new URL(url)
      const local=/^(?:localhost|[a-z][a-z0-9_-]*|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|\[::1\])$/i
      if (!['http:','https:'].includes(u.protocol) || !local.test(u.hostname) ||
          u.username || u.password || u.search || u.hash || u.pathname!=='/' ||
          !valid(token,4096) || /\s/.test(token) || !Array.isArray(accounts)) configError()
      return {endpoint:u.origin+'/api/request',token,accounts}
    } finally { fs.closeSync(fd) }
  } catch { configError() }
}

// The projection validates the bytes. Pin every field, including image order,
// to the original request so neither dispatch route can drop or replace them.
function authorizePhotos(target,input,prompt) {
  if (!target.images?.length) {
    if (input.images!==undefined) forbidden()
    return
  }
  if (!Array.isArray(target.images) || !Array.isArray(input.images) || target.images.length!==input.images.length ||
      target.answerQuestion || target.steer || target.questionId!==undefined ||
      prompt!==((target.promptOverride ?? '').trim() || '请查看图片')) forbidden()
  for (const [i,image] of input.images.entries()) {
    const expected=target.images[i]
    if (!record(image) || !record(expected) || Object.keys(image).length!==3 ||
        !['dataUrl','name','mimeType'].every(k=>typeof image[k]==='string' && image[k]===expected[k])) forbidden()
  }
}

// Only the trusted projection can construct a queue item or file request.
function authorize(body,name,input,deviceId,selection) {
  if (name===snapshot && !Object.keys(input).length) return
  const target=body.input
  if (body.name===snapshot || input.pageId!==target.pageId || input.nodeId!==target.nodeId ||
      input.expectedSessionId!==target.expectedSessionId) forbidden()
  if (target.expectedEngine!==undefined || input.expectedEngine!==undefined) {
    const pin=input.expectedEngine
    if (body.name!==send || name!==send || !target.expectedEngine || !enginePin(pin) ||
        input.steer || input.answerQuestion || input.questionId!==undefined ||
        !['agent','model','effort'].every(k=>pin[k]===target.expectedEngine[k])) forbidden()
  }
  if (body.name===read && (target.imageId || target.historyToken)) {
    if (name===read && (Object.keys(input).length===3 || target.historyToken && input.cursor && Object.keys(input).length===4)) return
    if (name===image && target.imageId && selection && Object.keys(input).length===4 && input.path===selection.path) return
    forbidden()
  }
  if (name===manageTask && body.name===manageTask) {
    const expected={...target,requestId:'mobile:'+deviceId+':'+target.requestId}
    if (Object.keys(input).length===Object.keys(expected).length &&
        Object.entries(expected).every(([key,value])=>input[key]===value)) return
    forbidden()
  }
  if (name===catalog && [catalog,configure].includes(body.name)) {
    // The explicit single-node query and its write must use the same engine.
    // A dropped agent would silently select the legacy Codex catalog.
    if (target.agent!==undefined) {
      if (input.agent!==target.agent || !['codex','antigravity'].includes(input.agent) ||
          target.includeChildren===true || input.includeChildren!==undefined && input.includeChildren!==false ||
          Object.keys(input).length!==(input.includeChildren===false?5:4)) forbidden()
      return
    }
    const subtree=body.name===configure && target.includeChildren
    if (Object.keys(input).length===(subtree?4:3) && input.includeChildren===(subtree?true:undefined)) return
    forbidden()
  }
  if (name===configure && (input.agent!==target.agent || target.agent!==undefined &&
      (input.includeChildren!==false || input.accessLimit!==undefined || input.model!==target.model ||
        target.agent==='antigravity' && input.backgroundBrowser!==false))) forbidden()
  const turn=body.name===send && target.steer===true && target.answerQuestion!==true
  if ((name===configure || name===queue || name===send && turn) && body.name===name && selection &&
      Object.keys(input).length===Object.keys(selection).length &&
      Object.entries(selection).every(([k,v])=>input[k]===v)) return
  // A turn-bound request must match the complete freshly resolved mutation.
  // Never fall through to a normal send, answer or enqueue.
  if (turn || input.expectedTurnId!==undefined || input.steerToken!==undefined ||
      (name===send && input.steer && target.answerQuestion!==true)) forbidden()
  if (name===read && [read,claim,send].includes(body.name)) return
  if (name==='mindflow.downloadTaskFile' && body.name===claim) return
  // Bind both dispatch routes to the authenticated share and original phone
  // request. A self-consistent pair supplied for a different device is invalid.
  if (name===queue || name===send) {
    const requestId='mobile:'+deviceId+':'+target.requestId
    if (body.name!==send || input.requestId!==requestId) forbidden()
    authorizePhotos(target,input,name===queue?input.text:input.promptOverride)
    if (name===queue && input.itemId!=='q_mobile_'+createHash('sha256').update(requestId).digest('hex').slice(0,40))
      forbidden()
  }
  if (name===queue && body.name===send && !target.answerQuestion && !target.steer && target.questionId===undefined &&
      valid(target.expectedSessionId) && input.op==='enqueue' &&
      (target.images?.length || typeof target.promptOverride==='string' && input.text===target.promptOverride.trim()) &&
      Object.keys(input).every(k=>['pageId','nodeId','expectedSessionId','op','text','itemId','requestId','images'].includes(k))) return
  if (name===body.name && (name===stop || name===send && input.runtime==='direct')) return
  forbidden()
}

// Only the current binding can link to a previous thread. Its source SID
// belongs to the archive, while the outer SID must still be the phone's.
function archiveLink(result,target,index) {
  const prior=index!==undefined
  const cursor=result.cursor
  if (!prior && cursor?.previous===undefined) return
  if (!valid(target.expectedSessionId) || result.orcaSessionId!==target.expectedSessionId ||
      result.pageId!==undefined && result.pageId!==target.pageId ||
      result.nodeId!==undefined && result.nodeId!==target.nodeId ||
      result.source!==undefined && (result.source?.pageId!==target.pageId || result.source?.nodeId!==target.nodeId) ||
      prior && (result.readOnly!==true || result.offline!==true)) forbidden()
  // Nested cursors page within an archive. Do not follow them or infer links.
  if (!record(cursor) || Object.keys(cursor).length!==1 || !Number.isSafeInteger(cursor.previous) ||
      cursor.previous<0 || prior && cursor.previous!==index-1) return
  return cursor.previous
}

async function rpc(settings,name,input,signal) {
  const res=await fetch(settings.endpoint,{method:'POST',redirect:'error',cache:'no-store',signal,
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+settings.token},
    body:JSON.stringify({name,input})})
  if (!res.ok || Number(res.headers.get('content-length'))>maxBody) {
    await res.body?.cancel()
    if (name===send && input.expectedEngine && res.status===409)
      fail(409,'接手目标已变化或不可用，请刷新核对，勿重复发送')
    throw Error()
  }
  let size=0
  const chunks=[]
  for await (const chunk of res.body) {
    if ((size+=chunk.length)>maxBody) throw Error()
    chunks.push(chunk)
  }
  const result=JSON.parse(Buffer.concat(chunks,size).toString('utf8'))
  if (result?.ok!==true || !record(result.output)) throw Error()
  return result.output
}

export function hubDevices(file,auth) {
  const mapped=new Map()
  if (!file) return mapped
  const config=settings(file)
  for (const item of config.accounts) {
    const {username:raw,pageId,allPages=false,name='MindFlow Hub',label='授权画布'}=item || {}
    const username=typeof raw==='string'?raw.toLowerCase():''
    // Resolve once against accounts already present at startup. A later
    // registration cannot take over a misspelled or missing mapping.
    if (!auth.hasAccount(username) || mapped.has(username) || !valid(pageId) ||
        typeof allPages!=='boolean' || !valid(name,128) || !valid(label,128) ||
        name.includes(config.token) || label.includes(config.token)) configError()
    const key=purpose=>createHmac('sha256',config.token)
      .update(JSON.stringify([purpose,config.endpoint,username,pageId,allPages])).digest('hex')
    const id=key('device').slice(0,32)
    // Receipt scope must survive a relay restart, endpoint change or token rotation.
    // Authorization still comes from this request's current mapping and login.
    const taskScope=createHash('sha256').update(JSON.stringify(['manageTask',username])).digest('hex')
    const device={id,taskScope,hash:key('files'),canvasSecret:key('canvas-groups'),sent:new Set()}
    const share={device,pageId,allPages}
    const scope={enabled:true,token:config.token,execution:true}
    let active=0
    async function request(body,token,signal) {
      const {cloudAction,checkManageTask,checkExecution,executionOptions,mobileHistoryCursor,mobileImageMutation,mobileQueueMutation,mobileSteerMutation}=await import(new URL('mobile-cloud.mjs',projection))
      if (body?.name===manageTask) checkManageTask(body)
      else if (body?.name===catalog || body?.name===configure) checkExecution(body)
      else checkBody(body)
      const {name,input}=body
      if ((!allPages && input.pageId!==undefined && input.pageId!==pageId) ||
          (input.pageId!==undefined && !valid(input.pageId)) ||
          (name!==snapshot && (!valid(input.pageId) || !valid(input.nodeId) ||
            typeof input.expectedSessionId!=='string')) ||
          (name===send && !valid(input.requestId,128))) forbidden()
      const write=name===manageTask || name===queue || name===send || name===stop || name===configure
      if (active>=8 || (name===send && device.sent.size>=65536)) fail(429,'当前请求过多，请稍后核对')
      active++
      const guard=()=>{
        signal.throwIfAborted()
        if (auth.verify(token).username!==username) forbidden()
      }
      try {
        const preview=name===read && input.imageId!==undefined
        const paging=name===read && input.historyToken!==undefined
        const history=name===read && !preview && !paging
        let selection,previous,graph,position,redeemed=false,archiveReads=0,headRead=false
        const call=async(action,args)=>{
          guard()
          authorize(body,action,args,name===manageTask?taskScope:device.id,selection)
          if (action===image) {
            selection=undefined
            redeemed=true
          }
          if (action===configure || action===queue || action===send) selection=undefined
          if (history && action===read && args.cursor===undefined) {
            if (headRead || Object.keys(args).length!==3) forbidden()
            headRead=true
          } else if (action===read && paging && args.cursor!==undefined) {
            if (!position || args.cursor?.epoch!==position.epoch || args.cursor.before!==position.before ||
                Object.keys(args.cursor).length!==2) forbidden()
          } else if (action===read && args.cursor!==undefined) {
            if (!history || archiveReads>=8 || previous===undefined || !record(args.cursor) ||
                args.cursor.previous!==previous || Object.keys(args.cursor).length!==1 ||
                Object.keys(args).length!==4) forbidden()
            previous=undefined
            archiveReads++
          }
          const result=await rpc(config,action,args,signal)
          guard()
          // An older Hub may return the current Codex catalog regardless of
          // the requested engine. Never relabel it or retry a configuration.
          if ((action===catalog || action===configure) && args.agent!==undefined && result.agent!==args.agent)
            fail(409,action===catalog?'引擎目录未确认，请刷新核对':'引擎设置未确认，请先刷新核对，勿重复操作')
          if ((preview || paging) && !redeemed) {
            if (action===snapshot) {
              graph=result
              selection=undefined
            }
            if (action===read && paging && !args.cursor) position=mobileHistoryCursor(graph,result,input,device)
            else if (action===read && preview) selection=mobileImageMutation(graph,result,input,device)
          }
          if (history && action===read) previous=archiveLink(result,input,args.cursor?.previous)
          if (action===snapshot && name===queue) selection=mobileQueueMutation(result,input,device)
          if (action===snapshot && name===send && input.steer===true && input.answerQuestion!==true)
            selection=mobileSteerMutation(result,input,device)
          if (action===catalog && name===configure)
            selection=executionOptions(result,args,device).resolve(input)
          return result
        }
        const output=await cloudAction(share,body,call,scope)
        guard()
        const secrets=[config.token,token]
        if (name===claim) {
          if (!Buffer.isBuffer(output?.buffer) || secrets.some(k=>output.buffer.includes(k))) forbidden()
          return {ok:true,base64:output.buffer.toString('base64')}
        }
        if (!record(output)) unavailable()
        if (name===snapshot) output.connectionId=key('connection')
        if (name===manageTask) output.snapshot.connectionId=key('connection')
        const json=JSON.stringify(output,(_,v)=>typeof v==='string' && secrets.some(k=>v.includes(k))?'[已隐藏]':v)
        if (Buffer.byteLength(json)>maxBody-64) unavailable()
        const projected=JSON.parse(json)
        if (preview && !redeemed) forbidden()
        checkImageResult(body,projected)
        return {ok:true,output:projected}
      } catch (e) {
        if (e?.mobileSafe && ![token,config.token].some(k=>e.message.includes(k))) throw e
        if (write) fail(504,'操作未确认，请核对原会话，勿重复发送')
        unavailable()
      } finally {
        active--
      }
    }
    mapped.set(username,{info:{id,name,label},request})
  }
  return mapped
}
