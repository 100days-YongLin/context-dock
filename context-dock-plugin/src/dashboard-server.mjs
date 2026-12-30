import './standalone.mjs'
import {catalogEvents} from './direct-device.mjs'
import {createMobileGateway,mobileName} from './mobile-gateway.mjs'
import { browserAction, browserDashboard } from './browser-dashboard.mjs'
import {pollLocalDashboard} from './mindflow-core.mjs'
import { readRemoteHubConfig, syncEmbeddedRemoteWorker } from './remote-hub-bridge.mjs'
import fs from 'node:fs'
import http from 'node:http'
import {isIPv4} from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { clientAction, clientDashboard } from './client-dashboard.mjs'
import { hzpjOverview, overviewAction } from './hzpj-overview.mjs'
import { dispatchHubAction } from './action-router.mjs'
import { getFullSnapshot, getMountedVaultDir, readVaultState, saveVaultState } from './vault-core.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const EDITOR_HTML_PATH = path.join(__dirname, 'editor.html')
const desktopSnapshotActions=new Set([
  'mindflow.getSnapshot','mindflow.mutate','mindflow.runNode','mindflow.queue','mindflow.stopNode',
  'mindflow.spawnSubagent','mindflow.createCanvasFileNode','feishu.addUrl'
])

const accessActions=new Set(['mindflow.getAccessMode','mindflow.setAccessMode'])
const openThreadAction='mindflow.openCodexThread'
const executionActions=new Set([openThreadAction,'mindflow.readLocalChat','mindflow.getLocalQuota','mindflow.getQuota','mindflow.executionCatalog','mindflow.configureExecution'])
const loginAction='mindflow.loginDirect'
const MAX_BODY_BYTES = 36 * 1024 * 1024

// 只读或纯 UI 外部动作不得广播 vault.changed，杜绝 SSE ⇄ getSnapshot 自激风暴
export const READ_ONLY_ACTIONS = new Set([
  overviewAction, clientAction, browserAction, mobileName, loginAction, openThreadAction, ...accessActions,
  'vault.getSnapshot',
  'mindflow.getSnapshot',
  'mindflow.getLocalQuota',
  'mindflow.getQuota',
  'mindflow.executionCatalog',
  'mindflow.readChat',
  'mindflow.readLocalChat',
  'mindflow.previewBotCard',
  'mindflow.readTaskFile',
  'mindflow.downloadTaskFile',
  'mindflow.readImage',
  'mindflow.getHubConfig',
  'mindflow.focusNative',
  'context.previewCompiled',
  'file.readText',
  'vault.pickFiles',
  'clipboard.resolveDroppedFiles',
  'clipboard.readFiles',
  'file.open',
  'feishu.openUrl',
  'fs.listDir',
  'fs.pickNative',
  'clipboard.copy'
])

let closeMobile = null
let activeServer = null
let activePort = null
const sseClients = new Set()
let vaultWatcher = null, watchTimer

export function broadcastVaultSnapshot(snapshot) {
  if (sseClients.size === 0) return
  try {
    const snap = snapshot ?? getFullSnapshot(getMountedVaultDir())
    const frame = `event: vault.changed\ndata: ${JSON.stringify(snap)}\n\n`
    for (const res of sseClients) {
      try {
        res.write(frame)
      } catch {
        sseClients.delete(res)
      }
    }
  } catch {
    // ignore transient read race
  }
}

function attachVaultWatch(onChanged) {
  if (vaultWatcher) {
    try {
      vaultWatcher.close()
    } catch {}
    vaultWatcher = null
  }
  const vaultDir = getMountedVaultDir()
  const changed = (_evt, filename) => {
    if (/\.tmp-|\.state\.json$/.test(filename || '')) return
    clearTimeout(watchTimer)
    watchTimer = setTimeout(() => { broadcastVaultSnapshot(); onChanged?.() }, 150)
  }
  try {
    vaultWatcher = fs.watch(vaultDir, { recursive: true }, changed)
  } catch {
    try {
      vaultWatcher = fs.watch(path.join(vaultDir, 'vault.json'), changed)
    } catch {}
  }
}

function isAllowedLocalOrigin(req) {
  const origin = String(req.headers.origin || '').trim()
  if (!origin) return true
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)
}

async function readJsonBodyBounded(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > MAX_BODY_BYTES) {
      const err = new Error('请求体超过 '+(MAX_BODY_BYTES / 1024 / 1024)+' MiB 限制，请减小附件后再试')
      err.statusCode = 413
      throw err
    }
    chunks.push(chunk)
  }
  // A SyntaxError from JSON.parse can include a fragment of a password.
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }
  catch { throw Error('请求 JSON 格式无效') }
}

// Only the gateway selects an interface, issues credentials and sets expiry.
// An invitation addresses a discovered phone. Approval uses a separate claim ID.
function mobileInput(input) {
  if (!input || typeof input!=='object' || Array.isArray(input)) throw Error('无效的手机操作')
  const {op,mode,pageId,trustedLan,address,id}=input
  const only=(...fields)=>Object.keys(input).every(k=>k==='op' || fields.includes(k))
  if (op==='start' && only('mode','pageId','trustedLan','address') &&
      (mode===undefined || mode==='web' || mode==='android') && trustedLan===true &&
      typeof pageId==='string' && pageId.trim() && pageId.length<=256 &&
      (address===undefined || (typeof address==='string' && isIPv4(address)))) return input
  if (op==='invite' && only('id') && typeof id==='string' && /^[0-9a-f]{32}$/.test(id)) return input
  if (['approve','reject','revoke'].includes(op) && only('id') && typeof id==='string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) return input
  if (['status','stop'].includes(op) && only()) return input
  throw Error('无效的手机配对操作或参数')
}

function cloudInput(input) {
  const {op,username,password,pageId,label,remember,allPages}=input
  const validPage=typeof pageId==='string' && pageId.trim() && pageId.length<=256
  const only=(...fields)=>Object.keys(input).every(k=>k==='op' || fields.includes(k))
  if (Object.hasOwn(input,'allPages') && (allPages!==true || !validPage)) throw Error('共享全部画布需明确授权并指定首选画布')
  if (['cloudStatus','cloudStop','cloudLogout'].includes(op) && only()) return input
  if (['cloudLogin','cloudRegister'].includes(op) && only('username','password','pageId','allPages')) {
    if (pageId!==undefined && !validPage) throw Error('请明确选择分享画布')
    if (typeof username!=='string' || !/^[a-z0-9_.-]{3,32}$/i.test(username)) throw Error('账号需为 3 至 32 位英文字母、数字、下划线、点或短横线')
    if (typeof password!=='string' || password.length>256 || !password.isWellFormed() || !/^.{6,128}$/su.test(password)) throw Error('密码需为 6 至 128 个字符')
    return input
  }
  if (op==='cloudStart' && only('pageId','label','remember','allPages') && validPage &&
      (label===undefined || typeof label==='string') && (remember===undefined || typeof remember==='boolean')) {
    // A one-off share also works with clients predating the remember option.
    if (remember===false) {
      const once={...input}
      delete once.remember
      return once
    }
    return input
  }
  throw Error('无效的跨网手机操作或参数')
}

export async function ensureDashboardServer({ preferredPort = 18960, updater, onVaultChange, onMountChange } = {}) {
  if (activeServer && activePort) {
    return { port: activePort, url: `http://127.0.0.1:${activePort}` }
  }

  let pendingSnapshot
  const mobileOptions={
    scope() {
      const vault=getMountedVaultDir()
      const config=readRemoteHubConfig(vault)
      return {vault,enabled:config.enabled,hubUrl:config.hubUrl,workerId:config.workerId,token:config.token}
    },
    dispatch:(name,input)=>dispatchHubAction(name,input,{localDashboard:false}),
    changed() { pendingSnapshot=null; broadcastVaultSnapshot(); onVaultChange?.() }
  }
  const sameScope=(a,b)=>Object.keys(a).every(k=>a[k]===b[k])
  // Project only at the HTTP boundary, leaving cached snapshots and job receipts intact.
  async function desktopOutput(output,scope) {
    const nested=!Array.isArray(output?.pages)
    const snap=nested ? output?.snapshot : output
    const projects=snap?.catalog?.projects
    if (!scope?.enabled || snap?.remoteUnavailable || !Array.isArray(snap?.pages) || !Array.isArray(projects)) return output
    try {
      const {desktopProjects}=await import('./desktop-project-catalog.mjs')
      if (!sameScope(scope,mobileOptions.scope())) return output
      const display=desktopProjects(projects,scope.workerId,snap.pages)
      if (display===projects) return output
      const projected={...snap,desktopProjects:display}
      return nested ? {...output,snapshot:projected} : projected
    } catch {
      // An optional display failure must never turn a completed action into a retry.
      return output
    }
  }
  // Share only concurrent, ordinary PC reads. Never reuse a completed
  // snapshot, a catalog refresh, or a mobile grant's authorization check.
  function desktopSnapshot(scope) {
    if (!scope.enabled) return
    if (pendingSnapshot && sameScope(scope,pendingSnapshot.scope)) return pendingSnapshot.promise
    const request={scope}
    request.promise=dispatchHubAction('mindflow.getSnapshot',{},{localDashboard:true})
      .then(output=>desktopOutput(output,scope))
      .then(output=>{
        if (!sameScope(scope,mobileOptions.scope())) throw Error('工作区或连接已切换，请刷新')
        return Buffer.from(JSON.stringify({ok:true,output}))
      }).finally(()=>{ if (pendingSnapshot===request) pendingSnapshot=null })
    pendingSnapshot=request
    return request.promise
  }
  const mobile=createMobileGateway(mobileOptions)
  let cloud,revision=0,closed=false,forgetOnLoad=false
  function stopSharing(forget=false) {
    revision++
    mobile.stop()
    if (!cloud) {
      forgetOnLoad ||= forget
      return
    }
    if (forget) cloud.stop({forget:true})
    else cloud.stop()
  }
  function closeSharing() {
    if (closed) return
    closed=true
    stopSharing()
  }
  // A scope change can win the race with import. Clear the old preference
  // without restoring it. Closing alone must leave it for the next launch.
  async function loadCloud() {
    try {
      const {createMobileCloud}=await import('./mobile-cloud.mjs')
      if (closed && !forgetOnLoad) return
      cloud=createMobileCloud(mobileOptions)
      // A slow restore must not hold up status, pause or logout requests.
      const task=forgetOnLoad ? cloud.stop({forget:true}) : cloud.restore?.()
      void Promise.resolve(task).catch(()=>{})
    } catch {
      // Optional on older installations. Never log account or network errors.
    }
  }
  async function manageCloud(input) {
    const current=revision
    const check=()=>{
      if (closed || revision!==current) throw Error('分享环境已切换，请刷新')
    }
    if (!cloud) await loading
    check()
    if (!cloud) throw Error('跨网服务不可用，请更新本机 Dashboard')
    let state
    try { state=await cloud.manage(input) }
    catch (err) {
      if (err?.cloudSafe && (!input.password || !err.message.includes(input.password))) throw err
      throw Error('跨网操作失败，请重试')
    }
    const {username,running,online,pageId,label,error}=state
    check()
    return {username,running,online,pageId,label,error,
      ...(state.autoConnect===true && {autoConnect:true}),
      ...(state.allPages===true && {allPages:true})}
  }
  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1')

    if (req.method === 'GET' && urlObj.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: true, service: 'context-dock-local', reloadTicket:updater?.ticket }))
      return
    }

    if (['GET','HEAD'].includes(req.method) && (urlObj.pathname === '/' || urlObj.pathname === '/index.html')) {
      try {
        const html = fs.readFileSync(EDITOR_HTML_PATH, 'utf8')
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store'
        })
        res.end(html)
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end(`Failed to load editor.html: ${err}`)
      }
      return
    }

    if (req.method === 'GET' && urlObj.pathname === '/api/events') {
      if (!isAllowedLocalOrigin(req)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Forbidden cross-origin SSE')
        return
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive'
      })
      res.write(': connected\n\n')
      sseClients.add(res)
      req.on('close', () => sseClients.delete(res))
      return
    }

    if (req.method === 'POST' && urlObj.pathname === '/api/request') {
      if (!isAllowedLocalOrigin(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'Blocked cross-origin request' }))
        return
      }
      const ctype = String(req.headers['content-type'] || '').toLowerCase()
      if (!ctype.includes('application/json')) {
        res.writeHead(415, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'Content-Type must be application/json' }))
        return
      }

      updater?.begin()
      try {
        const body = await readJsonBodyBounded(req)
        const actionName = String(body.name || '')
        if (!READ_ONLY_ACTIONS.has(actionName)) pendingSnapshot=null
        if ([overviewAction,clientAction,browserAction,mobileName].includes(actionName)) res.setHeader('Cache-Control','no-store')
        let output
        if (actionName===clientAction) {
          output=await clientDashboard(req,body.input || {},()=>{
            const vault=getMountedVaultDir()
            const cfg=readRemoteHubConfig(vault)
            return JSON.stringify([vault,cfg.enabled ? cfg.hubUrl : ''])
          })
          if (updater && body.input?.op==='update' && output?.needsReload) {
            updater.request()
            output.summary='已应用。当前任务继续运行，空闲后自动重载本机 Dashboard。MCP 变更需重新加载会话。'
          }
        } else if (actionName===overviewAction) output=await hzpjOverview(req)
        else {
          const {host,origin,'sec-fetch-site':site}=req.headers
          const localDashboard=req.socket.remoteAddress==='127.0.0.1' &&
            ['127.0.0.1:'+req.socket.localPort,'localhost:'+req.socket.localPort].includes(host) &&
            origin==='http://'+host && (!site || site==='same-origin') &&
            !Object.keys(req.headers).some(k=>k==='forwarded' || k.startsWith('x-forwarded-'))
          const desktopScope=localDashboard && body.name===actionName && desktopSnapshotActions.has(actionName) &&
            !['authorization','via','x-real-ip','x-mindflow-desktop'].some(key=>key in req.headers) && mobileOptions.scope()
          if (desktopScope && actionName==='mindflow.getSnapshot' && !Object.keys(body.input || {}).length) {
            const pending=desktopSnapshot(desktopScope)
            if (pending) {
              const bytes=await pending
              res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'})
              res.end(bytes)
              return
            }
          } else if (actionName==='mindflow.getSnapshot') pendingSnapshot=null
          const directLogin=actionName===loginAction
          if (directLogin || accessActions.has(actionName) || executionActions.has(actionName)) {
            res.setHeader('Cache-Control','no-store')
            if (!localDashboard || body.name!==actionName || site!=='same-origin' ||
                req.url!=='/api/request' ||
                ['authorization','via','x-real-ip','x-mindflow-desktop'].some(key=>key in req.headers)) {
              if (actionName===openThreadAction) throw Object.assign(Error("仅限本机 Dashboard 打开 Codex"),{statusCode:403})
              if (directLogin) throw Object.assign(Error('仅限本机 Dashboard 登录'),{statusCode:403})
              throw Object.assign(Error(executionActions.has(actionName)?'仅限本机 Dashboard 选择执行设备':'仅限本机 Dashboard 管理直连权限'),{statusCode:403})
            }
            if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/.test(ctype))
              throw Object.assign(Error('仅支持 JSON'),{statusCode:415})
            if (directLogin || executionActions.has(actionName)) {
              if (Object.keys(body).length!==2 || !Object.hasOwn(body,'input')) throw Error('无效的执行设备请求')
              if (actionName===openThreadAction) {
                const scope=mobileOptions.scope()
                const {openCodexThread}=await import('./codex-thread-dashboard.mjs')
                output=await openCodexThread(scope.vault,body.input,()=>!res.destroyed && sameScope(scope,mobileOptions.scope()))
              } else output=await dispatchHubAction(actionName,body.input,{localDashboard:true,directLogin})
            } else {
              const controller=new AbortController()
              res.once('close',()=>controller.abort())
              const {dashboardAccess}=await import('./access-dashboard.mjs')
              output=await dashboardAccess(body,controller.signal)
            }
          } else if (actionName===mobileName) {
            if (!localDashboard || body.name!==mobileName) {
              throw Object.assign(Error('仅限本机 Dashboard 管理手机配对'),{statusCode:403})
            }
            if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/.test(ctype)) {
              throw Object.assign(Error('仅支持 JSON'),{statusCode:415})
            }
            const op=body.input?.op
            output=typeof op==='string' && op.startsWith('cloud')
              ? await manageCloud(cloudInput(body.input))
              : await mobile.manage(mobileInput(body.input))
          } else if (actionName===browserAction) {
            if (!localDashboard || body.name!==browserAction) {
              throw Object.assign(Error('仅限本机 Dashboard 操作后台浏览器'),{statusCode:403})
            }
            output=browserDashboard(body.input)
          } else {
            output=await dispatchHubAction(actionName,body.input || {},{localDashboard})
            if (desktopScope) {
              output=await desktopOutput(output,desktopScope)
              res.setHeader('Cache-Control','no-store')
            }
          }
        }
        if (actionName==='vault.switchMount' || actionName==='mindflow.setHubConfig') stopSharing(true)
        if (actionName === 'vault.switchMount') {
          if (onMountChange) onMountChange()
          else attachVaultWatch(onVaultChange)
        }
        const planRead = actionName==='mindflow.plan' && ['get','chat','list'].includes(body.input?.op)
        if (!planRead && !READ_ONLY_ACTIONS.has(actionName)) {
          pendingSnapshot=null
          broadcastVaultSnapshot()
          if (onVaultChange) onVaultChange()
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true, output }))
      } catch (err) {
        const status = err && typeof err.statusCode === 'number' ? err.statusCode : 400
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(
          JSON.stringify({
            ok: false,
            error: err instanceof Error ? err.message : String(err)
          })
        )
      } finally { updater?.end() }
      return
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Not found')
  })

  const port = await listenWithFallback(server, preferredPort)
  // The local dashboard service outlives its browser tabs. A remote Hub owns its own ledger.
  let pending=false
  const botPoll=setInterval(async()=>{
    if (pending) return
    pending=true
    try {
      const dir=getMountedVaultDir()
      const file=path.join(dir,'.mindflow-bot-secrets.json')
      if (readRemoteHubConfig(dir).enabled) return
      if (fs.statSync(file,{throwIfNoEntry:false})?.size>2) {
        await dispatchHubAction('mindflow.getSnapshot')
      } else await pollLocalDashboard(dir)
    } catch {} finally { pending=false }
  },4500)
  botPoll.unref()
  server.once('close',()=>clearInterval(botPoll))
  const onCatalog=()=>broadcastVaultSnapshot()
  catalogEvents.addEventListener('ready',onCatalog,{once:true})
  server.once('close',()=>catalogEvents.removeEventListener('ready',onCatalog))
  server.once('close',closeSharing)
  closeMobile = closeSharing
  activeServer = server
  activePort = port
  try {
    if (readVaultState().dashboardPort !== port) saveVaultState(getMountedVaultDir(), { dashboardPort: port })
  } catch {}
  if (!onMountChange) attachVaultWatch(onVaultChange)
  const loading=loadCloud()
  return { port, url: `http://127.0.0.1:${port}` }
}

export function stopDashboardServer() {
  closeMobile?.()
  closeMobile=null
  clearTimeout(watchTimer)
  if (vaultWatcher) {
    try {
      vaultWatcher.close()
    } catch {}
    vaultWatcher = null
  }
  for (const c of sseClients) {
    try {
      c.end()
    } catch {}
  }
  sseClients.clear()
  if (activeServer) {
    try {
      activeServer.close()
      activeServer.closeIdleConnections?.()
      activeServer.closeAllConnections?.()
    } catch {}
    activeServer = null
    activePort = null
  }
}

function listenWithFallback(server, startPort) {
  return new Promise((resolve, reject) => {
    const tryPort = (p) => {
      const onError = (err) => {
        server.removeListener('listening', onListening)
        if (process.env.MINDFLOW_FIXED_PORT==='1') return reject(err)
        if (err && err.code === 'EADDRINUSE' && p < startPort + 20) {
          tryPort(p + 1)
        } else if (err && err.code === 'EADDRINUSE') {
          tryPort(0)
        } else {
          reject(err)
        }
      }
      const onListening = () => {
        server.removeListener('error', onError)
        const addr = server.address()
        resolve(typeof addr === 'object' && addr ? addr.port : p)
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(p, '127.0.0.1')
    }
    tryPort(startPort)
  })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const updater=process.platform==='darwin'
    ? await import('./dashboard-update.mjs').then(m=>m.managedUpdate()).catch(()=>undefined)
    : undefined
  ensureDashboardServer({ updater, preferredPort: process.env.PORT==='0' ? 0 : Number(process.env.PORT) || 18960 }).then(({ url }) => {
    void syncEmbeddedRemoteWorker().catch(console.error)
    console.log(`ContextDock Full-Width Dashboard running at ${url}`)
  })
}
