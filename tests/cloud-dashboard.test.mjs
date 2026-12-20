import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'

async function fixture(t,{modern=false,delayImport=false}={}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cloud-dashboard-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const source=new URL('../context-dock-plugin/src/',import.meta.url)
  fs.copyFileSync(new URL('dashboard-server.mjs',source),path.join(dir,'dashboard-server.mjs'))
  fs.copyFileSync(new URL('standalone.mjs',source),path.join(dir,'standalone.mjs'))
  const mock=(file,code)=>fs.writeFileSync(path.join(dir,file+'.mjs'),code)
  // Exercise the real loopback request handler. Replace every service that
  // could write preferences, start discovery or reach another computer.
  mock('direct-device',"export const catalogEvents=new EventTarget()")
  mock('browser-dashboard',"export const browserAction='browser',browserDashboard=()=>{}")
  mock('client-dashboard',"export const clientAction='client',clientDashboard=()=>{}")
  mock('hzpj-overview',"export const overviewAction='overview',hzpjOverview=()=>{}")
  mock('vault-core',`
    export const getMountedVaultDir=()=>'/fixture'
    export const getFullSnapshot=()=>({})
    export const readVaultState=()=>({})
    export function saveVaultState() {}
  `)
  mock('mindflow-core','export async function pollLocalDashboard() {}')
  mock('remote-hub-bridge',`
    export const readRemoteHubConfig=()=>({enabled:true,workerId:'fixture',hubUrl:'https://hub.invalid',token:'private-token'})
    export function syncEmbeddedRemoteWorker() {}
  `)
  mock('action-router',`
    export const dispatched=[]
    export async function dispatchHubAction(...args) { dispatched.push(args); return {} }
  `)
  mock('mobile-gateway',`
    export const mobileName='mindflow.mobile'
    export const lan=[]
    export function createMobileGateway() {
      return {manage({op}){lan.push(op);return {op}},stop(){lan.push('closed')}}
    }
  `)
  mock('cloud-control',`
    export const control={calls:[],stops:0,stopOptions:[],restores:0}
    export const gate=Promise.withResolvers()
    export const restoring=Promise.withResolvers()
  `)
  mock('mobile-cloud',`
    import {control,gate,restoring} from './cloud-control.mjs'
    if (${delayImport}) await gate.promise
    export function createMobileCloud(deps) {
      control.options=deps
      return {
        ...(${modern} && {async restore(){
          control.restores++
          return restoring.promise
        }}),
        async manage(input) {
          control.calls.push(input)
          if (input.username==='fail') throw Error(input.password)
          if (input.label==='slow') await new Promise(resolve=>control.release=resolve)
          return {username:'User',running:false,online:false,pageId:'',label:'',error:'',token:'private-token',autoConnect:control.autoConnect,allPages:control.allPages}
        },
        stop(options){control.stops++;control.stopOptions.push(options)}
      }
    }
  `)
  const load=file=>import(pathToFileURL(path.join(dir,file+'.mjs')))
  const {control:cloud,gate,restoring}=await load('cloud-control')
  const dashboard=await load('dashboard-server')
  const {url}=await dashboard.ensureDashboardServer({preferredPort:0,onMountChange(){}})
  t.after(()=>{dashboard.stopDashboardServer();gate.resolve();restoring.resolve()})
  async function post(input,headers={},name='mindflow.mobile',raw) {
    const response=await fetch(url+'/api/request',{method:'POST',headers:{origin:url,'content-type':'application/json',...headers},
      body:raw || JSON.stringify({name,input})})
    const text=await response.text()
    assert.doesNotMatch(text,/private-token|test-password/)
    return {status:response.status,cache:response.headers.get('cache-control'),...JSON.parse(text)}
  }
  return {dashboard,post,cloud,gate,restoring,loaded:()=>load('mobile-cloud'),...await load('mobile-gateway'),...await load('action-router')}
}

const auth={username:'User_1.-',password:' test-password '}
test('cloud management requires local same-origin JSON and never reaches LAN or the Hub',async t=>{
  const {post,cloud,lan,dispatched}=await fixture(t)
  const login={op:'cloudLogin',...auth}
  for (const headers of [{origin:''},{origin:'https://example.invalid'},{origin:'http://localhost:1'},
    {'sec-fetch-site':'cross-site'},{forwarded:'for=127.0.0.1'},{'x-forwarded-host':'localhost'}])
    assert.equal((await post(login,headers)).status,403)
  assert.equal((await post(login,{'content-type':'text/plain; application/json'})).status,415)
  for (const input of [{op:'cloudRequest'},{op:'cloudStart',pageId:' '},{...login,url:'https://example.invalid'},
    {...login,password:'12345'},{...login,username:'用户'},{op:'cloudStop',password:auth.password},
    {op:'cloudStatus',token:'private-token'},{op:'cloudStart',pageId:'p',label:1}])
    assert.equal((await post(input)).status,400)
  assert.equal((await post(null,{},undefined,'{"password":"test-password",bad}')).status,400)
  assert.deepEqual(cloud.calls,[])
  const commands=[{op:'cloudStatus'},{op:'cloudRegister',...auth},login,
    {op:'cloudStart',pageId:'p',label:'测试画布'},{op:'cloudStop'},{op:'cloudLogout'}]
  for (const input of commands) {
    const result=await post(input)
    assert.equal(result.cache,'no-store')
    assert.deepEqual(result.output,{username:'User',running:false,online:false,pageId:'',label:'',error:''})
  }
  assert.deepEqual(cloud.calls,commands)
  assert.equal((await post({...login,username:'fail'})).status,400)
  assert.deepEqual(lan,[])
  assert.deepEqual(dispatched,[])
  assert.equal(cloud.options.scope().workerId,'fixture')
  await cloud.options.dispatch('mindflow.getSnapshot',{})
  assert.deepEqual(dispatched,[['mindflow.getSnapshot',{},{localDashboard:false}]])
})

test('LAN and cloud stops are independent, mount changes, Hub changes and shutdown stop both',async t=>{
  const {post,cloud,lan,dashboard}=await fixture(t)
  await post({op:'cloudStart',pageId:'p'})
  await post({op:'stop'})
  assert.equal(cloud.stops,0)
  await post({op:'cloudStop'})
  assert.deepEqual(lan,['stop'])
  const pending=post({op:'cloudStart',pageId:'p',label:'slow'})
  for (let n=0;n<200 && !cloud.release;n++) await new Promise(resolve=>setTimeout(resolve,5))
  assert.equal(typeof cloud.release,'function')
  assert.equal((await post({}, {},'vault.switchMount')).status,200)
  cloud.release()
  assert.equal((await pending).status,400)
  assert.equal(cloud.stops,1)
  await post({op:'cloudStart',pageId:'p'})
  assert.equal((await post({}, {},'mindflow.setHubConfig')).status,200)
  assert.equal(cloud.stops,2)
  dashboard.stopDashboardServer()
  assert.equal(cloud.stops,3)
  assert.deepEqual(cloud.stopOptions,[{forget:true},{forget:true},undefined])
  assert.deepEqual(lan,['stop','closed','closed','closed'])
})

test('Dashboard counts Unicode code points and forwards passwords unchanged',async t=>{
  const {post,cloud}=await fixture(t)
  for (const op of ['cloudLogin','cloudRegister']) {
    for (const password of ['12345','🌊'.repeat(5),'a'.repeat(129),'🌊'.repeat(129)]) {
      const before=cloud.calls.length
      const result=await post({op,...auth,password})
      assert.equal(result.status,400)
      assert.match(result.error,/密码需为 6 至 128 个字符/)
      assert.equal(cloud.calls.length,before)
    }
    for (const password of ['123456',' 1234 ','🌊'.repeat(128),auth.password]) {
      const input={op,...auth,password}
      assert.equal((await post(input)).status,200)
      assert.deepEqual(cloud.calls.at(-1),input)
    }
  }
})

test('only valid page IDs and boolean sharing preferences pass the local boundary',async t=>{
  const {cloud,post}=await fixture(t)
  const start={op:'cloudStart',pageId:'canvas',label:'演示'}
  const login={op:'cloudLogin',...auth,pageId:'canvas'}
  for (const op of ['cloudLogin','cloudRegister']) {
    for (const pageId of ['',null,[],1,'  ','a'.repeat(257)])
      assert.equal((await post({...login,op,pageId})).status,400)
    for (const extra of [{remember:true},{label:'ignored'},{autoConnect:true}])
      assert.equal((await post({...login,op,...extra})).status,400)
  }
  for (const remember of [null,1,'false',[],{}]) assert.equal((await post({...start,remember})).status,400)
  assert.equal((await post({...start,remember:true},{origin:''})).status,403)
  assert.deepEqual(cloud.calls,[])
  cloud.autoConnect=true
  const commands=[login,{...login,op:'cloudRegister'},{...start,remember:true}]
  for (const input of commands) {
    const result=await post(input)
    assert.equal(result.output.autoConnect,true)
    assert.deepEqual(cloud.calls.at(-1),input)
  }
  cloud.autoConnect='true'
  assert.equal('autoConnect' in (await post({...start,remember:false})).output,false)
  assert.deepEqual(cloud.calls.at(-1),start)
})

test('Dashboard restores once without blocking status, LAN or pause, and tolerates failure',async t=>{
  const {cloud,post,dashboard,restoring,loaded}=await fixture(t,{modern:true})
  await loaded()
  await dashboard.ensureDashboardServer()
  assert.equal(cloud.restores,1)
  assert.equal((await post({op:'cloudStatus'})).status,200)
  assert.equal((await post({op:'status'})).status,200)
  assert.equal((await post({op:'cloudStop'})).status,200)
  restoring.reject(Error('test-password'))
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal((await post({op:'cloudStatus'})).status,200)
  assert.equal(cloud.restores,1)
  dashboard.stopDashboardServer()
  assert.deepEqual(cloud.stopOptions,[undefined])
})

test('late cloud imports cannot restore after shutdown or a scope change',async t=>{
  for (const action of ['vault.switchMount','mindflow.setHubConfig',null]) {
    const {dashboard,cloud,gate,loaded,post}=await fixture(t,{modern:true,delayImport:true})
    if (action) assert.equal((await post({}, {},action)).status,200)
    else dashboard.stopDashboardServer()
    gate.resolve()
    await loaded()
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(cloud.restores,0)
    assert.deepEqual(cloud.stopOptions,action?[{forget:true}]:[])
    if (!action) assert.equal(cloud.options,undefined)
  }
})

test('all-canvas access requires explicit local consent and a preferred page, independently of remember',async t=>{
  const {cloud,post,lan,dispatched}=await fixture(t)
  const start={op:'cloudStart',pageId:'preferred',label:'示例'}
  const commands=[{op:'cloudLogin',...auth,pageId:'preferred'},{op:'cloudRegister',...auth,pageId:'preferred'},start]
  for (const command of commands) {
    for (const allPages of [false,null,1,'true',[],{}])
      assert.equal((await post({...command,allPages})).status,400)
    for (const pageId of [undefined,null,' ','a'.repeat(257),[]])
      assert.equal((await post({...command,pageId,allPages:true})).status,400)
    assert.equal((await post({...command,allPages:true},{origin:''})).status,403)
    assert.equal((await post({...command,allPages:true,canvasIndex:[]})).status,400)
  }
  for (const op of ['cloudStatus','cloudStop','cloudLogout','start'])
    assert.equal((await post({op,allPages:true,pageId:'preferred',...(op==='start' && {trustedLan:true})})).status,400)
  assert.deepEqual(cloud.calls,[])
  assert.deepEqual(lan,[])
  assert.deepEqual(dispatched,[])

  for (const command of [...commands,{...start,remember:true}]) {
    const input={...command,allPages:true}
    const result=await post(input)
    assert.equal(result.status,200)
    assert.deepEqual(cloud.calls.at(-1),input)
    // An old module cannot confirm the wider scope. Never echo the request flag.
    assert.equal('allPages' in result.output,false)
  }
  cloud.allPages=true
  assert.equal((await post({...start,remember:false,allPages:true})).output.allPages,true)
  assert.deepEqual(cloud.calls.at(-1),{...start,allPages:true})
  cloud.autoConnect=true
  const restored=await post({op:'cloudStatus'})
  assert.equal(restored.output.autoConnect,true)
  assert.equal(restored.output.allPages,true)
  for (const value of [false,'true',1,undefined]) {
    cloud.allPages=value
    const result=await post({...start,remember:true})
    assert.equal('allPages' in result.output,false)
    assert.deepEqual(cloud.calls.at(-1),{...start,remember:true})
  }
})
