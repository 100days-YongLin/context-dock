import test from 'node:test'
import assert from 'node:assert/strict'
import https from 'node:https'
import os from 'node:os'
import dgram from 'node:dgram'
import {EventEmitter} from 'node:events'
import tls from 'node:tls'
import {once} from 'node:events'
import {createHash,X509Certificate} from 'node:crypto'
import {createMobileGateway} from '../context-dock-plugin/src/mobile-gateway.mjs'

const address='192.168.31.2',pageId='private-canvas'
const start={op:'start',mode:'android',trustedLan:true,pageId}
const phone={id:'a'.repeat(32),name:'Pixel 9'}
const other={id:'b'.repeat(32),name:'Phone'}
const android={op:'android',...phone}
const snapshot={name:'mindflow.getSnapshot',input:{}}
const proof=r=>r.cookies.at(-1)?.split(';')[0]

// Read only the public leaf on the first loopback handshake. All HTTP traffic
// below trusts exactly that leaf after comparing its advertised DER digest.
async function pin(port,fp) {
  const socket=tls.connect({host:'127.0.0.1',port,rejectUnauthorized:false})
  try {
    await once(socket,'secureConnect')
    const raw=socket.getPeerCertificate().raw
    assert.equal(createHash('sha256').update(raw).digest('hex'),fp)
    const leaf=new X509Certificate(raw)
    assert.equal(leaf.checkIP(address),address)
    assert.equal(leaf.ca,false)
    assert.ok(leaf.verify(leaf.publicKey))
    return leaf.toString()
  } finally { socket.destroy() }
}

function fixture(t,overrides={}) {
  let time=Date.now(),invited='',ca
  const f={stopped:0,nearby:[{...phone,private:'sensitive'},other],scope:{vault:'fixture'},source:'127.0.0.1'}
  const gateway=createMobileGateway({
    addresses:()=>[{address}],scope:()=>f.scope,now:()=>time,
    listen:(server,ip)=>{
      assert.equal(ip,address)
      f.server=server
      server.prependListener('request',req=>{
        if (f.simulatedAddress) Object.defineProperty(req.socket,'remoteAddress',{value:f.simulatedAddress})
      })
      server.listen(0,'127.0.0.1')
    },
    dispatch:async name=>{
      assert.equal(name,snapshot.name)
      return {pages:[{id:pageId,title:'private',nodes:[]},{id:'other',title:'sensitive',nodes:[]}]}
    },
    html:()=>{throw Error('web only')},tls:()=>{throw Error('web only')},
    startDiscovery:async options=>{
      f.options=options
      return {stop(){f.stopped++},nearby:source=>!source || source===f.source?f.nearby:[],
        matches:(id,ip)=>!f.mismatch && f.source===ip && f.nearby.some(row=>row.id===id),
        invite:id=>{invited=id;return true},invited:()=>invited,error:()=>f.error || ''}
    },...overrides
  })
  t.after(gateway.stop)
  f.manage=gateway.manage
  f.status=()=>gateway.manage({op:'status'})
  f.advance=ms=>{time+=ms}
  f.open=async()=>{
    const state=await gateway.manage(start)
    ca=await pin(f.server.address().port,state.fp)
    return state
  }
  f.send=(path,body,cookie='',headers={})=>new Promise((resolve,reject)=>{
    const port=f.server.address().port,host=address+':'+port
    const req=https.request({hostname:'127.0.0.1',port,path,agent:false,ca,method:body?'POST':'GET',
      signal:AbortSignal.timeout(4000),checkServerIdentity:(_,cert)=>tls.checkServerIdentity(address,cert),
      headers:{host,origin:'https://'+host,'content-type':'application/json',cookie,...headers}},res=>{
      let raw=''
      res.on('data',part=>{raw+=part})
      res.on('end',()=>{
        // LanTransport reads one fixed-size response on each TLS connection.
        assert.equal(Number(res.headers['content-length']),Buffer.byteLength(raw))
        assert.equal(res.headers['transfer-encoding'],undefined)
        const body=JSON.parse(raw)
        assert.ok(!raw.includes(address))
        assert.equal(Object.hasOwn(body,'address'),false)
        resolve({raw,status:res.statusCode,body,cookies:res.headers['set-cookie'] || []})
      })
    })
    req.on('error',reject)
    req.end(JSON.stringify(body))
  })
  f.claim=()=>f.send('/pair',android)
  f.poll=(r,cookie=proof(r))=>f.send('/pair',{op:'poll',id:r.body.id},cookie)
  return f
}

test('desktop reports the selected interface only while the gateway is open',async t=>{
  const f=fixture(t,{addresses:()=>[{address:'10.0.0.1'},{address}]})
  assert.equal((await f.status()).address,'')
  assert.equal((await f.manage({...start,address})).address,address)
  assert.equal((await f.status()).address,address)
  assert.equal((await f.manage({op:'stop'})).address,'')
})

test('Android gateway advertises only the pinned endpoint and gates claims on discovery and invitation',async t=>{
  const f=fixture(t)
  for (const invalid of [{mode:'other'},{trustedLan:false},{address:'0.0.0.0'},{pageId:'absent'}])
    await assert.rejects(f.manage({...start,...invalid}))
  const state=await f.open()
  assert.equal(state.mode,'android')
  assert.equal(state.address,address)
  assert.equal(state.url,'')
  assert.equal(state.warning,'')
  assert.match(state.fp,/^[0-9a-f]{64}$/)
  assert.deepEqual(state.nearby,[phone,other])
  assert.deepEqual(f.options,{address,port:f.server.address().port,fp:state.fp,name:'MindFlow Mac'})
  for (const r of [await f.send('/'),await f.send('/api/request',snapshot),
    await f.send('/pair',{op:'claim'}),await f.send('/pair',{...android,id:'d'.repeat(32)}),
    await f.send('/pair',{...android,address}),await f.send('/pair',android,'',{origin:'https://other.invalid'}),
    await f.send('/pair',android,'',{'x-forwarded-for':address})]) {
    assert.ok(r.status>=400)
    assert.deepEqual(r.cookies,[])
    assert.doesNotMatch(r.raw,/private|sensitive|<html>/)
  }
  f.mismatch=true
  assert.equal((await f.claim()).status,403)
  f.mismatch=false
  f.source='192.168.31.77'
  assert.equal((await f.claim()).status,403)
  f.source='127.0.0.1'
  await assert.rejects(f.manage({op:'invite',id:'c'.repeat(32)}))
  assert.equal((await f.manage({op:'invite',id:phone.id})).invite,phone.id)
  assert.equal((await f.send('/pair',{op:'android',...other})).status,403)
  f.nearby=[]
  assert.equal((await f.claim()).status,403)
  f.error='发现暂不可用'
  assert.equal((await f.status()).discoveryError,f.error)
})

test('only the claimant collects approval once, reconnects with the original deadline and stays on one canvas',async t=>{
  const f=fixture(t)
  const state=await f.open()
  const r=await f.claim()
  const {id,code}=r.body
  assert.equal(r.status,200)
  assert.notEqual(id,phone.id)
  assert.match(code,/^\d{6}$/)
  assert.equal(r.cookies.length,1)
  assert.match(r.cookies[0],/^mf_claim=.*HttpOnly; SameSite=Strict; Path=\/pair; Max-Age=120; Secure$/)
  assert.deepEqual((await f.manage(start)).pending,{id,code,name:phone.name})
  assert.equal((await f.status()).fp,state.fp)
  assert.equal((await f.claim()).status,409)
  assert.equal((await f.send('/pair',{op:'android',...other})).status,409)
  assert.deepEqual((await f.send('/pair',android,proof(r))).body,r.body)
  await assert.rejects(f.manage({op:'invite',id:other.id}))
  await assert.rejects(f.manage({op:'approve',id:phone.id}))
  assert.equal((await f.poll(r)).body.state,'pending')
  assert.equal((await f.send('/api/request',snapshot,proof(r))).status,401)
  const approved=await f.manage({op:'approve',id})
  assert.equal(approved.pending,null)
  assert.equal(approved.devices.length,1)
  assert.equal(approved.devices[0].id,id)
  assert.match(approved.devices[0].label,/等待手机领取/)
  assert.equal((await f.claim()).status,409)
  const denied=await f.poll(r,'mf_claim=wrong')
  assert.equal(denied.status,401)
  assert.deepEqual(denied.cookies,[])
  f.advance(5000)
  f.simulatedAddress='192.168.31.9'
  const wrongSource=await f.poll(r)
  assert.equal(wrongSource.status,401)
  assert.deepEqual(wrongSource.cookies,[])
  f.simulatedAddress=''
  const grant=await f.poll(r)
  assert.equal(grant.body.remainingMs,895000)
  assert.equal(grant.body.state,'approved')
  assert.equal(grant.body.expiresAt,approved.devices[0].expiresAt)
  const connected=await f.status()
  assert.equal(connected.address,address)
  assert.deepEqual(connected.devices,[{id,label:phone.name+' · '+code.slice(-4),expiresAt:grant.body.expiresAt}])
  assert.match(grant.cookies[1],/^mf_mobile=.*HttpOnly; SameSite=Strict; Path=\/api\/request; Max-Age=895; Secure$/)
  assert.equal((await f.poll(r)).status,401)
  const cookie=proof(grant)
  f.simulatedAddress='192.168.31.9'
  assert.equal((await f.send('/api/request',snapshot,cookie)).status,401)
  f.simulatedAddress=''
  for (const ms of [0,60000,60000]) {
    f.advance(ms)
    const res=await f.send('/api/request',snapshot,cookie)
    assert.equal(res.status,200)
    assert.equal(res.body.expiresAt,grant.body.expiresAt)
    assert.deepEqual(res.body.output.pages.map(p=>p.id),[pageId])
    assert.deepEqual(res.cookies,[])
  }
  assert.equal((await f.send('/api/request',{...snapshot,input:{pageId:'other'}},cookie)).status,403)
  await f.manage({op:'revoke',id})
  assert.equal((await f.send('/api/request',snapshot,cookie)).status,401)
})

test('Android retries after rejection, stale claims and missed approvals without leaking the next grant',async t=>{
  const f=fixture(t)
  await f.open()
  const rejected=await f.claim()
  await f.manage({op:'reject',id:rejected.body.id})
  const no=await f.poll(rejected)
  assert.equal(no.body.state,'rejected')
  assert.ok(!no.cookies.some(s=>s.startsWith('mf_mobile=')))
  const cancelled=await f.claim()
  const approved=await f.manage({op:'approve',id:cancelled.body.id})
  assert.equal(approved.devices[0].id,cancelled.body.id)
  await f.manage({op:'revoke',id:cancelled.body.id})
  const revoked=await f.poll(cancelled)
  assert.equal(revoked.status,401)
  assert.deepEqual(revoked.cookies,[])
  const stale=await f.claim()
  f.advance(120001)
  assert.equal((await f.status()).pending,null)
  await assert.rejects(f.manage({op:'approve',id:stale.body.id}))
  const missed=await f.claim()
  await f.manage({op:'approve',id:missed.body.id})
  f.advance(15001)
  const next=await f.claim()
  assert.equal(next.status,200)
  assert.equal((await f.poll(missed)).status,401)
  await f.manage({op:'approve',id:next.body.id})
  const grant=await f.poll(next)
  assert.equal(grant.body.remainingMs,900000)
  f.advance(899999)
  assert.equal((await f.send('/api/request',snapshot,proof(grant))).body.remainingMs,1)
  f.advance(1)
  assert.equal((await f.send('/api/request',snapshot,proof(grant))).status,401)
  const expired=await f.status()
  assert.equal(expired.running,false)
  assert.equal(expired.address,'')
  assert.deepEqual(expired.devices,[])
  assert.equal(f.server.listening,false)
  assert.equal(f.stopped,1)
})

test('switching between Android and QR closes the old listener and rotates certificate and authorization',async t=>{
  const f=fixture(t,{html:()=>'<html>web</html>',tls:()=>null})
  const first=await f.open(),old=f.server
  const claim=await f.claim()
  await f.manage({op:'approve',id:claim.body.id})
  const grant=await f.poll(claim)
  const web=await f.manage({...start,mode:'web'})
  assert.equal(old.listening,false)
  assert.equal(f.stopped,1)
  assert.equal(web.mode,'web')
  assert.equal(web.address,address)
  assert.match(web.url,/^http:.*\/#/)
  assert.equal(web.fp,'')
  await assert.rejects(f.manage({op:'invite',id:phone.id}))
  const again=await f.open()
  assert.notEqual(again.fp,first.fp)
  assert.equal((await f.send('/api/request',snapshot,proof(grant))).status,401)
  assert.equal((await f.send('/pair',{op:'claim',ticket:new URL(web.url).hash.slice(1)})).status,403)
  await f.manage({op:'stop'})
  assert.equal(f.stopped,2)
})

test('unavailable Android discovery never falls back to web or accepts a claim',async t=>{
  const f=fixture(t,{startDiscovery:async()=>{throw Error('private error')}})
  const state=await f.open()
  assert.match(state.discoveryError,/发现/)
  assert.doesNotMatch(state.discoveryError,/private/)
  assert.equal((await f.claim()).status,410)
  assert.equal((await f.send('/')).status,404)
})

test('real discovery and gateway agree on UDP source, HTTPS endpoint and invitation',async t=>{
  const sockets=[],packets=[]
  t.mock.method(os,'networkInterfaces',()=>({en0:[{address,netmask:'255.255.255.0',internal:false}]}))
  // Simulate the datagram transport only. Never bind UDP or expose a LAN port.
  t.mock.method(dgram,'createSocket',()=>{
    const socket=Object.assign(new EventEmitter(),{
      bind(port,ip,ready){ready()},close(){this.closed=true},unref(){},
      setTTL(){},addMembership(){},setMulticastInterface(){},setMulticastTTL(){},setBroadcast(){},
      send(data,port,ip,done){packets.push(JSON.parse(data));done()}
    })
    sockets.push(socket)
    return socket
  })
  const f=fixture(t,{startDiscovery:undefined})
  const state=await f.open()
  const [rx]=sockets
  const beacon={v:1,app:'mindflow',kind:'android',...phone}
  rx.emit('message',Buffer.from(JSON.stringify(beacon)),{address:'192.168.31.29'})
  await f.manage({op:'invite',id:phone.id})
  const last=packets.at(-1)
  assert.deepEqual(last,{v:1,app:'mindflow',kind:'desktop',id:last.id,name:'MindFlow Mac',
    port:f.server.address().port,fp:state.fp,invite:phone.id})
  f.simulatedAddress='192.168.31.28'
  assert.equal((await f.claim()).status,403)
  f.simulatedAddress='192.168.31.29'
  const result=await f.claim()
  assert.equal(result.status,200)
  assert.equal((await f.status()).pending.name,phone.name)
  await f.manage({op:'approve',id:result.body.id})
  assert.equal((await f.poll(result)).body.state,'approved')
  for (const packet of packets) {
    assert.equal(Object.hasOwn(packet,'address'),false)
    assert.ok(!JSON.stringify(packet).includes(address))
  }
  const port=f.server.address().port
  const closed=once(f.server,'close')
  const stopped=await f.manage({op:'stop'})
  await closed
  assert.equal(stopped.address,'')
  assert.equal(stopped.running,false)
  assert.deepEqual(stopped.devices,[])
  assert.equal(f.server.listening,false)
  await assert.rejects(pin(port,state.fp),{code:'ECONNREFUSED'})
  assert.ok(sockets.every(s=>s.closed))
})
