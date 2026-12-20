import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {once} from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {hubDevices} from '../mindflow-relay/hub-device.mjs'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'

for (const binding of [{host:'src',launchedHost:'src'},{host:'auto',sessionHost:'src',launchedHost:'local'}])
test('Ubuntu relay hands an offline Orca task to Mini and keeps prior messages on the same card (host='+binding.host+')',{timeout:15000},async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mf-mobile-handoff-'))
  const old='11111111-1111-4111-8111-111111111111',next='22222222-2222-8222-8222-222222222222'
  const target={pageId:'p',nodeId:'n',expectedSessionId:old}
  const node={id:'n',...binding,orcaSessionId:old,agent:'codex',runtime:'orca',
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
  async function start(){
    await close()
    server=createStandaloneHub({dataDir:root,authToken}).server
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
  await worker('heartbeat',{workerId:'src',agents:[{orcaSessionId:old,state:'done',agent:'codex',runtime:'orca',updatedAt:100}],
    capabilities:{orcaAvailable:true,snapshotProjects:['repo']}})
  const files=[{path:'readme.txt',executable:false,base64:Buffer.from('demo').toString('base64')}]
  const snapshot={version:1,files,id:createHash('sha256').update(JSON.stringify({version:1,files})).digest('hex')}
  const chat={orcaSessionId:old,state:'done',updatedAt:100,epoch:'e',entries:[
    {kind:'message',role:'user',ordinal:1,text:'earlier'},
    {kind:'tool',name:'shell',ordinal:2,state:'completed',args:'private'}]}
  await worker('projectSync',{workerId:'src',projectId:'repo',pageId:'p',nodeId:'n',orcaSessionId:old,chat,snapshot})
  await start()
  await worker('heartbeat',{workerId:'mini',label:'Test Mini',agents:[],capabilities:{snapshotProjects:['repo'],
    directEngines:{codex:true},directStatus:{codex:'ready'},directModels:{codex:[{id:'test-model',efforts:['high']}]},
    backgroundBrowser:true,accessMode:'default',accessLimit:true}})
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
  assert.equal(before.runtime,'orca')
  const {workers}=await phone('executionCatalog')
  const {workerId}=workers.find(w=>w.ready)
  const pending=card(await phone('configureExecution',{...target,workerId,model:'test-model',effort:'high',
    backgroundBrowser:true,includeChildren:false}))
  assert.equal(pending.executionPending,true)
  assert.equal(pending.runtime,'direct')
  assert.equal(pending.orcaSessionId,old)
  assert.equal(pending.workerId,workerId)
  assert.equal(pending.backgroundBrowser,true)
  assert.notEqual(pending.liveState,'offline')
  const history=await phone('readChat')
  assert.notEqual(history.state,'offline')
  assert.equal(history.entries[0].text,'earlier')
  const send={...target,requestId:'one',promptOverride:'continue',runtime:'direct'}
  for (const patch of [{expectedSessionId:next},{steer:true},{answerQuestion:true},{promptOverride:'/clear'}])
    await assert.rejects(phone('runNode',{...send,...patch}))
  const run=phone('runNode',send)
  const [job]=(await Promise.race([worker('poll?workerId=mini'),run])).jobs
  assert.equal(job.type,'direct:snapshot')
  assert.equal(job.payload.accessLimit,'default')
  assert.equal(job.payload.node.orcaSessionId,undefined)
  assert.equal(job.payload.backgroundBrowser,true)
  assert.equal(job.payload.node.prompt,'continue')
  assert.match(job.payload.projectSnapshot.context,/earlier/)
  await worker('result',{workerId:'mini',jobId:job.jobId,ok:true,result:{workerId:'mini',orcaSessionId:next,
    execWorkDir:'/fixture/restored',delivery:'confirmed',mode:'launched'}})
  const bound=card(await run)
  assert.equal(bound.orcaSessionId,next)
  assert.equal(bound.executionPending,undefined)
  await assert.rejects(phone('runNode',send),{statusCode:403})
  const read=phone('readChat',{...target,expectedSessionId:next})
  const [open]=(await Promise.race([worker('poll?workerId=mini'),read])).jobs
  assert.equal(open.type,'direct:readChat')
  await worker('result',{workerId:'mini',jobId:open.jobId,ok:true,result:{workerId:'mini',orcaSessionId:next,
    state:'working',entries:[{ordinal:1,kind:'message',role:'user',text:'continue'}]}})
  const current=await read
  assert.deepEqual(current.entries.map(e=>e.text),['earlier','命令 · 已完成','continue'])
  assert.equal(current.state,'working')
})
