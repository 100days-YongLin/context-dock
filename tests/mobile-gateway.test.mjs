import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import https from 'node:https'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {createMobileGateway,mobileAddresses} from '../context-dock-plugin/src/mobile-gateway.mjs'
import {fixtureCatalog} from './direct-device-fixture.mjs'

const address='192.168.17.12',pageId='page1'
const start={op:'start',trustedLan:true,pageId}
const token='fixture-secret-value'
const target={pageId,nodeId:'n',expectedSessionId:'sid'}
const snap={activePageId:pageId,hubConfig:{token},catalog:{private:true},pages:[
  {id:pageId,title:'One',workDir:'hidden',nodes:[
    {id:'n',title:'task',orcaSessionId:'sid',agent:'codex',runtime:'direct',inputs:[{content:'hidden'}],prompt:'hidden'},
    {id:'asset',kind:'resource',url:'hidden'},{id:'old',agent:'codex-native',orcaSessionId:'codex-native:old'}]},
  {id:'other',title:'hidden',nodes:[{id:'foreign'}]}
]}
const history={orcaSessionId:'sid',state:'working',entries:[{kind:'tool',text:'hidden'},
  {role:'assistant',text:'result',images:[{path:'hidden'}]},{role:'assistant',text:token}],
  commands:['status','help','status',123,{},'unsafe','goal args','/status','goal'],
  pendingQuestion:{id:'question',questions:[{title:'Continue?',options:[{label:'yes',secret:'hidden'}]}]}}
function request(url,route,body,overrides={},ca) {
  const headers={host:url.host,origin:url.origin,'content-type':'application/json',...overrides}
  return new Promise((resolve,reject)=>{
    const req=(ca?https:http).request({hostname:'127.0.0.1',port:url.port,path:route,headers,agent:false,
      ca,method:body?'POST':'GET',signal:AbortSignal.timeout(4000)},res=>{
      let raw=''
      res.setEncoding('utf8')
      res.on('data',part=>{raw+=part})
      res.on('end',()=>resolve({status:res.statusCode,raw,body:body?JSON.parse(raw):raw,
        cookies:res.headers['set-cookie'] || [],headers:res.headers}))
    })
    req.once('error',reject)
    req.end(JSON.stringify(body))
  })
}
function fixture(t,opts={}) {
  let now=Date.now(),server,url
  const calls=[],scope={vault:'fixture',token,enabled:false}
  const gateway=createMobileGateway({
    scope:()=>scope,now:()=>now,addresses:()=>[{address,label:'en0'}],html:()=>'<html>mobile</html>',
    tls:()=>null,listen:(s,ip)=>{assert.equal(ip,address);server=s;s.listen(0,'127.0.0.1')},
    dispatch:async(name,input)=>{
      calls.push({name,input})
      if (name==='mindflow.readChat') return history
      if (name==='mindflow.stopNode') return {snapshot:snap,mode:'requested'}
      return {...snap,answerDelivery:'confirmed'}
    },...opts})
  t.after(gateway.stop)
  const manage=gateway.manage
  const open=async()=>{
    const status=await manage(start)
    url=new URL(status.url)
    return status
  }
  const send=(route,body,headers)=>request(url,route,body,headers,opts.ca)
  const claim=async()=>{
    const response=await send('/pair',{op:'claim',ticket:url.hash.slice(1)})
    assert.equal(response.status,200)
    assert.match(response.body.code,/^\d{6}$/)
    const id=response.body.id
    const cookie=response.cookies[0].split(';')[0]
    const poll=(proof=cookie)=>send('/pair',{op:'poll',id},{cookie:proof})
    return {id,poll,cookie}
  }
  async function authorize() {
    const {id,poll}=await claim()
    await manage({op:'approve',id})
    const result=await poll()
    assert.equal(result.body.state,'approved')
    assert.equal(result.body.expiresAt,now+900000)
    assert.equal(result.body.remainingMs,900000)
    const header=result.cookies.find(s=>s.startsWith('mf_mobile='))
    assert.match(header,/HttpOnly; SameSite=Strict/)
    return {id,cookie:header.split(';')[0],header,poll}
  }
  return {manage,open,send,claim,authorize,calls,scope,advance:ms=>{now+=ms},get server(){return server},get url(){return url}}
}

test('only explicit trusted LAN start binds a specific private interface, preferring en0',async t=>{
  const addrs=mobileAddresses({en2:[{address:'172.31.0.2'}],utun3:[{address:'10.1.1.1'}],
    bridge100:[{address:'192.168.64.1'}],vmenet0:[{address:'10.0.0.7'}],vmnet1:[{address:'10.0.0.5'}],
    en0:[{address},{address:'127.0.0.1'},{address:'172.32.1.1'},{address:'0.0.0.0'},{address:'::1'}]})
  assert.deepEqual(addrs.map(a=>a.address),[address,'172.31.0.2'])
  const f=fixture(t)
  assert.equal((await f.manage({op:'status'})).running,false)
  for (const bad of [{trustedLan:false},{address:'0.0.0.0'},{address:'10.0.0.99'},{pageId:'missing'}])
    await assert.rejects(f.manage({...start,...bad}))
  assert.equal(f.server,undefined)
  const status=await f.open()
  assert.match(status.warning,/未加密/)
  assert.equal(f.url.search,'')
  assert.ok(f.url.hash.length>40)
  assert.equal((await f.send('/')).body,'<html>mobile</html>')
  const claim=await f.claim()
  assert.equal((await f.manage({op:'status'})).url,'')
  assert.equal((await claim.poll()).body.state,'pending')
  assert.equal((await f.send('/pair',{op:'claim',ticket:f.url.hash.slice(1)})).status,410)
  assert.equal((await claim.poll('mf_claim=wrong')).status,401)
  assert.equal((await f.send('/api/request',{name:'mindflow.getSnapshot'},{cookie:claim.cookie})).status,401)
  await f.manage({op:'reject',id:claim.id})
  assert.equal((await claim.poll()).body.state,'rejected')
  assert.equal((await f.manage({op:'status'})).running,false)
  assert.equal(f.server.listening,false)
})

test('one-time grant, safe chat commands, scoped read, send, answer, stop and device revoke',async t=>{
  const f=fixture(t)
  await f.open()
  const {id,cookie,poll}=await f.authorize()
  assert.equal((await poll()).status,401)
  const api=(name,input,headers)=>f.send('/api/request',{name:'mindflow.'+name,input},{cookie,...headers})
  for (const headers of [{host:'wrong'},{origin:'https://wrong.invalid'},{'sec-fetch-site':'cross-site'},{'x-forwarded-host':address}])
    assert.equal((await api('getSnapshot',{},headers)).status,403)
  for (const [name,input] of [['mobile',{}],['setHubConfig',{}],['readTaskFile',target],['getSnapshot',{pageId:'other'}],
    ['readChat',{...target,nodeId:'foreign'}],['runNode',{...target,pageId:'other'}],['readChat',{...target,nodeId:'old'}],
    ['stopNode',{...target,expectedSessionId:'wrong'}],['runNode',{...target,promptOverride:'text',files:[]}],
    ['runNode',{...target,answerQuestion:true,questionId:'stale',promptOverride:'yes'}]])
    assert.equal((await api(name,input)).status,403)
  assert.ok(!f.calls.some(c=>c.name==='mindflow.runNode'))
  const snapshot=await api('getSnapshot',{})
  assert.equal(snapshot.body.output.pages.length,1)
  assert.equal(snapshot.body.output.pages[0].nodes.length,1)
  const chat=await api('readChat',target)
  assert.equal(chat.body.output.commandsKnown,true)
  assert.deepEqual(chat.body.output.commands,['status','help','goal'])
  const input={...target,promptOverride:'hello',requestId:'req1'}
  const sent=await api('runNode',input)
  assert.equal((await api('runNode',input)).status,409)
  const answer=await api('runNode',{...target,promptOverride:'yes',answerQuestion:true,questionId:'question'})
  assert.equal(answer.body.output.answerDelivery,'confirmed')
  const stopped=await api('stopNode',target)
  assert.equal(stopped.body.output.snapshot.pages.length,1)
  for (const r of [chat,sent,stopped,answer,snapshot]) {
    assert.equal(r.status,200)
    assert.equal(r.body.remainingMs,900000)
    assert.equal(r.body.expiresAt,snapshot.body.expiresAt)
    assert.doesNotMatch(r.raw,/hidden|fixture-secret|foreign|hubConfig|catalog/)
  }
  assert.equal(f.calls.filter(c=>c.name==='mindflow.runNode').length,2)
  assert.equal((await f.manage({op:'revoke',id})).running,false)
  assert.equal(f.server.listening,false)
})

test('busy mobile sends require a stable ID and queue once while approval and stop retain device expiry',async t=>{
  const busy={pages:[{id:pageId,nodes:[{...snap.pages[0].nodes[0],liveState:'working'}]}]}
  const calls=[]
  const f=fixture(t,{dispatch:async name=>{
    calls.push(name)
    if (name==='mindflow.readChat') return history
    if (name==='mindflow.stopNode') return {snapshot:busy,mode:'requested'}
    if (name==='mindflow.queue') return {snapshot:busy}
    return busy
  }})
  await f.open()
  const {cookie}=await f.authorize()
  const api=(op,extra={})=>f.send('/api/request',{name:'mindflow.'+op,input:{...target,...extra}},{cookie})
  assert.equal((await api('runNode',{promptOverride:'hello'})).status,409)
  const message={promptOverride:'hello',requestId:'queue-me'}
  const queued=await api('runNode',message)
  assert.equal(queued.body.output.dispatchQueued,true)
  assert.equal((await api('runNode',message)).status,409)
  assert.equal(calls.filter(name=>name==='mindflow.queue').length,1)
  assert.ok(!calls.includes('mindflow.runNode'))
  f.advance(7000)
  const reply=await api('runNode',{answerQuestion:true,steer:true,questionId:'question',promptOverride:'yes'})
  assert.equal(reply.status,200)
  assert.equal(reply.body.remainingMs,893000)
  f.advance(1000)
  const stopped=await api('stopNode')
  assert.equal(stopped.status,200)
  assert.equal(stopped.body.remainingMs,892000)
  assert.equal(stopped.body.expiresAt,reply.body.expiresAt)
})

test('expired ticket, unanswered claim, uncollected approval, idle device and manual stop free the listener',async t=>{
  for (const mode of ['ticket','pending','approved','device','stop']) {
    const f=fixture(t)
    await f.open()
    if (mode==='device' || mode==='stop') await f.authorize()
    else if (mode!=='ticket') {
      const {id}=await f.claim()
      if (mode==='approved') await f.manage({op:'approve',id})
    }
    const closed=once(f.server,'close')
    if (mode==='stop') await f.manage({op:'stop'})
    else { f.advance(20*60_000);await f.manage({op:'status'}) }
    await closed
    assert.equal(f.server.listening,false)
    await assert.rejects(f.send('/'))
  }
})

test('gateway auto-cleans abandoned requests, limits guesses, never serves a fallback snapshot',async t=>{
  const f=fixture(t)
  await f.open()
  for(let i=0;i<10;i++) assert.equal((await f.send('/pair',{op:'claim',ticket:'bad'})).status,410)
  assert.equal((await f.send('/pair',{op:'claim',ticket:'bad'})).status,429)
  f.advance(125000)
  await delay(1150)
  assert.equal(f.server.listening,false)
  const offline=fixture(t,{dispatch:async()=>({...snap,remoteUnavailable:true})})
  await assert.rejects(offline.open(),/不可用/)
  assert.equal(offline.server,undefined)
})

test('HTTPS uses a trusted test certificate and secure cookies without downgrade',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mf-phone-tls-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const cert=path.join(dir,'cert.pem'),key=path.join(dir,'key.pem'),cfg=path.join(dir,'openssl.cnf')
  fs.writeFileSync(cfg,'[req]\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\n[ext]\nsubjectAltName=IP:127.0.0.1,IP:'+address+'\n')
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-config',cfg,
    '-subj','/CN=fixture','-keyout',key,'-out',cert],{stdio:'ignore'})
  const config={cert:fs.readFileSync(cert),key:fs.readFileSync(key)}
  const f=fixture(t,{tls:()=>config,ca:config.cert})
  assert.match((await f.open()).url,/^https:/)
  assert.match((await f.authorize()).header,/; Secure/)
  const broken=fixture(t,{tls:()=>({cert:'invalid',key:'invalid'})})
  await assert.rejects(broken.open(),/HTTPS/)
  assert.equal(broken.server,undefined)
})

test('loopback Dashboard manages a page-scoped phone session for local and bridged actions',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mobile-dashboard-'))
  const src=path.join(root,'src'),vault=path.join(root,'vault')
  const saved={...process.env}
  t.after(()=>{
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
    Object.assign(process.env,saved)
    fs.rmSync(root,{recursive:true,force:true})
  })
  Object.assign(process.env,{HOME:root,CONTEXT_DOCK_VAULT:vault,CONTEXT_DOCK_DISABLE_ORCA_DB:'1',
    ORCA_CLI_COMMAND:path.join(root,'missing'),MINDFLOW_MOBILE_TLS_CERT:'',MINDFLOW_MOBILE_TLS_KEY:''})
  fs.mkdirSync(src)
  fs.mkdirSync(vault)
  const plugin=new URL('../context-dock-plugin/src/',import.meta.url)
  for (const file of fs.readdirSync(plugin).filter(f=>f.endsWith('.mjs')))
    fs.copyFileSync(new URL(file,plugin),path.join(src,file))
  fs.writeFileSync(path.join(src,'mobile.html'),'<html>mobile</html>')
  // Keep discovery consistent with the fake provider even on runners without a CLI.
  fixtureCatalog(src)
  fs.writeFileSync(path.join(src,'direct-provider.mjs'),`
    export const directCapabilities=()=>({codex:true,antigravity:true})
    export async function runProvider({onSession,onEvent,onQuestion,signal,prompt}) {
      onSession('private-id')
      onEvent({kind:'message',role:'assistant',text:'local reply'})
    }`)
  const state={activePageId:pageId,pages:[{id:pageId,title:'Local',workDir:root,nodes:[
    {id:'n',title:'test',agent:'codex',runtime:'direct',model:'default',inputs:[],outputs:[],host:'local',orcaSessionId:''}]}]}
  fs.writeFileSync(path.join(vault,'mindflow.json'),JSON.stringify(state))
  const {pathToFileURL}=await import('node:url')
  const dashboard=await import(pathToFileURL(path.join(src,'dashboard-server.mjs')))
  const bridge=await import(pathToFileURL(path.join(src,'remote-hub-bridge.mjs')))
  const listen=http.Server.prototype.listen
  // No test can accidentally expose an interface, even if the address picker changes.
  t.mock.method(os,'networkInterfaces',()=>({en0:[{address}]}))
  t.mock.method(http.Server.prototype,'listen',function(port,host){
    assert.ok(host===address || host==='127.0.0.1')
    return listen.call(this,port,'127.0.0.1')
  })
  const {url}=await dashboard.ensureDashboardServer({preferredPort:0,onMountChange(){}})
  t.after(()=>{dashboard.stopDashboardServer();bridge.stopEmbeddedRemoteWorker()})
  const desktop=(input,headers)=>request(new URL(url),'/api/request',{name:'mindflow.mobile',input},headers)
  for (const headers of [{origin:''},{origin:'http://localhost:1234'},{'x-forwarded-for':'127.0.0.1'}])
    assert.equal((await desktop(start,headers)).status,403)
  const open=async()=>{
    const res=await desktop(start)
    assert.equal(res.status,200,res.body.error)
    const phone=new URL(res.body.output.url)
    const claim=await request(phone,'/pair',{op:'claim',ticket:phone.hash.slice(1)})
    const id=claim.body.id
    assert.equal((await desktop({op:'approve',id})).status,200)
    const poll=await request(phone,'/pair',{op:'poll',id},{cookie:claim.cookies[0].split(';')[0]})
    const cookie=poll.cookies.find(c=>c.startsWith('mf_mobile=')).split(';')[0]
    const api=async(name,input)=>{
      const response=await request(phone,'/api/request',{name:'mindflow.'+name,input},{cookie})
      assert.equal(response.status,200,response.body.error)
      assert.doesNotMatch(response.raw,/fixture-secret|hidden|private-id|hubConfig|remote-hub/)
      return response.body.output
    }
    return {phone,api}
  }
  const local=await open()
  assert.equal((await local.api('getSnapshot')).pages[0].title,'Local')
  const ids={pageId,nodeId:'n'}
  const sent=await local.api('runNode',{...ids,promptOverride:'hello'})
  assert.match(sent.pages[0].nodes[0].orcaSessionId,/^.{8}-.{4}-8/)
  assert.equal((await local.api('readChat',ids)).entries.at(-1).text,'local reply')
  assert.equal((await local.api('stopNode',ids)).snapshot.pages.length,1)
  await desktop({op:'stop'})
  await assert.rejects(request(local.phone,'/'))

  const hub=http.createServer(async(req,res)=>{
    if (req.headers.authorization!=='Bearer '+token) return res.writeHead(401).end()
    if (req.url.startsWith('/api/worker/poll')) return
    if (req.url!=='/api/request') return res.end('{"jobs":[]}')
    let raw=''
    for await (const chunk of req) raw+=chunk
    const {name}=JSON.parse(raw)
    const output=name==='mindflow.readChat'?history:name==='mindflow.stopNode'?{mode:'requested',snapshot:snap}:snap
    res.end(JSON.stringify({ok:true,output}))
  })
  hub.listen(0,'127.0.0.1')
  await once(hub,'listening')
  t.after(()=>{hub.close();hub.closeAllConnections()})
  fs.writeFileSync(path.join(vault,'remote-hub.json'),JSON.stringify({enabled:true,workerId:'fixture',
    hubUrl:'http://127.0.0.1:'+hub.address().port,token}))
  const remote=await open()
  assert.equal((await remote.api('getSnapshot')).pages[0].title,'One')
  assert.equal((await remote.api('readChat',target)).entries[0].text,'result')
  assert.equal((await remote.api('runNode',{...target,promptOverride:'hello'})).pages.length,1)
  assert.equal((await remote.api('stopNode',target)).snapshot.pages.length,1)
  dashboard.stopDashboardServer()
  await assert.rejects(request(remote.phone,'/'))
})

test('LAN busy sends overlap without a share-wide write rejection',async t=>{
  const node={...snap.pages[0].nodes[0],liveState:'working',messageQueue:[]}
  const view={pages:[{id:pageId,nodes:[node]}]}
  const f=fixture(t,{dispatch:async(name,input)=>{
    if (name==='mindflow.getSnapshot') return view
    assert.equal(name,'mindflow.queue')
    await delay(35)
    node.messageQueue.push({id:input.itemId,text:input.text})
    return {snapshot:view}
  }})
  await f.open()
  const {cookie}=await f.authorize()
  const replies=await Promise.all(['first','second'].map(text=>f.send('/api/request',{
    name:'mindflow.runNode',input:{...target,promptOverride:text,requestId:text}},{cookie})))
  assert.deepEqual(replies.map(r=>r.status),[200,200])
  assert.deepEqual(replies.map(r=>r.body.output.pages[0].nodes[0].queueCount).sort(),[1,2])
  assert.deepEqual(node.messageQueue.map(q=>q.text).sort(),['first','second'])
})

test('LAN photo allowance is scoped to a paired device, authorized node and image bytes',async t=>{
  const f=fixture(t),bytes=Buffer.alloc(1024*1024)
  bytes.write('ffd8ff',0,'hex')
  const pic={name:'image.jpg',mimeType:'image/jpeg',dataUrl:'data:image/jpeg;base64,'+bytes.toString('base64')}
  await f.open()
  const {cookie}=await f.authorize()
  const send=input=>f.send('/api/request',{name:'mindflow.runNode',input:{...target,requestId:'pic',...input}},{cookie})
  assert.equal((await f.send('/pair',{padding:'x'.repeat(65536)})).status,413)
  assert.equal((await send({promptOverride:'x'.repeat(65536)})).status,413)
  assert.equal((await send({images:[pic],nodeId:'foreign',requestId:'bad'})).status,403)
  assert.equal((await send({images:[pic,pic]})).status,200)
  const sent=f.calls.filter(a=>a.name==='mindflow.runNode')
  assert.equal(sent.length,1)
  assert.ok(sent[0].input.images.length===2 && sent[0].input.images.every(i=>i.dataUrl===pic.dataUrl))
})

test('paired LAN steer is turn-bound and text only, never replayed or silently queued',async t=>{
  const node={...snap.pages[0].nodes[0],host:'w',sessionHost:'w',liveState:'working',steerTurnId:'private-turn-1'}
  const graph={hubMode:'remote-bridged',pages:[{id:pageId,nodes:[node]}],catalog:{hosts:[{id:'w',online:true}]},
    orcaSessions:[{host:'w',runtime:'direct',agent:'codex',state:'working',orcaSessionId:'sid'}]}
  const writes=[]
  const f=fixture(t,{dispatch:async(name,args)=>{
    if (name==='mindflow.getSnapshot') return graph
    writes.push({name,args})
    throw Error('lost')
  }})
  await f.open()
  const {cookie,id}=await f.authorize()
  const api=(name,input)=>f.send('/api/request',{name:'mindflow.'+name,input},{cookie})
  const get=async()=>{
    const response=await api('getSnapshot',{})
    assert.doesNotMatch(response.raw,/private-turn|steerTurnId|expectedTurnId/)
    return response.body.output.pages[0].nodes[0]
  }
  const first=await get()
  assert.equal(first.canSteer,true)
  assert.equal(first.canQueue,true)
  assert.match(first.steerToken,/^[a-f0-9]{64}$/)
  const send={...target,requestId:'unique',promptOverride:'  continue  ',steer:true,steerToken:first.steerToken}
  for (const patch of [{steer:false},{steerToken:undefined},{images:[]},{expectedTurnId:'guess'},
      {promptOverride:'/goal'},{promptOverride:'【后台浏览器】'},{requestId:''},{answerQuestion:true,questionId:'q'}])
    assert.notEqual((await api('runNode',{...send,...patch})).status,200)
  node.steerTurnId='private-turn-2'
  assert.equal((await api('runNode',send)).status,409)
  assert.equal(writes.length,0)
  send.steerToken=(await get()).steerToken
  assert.notEqual(send.steerToken,first.steerToken)
  assert.equal((await api('runNode',send)).status,502)
  assert.equal((await api('runNode',send)).status,409)
  assert.deepEqual(writes,[{name:'mindflow.runNode',args:{...target,promptOverride:'continue',steer:true,
    expectedTurnId:'private-turn-2',runtime:'direct',requestId:'mobile:'+id+':unique'}}])
  assert.equal((await f.manage({op:'revoke',id})).running,false)
  assert.equal(f.server.listening,false)
  assert.equal(writes.length,1)
})

test('a paired LAN device cannot grant itself engine selection',async t=>{
  const f=fixture(t)
  await f.open()
  const {cookie}=await f.authorize()
  const before=f.calls.length
  const query={...target,agent:'antigravity'}
  for (const body of [{name:'mindflow.executionCatalog',input:query},
    {name:'mindflow.runNode',input:{...target,promptOverride:'test',requestId:'denied',
      expectedEngine:{agent:'antigravity',model:'gemini-fixture',effort:''}}},
    {name:'mindflow.executionCatalog',input:{...query,execution:true}},
    {name:'mindflow.configureExecution',input:{...query,workerId:'a'.repeat(64),includeChildren:false,
      backgroundBrowser:false,model:'gemini-fixture',effort:''}}]) {
    assert.equal((await f.send('/api/request',body,{cookie})).status,403)
  }
  assert.equal(f.calls.length,before)
})

test('LAN with an explicit execution grant preserves the engine across preflight and a single write',async t=>{
  const workerId='worker-private',agent='antigravity',model='gemini-fixture'
  const node={id:'n',host:workerId,agent:'codex',runtime:'direct',orcaSessionId:'sid',liveState:'done'}
  const graph={nativeOnly:true,hubMode:'standalone',pages:[{id:pageId,nodes:[node]}],
    catalog:{hosts:[{id:workerId,online:true}]},orcaSessions:[{...node,state:'done'}]}
  const options={agent,workers:[{workerId,online:true,ready:true,models:[{id:model,efforts:[]}]}],
    effective:{workerId,agent:'codex',model:'gpt-fixture',effort:'',backgroundBrowser:false},affectedCount:1}
  const calls=[]
  let changes=0
  const f=fixture(t,{scope:()=>({vault:'fixture',enabled:true,execution:true}),changed:()=>changes++,
    dispatch:async(name,input)=>{
      if (name==='mindflow.getSnapshot') return structuredClone(graph)
      calls.push({name,input})
      if (name==='mindflow.executionCatalog') return structuredClone(options)
      if (name==='mindflow.runNode') {
        Object.assign(node,{agent,model,executionPending:false,orcaSessionId:'new-session'})
        graph.orcaSessions=[{...node,state:'done'}]
        return structuredClone(graph)
      }
      assert.equal(name,'mindflow.configureExecution')
      Object.assign(node,{executionPending:true,executionAgent:agent,executionModel:model,executionEffort:'',executionWorkerId:workerId})
      return {...options,effective:{...options.effective,agent,model}}
    }})
  await f.open()
  const {cookie}=await f.authorize()
  const api=async(name,input)=>{
    const r=await f.send('/api/request',{name,input},{cookie})
    assert.equal(r.status,200,r.body.error)
    assert.ok(!r.raw.includes(workerId))
    return r.body.output
  }
  const query={...target,agent}
  const result=await api('mindflow.executionCatalog',query)
  assert.equal(result.agent,agent)
  const input={...query,workerId:result.workerId,model,effort:'',includeChildren:false,backgroundBrowser:false}
  const before=changes
  const saved=await api('mindflow.configureExecution',input)
  assert.equal(changes,before+1)
  assert.equal(saved.pages[0].nodes[0].executionAgent,agent)
  assert.deepEqual(calls,[{name:'mindflow.executionCatalog',input:query},{name:'mindflow.executionCatalog',input:query},
    {name:'mindflow.configureExecution',input:{...input,workerId}}])
  const expectedEngine={agent,model,effort:''}
  const first={...target,promptOverride:'fixture',requestId:'first',expectedEngine}
  const sent=await api('mindflow.runNode',first)
  assert.equal(sent.dispatchQueued,false)
  assert.deepEqual(calls.at(-1).input.expectedEngine,expectedEngine)
  const stale=await f.send('/api/request',{name:'mindflow.runNode',input:{...first,expectedSessionId:'new-session',
    requestId:'stale'}},{cookie})
  assert.ok([403,409].includes(stale.status))
  assert.equal(calls.filter(c=>c.name==='mindflow.runNode').length,1)
})
