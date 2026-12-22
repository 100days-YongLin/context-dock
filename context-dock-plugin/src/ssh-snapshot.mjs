// Opt-in Mac Dashboard transport. The pinned SSH tunnel ends at the same
// authenticated ingress on Ubuntu loopback, never at the raw Hub port.
import {deltaHeader,deltaFormat,packetLimit,InvalidDelta,boundedBody} from './snapshot-delta.mjs'
import fs from 'node:fs'
import http from 'node:http'
import {isIPv4} from 'node:net'
import childProcess from 'node:child_process'
import {createHash} from 'node:crypto'
import {brotliDecompress,gunzip} from 'node:zlib'
import {promisify} from 'node:util'
import {setTimeout as delay} from 'node:timers/promises'

const sha=value=>createHash('sha256').update(value).digest('hex')
const header='X-MindFlow-Snapshot'
const limit=32*1024*1024
const decode=new Map([['br',promisify(brotliDecompress)],['gzip',promisify(gunzip)]])
const body=JSON.stringify({name:'mindflow.getSnapshot',input:{}})

function binding(cfg) {
  const file=process.env.MINDFLOW_SNAPSHOT_SSH
  const pin=process.env.MINDFLOW_SNAPSHOT_SSH_SHA256
  if (!file?.startsWith('/') || !/^[a-f0-9]{64}$/.test(pin) || !cfg.token || !cfg.workerId) return
  const stat=fs.lstatSync(file)
  if (!stat.isFile() || stat.uid!==process.getuid() || stat.mode&0o077 || stat.size>8192) return
  const bytes=fs.readFileSync(file)
  if (sha(bytes)!==pin) return
  const c=JSON.parse(bytes)
  const url=new URL(cfg.hubUrl)
  if (url.protocol!=='https:' || url.username || url.password || url.search || url.hash ||
      !/^\/[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/i.test(url.pathname) ||
      c.binding!==sha(JSON.stringify([cfg.hubUrl,cfg.workerId,cfg.token]))) return
  if (!isIPv4(c.host) || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(c.host) ||
      !/^[a-z_][\w.-]{0,63}$/i.test(c.user) || !/^ssh-ed25519 [A-Za-z0-9+/]{68}$/.test(c.hostKey) ||
      !Number.isInteger(c.port) || c.port<1 || c.port>65535 ||
      !/^\/[\w./-]+$/.test(c.identity)) return
  return {...c,url,pin}
}

function tunnel(c) {
  const dir=fs.mkdtempSync('/tmp/mf-snap-')
  const socketPath=dir+'/s',keys=dir+'/hosts'
  const lifetime=new AbortController()
  let child,closed=false
  function close() {
    if (closed) return
    closed=true
    lifetime.abort()
    process.off('exit',close)
    if (child?.exitCode===null && !child.signalCode) child.kill()
    for (const f of [socketPath,keys]) try { fs.unlinkSync(f) } catch {}
    try { fs.rmdirSync(dir) } catch {}
  }
  try {
    fs.writeFileSync(keys,'snapshot '+c.hostKey+'\n',{mode:0o600,flag:'wx'})
    child=childProcess.spawn('/usr/bin/ssh',['-F','/dev/null','-NT','-a','-x','-S','none',
      '-oBatchMode=yes','-oIdentitiesOnly=yes','-oStrictHostKeyChecking=yes','-oUpdateHostKeys=no',
      '-oHostKeyAlias=snapshot','-oHostKeyAlgorithms=ssh-ed25519','-oGlobalKnownHostsFile=/dev/null',
      '-oUserKnownHostsFile='+keys,'-oExitOnForwardFailure=yes','-oConnectTimeout=8',
      '-oStreamLocalBindMask=0177','-oServerAliveInterval=10','-oServerAliveCountMax=2',
      '-L',socketPath+':127.0.0.1:'+c.port,'-i',c.identity,'-l',c.user,c.host],
      {stdio:'ignore',env:{PATH:'/usr/bin:/bin'}})
    child.once('error',close).once('exit',close)
    child.unref()
    process.once('exit',close)
    return {socketPath,close,signal:lifetime.signal,get closed(){return closed}}
  } catch (error) { close(); throw error }
}

async function receive(link,url,signal,auth,version,delta) {
  const path=url.pathname+(auth?'/api/request':'/api/health')
  const headers={Host:url.host,'X-Original-URI':path}
  if (auth) Object.assign(headers,{'Content-Type':'application/json',Authorization:'Bearer '+auth,
    'Accept-Encoding':'br, gzip',[header]:version,'Content-Length':Buffer.byteLength(body)})
  if (auth && delta) headers[deltaHeader]=deltaFormat
  const res=await new Promise((resolve,reject)=>{
    const req=http.request({socketPath:link.socketPath,path,method:auth?'POST':'GET',
      headers,agent:false,signal},resolve)
    req.on('error',reject)
    req.end(auth?body:undefined)
  })
  const hash=res.headers[header.toLowerCase()]
  if (auth && res.statusCode===204 && hash===version && /^[a-f0-9]{64}$/.test(hash)) {
    res.resume()
    return new Response(null,{status:204,headers:{[header]:hash}})
  }
  if (res.statusCode!==200) { res.destroy(); throw Error('ingress') }
  const format=res.headers[deltaHeader.toLowerCase()]
  const patch=auth && format!==undefined
  const max=patch?packetLimit:auth?limit:4096
  let bytes
  try {
    const data=await boundedBody(res,max)
    const encoding=res.headers['content-encoding']
    bytes=encoding?await decode.get(encoding)(data,{maxOutputLength:max}):data
    signal.throwIfAborted()
    if (patch) {
      if (!delta || format!==deltaFormat || !hash) throw Error('format')
      // The bridge verifies and expands this packet against its scoped memo.
      return new Response(bytes,{headers:{[header]:hash,[deltaHeader]:format}})
    }
  } catch (error) {
    if (patch) throw new InvalidDelta()
    throw error
  }
  const parsed=JSON.parse(bytes)
  if (parsed?.ok!==true || (auth?!Array.isArray(parsed.output?.pages):parsed.service!=='mindflow-hub')) throw Error('schema')
  if (!auth) return
  if (hash!==undefined && hash!==sha(bytes)) throw Error('version')
  return new Response(bytes,{headers:hash?{[header]:hash}:{}})
}

export function createSnapshotReader(timeout=2000) {
  let link,cooldown=0,idle
  function close() {
    clearTimeout(idle)
    const old=link
    link=undefined
    old?.close()
  }
  function fail(current) {
    if (current && current!==link) return
    close()
    cooldown=Date.now()+15000
  }
  async function warm(current,url) {
    // Never retain a pending snapshot or its bearer in the background job.
    const signal=AbortSignal.any([current.signal,AbortSignal.timeout(12000)])
    while (!fs.existsSync(current.socketPath)) await delay(20,null,{signal})
    await receive(current,url,signal)
    if (current===link && !current.closed) current.ready=true
  }
  async function read(cfg,version,delta=false) {
    if (!process.env.MINDFLOW_SNAPSHOT_SSH) { close(); return }
    if (Date.now()<cooldown) return
    let current
    try {
      const c=binding(cfg)
      if (!c || !(version==='v1' || /^[a-f0-9]{64}$/.test(version))) { close(); return }
      if (!link || link.pin!==c.pin) {
        close()
        current=link=tunnel(c)
        current.pin=c.pin
        current.signal.addEventListener('abort',()=>fail(current),{once:true})
        void warm(current,c.url).catch(()=>fail(current))
      }
      current=link
      clearTimeout(idle)
      idle=setTimeout(close,60000)
      idle.unref()
      if (!current.ready || current.closed) return
      const signal=AbortSignal.any([current.signal,AbortSignal.timeout(timeout)])
      return await receive(current,c.url,signal,cfg.token,version,delta)
    } catch (error) {
      if (error instanceof InvalidDelta) throw error
      fail(current)
    }
  }
  return {read,close}
}
