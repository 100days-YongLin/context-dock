import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {setTimeout as delay} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'

const stub=`
import fs from 'node:fs'
import assert from 'node:assert/strict'
const home=process.env.HOME
assert.equal(process.argv.length,3)
assert(!process.env.ORCA_SECRET)
assert(!process.env.NODE_OPTIONS)
const dirs=process.env.PATH.split(':')
assert.equal(dirs[0],home+'/.npm-global/bin')
assert(dirs.includes('/usr/local/bin'))
assert.equal(process.execPath,fs.readFileSync(home+'/node-path','utf8'))
const mode=process.argv[2]
fs.appendFileSync(home+'/calls',mode+'\\n')
const behavior=fs.readFileSync(home+'/mode','utf8')
if(behavior==='hang') setInterval(()=>{},500)
else if(behavior==='conflict') {
  console.error('PRIVATE fake credentials')
  console.log('{"ready":true,"registeredNow":true}')
  process.exitCode=1
} else if(behavior==='invalid') console.log('{"ready":true,"registeredNow":true}\\nPRIVATE')
else if(mode==='--ensure') {
  console.log('PRIVATE '+ 'x'.repeat(9000))
  console.log(JSON.stringify({ready:true,registeredNow:behavior==='new',extra:'PRIVATE'}))
} else if(mode==='--dashboard-login') {
  if(behavior==='no-window') console.log('NOT_LOGIN_READY')
  else {
    process.stdout.write('LOGIN_')
    setTimeout(()=>console.log('READY'),10)
    const timer=setInterval(()=>{if(fs.existsSync(home+'/closed')) clearInterval(timer)},20)
    setTimeout(()=>process.exit(1),5000).unref()
  }
} else process.exitCode=1
`

async function fixture(t) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf browser ')))
  const src=path.join(home,'context-dock-plugin/src')
  const overrides={MINDFLOW_TEST_CODEX:'1',CODEX_BIN:home+'/.npm-global/bin/codex',HOME:home,PATH:'/usr/bin:/bin',CODEX_HOME:home+'/.codex',
    CONTEXT_DOCK_VAULT:home+'/vault',ORCA_USER_DATA_PATH:home+'/profile',ORCA_CLI_COMMAND:home+'/missing',
    ORCA_SECRET:'PRIVATE',NODE_OPTIONS:'--no-warnings'}
  const saved=Object.keys(overrides).map(key=>[key,process.env[key]])
  let server
  t.after(()=>{
    server?.stopDashboardServer()
    for (const [key,value] of saved) {
      if (value===undefined) delete process.env[key]
      else process.env[key]=value
    }
    fs.rmSync(home,{recursive:true,force:true})
  })
  Object.assign(process.env,overrides)
  fs.mkdirSync(home+'/.npm-global/bin',{recursive:true})
  fs.writeFileSync(home+'/.npm-global/bin/codex','#!/bin/sh\nexit 99\n',{mode:0o700})
  fs.writeFileSync(home+'/node-path',process.execPath)
  fs.mkdirSync(src,{recursive:true})
  const original=new URL('../context-dock-plugin/src/',import.meta.url)
  for(const name of fs.readdirSync(original).filter(f=>f.endsWith('.mjs'))) {
    fs.copyFileSync(new URL(name,original),path.join(src,name))
  }
  fs.mkdirSync(home+'/scripts')
  const script=home+'/scripts/setup-browser.mjs'
  fs.writeFileSync(script,stub)
  fs.writeFileSync(home+'/calls','')
  const behavior=value=>fs.writeFileSync(home+'/mode',value)
  behavior('new')
  const calls=()=>fs.readFileSync(home+'/calls','utf8').trim().split('\n').filter(Boolean)
  const {createBrowserDashboard}=await import(pathToFileURL(src+'/browser-dashboard.mjs'))
  return {home,script,calls,behavior,createBrowserDashboard,async serve(onVaultChange){
    server=await import(pathToFileURL(src+'/dashboard-server.mjs'))
    return server.ensureDashboardServer({preferredPort:0,onMountChange(){},onVaultChange})
  }}
}

async function waitFor(status,state) {
  const deadline=Date.now()+5000
  let result
  do {
    result=await status()
    if(result.state===state) return result
    await delay(15)
  } while(Date.now()<deadline)
  assert.fail(JSON.stringify(result))
}

test('local Dashboard only accepts explicit same-origin actions, never broadcasts, and serializes all tabs',async t=>{
  const f=await fixture(t)
  let changes=0
  const {url}=await f.serve(()=>changes++)
  fs.writeFileSync(f.home+'/vault/remote-hub.json',JSON.stringify({enabled:true,hubUrl:'http://127.0.0.1:1',workerId:'fake'}))
  async function post(input,headers={},expected=200) {
    const res=await fetch(url+'/api/request',{method:'POST',headers:{origin:url,'content-type':'application/json',...headers},
      body:JSON.stringify({name:'mindflow.browser',input})})
    const body=await res.json()
    assert.equal(res.status,expected,JSON.stringify(body))
    if(expected===200) assert.equal(res.headers.get('cache-control'),'no-store')
    assert(!JSON.stringify(body).includes('PRIVATE'))
    return body.output
  }
  const call=op=>post({op})
  const status=()=>call('status')
  for(const headers of [{origin:''},{origin:url+'1'},{origin:'https://example.org'},
    {'x-forwarded-for':'127.0.0.1'},{forwarded:'for=local'},{'sec-fetch-site':'cross-site'}]) {
    await post({op:'ensure'},headers,403)
  }
  for(const input of [null,undefined,[],{},'ensure',{op:'remove'},{op:'ensure',command:'bad'},
    {op:'login',url:'https://example.org'},{op:'status',token:'fake'}]) await post(input,{},400)
  assert.equal((await status()).state,'idle')
  assert.equal((await call('login')).state,'error')
  assert.deepEqual(f.calls(),[])
  const batch=await Promise.all(Array.from({length:6},()=>call('ensure')))
  assert(batch.some(x=>x.state==='preparing'))
  const ready=await waitFor(status,'ready')
  assert.equal(ready.registeredNow,true)
  assert.deepEqual(await call('ensure'),ready)
  assert.deepEqual(f.calls(),['--ensure'])
  assert.equal((await call('login')).state,'opening')
  await waitFor(status,'login')
  for(const op of ['login','ensure','status']) assert.equal((await call(op)).state,'login')
  fs.writeFileSync(f.home+'/closed','')
  assert.deepEqual(await waitFor(status,'ready'),ready)
  assert.deepEqual(f.calls(),['--ensure','--dashboard-login'])
  assert.equal(changes,0)
})

test('explicit ensure refreshes expired cache, malformed or failed jobs stay private and retryable',async t=>{
  const f=await fixture(t)
  const action=f.createBrowserDashboard({cacheMs:5})
  const call=op=>action({op})
  const wait=state=>waitFor(()=>call('status'),state)
  for(const mode of ['conflict','invalid','new']) {
    f.behavior(mode)
    assert.equal(call('ensure').state,'preparing')
    const result=await wait(mode==='new'?'ready':'error')
    assert(!JSON.stringify(result).includes('PRIVATE'))
  }
  await delay(25)
  assert.equal(call('status').state,'ready')
  assert.equal(f.calls().length,3)
  f.behavior('existing')
  assert.equal(call('ensure').state,'preparing')
  assert.equal((await wait('ready')).registeredNow,false)
  f.behavior('no-window')
  assert.equal(call('login').state,'opening')
  await wait('error')
  fs.unlinkSync(f.script)
  call('ensure')
  assert(!JSON.stringify(await wait('error')).includes(f.home))
})

test('setup and window startup timeouts release the lock, confirmed login waits for manual close',async t=>{
  const f=await fixture(t)
  const action=f.createBrowserDashboard({prepareMs:800,openMs:500})
  const call=op=>action({op})
  const wait=state=>waitFor(()=>call('status'),state)
  f.behavior('hang')
  call('ensure')
  assert.equal(call('login').state,'preparing')
  assert.match((await wait('error')).message,/超时/)
  f.behavior('existing')
  call('ensure')
  await wait('ready')
  f.behavior('hang')
  call('login')
  assert.match((await wait('error')).message,/超时/)
  f.behavior('existing')
  call('login')
  await wait('login')
  await delay(550)
  assert.equal(call('status').state,'login')
  fs.writeFileSync(f.home+'/closed','')
  await wait('ready')
})
