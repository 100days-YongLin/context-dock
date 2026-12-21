import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {once} from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {hubDevices} from '../mindflow-relay/hub-device.mjs'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'

function legacyCatalog(card) {
  assert.equal(card.executionPending,true)
  assert.equal(card.agent,'codex')
  for (const key of ['executionAgent','executionModel','executionEffort','executionEngineSwitch'])
    assert.equal(Object.hasOwn(card,key),false,key+' must not select the explicit engine catalog')
}

for (const [binding,destination,preselected,runtime='orca'] of [
  [{host:'src',launchedHost:'src'},'mini',false,'direct'],
  [{host:'src',launchedHost:'src'},'mini',false],
  [{host:'auto',sessionHost:'src',launchedHost:'local'},'mini',true],
  [{host:'src',launchedHost:'src'},'laptop',true]
])
test('Ubuntu relay hands an offline '+runtime+' task to '+destination+' and keeps prior messages on the same card (host='+binding.host+')',{timeout:15000},async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mf-mobile-handoff-'))
  const old=runtime==='direct'?'11111111-1111-8111-8111-111111111111':'11111111-1111-4111-8111-111111111111'
  const next='22222222-2222-8222-8222-222222222222'
  const target={pageId:'p',nodeId:'n',expectedSessionId:old}
  const node={id:'n',...binding,orcaSessionId:old,agent:'codex',runtime,
    workDir:'/fixture/source',model:'legacy',inputs:[],outputs:[]}
  const file=path.join(root,'hub-state.json')
  fs.writeFileSync(file,JSON.stringify({pages:[{id:'p',nodes:[node],projectHost:'src',workDir:node.workDir}]}))
  const authToken='fixture-token'
  let server,url
  async function close(){
    if (!server) return
    server.closeAllConnections()
    await new Promise(resolve=>server.close(resolve))
  }
  async function start(nativeOnly=false){
    await close()
    server=createStandaloneHub({dataDir:root,authToken,nativeOnly,defaultWorker:'laptop'}).server
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    url='http://127.0.0.1:'+server.address().port
  }
  t.after(async()=>{await close();fs.rmSync(root,{recursive:true,force:true})})
  async function worker(route,body){
    const res=await fetch(url+'/api/worker/'+route,{method:body?'POST':'GET',headers:{authorization:'Bearer '+authToken},
      body:JSON.stringify(body),signal:AbortSignal.timeout(5000)})
    const data=await res.json()
    assert.equal(data.ok,true,data.error)
    return data
  }
  await start()
  await worker('heartbeat',{workerId:'src',agents:[{orcaSessionId:old,state:'done',agent:'codex',runtime,updatedAt:100}],
    capabilities:{orcaAvailable:true,snapshotProjects:['repo']}})
  const files=[{path:'readme.txt',executable:false,base64:Buffer.from('demo').toString('base64')}]
  const snapshot={version:1,files,id:createHash('sha256').update(JSON.stringify({version:1,files})).digest('hex')}
  const chat={orcaSessionId:old,state:'done',updatedAt:100,epoch:'e',entries:[
    {kind:'message',role:'user',ordinal:1,text:'earlier'},
    {kind:'tool',name:'shell',ordinal:2,state:'completed',args:'private'}]}
  await worker('projectSync',{workerId:'src',projectId:'repo',pageId:'p',nodeId:'n',orcaSessionId:old,chat,snapshot})
  await start(preselected)
  for (const [workerId,label] of [['mini','Test Mini'],['laptop','MacBook Pro']])
    await worker('heartbeat',{workerId,label,agents:[],capabilities:{snapshotProjects:['repo'],
    directEngines:{codex:true},directStatus:{codex:'ready'},directModels:{codex:[{id:'test-model',efforts:['high']}]},
    backgroundBrowser:true,accessMode:'full',accessLimit:true}})
  const settings={...target,model:'test-model',effort:'high',backgroundBrowser:true,includeChildren:false}
  const config=path.join(root,'config.json')
  fs.writeFileSync(config,JSON.stringify({url,token:authToken,accounts:[{username:'owner',pageId:'p'}]}),{mode:0o600})
  const relay=hubDevices(config,{hasAccount:()=>true,verify:()=>({username:'owner'})}).get('owner')
  const phone=async(op,input=target)=>{
    const {output}=await relay.request({name:'mindflow.'+op,input},'fixture-phone',AbortSignal.timeout(8000))
    assert.doesNotMatch(JSON.stringify(output),/private|workDir|executionWorkerId|projectSnapshot|fixture\/source/)
    return output
  }
  const card=view=>view.pages[0].nodes[0]
  const before=card(await phone('getSnapshot',{}))
  assert.equal(before.canConfigureExecution,true)
  const catalog=await phone('executionCatalog')
  if (preselected) {
    assert.equal(before.executionPending,true)
    legacyCatalog(before)
    assert.equal(before.workerId,catalog.workerId)
    assert.equal(before.host,'MacBook Pro')
    assert.equal(before.canQueue,false)
  } else assert.equal(before.runtime,runtime)
  const {workerId}=catalog.workers.find(w=>w.ready && w.label===(destination==='mini'?'Test Mini':'MacBook Pro'))
  const pending=destination==='laptop'?before:card(await phone('configureExecution',{...settings,workerId}))
  assert.equal(pending.executionPending,true)
  assert.equal(pending.accessMode,'default')
  assert.equal(pending.runtime,'direct')
  assert.equal(pending.orcaSessionId,old)
  assert.equal(pending.workerId,workerId)
  assert.equal(pending.backgroundBrowser,destination==='mini')
  legacyCatalog(pending)
  const refreshed=card(await phone('getSnapshot',{}))
  legacyCatalog(refreshed)
  assert.equal(refreshed.workerId,pending.workerId)
  assert.equal(refreshed.orcaSessionId,old)
  const selected=await phone('executionCatalog')
  assert.equal(Object.hasOwn(selected,'agent'),false)
  assert.equal(selected.workers.find(w=>w.workerId===workerId).accessMode,'full')
  assert.equal(selected.workerId,pending.workerId)
  assert.equal(selected.backgroundBrowser,pending.backgroundBrowser)
  assert.notEqual(pending.liveState,'offline')
  const history=await phone('readChat')
  assert.notEqual(history.state,'offline')
  assert.equal(history.entries[0].text,'earlier')
  const send={...target,requestId:'one',promptOverride:'continue',runtime:'direct'}
  for (const patch of [{expectedSessionId:next},{steer:true},{answerQuestion:true},{promptOverride:'/clear'}])
    await assert.rejects(phone('runNode',{...send,...patch}))
  const run=phone('runNode',send)
  const [job]=(await Promise.race([worker('poll?workerId='+destination),run])).jobs
  assert.equal(job.type,'direct:snapshot')
  assert.equal(job.payload.accessLimit,'default')
  assert.equal(job.payload.node.orcaSessionId,undefined)
  assert.equal(job.payload.backgroundBrowser,destination==='mini')
  assert.equal(job.payload.node.prompt,'continue')
  assert.match(job.payload.projectSnapshot.context,/earlier/)
  await worker('result',{workerId:destination,jobId:job.jobId,ok:true,result:{workerId:destination,orcaSessionId:next,
    execWorkDir:'/fixture/.mindflow-'+'a'.repeat(64)+'/project',delivery:'confirmed',mode:'launched'}})
  const bound=card(await run)
  assert.equal(bound.orcaSessionId,next)
  assert.equal(bound.executionPending,undefined)
  await assert.rejects(phone('runNode',send),{statusCode:403})
  const read=phone('readChat',{...target,expectedSessionId:next})
  const [open]=(await Promise.race([worker('poll?workerId='+destination),read])).jobs
  assert.equal(open.type,'direct:readChat')
  await worker('result',{workerId:destination,jobId:open.jobId,ok:true,result:{workerId:destination,orcaSessionId:next,
    state:'working',entries:[{ordinal:1,kind:'message',role:'user',text:'continue'}]}})
  const current=await read
  assert.deepEqual(current.entries.map(e=>e.text),['earlier','命令 · 已完成','continue'])
  assert.equal(current.state,'working')
  await worker('heartbeat',{workerId:destination,agents:[{orcaSessionId:next,state:'working',agent:'codex',
    runtime:'direct',updatedAt:Date.now()}],capabilities:{directEngines:{codex:true},accessMode:'full',accessLimit:true}})
  assert.equal(card(await phone('getSnapshot',{})).accessMode,'default')
  assert.equal(card(await phone('getSnapshot',{})).canQueue,true)
  const follow={...send,expectedSessionId:next,promptOverride:'follow',requestId:'two'}
  const queued=await phone('runNode',follow)
  assert.equal(queued.dispatchQueued,true)
  assert.equal(card(queued).queueCount,1)
  await assert.rejects(phone('runNode',follow),{statusCode:409})
})

test('task and ancestor limits narrow the phone card without changing the selected device catalog',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mf-mobile-limit-'))
  const workerId='book',sid='11111111-1111-8111-8111-111111111111'
  const target={pageId:'p',nodeId:'child',expectedSessionId:sid}
  const base={host:workerId,runtime:'direct',agent:'codex',model:'default',workDir:'/fixture',inputs:[],outputs:[]}
  const nodes=[{...base,id:'root'},{...base,id:'middle',parentId:'root'},{...base,id:'other'},
    {...base,id:'child',orcaSessionId:sid,parentId:'other',extraParentIds:['middle'],accessLimit:'inherit'}]
  const file=path.join(root,'hub-state.json')
  fs.writeFileSync(file,JSON.stringify({pages:[{id:'p',projectHost:workerId,workDir:'/fixture',nodes}]}))
  const authToken='fixture-token'
  const {server}=createStandaloneHub({dataDir:root,authToken,nativeOnly:true,defaultWorker:workerId})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{
    server.closeAllConnections()
    await new Promise(resolve=>server.close(resolve))
    fs.rmSync(root,{recursive:true,force:true})
  })
  const url='http://127.0.0.1:'+server.address().port
  const beat=await fetch(url+'/api/worker/heartbeat',{method:'POST',headers:{authorization:'Bearer '+authToken},
    body:JSON.stringify({workerId,label:'Book',agents:[{orcaSessionId:sid,agent:'codex',runtime:'direct',state:'done',updatedAt:Date.now()}],
      capabilities:{nativeOnly:true,orcaAvailable:false,accessMode:'full',accessLimit:true,directEngines:{codex:true},
        directStatus:{codex:'ready'},directModels:{codex:[{id:'sample',efforts:[],isDefault:true}]}}})})
  assert.equal((await beat.json()).ok,true)
  const config=path.join(root,'config.json')
  fs.writeFileSync(config,JSON.stringify({url,token:authToken,accounts:[{username:'owner',pageId:'p'}]}),{mode:0o600})
  const relay=hubDevices(config,{hasAccount:()=>true,verify:()=>({username:'owner'})}).get('owner')
  const phone=async(op,input)=>(await relay.request({name:'mindflow.'+op,input},'fixture-phone',AbortSignal.timeout(5000))).output
  const card=async()=> (await phone('getSnapshot',{})).pages[0].nodes.find(n=>n.id==='child')
  const set=async(nodeId,accessLimit)=>{
    const binding={...target,nodeId,expectedSessionId:nodeId==='child'?sid:''}
    const catalog=await phone('executionCatalog',binding)
    assert.equal(catalog.workers[0].accessMode,'full')
    await phone('configureExecution',{...binding,workerId:catalog.workers[0].workerId,model:'default',effort:'',
      includeChildren:false,backgroundBrowser:false,accessLimit})
  }
  assert.equal((await card()).accessMode,'full')
  await set('root','default')
  assert.equal((await card()).accessMode,'default')
  assert.equal((await phone('executionCatalog',target)).accessLimit,'inherit')
  await set('child','inherit')
  assert.equal((await card()).accessMode,'default')
  await set('root','inherit')
  assert.equal((await card()).accessMode,'full')
  await set('child','default')
  assert.equal((await card()).accessMode,'default')
  assert.equal((await card()).effectiveAccessLimit,undefined)
  assert.equal((await phone('executionCatalog',target)).workers[0].accessMode,'full')
  assert.ok(!fs.readFileSync(file,'utf8').includes('effectiveAccessLimit'))
})
