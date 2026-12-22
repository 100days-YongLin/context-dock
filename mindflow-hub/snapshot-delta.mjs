// blocks-v1: 32 raw baseline digest bytes, u32 output size, then records
// [literal length, copy offset, copy length, literal bytes]. All u32 are BE.
// Look only near the previous match. Large edits fall back to normal JSON.
const maxSize=8*1024*1024
const eligible=bytes=>bytes.length>=65536 && bytes.length<=maxSize

export function encodeDelta(base,version,next) {
  if (!eligible(base) || !eligible(next)) return
  const budget=Math.min(256*1024,next.length>>>3)
  const records=[]
  let at=0,source=0,size=36,probes=0
  while (at<next.length) {
    if (records.length>=1024) return
    const start=at
    let match=source
    if (source>=base.length || next[at]!==base[source]) {
      // Seek a fresh anchor after insertions/deletions. Never scan all of
      // the base for each difference, even for highly repetitive strings.
      match=-1
      for (let gap=64;gap<=65536 && start+gap+64<=next.length;gap*=2) {
        if (++probes>1024) return
        const from=Math.max(source,source+gap-8192)
        const window=base.subarray(from,source+gap+8192+64)
        const anchor=next.subarray(start+gap,start+gap+64)
        const aligned=source+gap-from
        const pos=window.subarray(aligned,aligned+64).equals(anchor)?aligned:window.indexOf(anchor)
        if (pos<0) continue
        match=from+pos
        at=start+gap
        break
      }
      if (match<0) {
        at=next.length
        match=source
      }
    }
    const literals=at-start
    size+=12+literals
    if (size>budget) return
    const end=Math.min(next.length,at+base.length-match)
    const copyStart=at
    // Skip identical spans in native code; scan only the final partial span.
    while (at+8192<=end && base.compare(next,at,at+8192,match+at-copyStart,match+at-copyStart+8192)===0)
      at+=8192
    while (at<end && base[match+at-copyStart]===next[at]) at++
    const count=at-copyStart
    records.push({start,literals,match,count})
    source=match+count
  }
  const packet=Buffer.alloc(size)
  packet.write(version,0,32,'hex')
  packet.writeUInt32BE(next.length,32)
  let offset=36
  for (const {start,literals,match,count} of records) {
    packet.writeUInt32BE(literals,offset)
    packet.writeUInt32BE(match,offset+4)
    packet.writeUInt32BE(count,offset+8)
    next.copy(packet,offset+12,start,start+literals)
    offset+=12+literals
  }
  return packet
}

// The caller supplies an authenticated scope. Single slot per Hub, no
// credential retained, no attacker-controlled map or unbounded version list.
export function snapshotDeltas() {
  let prior,expiry
  return (scope,version,requested,bytes)=>{
    if (!scope || !eligible(bytes)) return
    const base=prior
    prior={scope,version,bytes}
    clearTimeout(expiry)
    expiry=setTimeout(()=>{prior=undefined},30000)
    expiry.unref()
    if (base?.scope===scope && base.version===requested && version!==requested)
      return encodeDelta(base.bytes,base.version,bytes)
  }
}
