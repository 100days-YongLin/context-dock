import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import os from 'node:os'
import dgram from 'node:dgram'
import {startDiscovery} from '../context-dock-plugin/src/mobile-discovery.mjs'

const address='192.168.53.21',port=41771,fp='ab'.repeat(32)
const options={address,port,fp,name:'MindFlow Mac'}
const phone={v:1,app:'mindflow',kind:'android',id:'1'.repeat(32),name:'手机 1'}
const ip='192.168.52.15',group='239.255.42.90',broadcast='192.168.53.255'
async function setup(t,config={},overrides={}) {
  const sockets=[],out=[]
  const interfaces={en0:[{address,netmask:'255.255.254.0',internal:false}]}
  t.mock.timers.enable({apis:['Date','setInterval'],now:50000})
  t.mock.method(os,'networkInterfaces',()=>interfaces)
  class Socket extends EventEmitter {
    bind(number,host,ready) {
      this.bound=[number,host]
      if (config.failBind===sockets.length) this.emit('error',Error('private socket detail'))
      else ready()
    }
    unref() { this.unreferenced=true }
    close() { this.closed=(this.closed || 0)+1 }
    addMembership(...args) {
      if (config.noMulticast) throw Error('no multicast')
      this.membership=args
    }
    setMulticastInterface(ip) { this.multicastInterface=ip }
    setMulticastTTL(value) { this.multicastTTL=value }
    setTTL(value) { this.ttl=value }
    setBroadcast(value) {
      if (config.noBroadcast) throw Error('no broadcast')
      this.broadcast=value
    }
    send(bytes,number,host,done) {
      const raw=bytes.toString('utf8')
      out.push({host,number,raw,body:JSON.parse(raw)})
      done(config.failSend?Error('private details'):null)
    }
  }
  t.mock.method(dgram,'createSocket',opts=>{
    const socket=new Socket()
    socket.opts=opts
    sockets.push(socket)
    return socket
  })
  const service=await startDiscovery({...options,...overrides})
  t.after(()=>service.stop())
  const [rx,tx]=sockets
  const receive=(data=phone,source=ip)=>rx.emit('message',Buffer.isBuffer(data)?data:Buffer.from(JSON.stringify(data)),
    {address:source,port:50123})
  return {rx,tx,service,out,receive,interfaces,sockets,tick:ms=>t.mock.timers.tick(ms)}
}

test('desktop announces only public discovery fields on the selected interface and directed broadcast',async t=>{
  const {rx,tx,service,out,tick}=await setup(t,{}, {name:'private hostname',ticket:'private',pageId:'secret',cookie:'session'})
  assert.equal(service.error(),'')
  assert.deepEqual(rx.bound,[41960,'0.0.0.0'])
  assert.deepEqual(rx.membership,[group,address])
  assert.deepEqual(tx.bound,[0,address])
  assert.equal(tx.multicastInterface,address)
  assert.equal(tx.ttl,1)
  assert.equal(tx.multicastTTL,1)
  assert.equal(tx.broadcast,true)
  assert.ok(rx.unreferenced && tx.unreferenced)
  assert.deepEqual(out.map(s=>s.host),[group,broadcast])
  const {id}=out[0].body
  assert.match(id,/^[a-f0-9]{32}$/)
  tick(3000)
  assert.equal(out.length,4)
  for (const s of out) {
    assert.equal(s.number,41960)
    assert.equal(s.raw,JSON.stringify(s.body))
    assert.deepEqual(s.body,{v:1,app:'mindflow',kind:'desktop',id,name:'MindFlow Mac',port,fp})
  }
})

test('source matching, deduplication, targeted invitations and independent expiration',async t=>{
  const {service,receive,out,tick}=await setup(t)
  assert.equal(service.invite(phone.id),false)
  receive({...phone,address:'10.0.0.1',name:'  Pixel\n\u202e<8>  '})
  assert.deepEqual(out.map(s=>s.host),[group,broadcast,group,broadcast,ip])
  assert.deepEqual(service.nearby(),[{id:phone.id,name:'Pixel 8'}])
  assert.deepEqual(service.nearby('10.0.0.1'),[])
  assert.equal(service.matches(phone.id,ip),true)
  receive({...phone,name:'forged'},'192.168.53.22')
  assert.equal(service.matches(phone.id,'192.168.53.22'),false)
  for (let i=0;i<20;i++) receive()
  assert.equal(out.length,5)
  assert.deepEqual(service.nearby(ip),[{id:phone.id,name:phone.name}])
  assert.ok(service.invite(phone.id))
  assert.equal(service.invited(),phone.id)
  assert.equal(out.at(-1).body.invite,phone.id)
  assert.ok(service.invite(phone.id))
  assert.equal(out.length,8)
  assert.deepEqual(out.slice(-3).map(s=>s.host),[group,broadcast,ip])
  assert.equal(out.at(-1).number,41960)
  tick(9000)
  assert.equal(out.at(-1).host,ip)
  assert.equal(out.at(-1).body.invite,phone.id)
  receive()
  tick(3000)
  assert.equal(service.invited(),'')
  assert.ok(!('invite' in out.at(-1).body))
  assert.equal(service.nearby().length,1)
  assert.ok(service.invite(phone.id))
  tick(9000)
  assert.deepEqual(service.nearby(),[])
  assert.equal(service.invited(),'')
  assert.equal(service.invite(phone.id),false)
})

test('wrong networks, self, malformed packets, reflection and flood cannot trigger unbounded replies',async t=>{
  const {service,out,receive,tick}=await setup(t)
  for (const source of [address,'192.168.52.0',broadcast,'192.168.51.254','192.168.54.1','127.0.0.1','::1','10.0.0.1'])
    receive(phone,source)
  for (const data of [null,{},out[0].body,Buffer.alloc(1025),Buffer.from('{'),
    Buffer.from(JSON.stringify(phone).replace(phone.name,'\xff'),'latin1'),
    ...[{v:'1'},{kind:'desktop'},{app:'other'},{id:'F'.repeat(32)},{name:42},{name:'  '},{id:out[0].body.id}].map(x=>({...phone,...x}))])
    receive(data)
  assert.equal(out.length,2)
  assert.deepEqual(service.nearby(),[])
  for (let i=1;i<=500;i++) receive({...phone,id:i.toString(16).padStart(32,'0'),name:'🔆'.repeat(80)},'192.168.52.'+(i%250+1))
  assert.equal(service.nearby().length,64)
  assert.equal([...service.nearby()[0].name].length,48)
  assert.equal(out.length,4+8)
  assert.ok(out.every(s=>s.number===41960))
  tick(12000)
  assert.equal(service.nearby().length,0)
})

test('stop closes both sockets once and late input cannot restart discovery',async t=>{
  const {service,receive,sockets,out,tick}=await setup(t)
  receive()
  service.invite(phone.id)
  const count=out.length
  service.stop()
  service.stop()
  receive()
  tick(60000)
  assert.equal(out.length,count)
  assert.deepEqual(sockets.map(s=>s.closed),[1,1])
  assert.equal(service.invited(),'')
  assert.deepEqual(service.nearby(),[])
})

test('interface change stops announcements before sending over a different network',async t=>{
  const {interfaces,service,receive,sockets,out,tick}=await setup(t)
  receive()
  const count=out.length
  interfaces.en0[0].netmask='255.255.255.0'
  tick(3000)
  assert.equal(out.length,count)
  assert.equal(service.nearby().length,0)
  assert.deepEqual(sockets.map(s=>s.closed),[1,1])
  assert.match(service.error(),/接口/)
})

for (const [name,config,host] of [['broadcast',{noMulticast:true},broadcast],['multicast',{noBroadcast:true},group]])
  test('discovery continues via '+name+' when the other route is unavailable',async t=>{
    const {service,out}=await setup(t,config)
    assert.deepEqual(out.map(s=>s.host),[host])
    assert.equal(service.error(),'')
  })

for (const failBind of [1,2]) test('socket bind failure '+failBind+' is contained and releases all resources',async t=>{
  const {service,sockets,out}=await setup(t,{failBind})
  assert.ok(service.error())
  assert.doesNotMatch(service.error(),/private/)
  assert.ok(sockets.every(s=>s.closed===1))
  assert.equal(out.length,0)
})

test('send errors recover and asynchronous socket failure stops cleanly',async t=>{
  const config={failSend:true}
  const {service,rx,tick,sockets}=await setup(t,config)
  assert.ok(service.error())
  config.failSend=false
  tick(3000)
  assert.equal(service.error(),'')
  rx.emit('error',Error('private socket detail'))
  assert.ok(service.error())
  assert.doesNotMatch(service.error(),/private/)
  assert.deepEqual(sockets.map(s=>s.closed),[1,1])
})

test('unavailable adapter never falls back to a routable default interface',async t=>{
  const {service,sockets}=await setup(t,{}, {address:'10.1.2.3'})
  assert.equal(sockets.length,0)
  assert.ok(service.error())
})

test('repeat probes recover a lost reply at the fixed port with an IP budget independent of phone ID',async t=>{
  const {out,receive,tick}=await setup(t)
  const second='192.168.53.47'
  receive({...phone,address:second,port:1})
  const initial=out.at(-1)
  assert.equal(initial.host,ip)
  assert.equal(initial.number,41960)
  assert.deepEqual(initial.body,out[0].body)
  receive({...phone,id:'b'.repeat(32)})
  tick(1000)
  receive()
  assert.equal(out.length,5)
  receive({...phone,id:'c'.repeat(32)},second)
  assert.equal(out.at(-1).host,second)
  const count=out.length
  tick(500)
  receive()
  receive()
  assert.equal(out.length,count+1)
  assert.deepEqual(out.at(-1),initial)
})

test('manual Android probes and invitations still work without either group route',async t=>{
  const {out,receive,service,tick}=await setup(t,{noMulticast:true,noBroadcast:true})
  assert.equal(out.length,0)
  receive()
  assert.deepEqual(out.map(s=>s.host),[ip])
  assert.equal(service.error(),'')
  assert.ok(service.invite(phone.id))
  tick(3000)
  assert.equal(out.length,3)
  for (const reply of out.slice(1)) {
    assert.equal(reply.number,41960)
    assert.equal(reply.host,ip)
    assert.equal(reply.body.invite,phone.id)
  }
  tick(9000)
  const count=out.length
  tick(3000)
  assert.equal(out.length,count)
  assert.equal(service.invited(),'')
})

test('a different phone probing during an invitation gets a plain unicast only',async t=>{
  const {out,service,receive,tick}=await setup(t)
  receive()
  assert.ok(service.invite(phone.id))
  tick(2000)
  const count=out.length
  const other='192.168.52.78'
  receive({...phone,id:'c'.repeat(32)},other)
  assert.equal(out.length,count+1)
  assert.equal(out.at(-1).host,other)
  assert.ok(!('invite' in out.at(-1).body))
  receive()
  assert.equal(out.at(-1).host,ip)
  assert.equal(out.at(-1).body.invite,phone.id)
})
