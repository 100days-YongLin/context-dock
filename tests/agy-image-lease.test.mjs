import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import vm from 'node:vm'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {workerJob,agentSignature} from '../mindflow-hub/direct-worker.mjs'
import {png} from './photo-fixture.mjs'

const sid='12345678-1111-8111-8111-111111111111',turn='11111111-1111-4111-8111-111111111111'
const agent={agent:'antigravity',runtime:'direct',orcaSessionId:sid,state:'working',steerTurnId:turn}
const document={name:'a.txt',mimeType:'text/plain',size:1,dataUrl:'data:text/plain;base64,YQ=='}

test('desktop queue checks the live image flag for both local and remote ACP',()=>{
  const nav=readFileSync(new URL('../mindflow-ui/navigation.js',import.meta.url),'utf8')
  const section=(from,to)=>nav.slice(nav.indexOf('  function '+from),nav.indexOf('  function '+to))
  for(const hubMode of ['local','standalone']){
    const host=hubMode==='local'?'local':'book'
    const action=vm.runInNewContext(section('directSessionIssue','composerSteerIssue')+
      section('directQueueAction','stoppedResumeAction')+'\ndirectQueueAction',
      {ui:{snap:{hubMode}},localQueuedAttachments:new Map()})
    const item={id:'q',text:'',expectedSessionId:sid,expectedHost:host,imageMeta:[{name:png.name}]}
    const node={...agent,host,liveState:'working',queueRevision:1,messageQueue:[item],steerAttachments:true}
    const ledger={session:{sid},revision:1,writes:[],enqueuing:new Set()}
    for(const steerImages of [false,undefined,'true']) assert.ok(action({...node,steerImages},item,ledger).issue)
    node.steerImages=true
    assert.equal(action(node,item,ledger).input.expectedTurnId,turn)
    assert.ok(action({...node,steerTurnId:null},item,ledger).issue)
    assert.ok(action(node,{...item,fileMeta:[{name:'a.txt'}]},ledger).issue)
    assert.ok(action(node,{...item,imageMeta:[],fileMeta:[{name:'a.png'}]},ledger).issue)
  }
})

test('Worker refuses the entire ACP steer when the file field contains even an image',()=>{
  const payload={steer:true,expectedTurnId:turn,requestId:'q_test',node:{...agent,id:'n',prompt:'test'},images:[png]}
  assert.equal(workerJob({type:'direct:steer',payload}),'runNode')
  for(const file of [document,png]) assert.throws(()=>workerJob({type:'direct:steer',payload:{...payload,files:[file]}}),{notSent:true})
  assert.notEqual(agentSignature([agent]),agentSignature([{...agent,steerImages:true}]))
})

async function fixture(t){
  const dataDir=mkdtempSync(join(tmpdir(),'mf-acp-lease-'))
  const node={id:'n',agent:agent.agent,runtime:'direct',host:'book',orcaSessionId:sid,steerImages:true,messageQueue:[]}
  writeFileSync(join(dataDir,'hub-state.json'),JSON.stringify({activePageId:'p',pages:[{id:'p',nodes:[node]}]}))
  const {server}=createStandaloneHub({dataDir,authToken:'fixture',adminToken:'',nativeOnly:true,defaultWorker:'book'})
  t.after(async()=>{
    server.closeAllConnections()
    await new Promise(resolve=>server.close(resolve))
    rmSync(dataDir,{recursive:true,force:true})
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const base='http://127.0.0.1:'+server.address().port+'/api/'
  const api=async(route,body)=>(await fetch(base+route,{
    method:body?'POST':'GET',headers:{authorization:'Bearer fixture'},body:JSON.stringify(body),
    signal:AbortSignal.timeout(5000)})).json()
  const beat=(steerImages,caps={})=>api('worker/heartbeat',{workerId:'book',agents:[{...agent,steerImages}],
    capabilities:{directEngines:{antigravity:true},accessMode:'default',accessLimit:true,orcaAvailable:false,
      pasteImages:true,pasteFiles:true,steerAttachments:true,...caps}})
  const snapshot=async()=>(await api('request',{name:'mindflow.getSnapshot',input:{}})).output.pages[0].nodes[0]
  const queue=(op,extra={})=>api('request',{name:'mindflow.queue',input:{
    op,pageId:'p',nodeId:'n',itemId:'q_image_lease',expectedSessionId:sid,...extra}})
  return {base,api,beat,snapshot,queue}
}

test('Hub pushes text-only ACP lease appearance, replacement and removal on the reporting heartbeat',async t=>{
  const {base,api}=await fixture(t)
  const row=steerTurnId=>({...agent,steerTurnId})
  const report=steerTurnId=>api('worker/heartbeat',{workerId:'book',agents:[row(steerTurnId)],
    capabilities:{directEngines:{antigravity:true},accessMode:'default',accessLimit:true,orcaAvailable:false}})
  await report(undefined)
  const res=await fetch(base+'events',{headers:{authorization:'Bearer fixture'},signal:AbortSignal.timeout(5000)})
  const reader=res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer=''
  async function frame(){
    while(!buffer.includes('\n\n')){
      const {value,done}=await reader.read()
      assert.equal(done,false)
      buffer+=value
    }
    const end=buffer.indexOf('\n\n')
    const value=buffer.slice(0,end)
    buffer=buffer.slice(end+2)
    return value
  }
  try {
    assert.equal(await frame(),': connected')
    const leases=[turn,'22222222-2222-4222-8222-222222222222',undefined]
    for(const id of leases){
      await report(id)
      const event=await frame()
      assert.match(event,/^event: mindflow.changed\ndata: /)
      const node=JSON.parse(event.split('\ndata: ')[1]).pages[0].nodes[0]
      assert.equal(node.liveState,'working')
      assert.equal(node.steerTurnId,id)
      assert.equal(node.steerImages,undefined)
    }
    assert.equal(new Set(leases.map(id=>agentSignature([row(id)]))).size,3)
  } finally { await reader.cancel() }
})

for(const mixed of [false,true]) test('Hub keeps ACP uploads intact on '+(mixed?'mixed files':'capability loss before pickup'),async t=>{
  const {api,beat,snapshot,queue}=await fixture(t)
  await beat(true)
  const files=mixed?[document]:[]
  const images=[png,{...png,name:'second.png'}]
  assert.equal((await queue('enqueue',{images,files,text:'review'})).ok,true)
  const before=await snapshot()
  assert.equal(before.steerImages,true)
  const send=()=>queue('sendNow',{expectedTurnId:turn,expectedQueueRevision:before.queueRevision,steerImages:true})
  for(const args of [[undefined],['true'],[true,{pasteImages:false}],[true,{steerAttachments:false}]]){
    await beat(...args)
    assert.notEqual((await snapshot()).steerImages,true)
    assert.equal((await send()).ok,false)
    assert.deepEqual((await snapshot()).messageQueue,before.messageQueue)
  }
  await beat(true)
  const result=send()
  if(!mixed){
    for(let i=0;i<100;i++){
      if((await api('worker/activity?workerId=book')).unclaimed===1) break
      await delay(10)
    }
    assert.equal((await api('worker/activity?workerId=book')).unclaimed,1)
    assert.deepEqual((await beat(false)).jobs,[])
  }
  assert.equal((await result).ok,false)
  assert.deepEqual((await snapshot()).messageQueue,before.messageQueue)
  assert.equal((await api('worker/activity?workerId=book')).unclaimed,0)
  const {withdrawn}= (await queue('withdraw')).output
  assert.deepEqual(withdrawn.images.map(i=>i.dataUrl),images.map(i=>i.dataUrl))
  assert.deepEqual(withdrawn.files.map(i=>i.dataUrl),files.map(i=>i.dataUrl))
})
