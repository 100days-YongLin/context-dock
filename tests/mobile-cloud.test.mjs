import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {setTimeout as delay} from 'node:timers/promises'
import {createMobileCloud} from '../context-dock-plugin/src/mobile-cloud.mjs'

const base='https://teuriwrjljmy.sealoshzh.site/mindflow/'
const token='a'.repeat(64),hubToken='private-hub-token'
const login={op:'cloudLogin',username:'Owner-1',password:'  password  '}
const start={op:'cloudStart',pageId:'p'}
const target={pageId:'p',nodeId:'n',expectedSessionId:'sid'}
const send={...target,promptOverride:'hello',requestId:'one'}
const response=(data,status=200)=>Response.json(data,{status})
const ok=data=>response({ok:true,...data})
const job=(id,name,input={})=>({id,body:{name:'mindflow.'+name,input}})
async function until(fn) {
  for (let i=0;i<300;i++) {
    if (fn()) return
    await delay(10)
  }
  assert.fail('timed out waiting for cloud client')
}

function fixture(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'mindflow-cloud-')),prior=process.env.HOME
  process.env.HOME=home
  const dir=path.join(home,'.mindflow-cloud-v1'),file=path.join(dir,'session.json')
  const f={home,dir,file,calls:[],actions:[],results:[],changes:0,scope:{vault:home,token:hubToken,enabled:true,workerId:'w1'},
    expiresAt:Date.now()+30*86400000,queue:[],clients:[]}
  const node={id:'n',title:'test',runtime:'direct',orcaSessionId:'sid',sessionHost:'w2',liveState:'done',
    lastAssistantMessage:token,prompt:'private-prompt',inputs:[{filePath:'/secret'}]}
  f.snap={pages:[{id:'p',title:'Demo',workDir:'/demo',nodes:[node]},
    {id:'other',title:'foreign',nodes:[{id:'x'}]}],hubConfig:{token:hubToken}}
  f.chat={state:'done',orcaSessionId:'sid',epoch:'epoch',entries:[{role:'user',text:'please',ordinal:1},
    {role:'assistant',text:'已交付 [下载](./out.pdf)',ordinal:2},{role:'tool',kind:'tool',text:'private-tool'}]}
  const dispatch=async(name,input)=>{
    f.actions.push({name,input})
    await f.onAction?.(name,input)
    if (name==='mindflow.readChat') return f.chat
    if (name==='mindflow.downloadTaskFile') return {base64:'AQD/'}
    if (name==='mindflow.stopNode') return {mode:'stopped',snapshot:f.snap}
    if (name==='mindflow.queue') return {snapshot:f.snap}
    return f.snap
  }
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const route=url.slice(base.length),data=JSON.parse(options.body)
    f.calls.push({route,url,options,data})
    const custom=await f.reply?.(route,data,options)
    if (custom) return custom
    if (['login','register'].includes(route)) return ok({username:data.username.toLowerCase(),token,expiresAt:f.expiresAt})
    if (route==='poll') {
      if (f.queue.length) return ok({job:f.queue.shift()})
      return new Promise((resolve,reject)=>{
        const abort=()=>reject(Error('cancelled'))
        if (options.signal.aborted) return abort()
        options.signal.addEventListener('abort',abort,{once:true})
        f.deliver=item=>{options.signal.removeEventListener('abort',abort);resolve(ok({job:item}))}
      })
    }
    if (route==='result') f.results.push(data)
    return ok({})
  })
  f.open=()=>{
    const client=createMobileCloud({dispatch,scope:()=>f.scope,changed:()=>f.changes++})
    f.clients.push(client)
    return client.manage
  }
  f.manage=f.open()
  f.status=()=>f.manage({op:'cloudStatus'})
  f.start=async()=>{
    await f.manage(login)
    await f.manage(start)
  }
  t.after(async()=>{
    await Promise.all(f.clients.map(c=>c.stop()))
    if (prior===undefined) delete process.env.HOME
    else process.env.HOME=prior
    fs.rmSync(home,{recursive:true,force:true})
  })
  return f
}

test('private login persists without the password or share, all requests pin the HTTPS origin and reject redirects',async t=>{
  const f=fixture(t)
  const idle={username:'',running:false,online:false,pageId:'',label:'',error:''}
  assert.deepEqual(await f.status(),idle)
  await assert.rejects(f.manage(start))
  for (const bad of [{username:'x'},{username:'abc/def'},{username:'x'.repeat(33)},{password:'x'.repeat(5)},
    {password:'x'.repeat(129)},{url:'https://other.invalid'}]) await assert.rejects(f.manage({...login,...bad}))
  assert.equal(f.calls.length,0)
  const logged={...idle,username:'owner-1'}
  assert.deepEqual(await f.manage({...login,op:'cloudRegister'}),logged)
  assert.deepEqual(f.calls[0].data,{username:login.username,password:login.password})
  assert.equal(fs.statSync(f.dir).mode & 0o777,0o700)
  assert.equal(fs.statSync(f.file).mode & 0o777,0o600)
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)),{username:'owner-1',token,expiresAt:f.expiresAt})
  await assert.rejects(f.manage({...start,pageId:'missing'}))
  await f.manage(start)
  await until(()=>f.deliver)
  const poll=f.calls.find(c=>c.route==='poll')
  assert.deepEqual(Object.keys(poll.data).sort(),['label','name','shareId'])
  assert.equal(poll.data.label,'Demo')
  assert.match(poll.data.shareId,/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
  assert.ok(!JSON.stringify(poll.data).includes(hubToken))
  await assert.rejects(f.manage({...start,pageId:'other'}))
  await f.clients[0].stop()
  assert.ok(poll.options.signal.aborted)
  assert.deepEqual(f.calls.find(c=>c.route==='unshare').data,{shareId:poll.data.shareId})
  f.manage=f.open()
  assert.deepEqual(await f.status(),logged)
  assert.deepEqual(await f.manage({op:'cloudLogout'}),idle)
  assert.equal(fs.existsSync(f.file),false)
  assert.deepEqual(f.calls.map(c=>c.route),['register','poll','unshare','logout'])
  for (const {route,url,options} of f.calls) {
    assert.equal(url,base+route)
    assert.equal(options.method,'POST')
    assert.equal(options.redirect,'error')
    assert.equal(options.headers.Authorization,route==='register'?undefined:'Bearer '+token)
  }
})

test('projects all five phone operations, never exposing tokens or accepting foreign nodes and paths',async t=>{
  const f=fixture(t)
  f.chat.entries[0].text=hubToken
  f.queue.push(job('snap','getSnapshot'),job('read','readChat',target))
  await f.start()
  await until(()=>f.results.length===2 && f.deliver)
  assert.equal((await f.status()).online,true)
  const submit=async item=>{
    const next=f.deliver
    next(item)
    await until(()=>f.deliver!==next && f.results.some(r=>r.id===item.id))
    return f.results.find(r=>r.id===item.id).response
  }
  assert.ok(!('connectionId' in f.results.find(r=>r.id==='read').response.output))
  const fileId=f.results.find(r=>r.id==='read').response.output.files[0].id
  assert.deepEqual(await submit(job('file','claimDelivery',{...target,fileId})),{ok:true,base64:'AQD/'})
  assert.equal((await submit(job('send','runNode',send))).ok,true)
  assert.equal((await submit(job('stop','stopNode',target))).ok,true)
  assert.equal(f.changes,2)
  for (const item of [job('account','mobile',{op:'cloudLogout'}),job('direct','downloadTaskFile',target),
    job('path','claimDelivery',{...target,fileId,filePath:'/private'}),job('foreign','getSnapshot',{pageId:'other'}),
    job('other','runNode',{...send,nodeId:'x'}),job('session','stopNode',{...target,expectedSessionId:'old'}),
    job('replay','runNode',send),job('no-id','runNode',{...send,requestId:''})])
    assert.equal((await submit(item)).ok,false)
  assert.equal(f.actions.filter(c=>c.name==='mindflow.runNode').length,1)
  assert.equal(f.actions.filter(c=>c.name==='mindflow.stopNode').length,1)
  assert.equal(f.actions.filter(c=>c.name==='mindflow.downloadTaskFile').length,1)
  for (const secret of [token,hubToken,'private-tool','private-prompt','/secret','"title":"foreign"'])
    assert.ok(!JSON.stringify(f.results).includes(secret))
})

test('no write replay on duplicate jobs or a dropped result, and no raw error forwarding',async t=>{
  const f=fixture(t)
  const item=job('dup','runNode',send)
  f.queue.push(item,{...item,body:{...item.body,input:{...send,requestId:'changed'}}})
  f.reply=(route,data)=>{
    if (route==='result' && data.id==='dup') throw Error(token)
  }
  await f.start()
  await until(()=>f.calls.some(c=>c.route==='result') && f.deliver)
  assert.equal(f.actions.filter(a=>a.name==='mindflow.runNode').length,1)
  assert.equal(f.calls.filter(c=>c.route==='result').length,1)
  assert.ok(!JSON.stringify(await f.status()).includes(token))
  f.onAction=()=>{throw Error(hubToken)}
  f.deliver(job('unsafe','getSnapshot'))
  await until(()=>f.results.length===1)
  assert.equal(f.results[0].response.ok,false)
  assert.ok(!JSON.stringify(f.results).includes(hubToken))
})

for (const reason of ['scope','stop','logout']) test(reason+' interrupts a pending read before dispatch and suppresses stale results',async t=>{
  const f=fixture(t)
  await f.start()
  await until(()=>f.deliver)
  let release
  f.onAction=()=>new Promise(resolve=>{release=resolve})
  f.deliver(job('send','runNode',send))
  await until(()=>release)
  if (reason==='scope') f.scope.vault='changed'
  else if (reason==='stop') await f.manage({op:'cloudStop'})
  else await f.manage({op:'cloudLogout'})
  assert.equal((await f.status()).running,false)
  release()
  await delay(25)
  assert.ok(!f.actions.some(c=>c.name==='mindflow.runNode'))
  assert.ok(!f.calls.some(c=>c.route==='result'))
  assert.equal(f.calls.filter(c=>c.route==='unshare').length,1)
})

test('revoked and expired tickets are forgotten, remote errors and unsafe credential files stay private',async t=>{
  const f=fixture(t)
  f.reply=route=>route==='login'?response({ok:false,error:token},401):null
  await assert.rejects(f.manage(login),/账号或密码错误/)
  f.reply=route=>route==='poll'?response({ok:false,error:token},401):null
  await f.start()
  await until(()=>!fs.existsSync(f.file))
  const expired=await f.status()
  assert.equal(expired.username,'')
  assert.equal(expired.running,false)
  assert.match(expired.error,/失效/)
  f.reply=null
  await f.manage(login)
  fs.writeFileSync(f.file,JSON.stringify({token,username:'owner',expiresAt:1}))
  assert.equal((await f.open()({op:'cloudStatus'})).username,'')
  const external=path.join(f.home,'unrelated')
  fs.writeFileSync(external,'unchanged')
  fs.symlinkSync(external,f.file)
  assert.match((await f.open()({op:'cloudStatus'})).error,/权限/)
  assert.equal(fs.readFileSync(external,'utf8'),'unchanged')
})

test('a new share fences late polls and unshare replies even for the same account, title and page',async t=>{
  const f=fixture(t)
  let oldPoll,oldClose
  f.reply=(route)=>{
    if (route==='poll' && !oldPoll) return new Promise(resolve=>{oldPoll=resolve})
    if (route==='unshare' && !oldClose) return new Promise(resolve=>{oldClose=resolve})
  }
  await f.start()
  await until(()=>oldPoll)
  const first=f.calls.find(c=>c.route==='poll')
  await f.manage(start)
  await until(()=>oldClose && f.deliver)
  const second=f.calls.filter(c=>c.route==='poll').at(-1)
  assert.equal(first.data.label,second.data.label)
  assert.notEqual(first.data.shareId,second.data.shareId)
  assert.ok(first.options.signal.aborted)
  assert.deepEqual(f.calls.find(c=>c.route==='unshare').data,{shareId:first.data.shareId})
  oldPoll(ok({job:job('late','runNode',send)}))
  oldClose(response({ok:false,error:'old'},401))
  f.deliver(job('current','getSnapshot'))
  await until(()=>f.results.length>0)
  assert.deepEqual(f.results.map(r=>r.id),['current'])
  assert.ok(!f.actions.some(a=>a.name==='mindflow.runNode'))
  assert.equal((await f.status()).online,true)
  assert.equal(f.calls.filter(c=>c.route==='poll').at(-1).data.shareId,second.data.shareId)
  await f.manage({op:'cloudStop'})
  assert.deepEqual(f.calls.at(-1).data,{shareId:second.data.shareId})
  f.snap.pages[1].title='Demo'
  await f.manage({...start,pageId:'other'})
  const third=f.calls.filter(c=>c.route==='poll').at(-1)
  assert.equal(new Set([first,second,third].map(c=>c.data.shareId)).size,3)
  assert.equal(third.data.label,'Demo')
  assert.equal((await f.status()).pageId,'other')
})

test('a retired poll ends only that share without retrying or losing the login',async t=>{
  const f=fixture(t)
  f.reply=route=>route==='poll'?response({ok:false,error:token},409):null
  await f.start()
  await until(()=>f.calls.some(c=>c.route==='unshare'))
  const state=await f.status()
  assert.equal(state.username,'owner-1')
  assert.equal(state.running,false)
  assert.equal(state.online,false)
  assert.match(state.error,/分享已结束/)
  assert.equal(f.calls.filter(c=>c.route==='poll').length,1)
  assert.deepEqual(f.calls.at(-1).data,{shareId:f.calls.find(c=>c.route==='poll').data.shareId})
})

test('Mac accepts six consecutive digits and existing passwords without trimming or normalization',async t=>{
  const f=fixture(t)
  for (const op of ['cloudRegister','cloudLogin']) {
    for (const password of ['12345','🌊'.repeat(5),'x'.repeat(129),'🌊'.repeat(129),'12345\ud800']) {
      const before=f.calls.length
      await assert.rejects(f.manage({...login,op,password}),/密码需为 6 至 128 个字符/)
      assert.equal(f.calls.length,before)
    }
    for (const password of ['123456',' 1234 ','🌊'.repeat(128),login.password]) {
      const state=await f.manage({...login,op,password})
      assert.equal(state.username,'owner-1')
      assert.deepEqual(f.calls.at(-1).data,{username:login.username,password})
      await f.manage({op:'cloudLogout'})
    }
  }
})

for (const op of ['cloudLogin','cloudRegister']) test(op+' connects only the selected page and restores with a fresh share',async t=>{
  const f=fixture(t)
  await assert.rejects(f.manage({...login,op,pageId:' '}))
  const state=await f.manage({...login,op,pageId:'p'})
  assert.equal(state.autoConnect,true)
  assert.equal(state.running,true)
  assert.deepEqual(f.calls[0].data,{username:login.username,password:login.password})
  const first=f.calls[1].data.shareId
  await f.clients[0].stop()
  const saved=fs.readFileSync(f.file,'utf8')
  for (const secret of [first,hubToken,f.home,login.password,'Demo']) assert.ok(!saved.includes(secret))
  f.snap.pages.reverse()
  f.snap.pages[1].title='Renamed'
  f.manage=f.open()
  const client=f.clients.at(-1)
  await Promise.all([client.restore(),client.restore()])
  assert.equal((await f.status()).pageId,'p')
  assert.equal((await f.status()).label,'Renamed')
  const polls=f.calls.filter(c=>c.route==='poll')
  assert.equal(polls.length,2)
  assert.notEqual(polls[1].data.shareId,first)
  await f.manage({op:'cloudStop'})
  f.open()
  const paused=await f.clients.at(-1).restore()
  assert.equal(paused.username,'owner-1')
  assert.equal(paused.running,false)
  assert.equal(paused.autoConnect,undefined)
})

test('legacy login and one-time sharing remain idle on restart, explicit remember opts in',async t=>{
  const f=fixture(t)
  await f.start()
  await f.clients[0].stop()
  f.manage=f.open()
  assert.equal((await f.clients.at(-1).restore()).running,false)
  await assert.rejects(f.manage({...start,remember:'true'}))
  assert.equal((await f.manage({...start,remember:true,label:'Sample'})).autoConnect,true)
  await f.clients.at(-1).stop()
  f.manage=f.open()
  assert.equal((await f.clients.at(-1).restore()).running,true)
  await f.manage({op:'cloudLogout'})
  assert.equal(fs.existsSync(f.file),false)
})

for (const change of ['vault','hubUrl','token','username','pageId','expired','forget']) test('restore cannot inherit after '+change,async t=>{
  const f=fixture(t)
  await f.manage({...login,pageId:'p'})
  await f.clients[0].stop({forget:change==='forget'})
  const saved=JSON.parse(fs.readFileSync(f.file))
  if (change==='username') saved.username='other'
  else if (change==='pageId') saved.auto.pageId='other'
  else if (change==='expired') saved.expiresAt=1
  else if (change!=='forget') f.scope[change]='another'
  fs.writeFileSync(f.file,JSON.stringify(saved))
  f.open()
  const state=await f.clients.at(-1).restore()
  assert.equal(state.running,false)
  assert.equal(state.autoConnect,undefined)
  assert.equal(f.calls.filter(c=>c.route==='poll').length,1)
  assert.equal(f.actions.length,1)
})

test('missing or ambiguous page keeps the login and never falls back to another page',async t=>{
  const f=fixture(t)
  f.snap.pages.push({...f.snap.pages[0]})
  const state=await f.manage({...login,pageId:'p'})
  assert.equal(state.username,'owner-1')
  assert.match(state.error,/已登录.*画布/)
  assert.equal(state.autoConnect,undefined)
  assert.equal(f.calls.length,1)
})

test('temporary snapshot failure retries with backoff, pause cancels retry',async t=>{
  const f=fixture(t)
  f.onAction=()=>{throw Error(hubToken)}
  const state=await f.manage({...login,pageId:'p'})
  assert.equal(state.autoConnect,true)
  assert.match(state.error,/自动重试/)
  assert.ok(!state.error.includes(hubToken))
  f.onAction=null
  await delay(50)
  assert.equal(f.actions.length,1)
  await until(()=>f.deliver)
  await f.clients[0].stop()
  f.snap.remoteUnavailable=true
  f.manage=f.open()
  await f.clients.at(-1).restore()
  await f.manage({op:'cloudStop'})
  f.snap.remoteUnavailable=false
  await delay(600)
  assert.equal(f.actions.length,3)
  assert.equal((await f.status()).running,false)
})

test('pause fences a late restore even after starting another share',async t=>{
  const f=fixture(t)
  await f.manage({...login,pageId:'p'})
  await f.clients[0].stop()
  f.manage=f.open()
  let release
  f.onAction=()=>new Promise(resolve=>{release=resolve})
  const restoring=f.clients.at(-1).restore()
  await until(()=>release)
  await f.manage({op:'cloudStop'})
  f.onAction=null
  await f.manage({...start,pageId:'other',remember:true})
  release()
  await restoring
  assert.equal((await f.status()).pageId,'other')
  assert.equal(f.calls.filter(c=>c.route==='poll').length,2)
})

test('another Dashboard pausing while the snapshot loads prevents stale auto-connect',async t=>{
  const f=fixture(t)
  let release
  f.onAction=()=>new Promise(resolve=>{release=resolve})
  const connecting=f.manage({...login,pageId:'p'})
  await until(()=>release)
  await f.open()({op:'cloudStop'})
  release()
  const state=await connecting
  assert.equal(state.running,false)
  assert.equal(state.autoConnect,undefined)
  assert.equal(f.calls.length,1)
})

test('cloud snapshot connectionId survives a restart but isolates page, workspace and login ticket',async t=>{
  const f=fixture(t)
  const nextToken='b'.repeat(64)
  const snapshot=async (pageId,connect)=>{
    const id='snapshot-'+f.results.length
    f.queue.push(job(id,'getSnapshot'))
    const state=await connect()
    assert.ok(!('connectionId' in state))
    await until(()=>f.results.some(r=>r.id===id))
    const {output}=f.results.find(r=>r.id===id).response
    assert.equal(output.activePageId,pageId)
    assert.match(output.connectionId,/^[a-f0-9]{64}$/)
    for (const secret of [token,nextToken,hubToken,f.home]) assert.ok(!JSON.stringify(output).includes(secret))
    assert.ok(!fs.readFileSync(f.file,'utf8').includes(output.connectionId))
    return output.connectionId
  }
  const first=await snapshot('p',()=>f.manage({...login,pageId:'p'}))
  await f.clients[0].stop()
  f.manage=f.open()
  f.snap.pages[0].title=f.snap.pages[1].title='Same'
  assert.equal(await snapshot('p',f.clients.at(-1).restore),first)
  assert.equal(new Set(f.calls.filter(c=>c.route==='poll').map(c=>c.data.shareId)).size,2)
  await f.manage({op:'cloudStop'})
  const other=await snapshot('other',()=>f.manage({...start,pageId:'other'}))
  await f.manage({op:'cloudStop'})
  f.scope.vault='different'
  const moved=await snapshot('p',()=>f.manage(start))
  await f.manage({op:'cloudLogout'})
  f.scope.vault=f.home
  f.snap.pages[0].nodes[0].lastAssistantMessage=nextToken
  f.reply=route=>route==='login'?ok({username:'owner-1',token:nextToken,expiresAt:f.expiresAt}):null
  const renewed=await snapshot('p',()=>f.manage({...login,pageId:'p'}))
  assert.equal(new Set([first,other,moved,renewed]).size,4)
  assert.ok(f.actions.every(a=>a.name==='mindflow.getSnapshot'))
})

async function cloudRequest(f,name,input={}) {
  await until(()=>f.deliver)
  const deliver=f.deliver,id='job-'+f.results.length
  deliver(job(id,name,input))
  await until(()=>deliver!==f.deliver && f.results.some(item=>item.id===id))
  return f.results.find(item=>item.id===id).response
}

test('allPages projects one live page, keeps the directory minimal and restores after preferred page deletion',async t=>{
  const f=fixture(t)
  for (const bad of [{allPages:true},{pageId:'p',allPages:'true'},{pageId:'p',allPages:false}])
    await assert.rejects(f.manage({...login,...bad}))
  assert.equal(f.calls.length,0)
  const state=await f.manage({...login,pageId:'other',allPages:true})
  assert.equal(state.allPages,true)
  assert.deepEqual(f.calls[0].data,{username:login.username,password:login.password})
  const first=(await cloudRequest(f,'getSnapshot')).output
  assert.equal(first.activePageId,'other')
  assert.equal(first.allPages,true)
  assert.deepEqual(first.canvasIndex,[{id:'p',title:'Demo'},{id:'other',title:'foreign'}])
  const [group]=first.canvasGroups
  assert.match(group.id,/^[a-f0-9]{64}$/)
  assert.deepEqual(group.pageIds,['p','other'])
  assert.deepEqual(first.pages.map(p=>p.id),['other'])
  assert.match(first.connectionId,/^[a-f0-9]{64}$/)
  assert.equal(f.actions.length,2)
  assert.ok(!JSON.stringify(first).includes('sid'))
  f.snap.pages.push({id:'new',title:'Added',nodes:[],private:true})
  const selected=(await cloudRequest(f,'getSnapshot',{pageId:'p'})).output
  assert.equal(selected.activePageId,'p')
  assert.deepEqual(selected.pages.map(p=>p.id),['p'])
  assert.deepEqual(selected.canvasIndex.at(-1),{id:'new',title:'Added'})
  assert.equal(selected.connectionId,first.connectionId)
  for (const bad of [{pageId:''},{pageId:123},{pageId:null},{allPages:true}])
    assert.equal((await cloudRequest(f,'getSnapshot',bad)).ok,false)
  f.snap.pages.push({...f.snap.pages[1]})
  assert.equal((await cloudRequest(f,'getSnapshot',{pageId:'other'})).ok,false)
  f.snap.pages.pop()
  f.snap.pages.splice(1,1)
  const fallback=(await cloudRequest(f,'getSnapshot',{pageId:'other'})).output
  assert.equal(fallback.activePageId,'p')
  assert.deepEqual(fallback.canvasIndex.map(p=>p.id),['p','new'])
  await f.clients[0].stop()
  f.deliver=null
  f.manage=f.open()
  const restored=await f.clients.at(-1).restore()
  assert.equal(restored.allPages,true)
  assert.equal(restored.pageId,'p')
  const restoredView=(await cloudRequest(f,'getSnapshot')).output
  assert.equal(restoredView.connectionId,first.connectionId)
  assert.deepEqual(restoredView.canvasGroups,[{...group,pageIds:['p','new']}])
  assert.equal((await f.manage({op:'cloudStop'})).allPages,undefined)
  f.deliver=null
  await f.manage(start)
  const single=(await cloudRequest(f,'getSnapshot')).output
  assert.notEqual(single.connectionId,first.connectionId)
  for (const key of ['allPages','canvasIndex','canvasGroups']) assert.ok(!(key in single))
  assert.equal((await cloudRequest(f,'getSnapshot',{pageId:'new'})).ok,false)
  assert.ok(!JSON.stringify(single).includes('Added'))
})

test('allPages actions require explicit live targets and isolate deliveries even for identical nodes',async t=>{
  const f=fixture(t)
  f.snap.pages[1]={...f.snap.pages[0],id:'other'}
  await f.manage(login)
  assert.equal((await f.manage({...start,allPages:true,remember:true})).allPages,true)
  const second={...target,pageId:'other'}
  const chat=(await cloudRequest(f,'readChat',second)).output
  const fileId=chat.files[0].id
  assert.equal((await cloudRequest(f,'claimDelivery',{...target,fileId})).ok,false)
  assert.equal((await cloudRequest(f,'claimDelivery',{...second,fileId})).ok,true)
  assert.equal((await cloudRequest(f,'runNode',{...send,...second})).ok,true)
  assert.equal((await cloudRequest(f,'stopNode',second)).ok,true)
  for (const name of ['mindflow.runNode','mindflow.stopNode','mindflow.downloadTaskFile']) {
    const calls=f.actions.filter(a=>a.name===name)
    assert.equal(calls.length,1)
    assert.equal(calls[0].input.pageId,'other')
  }
  f.snap.pages.pop()
  const before=f.actions.length
  for (const name of ['readChat','runNode','stopNode','claimDelivery']) {
    const input=name==='runNode'?{...send,requestId:'new'}:name==='claimDelivery'?{...target,fileId}:target
    const {pageId,...missing}=input
    for (const bad of [missing,{...input,pageId:'other'},{...input,pageId:' '}])
      assert.equal((await cloudRequest(f,name,bad)).ok,false)
  }
  assert.ok(f.actions.slice(before).every(a=>a.name==='mindflow.getSnapshot'))
})

test('single-page grants cannot be upgraded by changing the stored flag or request fields',async t=>{
  const f=fixture(t)
  await f.manage({...login,op:'cloudRegister',pageId:'p'})
  assert.equal((await cloudRequest(f,'getSnapshot',{allPages:true})).ok,false)
  await f.clients[0].stop()
  const saved=JSON.parse(fs.readFileSync(f.file))
  saved.auto.allPages=true
  fs.writeFileSync(f.file,JSON.stringify(saved))
  f.manage=f.open()
  const state=await f.clients.at(-1).restore()
  assert.equal(state.running,false)
  assert.equal(state.allPages,undefined)
  await f.manage({op:'cloudLogout'})
  assert.equal((await f.manage({...login,op:'cloudRegister',pageId:'p',allPages:true})).allPages,true)
})

test('overlapping overview and history share only the pending snapshot, with independent target checks',async t=>{
  const f=fixture(t)
  await f.start()
  await until(()=>f.deliver)
  f.actions.length=0
  const gate=Promise.withResolvers()
  f.onAction=name=>name==='mindflow.getSnapshot'?gate.promise:undefined
  const first=f.deliver
  f.queue.push(job('chat','readChat',target),job('wrong','readChat',{...target,expectedSessionId:'old'}))
  first(job('overview','getSnapshot'))
  await until(()=>f.deliver!==first)
  const pending=f.actions.map(a=>a.name)
  gate.resolve()
  await until(()=>f.results.length===3)
  assert.deepEqual(pending,['mindflow.getSnapshot'])
  assert.equal(f.actions.filter(a=>a.name==='mindflow.readChat').length,1)
  assert.equal(f.results.find(r=>r.id==='wrong').response.ok,false)
  assert.equal(f.results.find(r=>r.id==='chat').response.output.orcaSessionId,'sid')
  assert.ok(f.results.find(r=>r.id==='overview').response.output.connectionId)
  f.snap.pages[0].nodes[0].orcaSessionId='new'
  f.deliver(job('later','readChat',target))
  await until(()=>f.results.length===4)
  assert.equal(f.results.at(-1).response.ok,false)
  assert.deepEqual(f.actions.map(a=>a.name),['mindflow.getSnapshot','mindflow.readChat','mindflow.getSnapshot'])
})

test('a write always gets a fresh preflight and invalidates overlapping mobile snapshot reads',async t=>{
  const f=fixture(t)
  await f.start()
  await until(()=>f.deliver)
  f.actions.length=0
  const gate=Promise.withResolvers()
  f.onAction=()=>f.actions.length===1?gate.promise:undefined
  f.queue.push(job('stop','stopNode',target))
  f.deliver(job('overview','getSnapshot'))
  await until(()=>f.results.some(r=>r.id==='stop'))
  f.deliver(job('chat','readChat',target))
  await until(()=>f.results.some(r=>r.id==='chat'))
  gate.resolve()
  await until(()=>f.results.length===3)
  assert.deepEqual(f.actions.map(a=>a.name),['mindflow.getSnapshot','mindflow.getSnapshot','mindflow.stopNode',
    'mindflow.getSnapshot','mindflow.readChat'])
})

test('revocation cancels all waiters on a shared graph before history and publication',async t=>{
  const f=fixture(t)
  await f.start()
  await until(()=>f.deliver)
  f.actions.length=0
  const gate=Promise.withResolvers()
  f.onAction=()=>gate.promise
  const first=f.deliver
  f.queue.push(job('chat','readChat',target))
  first(job('overview','getSnapshot'))
  await until(()=>f.deliver!==first)
  f.scope.vault='revoked'
  gate.resolve()
  await until(()=>f.calls.some(c=>c.route==='unshare'))
  assert.equal((await f.status()).running,false)
  assert.deepEqual(f.actions.map(a=>a.name),['mindflow.getSnapshot'])
  assert.deepEqual(f.results,[])
})

test('failed shared snapshots do not poison the next history read',async t=>{
  const f=fixture(t)
  await f.start()
  await until(()=>f.deliver)
  const gate=Promise.withResolvers()
  f.onAction=()=>gate.promise
  const first=f.deliver
  f.queue.push(job('chat','readChat',target))
  first(job('overview','getSnapshot'))
  await until(()=>f.deliver!==first)
  gate.reject(Error('fixture'))
  await until(()=>f.results.length===2)
  assert.ok(f.results.every(r=>!r.response.ok))
  f.onAction=null
  f.deliver(job('next','readChat',target))
  await until(()=>f.results.length===3)
  assert.equal(f.results.at(-1).response.output.orcaSessionId,'sid')
})

test('cloud connector admits consecutive busy jobs while preserving per-job guards and receipt order',async t=>{
  const f=fixture(t)
  const node=f.snap.pages[0].nodes[0]
  Object.assign(node,{liveState:'working',messageQueue:[]})
  await f.start()
  await until(()=>f.deliver)
  const release=Promise.withResolvers()
  f.onAction=async(name,input)=>{
    if (name!=='mindflow.queue') return
    await release.promise
    node.messageQueue.push({id:input.itemId,text:input.text})
  }
  const jobs=['alpha','beta','gamma'].map(text=>job(text,'runNode',{...target,requestId:text,promptOverride:text}))
  const first=f.deliver
  f.queue.push(...jobs.slice(1))
  first(jobs[0])
  await until(()=>first!==f.deliver)
  release.resolve()
  await until(()=>f.results.length===3)
  for (const [i,item] of jobs.entries()) {
    const {output}=f.results.find(r=>r.id===item.id).response
    assert.equal(output.dispatchQueued,true)
    assert.deepEqual(output.pages[0].nodes[0].queuePreview,jobs.slice(0,i+1).map(j=>j.id))
  }
  assert.equal(f.actions.filter(c=>c.name==='mindflow.queue').length,3)
})

test('Mac polls a full 2 MiB photo message without losing either attachment',async t=>{
  const f=fixture(t),bytes=Buffer.alloc(1024*1024)
  bytes.write('89504e470d0a1a0a',0,'hex')
  const pic={name:'image.png',mimeType:'image/png',dataUrl:'data:image/png;base64,'+bytes.toString('base64')}
  f.queue.push(job('photos','runNode',{...send,images:[pic,pic]}))
  await f.start()
  await until(()=>f.results.length)
  assert.equal(f.results[0].response.ok,true)
  const images=f.actions.find(a=>a.name==='mindflow.runNode').input.images
  assert.ok(images.length===2 && images.every(i=>i.dataUrl===pic.dataUrl))
})

test('device discovery preserves ordinary slash labels and hides workspace paths',async t=>{
  const f=fixture(t)
  f.snap.pages[0].workDir='internal/repo'
  await f.manage(login)
  for (const [label,expected] of [['UI/UX','UI/UX'],['前端 / 后端','前端 / 后端'],['internal/repo','画布'],['/private/work','画布']]) {
    const state=await f.manage({...start,label})
    assert.equal(state.label,expected)
    await f.manage({op:'cloudStop'})
  }
})
