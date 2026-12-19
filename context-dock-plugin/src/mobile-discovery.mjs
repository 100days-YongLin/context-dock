import dgram from 'node:dgram'
import os from 'node:os'
import {isIPv4} from 'node:net'
import {randomBytes} from 'node:crypto'

const group='239.255.42.90', discoveryPort=41960
const interval=3000, lifetime=4*interval, maxDevices=64
const ipv4=ip=>ip.split('.').reduce((n,b)=>n*256+Number(b),0)
const privateIp=ip=>isIPv4(ip) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip)
const validId=id=>typeof id==='string' && /^[0-9a-f]{32}$/.test(id)
const decoder=new TextDecoder('utf-8',{fatal:true})

function phoneLabel(value) {
  const safe=value.replace(/[\p{C}\s<>&"'`]+/gu,' ').trim()
  return [...safe].slice(0,48).join('').trim() || 'Android'
}

// The gateway selects the adapter. Never trust an address or port in the JSON.
function subnet(address) {
  if (!privateIp(address)) return
  const matches=[],local=new Set()
  for (const [name,rows] of Object.entries(os.networkInterfaces())) {
    for (const row of rows || []) {
      local.add(row.address)
      if (!row.internal && row.address===address) matches.push({name,mask:row.netmask})
    }
  }
  if (matches.length!==1 || !isIPv4(matches[0].mask)) return
  const {name,mask}=matches[0]
  const bits=ipv4(mask), hosts=0xffffffff-bits
  if (hosts<3 || (hosts & (hosts+1))!==0) return
  const network=(ipv4(address)&bits)>>>0, last=network+hosts
  const dotted=n=>[24,16,8,0].map(shift=>(n>>>shift)&255).join('.')
  const broadcast=dotted(last)
  if (!privateIp(dotted(network)) || !privateIp(broadcast) || ipv4(address)===network || ipv4(address)===last) return
  return {name,mask,broadcast,allows(ip) {
    if (!privateIp(ip) || local.has(ip)) return false
    const n=ipv4(ip)
    return n>network && n<last
  }}
}

export async function startDiscovery({address,port,fp}) {
  const id=randomBytes(16).toString('hex')
  const devices=new Map(),sockets=[]
  let stopped=false,timer,problem='',target='',until=0
  function stop() {
    if (stopped) return
    stopped=true
    clearInterval(timer)
    target=''
    devices.clear()
    for (const socket of sockets) {
      try { socket.close() } catch {} // bind may have failed
    }
  }
  function fail(message) {
    if (!stopped) problem=message
    stop()
  }
  function expire(now) {
    for (const [key,device] of devices) if (now>=device.expires) devices.delete(key)
    if (now>=until || !devices.has(target)) target=''
  }
  const api={stop,error:()=>problem,
    nearby(ip) {
      expire(Date.now())
      return [...devices.values()].filter(d=>ip===undefined || d.address===ip).map(({id,name})=>({id,name}))
    },
    matches(key,ip) {
      expire(Date.now())
      return devices.has(key) && devices.get(key).address===ip
    },
    invited() { expire(Date.now()); return target },
    invite(key) {
      const now=Date.now()
      expire(now)
      if (!devices.has(key)) return false
      if (target===key) return true
      target=key
      until=now+lifetime
      announce()
      return !stopped
    }
  }

  async function bind(ip,number) {
    const socket=dgram.createSocket({type:'udp4',reuseAddr:number!==0})
    sockets.push(socket)
    socket.on('error',()=>fail('局域网发现不可用，请检查本地网络权限和 UDP 端口'))
    await new Promise((resolve,reject)=>{
      socket.once('error',reject)
      socket.bind(number,ip,()=>{
        socket.off('error',reject)
        resolve()
      })
    })
    socket.unref()
    return socket
  }

  let lan,tx
  const routes=[]
  const unavailable='无法发送发现公告，请检查本地网络权限和 Wi-Fi 连接'
  function announce(peer,includeRoutes=true) {
    if (stopped) return
    let current
    try { current=subnet(address) } catch {}
    if (!current || current.name!==lan.name || current.mask!==lan.mask) {
      fail('局域网接口已变化，请重新开启手机连接')
      return
    }
    expire(Date.now())
    const invitedIp=devices.get(target)?.address
    const invite=target && (!peer || peer===invitedIp)
    const packet=Buffer.from(JSON.stringify({v:1,app:'mindflow',kind:'desktop',id,
      name:'MindFlow Mac',port,fp,...(invite && {invite:target})}))
    const destinations=includeRoutes?[...routes]:[]
    // Periodic announcements repeat a live invitation. A received probe can
    // only add its own source, never another phone's address or source port.
    const ip=peer ?? invitedIp
    if (ip && current.allows(ip)) destinations.push(ip)
    if (!destinations.length) return
    let left=destinations.length,success=false
    function sent(err) {
      if (stopped) return
      if (!err) success=true
      if (--left===0) problem=success?'':unavailable
    }
    for (const destination of destinations) {
      try { tx.send(packet,discoveryPort,destination,sent) } catch (error) { sent(error) }
    }
  }

  const replied=new Map()
  let respondAt=0,resetAt=0,count=0,replies=0
  function receive(packet,remote) {
    if (stopped || packet.length>1024 || !lan.allows(remote.address)) return
    const now=Date.now()
    if (now>=resetAt) {
      resetAt=now+1000
      count=replies=0
      for (const [ip,until] of replied) if (now>=until) replied.delete(ip)
    }
    if (++count>128) return
    let phone
    try { phone=JSON.parse(decoder.decode(packet)) } catch { return }
    if (phone?.v!==1 || phone.app!=='mindflow' || phone.kind!=='android' ||
        !validId(phone.id) || phone.id===id || typeof phone.name!=='string' || !phone.name.trim()) return
    expire(now)
    const prior=devices.get(phone.id)
    if (prior ? prior.address!==remote.address : devices.size>=maxDevices) return
    devices.set(phone.id,{id:phone.id,name:phoneLabel(phone.name),address:remote.address,expires:now+lifetime})
    // A known phone may need another unicast after loss. Charge by IP
    // rather than the rotating device ID and bound the aggregate send rate.
    if (replies>=8 || now<(replied.get(remote.address) ?? 0)) return
    replies++
    replied.set(remote.address,now+1500)
    const announceNew=!prior && !target && now>=respondAt
    if (announceNew) respondAt=now+1000
    announce(remote.address,announceNew)
  }

  try {
    lan=subnet(address)
    if (!lan || !Number.isInteger(port) || port<1 || port>65535 ||
        typeof fp!=='string' || !/^[0-9a-f]{64}$/.test(fp)) {
      fail('请检查局域网地址、HTTPS 端口和证书指纹')
      return api
    }
    // Group and subnet broadcasts need a wildcard listener. Pin outbound
    // packets separately so a VPN or another default route cannot pick the IP.
    const rx=await bind('0.0.0.0',discoveryPort)
    tx=await bind(address,0)
    tx.setTTL(1)
    try {
      rx.addMembership(group,address)
      tx.setMulticastInterface(address)
      tx.setMulticastTTL(1)
      routes.push(group)
    } catch {} // Broadcast can still work without multicast membership.
    try { tx.setBroadcast(true); routes.push(lan.broadcast) } catch {}
    if (!routes.length) problem='多播和广播不可用，请在手机上输入本机局域网 IP'
    if (!stopped) {
      rx.on('message',receive)
      timer=setInterval(announce,interval)
      timer.unref?.()
      announce()
    }
  } catch { fail('局域网发现启动失败，请检查网卡、网络权限和 UDP 端口') }
  return api
}
