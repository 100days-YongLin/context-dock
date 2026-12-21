import {canvasId as pageKey,pageTitle,canvasDirectory} from './mobile-canvases.mjs'
import {manageTask} from './mobile-manage-task.mjs'
export {checkManageTask} from './mobile-manage-task.mjs'
import {catalog,configure} from './mobile-execution.mjs'
export {checkExecution,executionOptions} from './mobile-execution.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createHash,createHmac,randomBytes,randomUUID} from 'node:crypto'
import {setTimeout as pause} from 'node:timers/promises'
export {mobileHistoryCursor,mobileImageMutation,mobileQueueMutation,mobileSteerMutation} from './mobile-actions.mjs'
import {findMobilePage,mobileAction,mobileSnapshot} from './mobile-actions.mjs'

const base='https://teuriwrjljmy.sealoshzh.site/mindflow/'
const MiB=1024*1024
const invalid='账号登录已失效，请重新登录'
const disconnected='无法连接账号服务，请检查网络'
const storageError='无法安全访问本机登录凭据，请检查用户目录权限'
const username=s=>typeof s==='string' && /^[a-zA-Z0-9_.-]{3,32}$/.test(s)
const valid=s=>typeof s==='string' && s.length>0 && s.length<=256
const record=x=>x && typeof x==='object' && !Array.isArray(x)
const display=(text,fallback)=>[...text.replace(/[\p{C}\s]+/gu,' ').trim()].slice(0,128).join('') || fallback
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
const fail=(message,status)=>{throw Object.assign(Error(message),{cloudSafe:true,status})}
const safe=e=>e?.cloudSafe?e.message:disconnected

function ticket(value) {
  if (!username(value?.username) || typeof value.token!=='string' || !/^[A-Za-z0-9._~+/=-]{1,4096}$/.test(value.token) ||
      !Number.isSafeInteger(value.expiresAt) || value.expiresAt<=Date.now() || value.expiresAt>Date.now()+31*86400000) return null
  return {username:value.username,token:value.token,expiresAt:value.expiresAt}
}

// Private to this OS user, outside the mounted vault. Never persist a password,
// active share, job, response or conversation.
function credentials() {
  const dir=path.join(os.homedir(),'.mindflow-cloud-v1'),file=path.join(dir,'session.json')
  function privateStat(name) {
    const s=fs.lstatSync(name,{throwIfNoEntry:false})
    if (s && ((s.mode & 0o077) || (process.getuid && s.uid!==process.getuid()) ||
        (name===dir?!s.isDirectory():!s.isFile() || s.nlink!==1 || s.size>8192))) fail(storageError)
    return s
  }
  function read() {
    if (!privateStat(dir) || !privateStat(file)) return null
    const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW)
    try { return JSON.parse(fs.readFileSync(fd,'utf8')) }
    finally { fs.closeSync(fd) }
  }
  function save(account) {
    if (!privateStat(dir)) fs.mkdirSync(dir,{mode:0o700})
    privateStat(file)
    const tmp=path.join(dir,randomUUID()+'.tmp')
    try {
      fs.writeFileSync(tmp,JSON.stringify(account),{mode:0o600,flag:'wx'})
      fs.renameSync(tmp,file)
    } finally { fs.rmSync(tmp,{force:true}) }
  }
  return {read,save,remove(token){ if (read()?.token===token) fs.unlinkSync(file) }}
}

async function post(route,payload,account,signal) {
  const body=JSON.stringify(payload)
  if (Buffer.byteLength(body)>(route==='result'?48:1)*MiB) fail('请求过大，请在原设备查看')
  const timeout=AbortSignal.timeout(route==='poll'?22000:12000)
  const res=await fetch(base+route,{method:'POST',redirect:'error',cache:'no-store',
    signal:signal?AbortSignal.any([signal,timeout]):timeout,
    headers:{'Content-Type':'application/json',...(account && {Authorization:'Bearer '+account.token})},body})
  if (!res.ok) {
    await res.body?.cancel().catch(()=>{})
    if (account && res.status===401) fail(invalid,401)
    if (route==='poll' && res.status===409) fail('分享已结束，请重新开启',409)
    if (res.status===429) fail('请求过于频繁，请稍后重试')
    if (!account && res.status<500) fail(route==='login'?'账号或密码错误':'无法注册，请检查账号是否已使用')
    fail(disconnected)
  }
  const chunks=[]
  let size=0
  for await (const part of res.body) {
    if ((size+=part.length)>(route==='poll'?4*MiB+4096:16384)) fail('账号服务响应过大')
    chunks.push(part)
  }
  const data=JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (size>MiB+4096) {
    const body=data?.job?.body,images=body?.input?.images
    if (body?.name!=='mindflow.runNode' || !Array.isArray(images) || !images.length || images.length>4 ||
        size-images.reduce((n,i)=>n+(typeof i?.dataUrl==='string'?i.dataUrl.length:0),0)>MiB+4096)
      fail('账号服务响应过大')
  }
  if (data?.ok!==true) fail('账号服务未确认请求')
  return data
}

const actions=new Set([manageTask,catalog,configure,'mindflow.queue','mindflow.getSnapshot','mindflow.readChat','mindflow.runNode','mindflow.stopNode','mindflow.claimDelivery'])
const redact=(value,secrets)=>typeof value==='string' && secrets.some(k=>k && value.includes(k))?'[已隐藏]':value

// Resolve only snapshot reads against a live directory. Never substitute a
// different target for chat, file or task operations.
function canvasSelection(snap,preferred) {
  if (!Array.isArray(snap?.pages) || snap.remoteUnavailable) fail('画布暂不可用，请检查连接')
  const counts=new Map()
  for (const page of snap.pages) {
    if (pageKey(page?.id)) counts.set(page.id,(counts.get(page.id) || 0)+1)
  }
  const pages=snap.pages.filter(p=>counts.get(p?.id)===1 && Array.isArray(p.nodes))
  const page=pages.find(p=>p.id===preferred) || pages[0]
  if (!page) fail('没有可用画布，请在 Mac 核对')
  return {page,pages}
}

async function projectCloud(s,body,call,scope) {
  const {name,input={}}=body
  if (s.allPages!==true) return mobileAction(body,s.pageId,call,s.device,scope)
  if (name!=='mindflow.getSnapshot') return mobileAction(body,input.pageId,call,s.device,scope)
  if (Object.keys(input).some(k=>k!=='pageId')) fail('请求无效，请刷新当前画布')
  const snap=await call(name,{})
  const {page,pages}=canvasSelection(snap,input.pageId ?? s.pageId)
  if (input.pageId && input.pageId!==page.id && snap.pages.some(p=>p?.id===input.pageId))
    fail('画布标识不唯一或画布不可用，请在 Mac 核对')
  // Use the same revision for the directory and the single-page projection.
  const directory=canvasDirectory(snap,pages,s.device.canvasSecret || s.device.hash)
  const byId=new Map(pages.map(p=>[p.id,p]))
  const view=mobileSnapshot(snap,page.id,scope,s.device,directory.canvasIndex.map(row=>byId.get(row.id)))
  view.pages[0].title=directory.canvasIndex.find(row=>row.id===page.id).title
  return {...view,allPages:true,...directory}
}

// Shared by the local cloud connector and the Ubuntu relay. The caller owns
// authentication, revocation checks around each call and final secret redaction.
export async function cloudAction(s,body,call,scope={}) {
  if (!record(body) || !pageKey(s.pageId)) fail('请求无效，请刷新当前画布')
  const {name,input={}}=body
  if (!actions.has(name) || !record(input) || Object.keys(body).some(k=>!['name','input'].includes(k)) ||
      (input.expectedEngine!==undefined && scope.execution!==true) ||
      (('pageId' in input || name!=='mindflow.getSnapshot') && !pageKey(input.pageId)) ||
      (name!=='mindflow.getSnapshot' && typeof input.expectedSessionId!=='string') ||
      (name==='mindflow.runNode' && !valid(input.requestId))) fail('请求无效，请刷新当前画布')
  return projectCloud(s,body,call,scope)
}

async function execute(s,body,call,scope,changed) {
  const {name}=body
  const write=name===manageTask || name==='mindflow.queue' || name===configure || name==='mindflow.runNode' || name==='mindflow.stopNode'
  if (write) s.writing=(s.writing || 0)+1
  try {
    const output=await cloudAction(s,body,call,scope)
    const secrets=[s.account.token,scope.token]
    if (name==='mindflow.claimDelivery') {
      if (!Buffer.isBuffer(output.buffer) || secrets.some(k=>k && output.buffer.includes(k))) fail('文件不可领取，请在原设备核对')
      return {ok:true,base64:output.buffer.toString('base64')}
    }
    if (write) changed()
    const projected=JSON.parse(JSON.stringify(output,(_,v)=>redact(v,secrets)))
    if (name==='mindflow.getSnapshot') {
      // Stable across relay device rotations. Never use this marker as authorization.
      projected.connectionId=createHmac('sha256',s.account.token)
        .update(JSON.stringify(s.allPages?['mindflow.mobile.all-pages.v1',s.binding]:
          ['mindflow.mobile.connection.v1',s.binding,s.pageId])).digest('hex')
    }
    return {ok:true,output:projected}
  } finally { if (write) s.writing-- }
}

export function createMobileCloud({dispatch,scope,changed=()=>{}}) {
  const store=credentials()
  let preference=null,retry=null,backoff=500
  let account=null,active=null,pending=null,error='',closing=Promise.resolve()
  try {
    const saved=store.read()
    account=ticket(saved)
    if (account && valid(saved.auto?.pageId) && saved.auto.pageId.trim()) preference=saved.auto
    if (saved && !account) store.remove(saved.token)
  } catch { error=storageError }

  // Bind the choice to this exact login and workspace, without saving Hub
  // credentials, vault paths, titles or reusable relay identifiers.
  function choice(pageId,binding,allPages) {
    if (allPages) return {pageId,allPages:true,key:digest([account.username,account.token,binding,pageId,'allPages'])}
    return {pageId,key:digest([account.username,account.token,binding,pageId])}
  }
  function remember(auto) {
    if (!auto && !preference) return
    try {
      if (store.read()?.token!==account.token) fail(storageError)
      store.save(auto?{...account,auto}:account)
      preference=auto
    } catch {
      if (!auto) forget(storageError)
      fail(storageError)
    }
  }
  function stop({forget:clear=false}={}) {
    clearTimeout(retry)
    backoff=500
    pending?.abort()
    pending=null
    if (clear) try { remember(null) } catch { error=storageError }
    return retire()
  }
  function retire() {
    const s=active
    active=null
    if (!s) return closing
    clearInterval(s.timer)
    s.controller.abort()
    // Only this share can be retired. A slow acknowledgement must not
    // affect a newer share, even under the same account and canvas label.
    const done=post('unshare',{shareId:s.shareId},s.account).catch(e=>{
      if (account!==s.account || active || closing!==done) return
      if (e?.status===401) forget(invalid)
      else error='本机已停止分享，服务端下线未确认'
    })
    closing=done
    return done
  }
  function forget(reason) {
    const old=account
    clearTimeout(retry)
    preference=null
    account=null
    error=reason
    if (old) try { store.remove(old.token) } catch { error=storageError }
  }
  function guard(s) {
    if (!s || active!==s) return false
    if (Date.now()>=s.account.expiresAt) {
      stop()
      forget(invalid)
      return false
    }
    try { if (digest(scope())===s.binding) return true } catch {}
    stop({forget:true})
    error='工作区或连接已切换，请重新选择画布'
    return false
  }
  function status() {
    if (active) guard(active)
    if (account && account.expiresAt<=Date.now()) forget(invalid)
    return {username:account?.username || '',running:!!active,online:!!active?.online,
      pageId:active?.pageId || '',label:active?.label || '',error,...(preference && {autoConnect:true}),
      ...((active || preference)?.allPages===true && {allPages:true})}
  }

  async function run(s,{id,body}) {
    // Android can request the overview and pinned history together. Share
    // only their in-flight graph read within this grant. Never reuse a result,
    // a history, a write preflight, an image check or a file-claim check.
    const reading=body?.name==='mindflow.getSnapshot' ||
      (body?.name==='mindflow.readChat' && body.input?.imageId===undefined && body.input?.historyToken===undefined)
    if (!reading) s.pendingSnapshot=null
    const call=async(name,input)=>{
      if (!guard(s)) fail(invalid)
      let result
      if (reading && !s.writing && name==='mindflow.getSnapshot' && !Object.keys(input).length) {
        // Don't attach a new tap to a stalled overview.
        const now=performance.now()
        if (!s.pendingSnapshot || now-s.pendingSnapshot.started>250) {
          const pending={started:now}
          pending.promise=Promise.resolve(dispatch(name,input)).finally(()=>{
            if (s.pendingSnapshot===pending) s.pendingSnapshot=null
          })
          s.pendingSnapshot=pending
        }
        result=await s.pendingSnapshot.promise
      } else result=await dispatch(name,input)
      if (!guard(s)) fail(invalid)
      return result
    }
    let response
    try {
      response=await execute(s,body,call,scope(),changed)
    } catch (e) {
      const message=e?.cloudSafe || e?.mobileSafe?e.message:'操作未确认，请在 Mac 核对后再试'
      response={ok:false,error:redact(message,[s.account.token,s.hubToken])}
    }
    if (!guard(s)) return
    // A missing receipt must never cause a second execution.
    try { await post('result',{id,response},s.account,s.controller.signal) }
    catch (e) {
      if (!guard(s)) return
      if (e?.status===401) { stop();forget(invalid) }
      else error='回传未确认，请在 Mac 核对操作结果'
    }
  }

  async function poll(s) {
    const {signal}=s.controller
    let backoff=500
    while (guard(s)) {
      try {
        const {job}=await post('poll',{shareId:s.shareId,name:s.name,label:s.label},s.account,signal)
        if (!guard(s)) return
        if (job!==null && (!valid(job?.id) || !record(job.body))) fail('无法识别中继任务')
        s.online=true
        error=''
        backoff=500
        if (job===null) {
          // Avoid a hot loop if an ingress returns empty polls immediately.
          await pause(100,null,{signal,ref:false})
          continue
        }
        if (s.seen.has(job.id)) continue
        s.seen.add(job.id)
        if (s.seen.size>4096) s.seen.delete(s.seen.values().next().value)
        // Keep polling while long engine sends run, but bound concurrent work.
        s.inFlight++
        void run(s,job).finally(()=>{s.inFlight--})
        while (s.inFlight>=8 && !signal.aborted) await pause(100,null,{signal})
      } catch (e) {
        if (!guard(s)) return
        if (e?.status===401) { stop();forget(invalid);return }
        if (e?.status===409) { stop({forget:true});error=safe(e);return }
        s.online=false
        error=safe(e)
        await pause(backoff,null,{signal,ref:false}).catch(()=>{})
        backoff=Math.min(8000,backoff*2)
      }
    }
  }

  function activate(page,settings,binding,title,allPages) {
    const secrets=[account.token,settings.token]
    const label=redact(display(title,'画布'),secrets)
    const canvasSecret=allPages?createHmac('sha256',account.token)
      .update(JSON.stringify(['mindflow.mobile.canvas-groups.v1',binding])).digest('hex'):undefined
    const s=active={shareId:randomUUID(),account,binding,hubToken:settings.token,pageId:page.id,label,allPages,
      name:redact(display(os.hostname().replace(/\.local$/i,''),'MindFlow Mac'),secrets),
      controller:new AbortController(),inFlight:0,seen:new Set(),
      device:{id:randomUUID(),canvasSecret,hash:randomBytes(32).toString('hex'),sent:new Set()}}
    s.timer=setInterval(()=>guard(s),1000)
    s.timer.unref()
    error=''
    void poll(s)
  }

  async function connect(pageId,binding,current,title,automatic,allPages) {
    const check=()=>{
      current()
      if (!account || account.expiresAt<=Date.now()) { forget(invalid);fail(invalid) }
      if (automatic) {
        // A different Dashboard may have paused or logged out during the read.
        let saved
        try { saved=store.read() } catch { fail(storageError) }
        if (saved?.token!==account.token || saved.username!==account.username) {
          preference=null
          account=null
          error=invalid
          fail(invalid)
        }
        if (saved.auto?.key!==preference?.key || saved.auto?.pageId!==pageId || (saved.auto?.allPages===true)!==allPages) {
          preference=null
          fail('分享设置已变更，请重新选择画布')
        }
      }
      const settings=scope()
      if (binding!==digest(settings)) {
        remember(null)
        fail('工作区或连接已切换，请重新选择画布')
      }
      return settings
    }
    check()
    let snap
    try { snap=await dispatch('mindflow.getSnapshot',{}) }
    catch { snap=null }
    const settings=check()
    if (automatic && (!snap || snap.remoteUnavailable)) {
      error='画布暂时无法连接，正在自动重试，请检查 Mac 网络或 Hub'
      retry=setTimeout(restore,backoff)
      retry.unref()
      backoff=Math.min(8000,backoff*2)
      return
    }
    let page
    try { page=allPages?canvasSelection(snap,pageId).page:findMobilePage(snap,pageId) }
    catch {
      remember(null)
      fail('画布不可用，请刷新后重新选择')
    }
    backoff=500
    const label=pageTitle(snap,page,title || page.title,'画布')
    activate(page,settings,binding,label,allPages)
  }

  async function restore() {
    status()
    if (!preference || active || pending) return status()
    clearTimeout(retry)
    const controller=pending=new AbortController()
    try {
      const binding=digest(scope()),{pageId,key}=preference
      const allPages=preference.allPages===true
      if (choice(pageId,binding,allPages).key!==key) {
        remember(null)
        fail('工作区或连接已切换，请重新选择画布')
      }
      await connect(pageId,binding,()=>controller.signal.throwIfAborted(),null,true,allPages)
    } catch (e) {
      if (!controller.signal.aborted) error=safe(e)
    } finally { if (pending===controller) pending=null }
    return status()
  }

  async function manage(input={}) {
    const {op}=input || {}
    const auth=op==='cloudLogin' || op==='cloudRegister'
    const fields=auth?['username','password','pageId','allPages']:op==='cloudStart'?['pageId','label','remember','allPages']:[]
    if (!record(input) || Object.keys(input).some(k=>k!=='op' && !fields.includes(k))) fail('无效的账号操作')
    const allPages=Object.hasOwn(input,'allPages')
    if (allPages && (input.allPages!==true || !pageKey(input.pageId))) fail('请明确选择分享画布')
    if (op==='cloudStatus') return status()
    if (op==='cloudStop' || op==='cloudLogout') {
      error=''
      const done=stop({forget:true})
      if (op==='cloudLogout') {
        const old=account
        forget('')
        if (old) await post('logout',{},old).catch(e=>{
          if (e?.status!==401) error='本机已退出，服务端注销未确认'
        })
      }
      await done
      return status()
    }
    if (!auth && op!=='cloudStart') fail('未知的账号操作')
    if (pending) fail('正在处理，请稍后再试')
    const controller=pending=new AbortController()
    const current=()=>{ if (controller.signal.aborted) fail('操作已取消') }
    try {
      status()
      if (auth) {
        const {username:name,password}=input
        if (!username(name) || typeof password!=='string' || password.length>256 || !password.isWellFormed() || !/^.{6,128}$/su.test(password))
          fail('账号需为 3 至 32 位字母、数字、下划线、点或短横线，密码需为 6 至 128 个字符')
        if (account) fail('请先退出当前账号')
        const auto='pageId' in input
        if (auto && (!valid(input.pageId) || !input.pageId.trim())) fail('请明确选择分享画布')
        const binding=auto?digest(scope()):null
        const next=ticket(await post(op==='cloudLogin'?'login':'register',{username:name,password},null,controller.signal))
        current()
        if (!next || next.username.toLowerCase()!==name.toLowerCase()) fail('账号服务返回的登录信息无效')
        try { store.save(next) } catch { fail(storageError) }
        account=next
        error=''
        if (auto) {
          try {
            remember(choice(input.pageId,binding,allPages))
            await connect(input.pageId,binding,current,null,true,allPages)
          } catch (e) {
            current()
            if (account) error='已登录，未能分享。'+safe(e)
          }
        }
      } else {
        if (!account) fail('请先登录账号')
        if (!valid(input.pageId) || !input.pageId.trim() || (input.label!==undefined && typeof input.label!=='string')) fail('请明确选择分享画布')
        if ('remember' in input && input.remember!==true) fail('无效的账号操作')
        if ((active || preference) && (active || preference).pageId!==input.pageId) fail('请先停止当前分享')
        if (active) retire()
        clearTimeout(retry)
        const binding=digest(scope())
        remember(input.remember?choice(input.pageId,binding,allPages):null)
        await connect(input.pageId,binding,current,input.label,!!input.remember,allPages)
      }
      return status()
    } catch (e) {
      fail(e?.mobileSafe?'画布不可用，请刷新后重新选择':safe(e))
    } finally { if (pending===controller) pending=null }
  }
  return {manage,stop,restore}
}
