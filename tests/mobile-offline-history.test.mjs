import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {createServer} from '../mindflow-relay/server.mjs'
import {createAuth} from '../mindflow-relay/auth.mjs'

async function listen(t,server) {
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{
    if (!server.listening) return
    const closed=once(server,'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  return 'http://127.0.0.1:'+server.address().port
}

async function http(url,token,body) {
  const res=await fetch(url,{method:body?'POST':'GET',signal:AbortSignal.timeout(5000),redirect:'error',
    headers:{'Content-Type':'application/json',...(token && {Authorization:'Bearer '+token})},
    body:JSON.stringify(body)})
  return {...await res.json(),status:res.status}
}

test('non-Git mobile reads archive only the opened binding and survive Hub and relay restart', {timeout:20000}, async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mobile-offline-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  for (const [key,value] of Object.entries({HOME:root,TMPDIR:root,PATH:''})){
    const old=process.env[key]
    process.env[key]=value
    t.after(()=>{if (old===undefined) delete process.env[key];else process.env[key]=old})
  }
  const dataDir=path.join(root,'hub'),dir=path.join(root,'relay'),workDir=path.join(root,'notes')
  fs.mkdirSync(dataDir)
  fs.mkdirSync(workDir)
  const pages=['home','other','unopened'].map((id,i)=>{
    const sid=i===0?randomUUID():randomUUID().replace(/^(.{14})./,'$18')
    return {id,title:id,nodes:[{id:'note',title:'note',host:'source',launchedHost:'source',agent:'codex',
      runtime:i===0?'orca':'direct',model:'default',orcaSessionId:sid,workDir,inputs:[],outputs:[]}]}
  })
  const targets=pages.map(p=>({pageId:p.id,nodeId:'note',expectedSessionId:p.nodes[0].orcaSessionId}))
  const file=path.join(dataDir,'hub-state.json')
  fs.writeFileSync(file,JSON.stringify({activePageId:'home',pages}))
  const token=randomUUID(),password=randomUUID(),auth=createAuth({dir})
  const accounts=[{username:'owner',pageId:'home',allPages:true},{username:'limited',pageId:'home'}]
  for (const {username} of accounts) await auth.register(username,password)
  async function start(){
    const {server}=createStandaloneHub({dataDir,authToken:token})
    const url=await listen(t,server)
    const hubConfig=path.join(root,'mapping.json')
    fs.writeFileSync(hubConfig,JSON.stringify({url,token,accounts}),{mode:0o600})
    const relay=createServer({dir,hubConfig})
    const endpoint=await listen(t,relay)
    async function login(username){
      const user=(await http(endpoint+'/login',null,{username,password})).token
      const deviceId=(await http(endpoint+'/devices',user,{})).devices[0].id
      return (input,op='readChat')=>http(endpoint+'/request',user,{deviceId,body:{name:'mindflow.'+op,input}})
    }
    return {api:(route,body)=>http(url+'/api/'+route,token,body),phone:await login('owner'),
      limited:await login('limited'),close:()=>Promise.all([relay,server].map(s=>new Promise(resolve=>{
        s.close(resolve)
        s.closeAllConnections()
      })))}
  }
  const live=await start()
  const agents=pages.map(({nodes:[n]})=>({orcaSessionId:n.orcaSessionId,runtime:n.runtime,agent:n.agent,
    state:'done',updatedAt:Date.now()}))
  const beat=await live.api('worker/heartbeat',{workerId:'source',label:'Source',agents,
    capabilities:{directEngines:{codex:true},orcaAvailable:true}})
  assert.deepEqual(beat.jobs,[])
  assert.equal(beat.projectSync,undefined)
  for (const target of targets.slice(0,2)){
    const pending=live.phone(target)
    const {jobs}=await live.api('worker/poll?workerId=source')
    assert.equal(jobs.length,1)
    const [{type,payload,jobId}]=jobs
    assert.equal(type,target.pageId==='home'?'readChat':'direct:readChat')
    assert.deepEqual(payload,{orcaSessionId:target.expectedSessionId})
    const ack=await live.api('worker/result',{workerId:'source',jobId,ok:true,result:{
      orcaSessionId:target.expectedSessionId,state:'done',updatedAt:Date.now(),epoch:1,entries:[
        {ordinal:1,kind:'message',role:'user',text:'question'},
        {ordinal:2,kind:'tool',name:'shell',state:'completed',args:'omit-tool',text:'omit-command'},
        {ordinal:3,kind:'message',role:'assistant',text:'answer-'+target.pageId},
        {ordinal:4,kind:'message',role:'assistant',hidden:true,text:'omit-hidden'}
      ]}})
    assert.equal(ack.matched,true)
    assert.equal((await pending).ok,true)
  }
  await live.close()
  const archive=path.join(dataDir,'project-history')
  const names=fs.readdirSync(archive).filter(n=>n.endsWith('.json'))
  assert.equal(names.length,2)
  for (const name of names){
    const stored=path.join(archive,name)
    assert.equal(fs.statSync(stored).mode & 0o077,0)
    const raw=fs.readFileSync(stored,'utf8')
    for (const marker of ['omit-',workDir,token,password]) assert.ok(!raw.includes(marker))
  }
  const offline=await start()
  for (const target of targets){
    const {output}=await offline.phone(target)
    assert.equal(output.state,'offline')
    if (target.pageId==='unopened'){
      assert.deepEqual(output.entries,[])
      continue
    }
    assert.deepEqual(output.entries.filter(e=>e.role==='assistant' && e.kind!=='progress').map(e=>e.text),
      ['answer-'+target.pageId])
    assert.ok(output.entries.some(e=>e.kind==='progress'))
    const raw=await offline.api('request',{name:'mindflow.readChat',input:target})
    assert.equal(raw.output.readOnly,true)
    assert.equal(raw.output.offline,true)
  }
  assert.equal((await offline.limited(targets[1])).ok,false)
  assert.equal((await offline.phone({...targets[1],expectedSessionId:targets[0].expectedSessionId})).ok,false)
  const mini=await offline.api('worker/heartbeat',{workerId:'mini',label:'Mini',agents:[],
    capabilities:{snapshotProjects:['repo'],directEngines:{codex:true},directStatus:{codex:'ready'},
      directModels:{codex:[{id:'model-a',label:'Model A',efforts:['high'],isDefault:true}]}}})
  assert.deepEqual(mini.jobs,[])
  const catalog=await offline.api('request',{name:'mindflow.executionCatalog',input:targets[1]})
  assert.equal(catalog.ok,true)
  assert.equal(catalog.output.workers.some(w=>w.workerId==='mini'),false)
  const transfer=await offline.api('request',{name:'mindflow.configureExecution',input:{
    ...targets[1],workerId:'mini',model:'model-a',effort:'high',backgroundBrowser:false,includeChildren:false}})
  assert.equal(transfer.ok,false)
  assert.match(transfer.error,/项目授权/)
  await offline.close()
})
