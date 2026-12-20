import {readFile} from 'node:fs/promises'
import {brotliCompress,constants,gzip} from 'node:zlib'
import {promisify} from 'node:util'

const compressGzip=promisify(gzip)
const compressBr=promisify(brotliCompress)

function encoding(header='') {
  const weights=new Map()
  for (const part of header.toLowerCase().split(',')) {
    const match=/^\s*(br|gzip|identity|\*)\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/.exec(part)
    if (match) weights.set(match[1],Number(match[2] ?? 1))
  }
  const wildcard=weights.get('*') ?? 0
  const br=weights.get('br') ?? wildcard
  const gz=weights.get('gzip') ?? wildcard
  if (!Math.max(br,gz) || (weights.get('identity') ?? 0)>Math.max(br,gz)) return ''
  return br>=gz?'br':'gzip'
}

function compress(bytes,coding) {
  return coding==='br'
    ? compressBr(bytes,{params:{[constants.BROTLI_PARAM_QUALITY]:4}})
    : compressGzip(bytes,{level:4})
}

// Called only after authentication. Share compression work for one static
// shell per Hub, never a response, cookie, snapshot or conversation.
export function hubResponses(htmlPath) {
  let shell
  async function send(req,res,type,bytes,variants) {
    const headers={'Content-Type':type+'; charset=utf-8','Cache-Control':'no-store',Vary:'Accept-Encoding'}
    const coding=bytes.length>4096 && encoding(req.headers['accept-encoding'])
    if (coding) {
      let work=variants?.get(coding)
      if (!work) {
        work=compress(bytes,coding)
        variants?.set(coding,work)
      }
      try {
        bytes=await work
        headers['Content-Encoding']=coding
      } catch {
        // A codec failure must not turn a completed mutation into an API error.
        variants?.delete(coding)
      }
    }
    if (res.destroyed) return
    res.writeHead(200,{...headers,'Content-Length':bytes.length})
    res.end(bytes)
  }
  return {
    async page(req,res) {
      let bytes
      try { bytes=await readFile(htmlPath) }
      catch {
        res.writeHead(503,{'Cache-Control':'no-store'})
        res.end('Page unavailable')
        return
      }
      // Recheck the actual bytes even for same-size edits or preserved mtimes.
      if (!shell?.bytes.equals(bytes)) shell={bytes,variants:new Map()}
      return send(req,res,'text/html',bytes,shell.variants)
    },
    result(req,res,output) {
      return send(req,res,'application/json',Buffer.from(JSON.stringify({ok:true,output})))
    }
  }
}
