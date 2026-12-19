import http from 'node:http'
import {createHash} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {createAuth} from './auth.mjs'
import {createBroker,fail} from './broker.mjs'

const MiB=1024*1024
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
  return {take,rate}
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
  try { body=JSON.parse(text) } catch { invalid() }
  if (!body || typeof body!=='object' || Array.isArray(body)) invalid()
  return body
}

function send(res,status,body) {
  if (res.destroyed || res.writableEnded) return
  const text=JSON.stringify(body)
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',
    'X-Content-Type-Options':'nosniff','Content-Length':Buffer.byteLength(text)})
  res.end(text)
}

export function createServer({dir=process.env.DATA_DIR || '/data',...timing}={}) {
  const auth=createAuth({dir})
  const broker=createBroker(timing)
  let sequence=0
  const {take,rate}=limits()
  const server=http.createServer({headersTimeout:10000,requestTimeout:45000,maxHeaderSize:8192},async(req,res)=>{
    const controller=new AbortController()
    const flushed=new Promise(resolve=>res.once('close',()=>{controller.abort();resolve()}))
    const release=[]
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
        release.push(take('auth',6))
      } else {
        const headers=req.headersDistinct.authorization
        token=headers?.length===1 && /^Bearer ([^\s]+)$/i.exec(headers[0])?.[1]
        if (!token) fail(401,'请先登录')
        // Internal session key only. Device ids rotate independently on share.
        owner={...auth.verify(token),key:createHash('sha256').update('mindflow-device-v1:'+token).digest('hex').slice(0,32)}
        const group=route==='/poll'?'poll':route==='/request'?'request':route==='/result'?'result':'control'
        const [global,account]={poll:[256,10],request:[128,16],result:[24,6],control:[64,12]}[group]
        rate(group+':'+owner.username,group==='request'?360:600)
        release.push(take(group,global))
        release.push(take(group+':'+owner.username,account))
      }
      const reading=take('reading',24)
      let body
      try {
        body=await readBody(req,route==='/result'?48*MiB:MiB,()=>{
          // Hold the slot until the phone has consumed the output or left.
          if (!uploading) {
            uploading=take('large',1)
            rate('large:'+owner.username,12)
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
      let response={ok:true}
      switch (route) {
        case '/logout': auth.logout(token); broker.logout(owner); break
        case '/unshare': broker.unshare(owner,body); break
        case '/devices': response=broker.devices(owner); break
        case '/poll': response=await broker.poll(owner,body,controller.signal,order); break
        case '/request': response=await broker.request(owner,body,controller.signal,flushed,order); break
        case '/result': recipient=broker.result(owner,body); break
      }
      send(res,response.ok?200:409,response)
    } catch (err) {
      const safe=err?.mobileSafe===true && Number.isInteger(err.statusCode) &&
        err.statusCode>=400 && err.statusCode<=599 && typeof err.message==='string'
      if (!req.complete) res.shouldKeepAlive=false
      send(res,safe?err.statusCode:500,{ok:false,error:safe?err.message:'服务暂不可用，请稍后重试'})
    } finally {
      await flushed
      if (uploading) { await recipient; uploading() }
      for (const done of release) done()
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
