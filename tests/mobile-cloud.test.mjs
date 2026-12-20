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
  const node={id:'n',title:'test',orcaSessionId:'sid',sessionHost:'w2',liveState:'done',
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
