import {readFile} from 'node:fs/promises'
import {createHash} from 'node:crypto'
import {brotliCompress,constants,gzip} from 'node:zlib'
import {promisify} from 'node:util'
import {snapshotDeltas} from './snapshot-delta.mjs'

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

// Share compression work only for the static shell. The negotiated binary
// protocol keeps its own short-lived, authenticated baseline per Hub.
export function hubResponses(htmlPath) {
  const delta=snapshotDeltas()
  let shell
  async function send(req,res,type,bytes,variants) {
    const headers={'Content-Type':type==='application/octet-stream'?type:type+'; charset=utf-8','Cache-Control':'no-store',
      Vary:res.hasHeader('X-MindFlow-Snapshot')?'Accept-Encoding, X-MindFlow-Snapshot, X-MindFlow-Delta':'Accept-Encoding'}
    const coding=bytes.length>(res.hasHeader('X-MindFlow-Delta')?512:4096) && encoding(req.headers['accept-encoding'])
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
    result(req,res,output,conditionalSnapshot=false,deltaScope) {
      const bytes=Buffer.from(JSON.stringify({ok:true,output}))
      // This is a POST RPC, not an HTTP cache. Compare the newly generated
      // body after authentication, including live worker and plan state.
      const prior=conditionalSnapshot && req.headers['x-mindflow-snapshot']
      if (prior && (prior==='v1' || /^[a-f0-9]{64}$/.test(prior))) {
        const version=createHash('sha256').update(bytes).digest('hex')
        res.setHeader('X-MindFlow-Snapshot',version)
        if (prior===version) {
          res.writeHead(204,{'Cache-Control':'no-store',Vary:'Accept-Encoding, X-MindFlow-Snapshot, X-MindFlow-Delta'})
          res.end()
          return
        }
        if (deltaScope && req.headers['x-mindflow-delta']==='blocks-v1') {
          const patch=delta(deltaScope,version,prior,bytes)
          if (patch) {
            res.setHeader('X-MindFlow-Delta','blocks-v1')
            return send(req,res,'application/octet-stream',patch)
          }
        }
      }
      return send(req,res,'application/json',bytes)
    }
  }
}
