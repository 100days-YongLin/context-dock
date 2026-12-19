import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import vm from 'node:vm'
import {pathToFileURL} from 'node:url'

assert.equal(os.homedir(),process.cwd())
const {calls,mobileName}=await import(pathToFileURL('src/mobile-gateway.mjs'))
const {mobileAction}=await import(pathToFileURL('src/mobile-actions.mjs'))
const dashboard=await import(pathToFileURL('src/dashboard-server.mjs'))
const {url}=await dashboard.ensureDashboardServer({preferredPort:0,onMountChange(){}})
const api=url+'/api/request'
const start={op:'start',mode:'android',pageId:'p',trustedLan:true}
const invite={op:'invite',id:'ab'.repeat(16)}
const post=(input,headers={})=>fetch(api,{method:'POST',body:JSON.stringify({name:mobileName,input}),
  headers:{origin:url,'content-type':'application/json',...headers}})
const part=(file,from,to)=>{
  const text=fs.readFileSync(new URL('../mindflow-ui/'+file+'.js',import.meta.url),'utf8')
  return text.slice(text.indexOf(from),text.indexOf(to))
}
try {
  const snap={hubMode:'local'}
  const context=vm.createContext({location:new URL(url),isOrcaFrame:false,ui:{snap},AbortSignal,
    async fetch(endpoint,options) {
      assert.equal(endpoint,'/api/request')
      assert.equal(options.redirect,'error')
      assert.equal(options.mode,'same-origin')
      assert.equal(options.cache,'no-store')
      const response=await fetch(api,{...options,headers:{...options.headers,origin:url}})
      assert.equal(response.headers.get('cache-control'),'no-store')
      return response
    }})
  vm.runInContext(part('client','  function clientLocal','  function clientTimeout')+
    part('runtime','  async function callHub','  /* ================= 全局状态'),context)
  const manage=input=>context.callHub(mobileName,input)
  for (const headers of [{origin:''},{origin:'http://localhost:1'},{origin:'https://example.org'},
    {forwarded:'for=127.0.0.1'},{'x-forwarded-host':'localhost'}])
    assert.equal((await post(start,headers)).status,403)
  assert.equal((await post(start,{'content-type':'text/plain; application/json'})).status,415)
  for (const input of [{...start,mode:'remote'},{...start,trustedLan:1},{...start,pageId:['p']},
    {...start,port:9999},{...start,expiresAt:1},{...invite,address:'192.168.1.9'},
    {...invite,id:invite.id.toUpperCase()},{op:'approve',id:invite.id},{op:'android'}])
    assert.equal((await post(input)).status,400)
  for (const input of [start,invite]) {
    await assert.rejects(mobileAction({name:mobileName,input},'p',()=>assert.fail()),{statusCode:403})
    snap.hubMode='remote'
    await assert.rejects(manage(input),/本机/)
    snap.hubMode='local'
    context.location=new URL('http://192.168.1.8')
    await assert.rejects(manage(input),/本机/)
    context.location=new URL(url)
    context.isOrcaFrame=true
    await assert.rejects(manage(input),/本机/)
    context.isOrcaFrame=false
  }
  assert.deepEqual(calls,[])
  const state=await manage(start)
  assert.equal(state.mode,'android')
  assert.equal(state.pageId,'p')
  assert.equal(state.url,'')
  assert.match(state.fp,/^[a-f0-9]{64}$/)
  assert.deepEqual(state.nearby,[{id:invite.id,name:'Phone'}])
  snap.hubMode='remote-bridged'
  const invited=await manage(invite)
  assert.equal(invited.invite,invite.id)
  assert.equal(invited.pending,null)
  assert.deepEqual(invited.devices,[])
  assert.deepEqual(calls,[start,invite])
  assert.equal((await manage({op:'status'})).fp,state.fp)
  const web=await manage({op:'start',trustedLan:true,pageId:'p',address:'192.168.1.8'})
  assert.equal(web.mode,'web')
  assert.equal(web.fp,'')
  assert.equal((await post(invite)).status,400)
  assert.equal((await manage({op:'stop'})).running,false)
} finally {dashboard.stopDashboardServer()}
