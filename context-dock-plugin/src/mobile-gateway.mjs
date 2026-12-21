import http from 'node:http'
import https from 'node:https'
import fs from 'node:fs'
import os from 'node:os'
import {isIPv4} from 'node:net'
import {randomBytes,randomInt,randomUUID,createHash} from 'node:crypto'
import {androidTLS} from './mobile-tls.mjs'
import {deny,findMobilePage,mobileAction} from './mobile-actions.mjs'

export const mobileName='mindflow.mobile'
const ticketMs=120_000,sessionMs=15*60_000
const random=()=>randomBytes(32).toString('base64url')
const digest=s=>createHash('sha256').update(s).digest('hex')
const privateIp=ip=>isIPv4(ip) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip)
export function mobileAddresses(interfaces=os.networkInterfaces()) {
  const found=new Map()
  for (const [name,rows] of Object.entries(interfaces).sort(([a],[b])=>Number(b==='en0')-Number(a==='en0'))) {
    if (/^(?:utun|tun|tap|ppp|ipsec|lo\d|awdl|llw|vmenet|bridge|vmnet|vboxnet|virbr|docker|br-|veth|tailscale|wg\d)/i.test(name)) continue
    for (const {address,internal} of rows || []) {
      if (!internal && privateIp(address) && !found.has(address)) found.set(address,{address,label:name+' · '+address})
    }
  }
  return [...found.values()]
}

function tlsConfig() {
  const {MINDFLOW_MOBILE_TLS_CERT:cert,MINDFLOW_MOBILE_TLS_KEY:key}=process.env
  if (!cert && !key) return null
  if (!cert || !key) throw Error('请同时配置手机 HTTPS 证书和私钥')
  return {cert:fs.readFileSync(cert),key:fs.readFileSync(key),minVersion:'TLSv1.2'}
}

async function jsonBody(req,max=65536) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '')) deny('仅支持 JSON',415)
  if (Number(req.headers['content-length'] || 0)>max) deny('请求过大',413)
  const parts=[]
  let size=0
  for await (const part of req.iterator({destroyOnReturn:false})) {
    if ((size+=part.length)>max) deny('请求过大',413)
    parts.push(part)
  }
  const text=Buffer.concat(parts,size).toString()
  let body
  try { body=JSON.parse(text) } catch { deny('请求格式不正确',400) }
  if (size>65536) {
    // Android JSONObject may escape each slash in base64 as \/.
    const normalized=Buffer.byteLength(text.replaceAll('\\/','/'))
    const images=body?.input?.images
    if (body?.name!=='mindflow.runNode' || !Array.isArray(images) || !images.length || images.length>4 ||
        normalized-images.reduce((n,i)=>n+(typeof i?.dataUrl==='string'?i.dataUrl.length:0),0)>65536)
      deny('请求过大',413)
  }
  if (body && typeof body==='object' && !Array.isArray(body)) return body
  deny('请求格式不正确',400)
}

function cookie(req,key) {
  const matches=(req.headers.cookie || '').split(/;\s*/).filter(s=>s.startsWith(key+'='))
  return matches.length===1 ? matches[0].slice(key.length+1) : ''
}

function limit(map,key,max,now) {
  const row=map.get(key)
  if (!row || row.until<=now) {
    if (!row && map.size>=512) deny('请稍后重试',429)
    map.set(key,{until:now+60000,count:1})
  } else if (++row.count>max) deny('请求过于频繁，请稍后重试',429)
}

function lifetime({expiresAt},now) {
  return {expiresAt,remainingMs:Math.max(0,expiresAt-now)}
}

const phoneId=id=>typeof id==='string' && /^[a-f0-9]{32}$/.test(id)
function phones(s,address) {
  return (s.discovery?.nearby(address) || []).filter(row=>phoneId(row?.id) && typeof row.name==='string')
    .map(({id,name})=>({id,name:name.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,'').trim().slice(0,80)}))
}

function pair(session,req,res,body,now) {
  const {op,id,ticket}=body
  const android=session.mode==='android',address=req.socket.remoteAddress
  const set=(name,value,path,age)=>name+'='+value+'; HttpOnly; SameSite=Strict; Path='+path+
    '; Max-Age='+age+(session.secure?'; Secure':'')
  if (android && now>=session.pending?.until) session.pending=null
  const p=session.pending
  if (op===(android?'android':'claim')) {
    limit(session.rates,'claim:'+address,10,now)
    const identity={}
    if (android) {
      if (!phoneId(id) || typeof body.name!=='string' || !body.name.trim() || body.name.length>128 ||
          Object.keys(body).some(k=>!['op','id','name'].includes(k))) deny()
      if (p) {
        // Only the original claimant may redisplay an outstanding code.
        if (p.state==='pending' && p.phoneId===id && p.address===address && p.proof===digest(cookie(req,'mf_claim')))
          return {id:p.id,code:p.code}
        deny('已有配对正在确认，请稍后重试',409)
      }
      if (now>=session.until || !session.discovery) deny('请在 Mac 重新开启手机连接',410)
      const invite=session.discovery.invited()
      const phone=phones(session,address).find(row=>row.id===id)
      if (!phone || (invite && invite!==id) ||
          session.discovery.matches?.(id,address)!==true) deny('请保持手机在同一 Wi-Fi 前台并重新发现')
      Object.assign(identity,{phoneId:id,address,name:phone.name || 'Android',until:now+ticketMs})
    } else {
      if (!session.ticket || ticket!==session.ticket || now>=session.until) deny('二维码已失效，请在 Mac 重新开启',410)
      session.ticket=''
    }
    const proof=random()
    session.pending={...identity,id:randomUUID(),code:String(randomInt(100000,1000000)),proof:digest(proof),state:'pending'}
    res.setHeader('Set-Cookie',set('mf_claim',proof,'/pair',ticketMs/1000))
    return {id:session.pending.id,code:session.pending.code}
  }
  if (op!=='poll') deny()
  if (!p || p.id!==id || p.proof!==digest(cookie(req,'mf_claim')) ||
      (android ? p.address!==address : now>=session.until)) deny('配对无效或已过期',401)
  if (p.state==='pending') return {state:'pending'}
  session.pending=null
  const cookies=[set('mf_claim','','/pair',0)]
  if (p.state==='approved') {
    const secret=random()
    const expiresAt=p.expiresAt || now+sessionMs
    session.devices.set(p.id,{id:p.id,label:(p.name || '手机')+' · '+p.code.slice(-4),
      address:p.address,expiresAt,hash:digest(secret),sent:new Set(),downloads:new Set()})
    cookies.push(set('mf_mobile',secret,'/api/request',Math.ceil((expiresAt-now)/1000)))
  }
  res.setHeader('Set-Cookie',cookies)
  return {state:p.state,...(p.state==='approved' && lifetime(session.devices.get(p.id),now))}
}

function headers(res) {
  res.setHeader('Cache-Control','no-store')
  res.setHeader('Referrer-Policy','no-referrer')
  res.setHeader('X-Content-Type-Options','nosniff')
  res.setHeader('X-Frame-Options','DENY')
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'")
}

// Only the desktop controller may select an interface. No API accepts a
// destination URL, port, credential or certificate from a mobile client.
export function createMobileGateway({dispatch,scope,changed=()=>{},addresses=mobileAddresses,
  listen=(server,ip)=>server.listen(0,ip),now=Date.now,tls=tlsConfig,
  startDiscovery=async options=>(await import('./mobile-discovery.mjs')).startDiscovery(options),
  html=()=>fs.readFileSync(new URL('./mobile.html',import.meta.url))}) {
  let active,opening,revision=0
  const binding=()=>digest(JSON.stringify(scope()))
  function stop() {
    revision++
    const s=active
    active=null
    if (!s) return
    clearInterval(s.timer)
    s.ticket=''
    s.pending=null
    s.devices.clear()
    s.discovery?.stop()
    s.server.close()
    s.server.closeAllConnections()
  }
  function revoke(s,id) {
    if (s?.mode==='android' && s.pending?.state==='approved' && s.pending.id===id) {
      s.pending=null
      return true
    }
    const device=s?.devices.get(id)
    if (!device) return false
    s.devices.delete(id)
    // Separate phones share the listener. Interrupt only this device's unfinished transfers.
    for (const res of device.downloads) res.destroy()
    return true
  }
  function expire() {
    const s=active
    if (!s) return
    const time=now()
    if (s.mode==='android') {
      if (time>=s.pending?.until) s.pending=null
    } else if (time>=s.until) { s.ticket='';s.pending=null }
    for (const [id,d] of s.devices) if (d.expiresAt<=time) revoke(s,id)
    for (const [key,row] of s.rates) if (row.until<=time) s.rates.delete(key)
    if (!s.ticket && !s.pending && !s.devices.size && (s.mode==='web' || time>=s.until)) stop()
  }
  function check(s,device) {
    if (active!==s || now()>=device.expiresAt || !s.devices.has(device.id)) deny('手机授权已失效',401)
    if (s.binding!==binding()) { stop();deny('连接已切换',401) }
  }

  async function handle(s,req,res) {
    headers(res)
    res.setHeader('Content-Type','application/json; charset=utf-8')
    try {
      const h=req.headers
      if (active!==s || h.host!==s.host || !(privateIp(req.socket.remoteAddress) || req.socket.remoteAddress==='127.0.0.1') ||
          Object.keys(h).some(k=>k==='forwarded' || k.startsWith('x-forwarded-'))) deny()
      limit(s.rates,req.socket.remoteAddress,180,now())
      if (s.mode==='web' && req.method==='GET' && req.url==='/') {
        res.setHeader('Content-Type','text/html; charset=utf-8')
        res.end(s.html)
        return
      }
      if (req.method!=='POST' || !['/pair','/api/request'].includes(req.url)) deny('无此接口',404)
      if (h.origin!==s.origin || (h['sec-fetch-site'] && h['sec-fetch-site']!=='same-origin')) deny()
      if (req.url==='/pair') {
        const body=await jsonBody(req)
        if (active!==s || binding()!==s.binding) deny('连接已切换',401)
        const output=pair(s,req,res,body,now())
        res.end(JSON.stringify({ok:true,...output}))
        return
      }
      const hash=digest(cookie(req,'mf_mobile'))
      const device=[...s.devices.values()].find(d=>d.hash===hash)
      if (!device || (s.mode==='android' && device.address!==req.socket.remoteAddress)) deny('请先在 Mac 批准配对',401)
      check(s,device)
      if (s.inFlight>=8) deny('请求处理中，请稍后重试',429)
      s.inFlight++
      try {
        const body=await jsonBody(req,4*1024*1024)
        check(s,device)
        const grant=scope()
        if (body.input?.expectedEngine!==undefined && grant.execution!==true) deny()
        const write=['mindflow.runNode','mindflow.stopNode','mindflow.queue','mindflow.configureExecution'].includes(body.name)
        const preview=body.name==='mindflow.readChat' && body.input?.imageId!==undefined
        const download=body.name==='mindflow.claimDelivery'
        if (download) limit(s.rates,'download:'+device.id,12,now())
        if (write) limit(s.rates,'write:'+device.id,20,now())
        const output=await mobileAction(body,s.pageId,async(name,input)=>{
          check(s,device)
          if (res.destroyed) deny()
          if (name==='mindflow.readImage' && (!preview || input.pageId!==s.pageId ||
              input.nodeId!==body.input.nodeId || input.expectedSessionId!==body.input.expectedSessionId)) deny()
          const value=await dispatch(name,input)
          check(s,device)
          return value
        },device,grant,s)
        check(s,device)
        if (download) {
          res.setHeader('Content-Type','application/octet-stream')
          res.setHeader('Content-Disposition',"attachment; filename*=UTF-8''"+encodeURIComponent(output.name).replaceAll("'",'%27'))
          if (res.destroyed) return
          res.setHeader('Content-Length',output.buffer.length)
          device.downloads.add(res)
          res.once('close',()=>device.downloads.delete(res))
          res.end(output.buffer)
          return
        }
        if (write) changed()
        const {token}=scope()
        res.end(JSON.stringify({ok:true,output,...lifetime(device,now())},(_,v)=>token && typeof v==='string' && v.includes(token)?'[已隐藏]':v))
      } finally {
        s.inFlight--
      }
    } catch (err) {
      if (!req.complete) res.shouldKeepAlive=false
      res.statusCode=err?.mobileSafe?err.statusCode:502
      res.end(JSON.stringify({ok:false,error:err?.mobileSafe?err.message:'操作未确认，请在 Mac 核对后再试'}))
    }
  }

  function status() {
    expire()
    const s=active,p=s?.pending
    const discoveryError=s?.discoveryError || s?.discovery?.error()
    const devices=[...(s?.devices.values() || [])].map(({id,label,expiresAt})=>({id,label,expiresAt}))
    // Approval is revocable even before the phone collects its cookie.
    if (s?.mode==='android' && p?.state==='approved')
      devices.push({id:p.id,label:p.name+' · 等待手机领取',expiresAt:p.expiresAt})
    return {mode:s?.mode || 'web',fp:s?.fp || '',nearby:s?.discovery?phones(s):[],
      invite:s?.discovery?.invited() || '',...(discoveryError && {discoveryError}),
      address:s?.ip || '',addresses:addresses(),running:!!s,url:s?.ticket?s.origin+'/#'+s.ticket:'',
      expiresAt:p?.until || s?.until || 0,pageId:s?.pageId || '',
      pending:p?.state==='pending'?{id:p.id,code:p.code,...(p.name && {name:p.name})}:null,
      devices,
      warning:s?.secure?'':'HTTP 未加密，仅限受信任的私有 Wi-Fi'}
  }
  async function start({address,pageId,trustedLan,mode='web'}) {
    if (!['web','android'].includes(mode)) throw Error('未知的手机连接模式')
    const android=mode==='android'
    if (trustedLan!==true || !pageId) throw Error('请明确选择画布并确认在受信任的 Wi-Fi 开启'+(android?'':'，HTTP 未加密'))
    const list=addresses()
    const ip=address || list[0]?.address
    if (!privateIp(ip) || !list.some(a=>a.address===ip)) throw Error('没有可用的私网地址，请检查 Wi-Fi 后重试')
    if (opening) throw Error('手机入口正在启动')
    opening=true
    const before=revision
    try {
      const key=binding()
      findMobilePage(await dispatch('mindflow.getSnapshot',{}),pageId)
      if (revision!==before || key!==binding()) throw Error('连接已切换，请重试')
      if (active?.mode===mode && active.pageId===pageId && active.ip===ip && active.binding===key) {
        if (android) {
          // Reopening discovery never clears a pending approval or renews a grant.
          active.until=now()+sessionMs
          return
        }
        active.pending=null
        active.ticket=random()
        active.until=now()+ticketMs
        return
      }
      stop()
      const generation=revision
      const s={mode,pageId,ip,binding:key,devices:new Map(),rates:new Map(),inFlight:0,
        ticket:android?'':random(),until:now()+(android?sessionMs:ticketMs)}
      const handler=(req,res)=>void handle(s,req,res)
      try {
        let config
        if (android) {
          const temporary=await androidTLS(ip)
          s.fp=temporary.fp
          config=temporary.config
          if (generation!==revision || key!==binding()) throw Error()
        } else {
          s.html=html()
          config=tls()
        }
        s.secure=!!config
        const server=s.server=config?https.createServer(config,handler):http.createServer(handler)
        server.maxConnections=32
        server.headersTimeout=10000
        server.requestTimeout=15000
        await new Promise((resolve,reject)=>{
          server.once('error',reject)
          server.once('listening',resolve)
          listen(server,ip)
        })
        server.on('error',()=>{if (active===s) stop()})
        if (generation!==revision || key!==binding()) throw Error()
        s.host=ip+':'+server.address().port
        s.origin=(config?'https://':'http://')+s.host
        if (android) {
          try {
            s.discovery=await startDiscovery({address:ip,port:server.address().port,fp:s.fp,name:'MindFlow Mac'})
          } catch { s.discoveryError='无法发现手机，请检查局域网权限和防火墙后重新开启。' }
          if (generation!==revision || key!==binding() || !addresses().some(a=>a.address===ip)) throw Error()
        }
        active=s
        s.timer=setInterval(()=>{
          try {
            expire()
            if (active===s && (key!==binding() || !addresses().some(a=>a.address===ip))) stop()
          } catch { if (active===s) stop() }
        },1000)
        s.timer.unref()
      } catch {
        s.discovery?.stop()
        s.server?.close()
        s.server?.closeAllConnections()
        throw Error('手机入口启动失败，请检查页面、网络地址或 HTTPS 证书配置')
      }
    } finally { opening=false }
  }
  async function manage(input={}) {
    expire()
    const {op,id}=input
    if (op==='stop') stop()
    else if (op==='start') await start(input)
    else if (op==='invite') {
      if (active?.mode!=='android' || !active.discovery || active.binding!==binding() ||
          active.pending || now()>=active.until || !phoneId(id) ||
          !phones(active).some(row=>row.id===id) || !active.discovery.invite(id))
        throw Error('手机不在附近或已有配对，请刷新后重试')
    } else if (op==='revoke') {
      if (!revoke(active,id)) throw Error('设备不存在或授权已过期')
    } else if (op==='approve' || op==='reject') {
      const p=active?.pending
      if (!p || p.id!==id || p.state!=='pending' || active.binding!==binding()) throw Error(active?.mode==='android'?'配对已过期，请在手机上重新申请':'配对已过期，请重新扫码')
      p.state=op==='approve'?'approved':'rejected'
      if (active.mode==='android') {
        p.until=Math.min(p.until,now()+15000)
        if (op==='approve') p.expiresAt=now()+sessionMs
      } else active.until=Math.min(active.until,now()+15000)
    } else if (op!=='status') throw Error('未知的手机操作')
    return status()
  }
  return {manage,stop}
}
