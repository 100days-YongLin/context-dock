import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {execFileSync} from 'node:child_process'
import {readAccessMode} from '../mindflow-hub/direct-access.mjs'

const source=new URL('../context-dock-plugin/src/',import.meta.url)
const shared=new URL('../mindflow-hub/direct-access.mjs',import.meta.url)
const get='mindflow.getAccessMode',set='mindflow.setAccessMode'
const grant={mode:'full',confirmed:true}

function fixture(t) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf-access-')))
  const old=process.env.HOME
  process.env.HOME=home
  t.after(()=>{
    if (old===undefined) delete process.env.HOME
    else process.env.HOME=old
    fs.rmSync(home,{recursive:true,force:true})
  })
  assert.equal(os.homedir(),home)
  const dir=path.join(home,'.mindflow-access-v1')
  return {home,dir,file:path.join(dir,'mode.json')}
}

test('missing, nonprivate, malformed and linked grants fail closed without repairing files',t=>{
  const {home,dir,file}=fixture(t)
  assert.equal(readAccessMode(),'default')
  assert.equal(fs.existsSync(dir),false)
  fs.mkdirSync(dir,{mode:0o700})
  const valid='{"version":1,"mode":"full"}\n'
  for (const value of ['full','{}','{"mode":"full"}','{"version":1,"mode":"full","other":true}\n',valid.repeat(10)]) {
    fs.writeFileSync(file,value,{mode:0o600})
    assert.equal(readAccessMode(),'default')
  }
  fs.writeFileSync(file,valid)
  assert.equal(readAccessMode(),'full')
  fs.chmodSync(dir,0o755)
  assert.equal(readAccessMode(),'default')
  fs.chmodSync(dir,0o700)
  fs.chmodSync(file,0o644)
  assert.equal(readAccessMode(),'default')
  fs.chmodSync(file,0o600)
  const other=path.join(home,'other')
  fs.linkSync(file,other)
  assert.equal(readAccessMode(),'default')
  fs.unlinkSync(file)
  fs.symlinkSync(other,file)
  assert.equal(readAccessMode(),'default')
  fs.unlinkSync(file)
  fs.renameSync(other,file)
  fs.renameSync(dir,other)
  fs.symlinkSync(other,dir)
  assert.equal(readAccessMode(),'default')
  assert.equal(fs.readFileSync(file,'utf8'),valid)
})

async function dashboard(t) {
  const f=fixture(t)
  const src=path.join(f.home,'src')
  fs.mkdirSync(src)
  const mock=(name,text)=>fs.writeFileSync(path.join(src,name+'.mjs'),text)
  const load=name=>import(pathToFileURL(path.join(src,name+'.mjs')))
  fs.copyFileSync(new URL('dashboard-server.mjs',source),path.join(src,'dashboard-server.mjs'))
  fs.copyFileSync(new URL('standalone.mjs',source),path.join(src,'standalone.mjs'))
  fs.copyFileSync(shared,path.join(src,'direct-access.mjs'))
  // A private copy replaces the OS interaction. No test switch in production.
  const access=fs.readFileSync(new URL('access-dashboard.mjs',source),'utf8')
    .replace("'node:child_process'","'./fake-confirm.mjs'")
  assert.doesNotMatch(access,/node:child_process/)
  mock('access-dashboard',access)
  mock('fake-confirm',`
    export const fake={calls:0}
    export function execFile(command,args,options,callback) {
      if (command!=='/usr/bin/osascript' || args[0]!=='-e') throw Error()
      fake.calls++
      const finish=()=>callback(null,{stdout:fake.reply || ''})
      if (fake.hold) fake.release=finish
      else finish()
    }`)
  mock('direct-device','export const catalogEvents=new EventTarget()')
  mock('browser-dashboard',"export const browserAction='browser',browserDashboard=()=>{}")
  mock('client-dashboard',"export const clientAction='client',clientDashboard=()=>{}")
  mock('hzpj-overview',"export const overviewAction='overview',hzpjOverview=()=>{}")
  mock('mobile-gateway',"export const mobileName='mobile',createMobileGateway=()=>({stop(){}})")
  mock('mindflow-core','export function pollLocalDashboard() {}')
  mock('vault-core',`
    export const getMountedVaultDir=()=>process.env.HOME,getFullSnapshot=()=>({})
    export const readVaultState=()=>({}),saveVaultState=()=>{}`)
  mock('remote-hub-bridge','export const readRemoteHubConfig=()=>({enabled:true}),syncEmbeddedRemoteWorker=()=>{}')
  mock('action-router','export const dispatched=[],dispatchHubAction=(...args)=>dispatched.push(args)')
  const {fake}=await load('fake-confirm')
  const {dispatched}=await load('action-router')
  const server=await load('dashboard-server')
  const {url}=await server.ensureDashboardServer({preferredPort:0,onMountChange(){}})
  t.after(()=>server.stopDashboardServer())
  async function post(name,input,headers={},extra={}) {
    const res=await fetch(url+'/api/request',{method:'POST',headers:{
      origin:url,'content-type':'application/json','sec-fetch-site':'same-origin',...headers
    },body:JSON.stringify({name,input,...extra}),signal:AbortSignal.timeout(3000)})
    return {status:res.status,cache:res.headers.get('cache-control'),...await res.json()}
  }
  return {...f,post,fake,dispatched}
}

test('only the local Dashboard accepts exact same-origin access requests',async t=>{
  const {post,fake,dispatched,dir}=await dashboard(t)
  for (const headers of [{origin:''},{origin:'https://example.invalid'},{origin:'http://localhost:42'},
    {'sec-fetch-site':'cross-site'},{'sec-fetch-site':''},{forwarded:'for=localhost'},
    {'x-forwarded-host':'localhost'},{authorization:'Bearer fake'},{'x-mindflow-desktop':'fake'}]) {
    assert.equal((await post(get,{},headers)).status,403)
    assert.equal((await post(set,grant,headers)).status,403)
  }
  assert.equal((await post(set,grant,{'content-type':'text/plain; application/json'})).status,415)
  for (const input of [null,[],{},true,{mode:'full'},{...grant,confirmed:'true'},{...grant,mode:'other'},
    {...grant,host:'worker'},{...grant,path:'other'},{...grant,localDashboard:true}])
    assert.equal((await post(set,input)).status,400)
  assert.equal((await post(get,{mode:'full'})).status,400)
  assert.equal((await post(set,grant,{},{trusted:true})).status,400)
  assert.equal((await post([set],grant)).status,403)
  assert.equal(fake.calls,0)
  assert.equal(fs.existsSync(dir),false)
  assert.deepEqual(dispatched,[])
  await post('mindflow.runNode',{...grant,accessMode:'full'})
  assert.equal(dispatched.length,1)
  assert.equal(readAccessMode(),'default')
})

test('full needs separate native approval and is private, persistent and shared across launches',async t=>{
  const {post,fake,dispatched,home,dir,file}=await dashboard(t)
  const first=await post(get,{})
  assert.equal(first.cache,'no-store')
  assert.deepEqual(first.output,{mode:'default'})
  assert.equal((await post(set,grant)).status,403)
  assert.equal(fs.existsSync(dir),false)
  fake.reply='approved'
  fake.hold=true
  const pending=post(set,grant)
  for (let i=0;i<100 && !fake.release;i++) await new Promise(resolve=>setTimeout(resolve,5))
  assert.equal((await post(set,grant)).status,409)
  fake.release()
  assert.deepEqual((await pending).output,{mode:'full'})
  assert.equal(fs.statSync(dir).mode & 0o777,0o700)
  assert.equal(fs.statSync(file).mode & 0o777,0o600)
  assert.equal(readAccessMode(),'full')
  assert.deepEqual((await post(get,{})).output,{mode:'full'})
  const launch=HOME=>execFileSync(process.execPath,['--input-type=module','-e',
    'import {readAccessMode} from '+JSON.stringify(shared.href)+';process.stdout.write(readAccessMode())'],
    {env:{HOME,PATH:'',MINDFLOW_ACCESS_MODE:'full',CONTEXT_DOCK_VAULT:home+'/different'},cwd:home,encoding:'utf8'})
  assert.equal(launch(home),'full')
  assert.equal(launch(home+'/src'),'default')
  assert.deepEqual((await post(set,{mode:'default',confirmed:true})).output,{mode:'default'})
  assert.equal(launch(home),'default')
  assert.deepEqual(fs.readdirSync(dir),['mode.json'])
  fs.renameSync(file,file+'.old')
  fs.symlinkSync(file+'.old',file)
  assert.equal((await post(set,{mode:'default',confirmed:true})).status,400)
  assert.equal(fs.lstatSync(file).isSymbolicLink(),true)
  assert.deepEqual(dispatched,[])
})
