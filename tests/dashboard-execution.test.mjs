import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {once} from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {pathToFileURL} from 'node:url'

const catalog='mindflow.executionCatalog',configure='mindflow.configureExecution'
const target={pageId:'page',nodeId:'node',expectedSessionId:'old'}
const select={...target,workerId:'mini',model:'default',effort:'',backgroundBrowser:false,includeChildren:false}

async function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mf-dashboard-execution-'))
  const vault=path.join(root,'vault')
  fs.mkdirSync(vault)
  const env={HOME:root,CONTEXT_DOCK_VAULT:vault,CONTEXT_DOCK_DISABLE_ORCA_DB:'1',MINDFLOW_NATIVE_ONLY:'1'}
  for(const [key,value] of Object.entries(env)){
    const old=process.env[key]
    process.env[key]=value
    t.after(()=>{if(old===undefined) delete process.env[key];else process.env[key]=old})
  }
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const src=new URL('../context-dock-plugin/src/',import.meta.url)
  // Real Dashboard, router and bridge. Omit automatic account restoration.
  for(const name of fs.readdirSync(src)) if(name.endsWith('.mjs') && name!=='mobile-cloud.mjs')
    fs.copyFileSync(new URL(name,src),path.join(root,name))
  const load=name=>import(pathToFileURL(path.join(root,name+'.mjs')))
  const calls=[],token='fake-fixture-credential'
  let mode='ok'
  const hub=http.createServer(async(req,res)=>{
    let data=''
    for await(const b of req) data+=b
    const {name,input}=JSON.parse(data)
    calls.push({name,input,path:req.url,authenticated:req.headers.authorization==='Bearer '+token})
    if(mode==='redirect') return res.writeHead(307,{Location:'/redirected'}).end()
    if(mode==='error') return res.end(JSON.stringify({ok:false,error:token}))
    if(mode==='changed') config({workerId:'new'})
    const model={id:'sample',label:'Sample',efforts:['high'],token}
    const worker={workerId:'mini',label:mode==='echo'?token:'Mini',online:true,ready:true,models:[model],token}
    const effective={workerId:'mini',model:'default',effort:'',backgroundBrowser:false,token}
    res.end(JSON.stringify({ok:true,output:{workers:[worker],effective,affectedCount:1,hubConfig:{token}}}))
  })
  hub.listen(0,'127.0.0.1')
  await once(hub,'listening')
  t.after(()=>{hub.closeAllConnections();hub.close()})
  function config(patch={}) {
    fs.writeFileSync(path.join(vault,'remote-hub.json'),JSON.stringify({
      enabled:true,workerId:'fixture',hubUrl:'http://127.0.0.1:'+hub.address().port,token,...patch}))
  }
  config()
  const {ensureDashboardServer,stopDashboardServer}=await load('dashboard-server')
  const {url}=await ensureDashboardServer({preferredPort:0,onMountChange(){}})
  t.after(stopDashboardServer)
  async function post(name,input,headers={},extra={}) {
    const r=await fetch(url+'/api/request',{method:'POST',headers:{origin:url,'sec-fetch-site':'same-origin',
      'content-type':'application/json',...headers},body:JSON.stringify({name,input,...extra})})
    const text=await r.text()
    assert.ok(!text.includes(token))
    return {status:r.status,cache:r.headers.get('cache-control'),...JSON.parse(text)}
  }
  return {post,calls,config,load,set:value=>{mode=value}}
}

test('only the same-origin desktop route can read and change execution through its existing connection',async t=>{
  const {post,calls,config,load,set}=await fixture(t)
  const {dispatchHubAction}=await load('action-router')
  const {mobileAction}=await load('mobile-actions')
  for (const [name,input] of [[catalog,target],[configure,select]]) {
    for(const headers of [{origin:''},{origin:'http://localhost:1'},{origin:'https://outside.invalid'},
      {'sec-fetch-site':'cross-site'},{'sec-fetch-site':''},{'x-forwarded-host':'localhost'},
      {via:'proxy'},{authorization:'Bearer other'},{'x-real-ip':'127.0.0.1'}])
      assert.equal((await post(name,input,headers)).status,403)
    for(const extra of [{},{clientOnly:true},{localDashboard:false},{localDashboard:true,workerHub:{}}])
      await assert.rejects(dispatchHubAction(name,input,extra),{statusCode:403})
    await assert.rejects(mobileAction({name,input},'page',async()=>{throw Error('unexpected')},'device'),e=>e.message!=='unexpected')
    assert.equal((await post(name,{...input,token:'forged'})).ok,false)
    assert.equal((await post(name,input,{}, {localDashboard:true})).ok,false)
    assert.equal((await post(name,{...input,expectedSessionId:undefined})).ok,false)
  }
  assert.equal(calls.length,0)
  for(const [name,input] of [[catalog,target],[configure,select]]) {
    const result=await post(name,input)
    assert.equal(result.status,200,result.error)
    assert.equal(result.cache,'no-store')
    assert.equal(result.output.effective.workerId,'mini')
    assert.deepEqual(result.output.workers[0].models[0],{id:'sample',label:'Sample',efforts:['high']})
    assert.equal(result.output.hubConfig,undefined)
    assert.deepEqual(calls.at(-1),{name,input,path:'/api/request',authenticated:true})
  }
  assert.equal(calls.length,2)
  for(const mode of ['redirect','error','echo','changed']) {
    set(mode)
    const n=calls.length
    assert.equal((await post(configure,select)).ok,false)
    assert.equal(calls.length,n+1)
  }
  for(const patch of [{token:''},{enabled:false}]){
    config(patch)
    assert.equal((await post(catalog,target)).ok,false)
  }
  assert.equal(calls.length,6)
})
