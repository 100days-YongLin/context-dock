import http from 'node:http'
import {gzip} from 'node:zlib'
import {promisify} from 'node:util'
import {createHash} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {createAuth} from './auth.mjs'
import {createBroker,fail} from './broker.mjs'
import {hubDevices} from './hub-device.mjs'

const MiB=1024*1024
const requestLimit=4*MiB
const routes=new Set(['/register','/login','/logout','/devices','/poll','/request','/result','/unshare'])
const tooMany=()=>fail(429,'当前请求过多，请稍后重试')
const invalid=()=>fail(400,'请求格式不正确')

// Authentication is checked before accepting a result upload. Keep separate
// capacity for replies, control requests and the mobile clients waiting on Macs.
function limits() {
  const active=new Map(),rates=new Map()
  function take(key,limit) {
    const n=active.get(key) || 0
    if (n>=limit) tooMany()
    active.set(key,n+1)
    return ()=>{
      const count=active.get(key)-1
      if (count) active.set(key,count)
      else active.delete(key)
    }
  }
  function rate(key,max) {
    const now=Date.now()
    let row=rates.get(key)
    if (!row || now>=row.until) {
      if (rates.size>=4096) {
        for (const [k,v] of rates) if (now>=v.until) rates.delete(k)
        if (rates.size>=4096) tooMany()
      }
      row={count:0,until:now+60000}
      rates.set(key,row)
    }
    if (++row.count>max) tooMany()
  }
  function reserve(group,username) {
    const [global,account]={poll:[256,10],request:[128,16],result:[24,6],control:[64,12]}[group]
    rate(group+':'+username,group==='request'?360:600)
    const freeGlobal=take(group,global)
    let freeAccount
    try { freeAccount=take(group+':'+username,account) }
    catch (error) { freeGlobal(); throw error }
    return ()=>{ freeAccount(); freeGlobal() }
  }
  return {take,rate,reserve}
}

async function readBody(req,limit,reserveLarge) {
  const declared=Number(req.headers['content-length'] || 0)
  if (declared>limit) fail(413,'请求内容过大')
  if (declared>MiB) reserveLarge()
  const chunks=[]
  let size=0,block,used=0
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    size+=chunk.length
    if (size>limit) fail(413,'请求内容过大')
    if (size>MiB) reserveLarge()
    // Packet boundaries are untrusted. Coalesce tiny chunks into fixed
    // blocks instead of retaining a Buffer object per incoming fragment.
    for (let offset=0;offset<chunk.length;) {
      if (!block || used===block.length) {
        block=Buffer.allocUnsafe(Math.min(65536,declared || 65536))
        chunks.push(block)
        used=0
      }
      const n=chunk.copy(block,used,offset)
      offset+=n
      used+=n
    }
  }
  const photoOnly=limit===requestLimit && size>MiB
  let text
  try { text=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,size)) }
  catch { invalid() }
  // Limit nesting and object count before JSON.parse can expand a compact
  // array into a very large object graph. Do not count punctuation in strings.
  let quoted=false,depth=0,items=0
  for (let i=0;i<text.length;i++) {
    const c=text[i]
    if (quoted && c==='\\') { i++; continue }
    if (c==='"') quoted=!quoted
    else if (!quoted) {
      if (c==='{' || c==='[') depth++
      if (c==='}' || c===']') depth--
      if (depth>64 || (c===',' && ++items>200000)) invalid()
    }
  }
  let body
  try { body=JSON.parse(text) } catch {
    if (photoOnly) fail(413,'请求内容过大')
    invalid()
  }
  if (photoOnly) {
    // Android JSONObject may escape each slash in base64 as \/.
    const normalized=Buffer.byteLength(text.replaceAll('\\/','/'))
    const images=body?.body?.input?.images
    if (body?.body?.name!=='mindflow.runNode' || !Array.isArray(images) || !images.length || images.length>4 ||
        normalized-images.reduce((n,i)=>n+(typeof i?.dataUrl==='string'?i.dataUrl.length:0),0)>MiB)
      fail(413,'请求内容过大')
  }
  if (!body || typeof body!=='object' || Array.isArray(body)) invalid()
  return body
}

const compress=promisify(gzip)
function acceptsGzip(header='') {
  let gzipQuality=0,identity=0
  for (const part of header.split(',')) {
    const m=/^\s*(gzip|identity)\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/i.exec(part)
    if (!m) continue
    if (m[1].toLowerCase()==='gzip') gzipQuality=Number(m[2] ?? 1)
    else identity=Number(m[2] ?? 1)
  }
  return gzipQuality>0 && gzipQuality>=identity
}

function send(res,status,body) {
  if (res.destroyed || res.writableEnded) return
  writeJson(res,status,JSON.stringify(body))
}

function writeJson(res,status,bytes,encoding) {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',
    ...(encoding && {'Content-Encoding':encoding}),
    'X-Content-Type-Options':'nosniff','Content-Length':Buffer.byteLength(bytes)})
  res.end(bytes)
}

export function createServer({dir=process.env.DATA_DIR || '/data',initialMs=5000,
    hubConfig=process.env.MINDFLOW_RELAY_HUB_CONFIG,...timing}={}) {
  const auth=createAuth({dir})
  const hubs=hubDevices(hubConfig,auth)
  const broker=createBroker(timing)
  let sequence=0
  let compressing=0
  const {take,rate,reserve}=limits()
  function currentDevices(owner,token) {
    auth.verify(token)
    broker.sweep()
    const hub=hubs.get(owner.username)
    return hub?{ok:true,devices:[hub.info]}:broker.devices(owner)
  }
  const server=http.createServer({headersTimeout:10000,requestTimeout:45000,maxHeaderSize:8192},async(req,res)=>{
    const controller=new AbortController()
    const flushed=new Promise(resolve=>res.once('close',()=>{controller.abort();resolve()}))
    let release
    let uploading,recipient
    const order=++sequence
    try {
      const route=req.url
      if (req.method==='GET' && route==='/health') return send(res,200,{ok:true})
      if (req.method!=='POST' || !routes.has(route)) fail(404,'无此接口')
      if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '') ||
          req.headers['content-encoding']) fail(415,'仅支持 JSON 请求')
      const login=route==='/register' || route==='/login'
      let token,owner
      if (login) {
        // The ingress can be shared. Never use client-supplied forwarding
        // headers as a way to obtain a fresh login budget.
        rate('auth',120)
        rate('peer:'+req.socket.remoteAddress,60)
        if (route==='/register') rate('register',20)
        release=take('auth',6)
      } else {
        const headers=req.headersDistinct.authorization
        token=headers?.length===1 && /^Bearer ([^\s]+)$/i.exec(headers[0])?.[1]
        if (!token) fail(401,'请先登录')
        // Internal session key only. Device ids rotate independently on share.
        owner={...auth.verify(token),key:createHash('sha256').update('mindflow-device-v1:'+token).digest('hex').slice(0,32)}
        const group=route==='/poll'?'poll':route==='/request'?'request':route==='/result'?'result':'control'
        release=reserve(group,owner.username)
      }
      const reading=take('reading',24)
      let body
      try {
        body=await readBody(req,route==='/result'?48*MiB:route==='/request'?requestLimit:MiB,()=>{
          // Hold the slot until the phone has consumed the output or left.
          if (!uploading) {
            // A photo request can itself be waiting for a large /result.
            const photo=route==='/request'
            uploading=take(photo?'photo':'large',photo?2:1)
            rate((photo?'photo:':'large:')+owner.username,12)
          }
        })
      } finally { reading() }
      if (controller.signal.aborted) return
      if (login) {
        const name=body.username
        if (typeof name==='string' && name.length<=32) rate('user:'+name.toLowerCase(),10)
        const session=await auth[route.slice(1)](name,body.password)
        return send(res,200,{ok:true,...session})
      }
      auth.verify(token) // Logout or expiry may have occurred during upload.
      broker.sweep()
      const request=(payload,signal)=>{
        const hub=hubs.get(owner.username)
        if (!hub) return broker.request(owner,payload,signal,flushed,order)
        // A saved Mac id must not bypass the narrower Ubuntu grant. A 404
        // lets the phone refresh discovery without replaying a write.
        if (payload.deviceId!==hub.info.id) fail(404,'设备已变化，请刷新设备列表')
        if (payload.body?.name==='mindflow.claimDelivery') {
          uploading=take('large',1)
          rate('large:'+owner.username,12)
        }
        // The virtual device is an explicit target, never a retry destination.
        return hub.request(payload.body,token,AbortSignal.any([signal,AbortSignal.timeout(timing.requestMs ?? 45000)]))
      }
      let response={ok:true}
      switch (route) {
        case '/logout': auth.logout(token); broker.logout(owner); break
        case '/unshare': broker.unshare(owner,body); break
        case '/devices': {
          response=currentDevices(owner,token)
          if (body.initialSnapshot!==true || response.devices.length!==1) break
          const deviceId=response.devices[0].id
          let result
          try {
            // Count both operations, but never keep a control slot while
            // waiting for the Mac. No client-supplied action, input or target.
            const done=reserve('request',owner.username)
            release()
            release=done
            const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(initialMs)])
            result=await request({deviceId,body:{name:'mindflow.getSnapshot',input:{}}},signal)
          } catch (error) {
            if (!error?.mobileSafe) throw error
          }
          if (controller.signal.aborted) return
          response=currentDevices(owner,token)
          if (response.devices.length===1 && response.devices[0].id===deviceId &&
              result?.ok && result.output && typeof result.output==='object' && !Array.isArray(result.output)) {
            response.initialSnapshot={deviceId,output:result.output}
          }
          break
        }
        case '/poll': response=await broker.poll(owner,body,controller.signal,order); break
        case '/request': response=await request(body,controller.signal); break
        case '/result': recipient=broker.result(owner,body); break
      }
      if (controller.signal.aborted) return
      // Only projected reads. Never compress credentials, poll commands,
      // writes, errors or downloads. No codec state or data shared across jobs.
      const initial=route==='/devices' && response.initialSnapshot
      if (initial || (route==='/request' && response.ok &&
          ['mindflow.getSnapshot','mindflow.readChat'].includes(body.body.name))) {
        res.setHeader('Vary','Accept-Encoding')
        const text=JSON.stringify(response)
        const size=Buffer.byteLength(text)
        // Older devices readers cap the decoded directory at one MiB.
        if (initial && size>MiB) return send(res,200,currentDevices(owner,token))
        if (size>=4096 && size<=4*MiB && compressing<4 && acceptsGzip(req.headers['accept-encoding'])) {
          compressing++
          let bytes
          try { bytes=await compress(text,{level:3}) }
          catch { /* Fall back to the original JSON without requesting it again. */ }
          finally { compressing-- }
          if (controller.signal.aborted) return
          if (initial) {
            const latest=currentDevices(owner,token)
            if (latest.devices.length!==1 || latest.devices[0].id!==initial.deviceId) return send(res,200,latest)
          } else auth.verify(token)
          if (bytes?.length<size) return writeJson(res,200,bytes,'gzip')
        }
        return writeJson(res,200,text)
      }
      send(res,response.ok?200:409,response)
    } catch (err) {
      const safe=err?.mobileSafe===true && Number.isInteger(err.statusCode) &&
        err.statusCode>=400 && err.statusCode<=599 && typeof err.message==='string'
      // A photo upload can still be writing when header authentication fails.
      // Reply immediately and discard bounded input without parsing it. Forcing
      // a close here can reset the client's write before it reads the 401.
      if (!req.complete) {
        const length=Number(req.headers['content-length'])
        if (safe && err.statusCode===401 && req.url==='/request' && length>0 && length<=requestLimit) req.resume()
        else res.shouldKeepAlive=false
      }
      send(res,safe?err.statusCode:500,{ok:false,error:safe?err.message:'服务暂不可用，请稍后重试'})
    } finally {
      await flushed
      if (uploading) { await recipient; uploading() }
      release?.()
    }
  })
  server.maxConnections=600
  server.setTimeout(65000,socket=>socket.destroy())
  const timer=setInterval(broker.sweep,1000)
  timer.unref()
  server.once('close',()=>{ clearInterval(timer);broker.close() })
  return server
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  createServer().listen(18967,'0.0.0.0')
