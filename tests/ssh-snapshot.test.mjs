import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import childProcess from 'node:child_process'
import {EventEmitter} from 'node:events'
import {createHash} from 'node:crypto'
import {brotliCompressSync,gzipSync} from 'node:zlib'
import {createSnapshotReader} from '../context-dock-plugin/src/ssh-snapshot.mjs'
import {callRemoteHubIfEnabled,stopEmbeddedRemoteWorker} from '../context-dock-plugin/src/remote-hub-bridge.mjs'

const sha=v=>createHash('sha256').update(v).digest('hex')
const cfg={enabled:true,hubUrl:'https://example.invalid/hub',workerId:'device',token:'fixture-bearer'}
const envelope=JSON.stringify({ok:true,output:{pages:[{id:'fixture'}]}})
const header='X-MindFlow-Snapshot'

function fixture(t,mode='br') {
  const dir=fs.mkdtempSync('/tmp/mf-fixture-')
  const env={...process.env},requests=[],spawns=[],servers=[]
  const config={binding:sha(JSON.stringify([cfg.hubUrl,cfg.workerId,cfg.token])),
    host:'10.0.0.1',port:12345,identity:'/fixture/id',user:'fixture',hostKey:'ssh-ed25519 '+'A'.repeat(68)}
  const file=dir+'/pin'
  fs.writeFileSync(file,JSON.stringify(config),{mode:0o600})
  fs.writeFileSync(dir+'/remote-hub.json',JSON.stringify(cfg))
  process.env.MINDFLOW_SNAPSHOT_SSH=file
  process.env.MINDFLOW_SNAPSHOT_SSH_SHA256=sha(fs.readFileSync(file))
  // Disable the unrelated embedded worker before discovery or registration.
  process.env.MINDFLOW_WORKER_PROJECTS='invalid fixture'
  const reader=createSnapshotReader(250)
  t.after(()=>{
    reader.close()
    stopEmbeddedRemoteWorker()
    for (const server of servers) { server.closeAllConnections();server.close() }
    for (const k of ['MINDFLOW_SNAPSHOT_SSH','MINDFLOW_SNAPSHOT_SSH_SHA256','MINDFLOW_WORKER_PROJECTS']) {
      if (env[k]===undefined) delete process.env[k]
      else process.env[k]=env[k]
    }
    fs.rmSync(dir,{force:true,recursive:true})
  })
  t.mock.method(childProcess,'spawn',(cmd,args,opts)=>{
    const forward=args[args.indexOf('-L')+1]
    const socket=forward.split(':')[0]
    const known=args.find(a=>a.startsWith('-oUserKnownHostsFile=')).split('=')[1]
    spawns.push({cmd,args,opts,forward,known:fs.readFileSync(known,'utf8'),mode:fs.statSync(socket.slice(0,socket.lastIndexOf('/'))).mode&511})
    const server=http.createServer(async(req,res)=>{
      let text=''
      for await (const part of req) text+=part
      requests.push({method:req.method,url:req.url,headers:req.headers,text})
      if (req.method==='GET') return res.end(JSON.stringify({ok:true,service:mode==='wrong'?'other':'mindflow-hub'}))
      if (mode==='stall') {res.write(' ');return}
      if (mode==='redirect') return res.writeHead(302,{location:'https://other.invalid'}).end()
      if (req.headers['x-mindflow-snapshot']===sha(envelope))
        return res.writeHead(204,{[header]:sha(envelope)}).end()
      res.setHeader(header,mode==='corrupt'?'a'.repeat(64):sha(envelope))
      res.setHeader('Content-Encoding',mode==='gzip'?'gzip':'br')
      res.end(mode==='gzip'?gzipSync(envelope):brotliCompressSync(envelope))
    }).listen(socket)
    servers.push(server)
    return Object.assign(new EventEmitter(),{exitCode:null,kill:()=>server.close(),unref(){}})
  })
  return {dir,config,requests,spawns,file,reader}
}

test('only local Dashboard empty snapshots negotiate compressed, authenticated SSH reads and 204',async t=>{
  const {dir,config,requests,spawns}=fixture(t)
  const calls=[]
  t.mock.method(globalThis,'fetch',async(url,o)=>{
    calls.push({url,...JSON.parse(o.body)})
    return new Response(envelope)
  })
  const read=(input={},extra={localDashboard:true},name='getSnapshot')=>
    callRemoteHubIfEnabled(dir,'mindflow.'+name,input,extra)
  const view=await read()
  view.pages.length=0
  assert.equal((await read()).pages[0].id,'fixture')
  assert.equal(calls.length,0)
  assert.equal(spawns.length,1)
  const ssh=spawns[0]
  assert.equal(ssh.cmd,'/usr/bin/ssh')
  assert.equal(ssh.mode,0o700)
  assert.match(ssh.forward,/^\/tmp\/mf-snap-[^/]+\/s:127\.0\.0\.1:12345$/)
  assert.equal(ssh.known,'snapshot '+config.hostKey+'\n')
  assert.ok(ssh.args.includes('-oStrictHostKeyChecking=yes'))
  assert.ok(!JSON.stringify(ssh).includes(cfg.token))
  assert.equal(requests[0].headers.authorization,undefined)
  for (const req of requests.slice(1)) {
    assert.equal(req.url,'/hub/api/request')
    assert.equal(req.headers['x-original-uri'],req.url)
    assert.equal(req.headers.authorization,'Bearer '+cfg.token)
    assert.equal(req.headers['accept-encoding'],'br, gzip')
    assert.deepEqual(JSON.parse(req.text),{name:'mindflow.getSnapshot',input:{}})
  }
  assert.equal(requests[2].headers['x-mindflow-snapshot'],sha(envelope))
  for (const input of [{forceCatalog:true},{refreshDirect:true},{host:'device'},[]]) await read(input)
  for (const scope of [{},{localDashboard:false},{localDashboard:true,clientOnly:true},{localDashboard:true,workerHub:cfg}]) await read({},scope)
  await read({op:'selectNode'},undefined,'mutate')
  assert.equal(requests.length,3)
  assert.equal(calls.length,9)
  assert.equal(calls.filter(c=>c.name==='mindflow.mutate').length,1)
  assert.ok(calls.every(c=>c.url===cfg.hubUrl+'/api/request'))
})

test('changed URL, worker, credential, binding bytes or permissions cannot start SSH',async t=>{
  const {reader,file,spawns}=fixture(t)
  for (const patch of [{hubUrl:'https://other.invalid/hub'},{workerId:'other'},{token:'other'}])
    assert.equal(await reader.read({...cfg,...patch},'v1'),undefined)
  fs.chmodSync(file,0o644)
  assert.equal(await reader.read(cfg,'v1'),undefined)
  fs.chmodSync(file,0o600)
  fs.appendFileSync(file,' ')
  assert.equal(await reader.read(cfg,'v1'),undefined)
  assert.equal(spawns.length,0)
})

for (const mode of ['wrong','redirect','corrupt','stall','gzip']) test('private transport '+mode,async t=>{
  const {reader,requests,spawns}=fixture(t,mode)
  const res=await reader.read(cfg,'v1')
  if (mode==='gzip') return assert.equal(await res.text(),envelope)
  assert.equal(res,undefined)
  if (mode==='wrong') assert.equal(requests.length,1)
  assert.equal(await reader.read(cfg,'v1'),undefined)
  assert.equal(spawns.length,1)
})

test('failed ingress returns to the original authenticated HTTPS request once',async t=>{
  const {dir,requests}=fixture(t,'redirect')
  const calls=[]
  t.mock.method(globalThis,'fetch',async(url,o)=>{
    calls.push([url,o.headers.Authorization,o.redirect,o.body])
    return new Response(envelope)
  })
  await callRemoteHubIfEnabled(dir,'mindflow.getSnapshot',{},{localDashboard:true})
  assert.equal(requests.length,2)
  assert.deepEqual(calls,[[cfg.hubUrl+'/api/request','Bearer '+cfg.token,'error',requests[1].text]])
})

test('concurrent reads share one verified tunnel and revocation disables further access',async t=>{
  const {reader,requests,spawns,file}=fixture(t)
  const replies=await Promise.all([reader.read(cfg,'v1'),reader.read(cfg,'v1')])
  assert.deepEqual(await Promise.all(replies.map(r=>r.text())),[envelope,envelope])
  assert.equal(spawns.length,1)
  assert.deepEqual(requests.map(r=>r.method),['GET','POST','POST'])
  fs.unlinkSync(file)
  assert.equal(await reader.read(cfg,'v1'),undefined)
  assert.equal(requests.length,3)
  assert.equal(fs.existsSync(spawns[0].forward.split(':')[0]),false)
})
