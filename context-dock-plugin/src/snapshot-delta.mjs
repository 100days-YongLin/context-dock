import {createHash} from 'node:crypto'

export const deltaHeader='X-MindFlow-Delta'
export const deltaFormat='blocks-v1'
export const packetLimit=256*1024
const limit=8*1024*1024
export const digest=bytes=>createHash('sha256').update(bytes).digest('hex')

function check(valid) {
  if (!valid) throw Error('Hub 快照增量校验失败')
}

// No JSON paths, property assignments or merges. Only forward byte ranges.
// Authenticate both ends against the exact wire envelopes before JSON.parse.
export function restoreSnapshot(packet,prior,version) {
  check(Buffer.isBuffer(packet) && packet.length>=48 && packet.length<=packetLimit &&
    Buffer.isBuffer(prior?.bytes) && prior.bytes.length<=limit &&
    packet.toString('hex',0,32)===prior.version && digest(prior.bytes)===prior.version &&
    typeof version==='string' && /^[a-f0-9]{64}$/.test(version))
  const size=packet.readUInt32BE(32)
  check(size>=65536 && size<=limit && packet.length<=size/8)
  const bytes=Buffer.alloc(size)
  let at=0,last=0,records=0
  for (let i=36;i<packet.length;) {
    check(++records<=1024 && i+12<=packet.length)
    const literal=packet.readUInt32BE(i)
    const source=packet.readUInt32BE(i+4)
    const count=packet.readUInt32BE(i+8)
    i+=12
    check(literal+count>0 && i+literal<=packet.length && at+literal+count<=size &&
      source>=last && source+count<=prior.bytes.length)
    packet.copy(bytes,at,i,i+literal)
    prior.bytes.copy(bytes,at+literal,source,source+count)
    last=source+count
    at+=literal+count
    i+=literal
  }
  check(at===size && digest(bytes)===version)
  return bytes
}

export async function boundedBody(stream,max) {
  const chunks=[]
  let size=0
  for await (const chunk of stream) {
    size+=chunk.length
    check(size<=max && chunks.length<65536)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks,size)
}

// Distinguish a bad delta from an unavailable tunnel or an authorization error.
export class InvalidDelta extends Error {}
