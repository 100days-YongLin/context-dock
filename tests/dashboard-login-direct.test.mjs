import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'

const name='mindflow.loginDirect'
const input={agent:'antigravity',host:'fixture'}
async function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mf-login-'))
  const vault=path.join(root,'vault'),bin=path.join(root,'.local/bin'),file=path.join(bin,'agy')
  fs.mkdirSync(vault)
  fs.mkdirSync(bin,{recursive:true})
  fs.writeFileSync(file,'#!/bin/sh\nexit 1\n',{mode:0o700})
  const config=path.join(vault,'remote-hub.json')
  fs.writeFileSync(config,JSON.stringify({enabled:true,workerId:'fixture',hubUrl:'http://127.0.0.1:1'}))
  const old={...process.env},platform=Object.getOwnPropertyDescriptor(process,'platform')
  t.after(()=>{
    Object.defineProperty(process,'platform',platform)
    for(const key of Object.keys(process.env)) if(!(key in old)) delete process.env[key]
    Object.assign(process.env,old)
    fs.rmSync(root,{recursive:true,force:true})
  })
  Object.assign(process.env,{HOME:root,PATH:bin,CONTEXT_DOCK_VAULT:vault,CONTEXT_DOCK_DISABLE_ORCA_DB:'1',
    MINDFLOW_NATIVE_ONLY:'1',MINDFLOW_TEST_DIRECT_CATALOG:'0',MINDFLOW_TEST_CODEX:'1',CODEX_BIN:path.join(root,'missing')})
  const src=new URL('../context-dock-plugin/src/',import.meta.url)
  for(const f of fs.readdirSync(src)) if(f.endsWith('.mjs') && f!=='mobile-cloud.mjs'){
    let code=fs.readFileSync(new URL(f,src),'utf8')
    if(f==='action-router.mjs'){
      assert.match(code,/from 'node:child_process'/)
      code=code.replace("from 'node:child_process'","from './terminal-stub.mjs'")
    }
    fs.writeFileSync(path.join(root,f),code)
  }
  fs.writeFileSync(path.join(root,'terminal-stub.mjs'),`
    export const calls=[]
    export function execFile(file,args,opts,cb){
      calls.push({file,args,opts})
      cb(calls.length===3 ? Error('private fixture diagnostic') : null,'')
    }`)
  const load=f=>import(pathToFileURL(path.join(root,f+'.mjs')))
  const {calls}=await load('terminal-stub')
  const {ensureDashboardServer,stopDashboardServer}=await load('dashboard-server')
  const {url}=await ensureDashboardServer({preferredPort:0,onMountChange(){}})
  t.after(stopDashboardServer)
  Object.defineProperty(process,'platform',{value:'darwin',configurable:true})
  async function post(payload=input,headers={},extra={},suffix=''){
    const r=await fetch(url+'/api/request'+suffix,{method:'POST',headers:{origin:url,'sec-fetch-site':'same-origin',
      'content-type':'application/json',...headers},body:JSON.stringify({name,input:payload,...extra})})
    return {status:r.status,cache:r.headers.get('cache-control'),...await r.json()}
  }
  return {root,file,config,calls,post,load}
}

test('loginDirect rejects other devices, forwarded requests, plugin, mobile and injected fields',async t=>{
  const {calls,post,load}=await fixture(t)
  const {dispatchHubAction}=await load('action-router')
  const {mobileAction}=await load('mobile-actions')
  for(const extra of [{},{localDashboard:true},{clientOnly:true},{localDashboard:true,directLogin:true,workerHub:{}},
    {localDashboard:true,directLogin:true,clientOnly:true}])
    await assert.rejects(dispatchHubAction(name,input,extra),{statusCode:403})
  await assert.rejects(mobileAction({name,input},'page',async()=>{throw Error('forwarded')},'device'),e=>e.message!=='forwarded')
  for(const headers of [{origin:''},{origin:'http://localhost:1'},{'sec-fetch-site':''},{'sec-fetch-site':'cross-site'},
    {'x-forwarded-host':'localhost'},{forwarded:'for=proxy'},{via:'proxy'},{authorization:'Bearer test'},
    {'x-mindflow-desktop':'1'},{'x-real-ip':'127.0.0.1'}])
    assert.equal((await post(input,headers)).status,403)
  assert.equal((await post(input,{}, {},'?remote')).status,403)
  assert.equal((await post(input,{'content-type':'text/plain'})).status,415)
  assert.equal((await post(input,{},{directLogin:true})).ok,false)
  for(const payload of [null,[],{},...['other','local','auto','fixture ','fixture;echo x',1].map(host=>({...input,host})),
    {...input,agent:'codex'},{...input,command:'login'},{...input,path:'/tmp/agy'},{...input,localDashboard:true}])
    assert.equal((await post(payload)).ok,false)
  assert.deepEqual(calls,[])
})

test('loginDirect opens only the fixed Terminal login on the matched local device, with no retries',async t=>{
  const {calls,post,config,file,root}=await fixture(t)
  const ok={status:200,cache:'no-store',ok:true,output:{opened:true}}
  assert.deepEqual(await post(),ok)
  assert.equal(calls.length,1)
  const call=calls[0]
  assert.equal(call.file,'/usr/bin/osascript')
  assert.deepEqual(call.args,['-e',call.args[1],file])
  assert.match(call.args[1],/quoted form of \(item 1 of argv\)/)
  assert.match(call.args[1],/do script \(cli & " login"\)/)
  assert.ok(!call.args[1].includes('fixture'))
  assert.deepEqual(call.opts.env,{PATH:'/usr/bin:/bin'})
  fs.unlinkSync(config)
  assert.equal((await post()).status,403)
  const local={...input,host:'local'}
  assert.deepEqual(await post(local),ok)
  const failed=await post(local)
  assert.equal(failed.ok,false)
  assert.doesNotMatch(failed.error,/private fixture/)
  fs.renameSync(file,path.join(root,'agy'))
  process.env.PATH=root
  assert.equal((await post(local)).ok,false)
  Object.defineProperty(process,'platform',{value:'linux'})
  process.env.PATH=path.dirname(file)
  fs.renameSync(path.join(root,'agy'),file)
  assert.equal((await post(local)).ok,false)
  assert.equal(calls.length,3)
})
