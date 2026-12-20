import {createProjectSync} from '../mindflow-hub/project-sync.mjs'
import {execFileSync} from 'node:child_process'
import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {once} from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'

const sid='11111111-1111-8111-8111-111111111111',next='22222222-2222-8222-8222-222222222222'
const target={pageId:'p',nodeId:'n',expectedSessionId:sid}
const config={...target,workerId:'mini',model:'model-a',effort:'high',backgroundBrowser:true}
const files=[{path:'readme.txt',executable:false,base64:Buffer.from('demo').toString('base64')}]
const snapshot={version:1,files,id:createHash('sha256').update(JSON.stringify({version:1,files})).digest('hex')}
const chat={orcaSessionId:sid,state:'working',updatedAt:100,epoch:'e',entries:[
  {kind:'message',role:'user',ordinal:1,text:'prior topic'},
  {kind:'tool',name:'shell',state:'running',ordinal:2,text:'private tool args'}]}
const upload={workerId:'src',projectId:'repo',pageId:'p',nodeId:'n',orcaSessionId:sid,chat,snapshot}
const ok=r=>{assert.equal(r.ok,true,r.error);return r.output}

async function fixture(t,child=false){
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'mf-execution-'))
  const file=path.join(dataDir,'hub-state.json')
  const node={id:'n',host:'src',launchedHost:'src',orcaSessionId:sid,agent:'codex',runtime:'direct',
    workDir:'/fixture/source',model:'model-a',inputs:[],outputs:[]}
  const nodes=[node]
  if (child) nodes.push({...node,id:'child',parentId:'n',orcaSessionId:next})
  fs.writeFileSync(file,JSON.stringify({pages:[{id:'p',nodes,projectHost:'src',workDir:node.workDir}]}))
  let server
  async function close(){
    if (!server) return
    server.closeAllConnections()
    await new Promise(resolve=>server.close(resolve))
  }
  async function restart(){
    await close()
    server=createStandaloneHub({dataDir,authToken:'fake-token'}).server
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
  }
  t.after(async()=>{await close();fs.rmSync(dataDir,{recursive:true,force:true})})
  await restart()
  async function api(route,body){
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{
      method:body?'POST':'GET',headers:{authorization:'Bearer fake-token'},body:JSON.stringify(body),
      signal:AbortSignal.timeout(3000)})
    return res.json()
  }
  const call=(name,input=target)=>api('request',{name:'mindflow.'+name,input})
  const beat=(workerId,state='done',projects=['repo'],roots=[],push=false)=>api('worker/heartbeat',{workerId,projects:roots,
    agents:workerId==='src'?nodes.map(n=>({orcaSessionId:n.orcaSessionId,state:n.id==='child'?'working':state,
      agent:'codex',runtime:'direct',updatedAt:100})):[],
    capabilities:{projectSync:push,snapshotProjects:projects,directEngines:{codex:true},directStatus:{codex:'ready'},
      directModels:{codex:[{id:'model-a',label:'Model A',efforts:['high'],isDefault:true}]},
      backgroundBrowser:true,accessMode:'default',accessLimit:true}})
  return {api,call,beat,restart,file,read:()=>JSON.parse(fs.readFileSync(file)).pages[0].nodes[0]}
}

test('running sync and offline history are scoped, target needs project authorization and idle source',async t=>{
  const {api,call,beat,restart}=await fixture(t)
  const h=await beat('src','working')
  assert.equal(h.projectSync?.[0]?.orcaSessionId,sid,h.error)
  ok(await beat('mini'))
  for (const patch of [{workerId:'mini'},{projectId:'other'},{orcaSessionId:next},{nodeId:'other'}])
    assert.equal((await api('worker/projectSync',{...upload,...patch})).ok,false)
  ok(await api('worker/projectSync',upload))
  assert.equal((await call('configureExecution',config)).ok,false)
  await restart()
  const archived=ok(await call('readChat'))
  assert.equal(archived.entries[0].text,'prior topic')
  assert.equal(archived.lastProgress.event.kind,'tool')
  assert.equal(archived.entries[1].kind,'tool')
  assert.doesNotMatch(JSON.stringify(archived),/private tool args/)
  ok(await beat('mini'))
  assert.equal((await call('configureExecution',config)).ok,false)
  ok(await beat('src'))
  ok(await beat('mini','done',['other']))
  assert.equal((await call('configureExecution',config)).ok,false)
})

test('offline source to native Codex after restart only binds upon a new confirmed receipt',async t=>{
  const {api,call,beat,restart,read}=await fixture(t)
  ok(await beat('src'))
  ok(await api('worker/projectSync',{...upload,chat:{...chat,state:'done'}}))
  await restart()
  assert.equal((await call('configureExecution',config)).ok,false)
  ok(await beat('mini'))
  const catalog=ok(await call('executionCatalog'))
  assert.equal(catalog.workers.find(w=>w.workerId==='mini')?.ready,true)
  for (const patch of [{model:'unknown'},{effort:'bad'},{workDir:'/bad'},{expectedSessionId:next},{accessMode:'full'}])
    assert.equal((await call('configureExecution',{...config,...patch})).ok,false)
  const {effective}=ok(await call('configureExecution',config))
  assert.equal(effective.workerId,'mini')
  assert.equal(read().orcaSessionId,sid)
  await restart()
  const message={...target,promptOverride:'new instruction'}
  assert.equal((await call('runNode',message)).ok,false)
  ok(await beat('mini'))
  assert.equal((await call('runNode',{...message,promptOverride:'/clear'})).ok,false)
  const run=call('runNode',message)
  const result=await Promise.race([api('worker/poll?workerId=mini'),run])
  const [job]=result.jobs || []
  assert.equal(job?.type,'direct:snapshot',result.error)
  assert.equal(job.payload.node.orcaSessionId,undefined)
  assert.equal(JSON.stringify(job).includes(sid),false)
  assert.equal(job.payload.node.prompt,message.promptOverride)
  assert.equal(job.payload.backgroundBrowser,true)
  assert.equal(job.payload.accessLimit,'default')
  assert.doesNotMatch(JSON.stringify(job),/fixture\/source|private tool args/)
  assert.equal(job.payload.projectSnapshot.snapshot.id,snapshot.id)
  assert.match(job.payload.projectSnapshot.context,/prior topic/)
  ok(await api('worker/result',{workerId:'mini',jobId:job.jobId,ok:true,result:{
    workerId:'mini',orcaSessionId:next,execWorkDir:'/restored/demo',delivery:'confirmed',mode:'launched'}}))
  ok(await run)
  assert.equal(read().orcaSessionId,next)
  assert.equal(read().workDir,'/restored/demo')
  assert.equal(read().executionTarget,undefined)
  const old=ok(await call('readChat',{...target,expectedSessionId:next,cursor:{previous:0}}))
  assert.equal(old.entries[0].text,'prior topic')
  assert.equal((await call('runNode',message)).ok,false)
})

test('busy child blocks the entire configuration transaction',async t=>{
  const {beat,call,read}=await fixture(t,true)
  ok(await beat('src'))
  const input={...config,workerId:'src',includeChildren:true}
  assert.equal(ok(await call('executionCatalog',input)).affectedCount,2)
  assert.equal((await call('configureExecution',input)).ok,false)
  assert.equal(read().effort,undefined)
  ok(await call('configureExecution',{...input,includeChildren:false}))
  assert.equal(read().effort,'high')
})

test('heartbeat pulls a running authorized project and sanitizes tool entries without an inspector',async t=>{
  const {api,call,beat,restart}=await fixture(t)
  const h=await beat('src','working',['repo'],[{id:'repo',workDir:'/fixture/source'}])
  const [first]=h.jobs.length?h.jobs:(await api('worker/poll?workerId=src')).jobs
  assert.equal(first?.type,'direct:readChat')
  ok(await api('worker/result',{workerId:'src',jobId:first.jobId,ok:true,result:chat}))
  const [capture]=(await api('worker/poll?workerId=src')).jobs
  assert.equal(capture.type,'projectSnapshot')
  assert.equal(capture.payload.projectId,'repo')
  ok(await api('worker/result',{workerId:'src',jobId:capture.jobId,ok:true,result:{snapshot}}))
  await restart()
  const history=ok(await call('readChat'))
  assert.equal(history.entries[1].kind,'tool')
  assert.doesNotMatch(JSON.stringify(history),/private tool args/)
})

test('revoking project authorization before claim cancels delivery and preserves original binding',async t=>{
  const {api,call,beat,read}=await fixture(t)
  ok(await beat('src'))
  ok(await api('worker/projectSync',{...upload,chat:{...chat,state:'done'}}))
  ok(await beat('mini'))
  ok(await call('configureExecution',config))
  const run=call('runNode',{...target,promptOverride:'new instruction'})
  for (let i=0;i<30 && !read().executionAttempt;i++) await new Promise(resolve=>setTimeout(resolve,5))
  assert.ok(read().executionAttempt)
  const revoked=await beat('mini','done',[])
  assert.equal(revoked.jobs.length,0)
  assert.equal((await run).ok,false)
  assert.equal(read().orcaSessionId,sid)
  assert.equal(read().executionAttempt,undefined)
})

test('stopping an unclaimed snapshot prevents a later poll from launching it',async t=>{
  const {api,call,beat,read}=await fixture(t)
  ok(await beat('src'))
  ok(await api('worker/projectSync',{...upload,chat:{...chat,state:'done'}}))
  ok(await beat('mini'))
  ok(await call('configureExecution',config))
  const run=call('runNode',{...target,promptOverride:'new instruction'})
  for (let i=0;i<50 && !read().executionAttempt;i++) await new Promise(resolve=>setTimeout(resolve,5))
  assert.ok(read().executionAttempt)
  ok(await call('stopNode'))
  assert.equal((await run).ok,false)
  assert.equal((await beat('mini')).jobs.length,0)
  assert.equal(read().orcaSessionId,sid)
  assert.equal(read().executionAttempt,undefined)
})

test('push connector follows the heartbeat grant without duplicate pulls, then the source may disconnect',async t=>{
  const {api,call,beat,restart,file}=await fixture(t)
  const root=fs.realpathSync(path.dirname(file))
  const workDir=path.join(root,'source')
  fs.mkdirSync(workDir)
  const git=(...args)=>execFileSync('git',args,{cwd:workDir,env:{HOME:root,PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1'}})
  git('init','--template=','-q')
  fs.writeFileSync(path.join(workDir,'main.js'),'demo')
  git('add','.')
  const state=JSON.parse(fs.readFileSync(file))
  state.pages[0].nodes[0].workDir=workDir
  fs.writeFileSync(file,JSON.stringify(state))
  const posts=[]
  const connector=createProjectSync({workerId:'src',projects:{repo:workDir},readChat:async()=>chat,
    post:async (url,body)=>{
      posts.push(url)
      const result=await api('worker/projectSync',body)
      ok(result)
      return result
    }})
  t.after(connector.close)
  const heartbeat=state=>beat('src',state,['repo'],[{id:'repo',workDir}],true)
  const h=await heartbeat('working')
  assert.deepEqual(h.jobs,[])
  await connector.observe(h.projectSync)
  assert.deepEqual(posts,['/api/worker/projectSync','/api/worker/projectSync'])
  const done=await heartbeat('done')
  assert.deepEqual(done.jobs,[])
  await restart()
  const archive=ok(await call('readChat'))
  assert.equal(archive.entries[1].kind,'tool')
  assert.doesNotMatch(JSON.stringify(archive),/private tool args/)
  ok(await beat('mini'))
  ok(await call('configureExecution',config))
})
