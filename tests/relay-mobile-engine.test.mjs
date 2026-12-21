import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {hubDevices} from '../mindflow-relay/hub-device.mjs'
import {checkBody} from '../mindflow-relay/broker.mjs'
import {cloudAction} from '../context-dock-plugin/src/mobile-cloud.mjs'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {createProjectHistory} from '../mindflow-hub/project-history.mjs'
import {sourceOf} from '../mindflow-hub/hub-projects.mjs'

const target={pageId:'board',nodeId:'task',expectedSessionId:'11111111-1111-8111-8111-111111111111'}
const catalog='mindflow.executionCatalog',configure='mindflow.configureExecution'
const host='internal-book',cwd='/fixture/project'
const model=agent=>agent==='codex'?'gpt-fixture':'gemini-fixture'
const select=(agent,workerId)=>({...target,workerId,agent,model:model(agent),effort:'',backgroundBrowser:false,includeChildren:false})

async function fixture(t,agent) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'relay-engine-'))
  const state=path.join(dataDir,'hub-state.json')
  const node={id:target.nodeId,agent,model:model(agent),runtime:'direct',host,sessionHost:host,launchedHost:host,
    launchedAgent:agent,orcaSessionId:target.expectedSessionId,workDir:cwd,workDirHost:host,prompt:'saved draft',
    accessLimit:'default',inputs:[],outputs:[],messageQueue:[]}
  const page={id:target.pageId,nodes:[node]}
  fs.writeFileSync(state,JSON.stringify({pages:[page]}))
  const current=()=>JSON.parse(fs.readFileSync(state)).pages[0].nodes[0]
  const updatedAt=Date.now()
  createProjectHistory({dataDir}).record(sourceOf(page,node),{orcaSessionId:node.orcaSessionId,state:'done',updatedAt,
    epoch:'fixture',entries:[{ordinal:1,role:'user',kind:'message',text:'prior context'}]})
  const authToken='fixture-token'
  const {server}=createStandaloneHub({dataDir,authToken,nativeOnly:true,defaultWorker:host})
  const calls=[]
  server.prependListener('request',req=>{
    if(req.url!=='/api/request') return
    let body=''
    req.on('data',b=>body+=b)
    req.on('end',()=>calls.push(JSON.parse(body)))
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{
    server.closeAllConnections()
    await new Promise(resolve=>server.close(resolve))
    fs.rmSync(dataDir,{recursive:true,force:true})
  })
  const url='http://127.0.0.1:'+server.address().port
  const beat=async(workerId,status='done')=>{
    const agents=workerId===host?[{orcaSessionId:node.orcaSessionId,agent,runtime:'direct',cwd,state:status,updatedAt}]:[]
    const result=await fetch(url+'/api/worker/heartbeat',{method:'POST',headers:{authorization:'Bearer '+authToken},
      body:JSON.stringify({workerId,label:'Fixture',agents,capabilities:{nativeOnly:true,orcaAvailable:false,
        accessMode:'default',accessLimit:true,backgroundBrowser:true,directEngines:{codex:true,antigravity:true},
        directStatus:{codex:'ready',antigravity:'ready'},directModels:Object.fromEntries(['codex','antigravity']
          .map(a=>[a,[{id:model(a),efforts:[],isDefault:true}]]))}})})
    const data=await result.json()
    assert.equal(data.ok,true,data.error)
    assert.deepEqual(data.jobs,[])
  }
  await beat(host)
  await beat('internal-other')
  const file=path.join(dataDir,'mapping.json')
  fs.writeFileSync(file,JSON.stringify({url,token:authToken,accounts:[{username:'fixture',pageId:target.pageId}]}),{mode:0o600})
  const relay=hubDevices(file,{hasAccount:()=>true,verify:()=>({username:'fixture'})}).get('fixture')
  const phone=async(name,input)=>{
    const {output}=await relay.request({name,input},'fixture-phone',AbortSignal.timeout(5000))
    assert.doesNotMatch(JSON.stringify(output),/internal-|fixture-token|workDir|saved draft|prior context/)
    return output
  }
  async function hub(name,input){
    const response=await fetch(url+'/api/request',{method:'POST',headers:{authorization:'Bearer '+authToken},
      body:JSON.stringify({name,input}),signal:AbortSignal.timeout(5000)})
    const data=await response.json()
    if (!data.ok) throw Error(data.error)
    return data.output
  }
  return {calls,current,phone,beat,hub,state}
}

for(const [from,to] of [['codex','antigravity'],['antigravity','codex']])
test('mapped relay binds '+from+' to '+to+' on the original Worker and cancels without dispatch',async t=>{
  const {phone,current,calls,beat}=await fixture(t,from)
  const original=await phone(catalog,{...target,agent:from})
  const options=await phone(catalog,{...target,agent:to})
  assert.equal(options.agent,to)
  assert.equal(options.workers.length,1)
  const {workerId,models}=options.workers[0]
  assert.equal(original.workers[0].workerId,workerId)
  assert.deepEqual(models.map(m=>m.model),[model(to)])
  const input={...select(to,workerId),backgroundBrowser:to==='codex'}
  for (const patch of [{agent:'other'},{workerId:'a'.repeat(64)},{model:to+'::'+model(to)},{model:model(from)},
    {includeChildren:true},{accessLimit:'inherit'},{expectedSessionId:'other'},{pageId:'private'}])
    await assert.rejects(phone(configure,{...input,...patch}))
  assert.equal(calls.filter(c=>c.name===configure).length,0)
  const result=await phone(configure,input)
  const pending=result.pages[0].nodes[0]
  assert.equal(pending.executionPending,true)
  assert.equal(pending.executionAgent,to)
  assert.equal(pending.backgroundBrowser,input.backgroundBrowser)
  const refreshed=(await phone('mindflow.getSnapshot',{})).pages[0].nodes[0]
  assert.equal(refreshed.executionAgent,to)
  assert.equal(refreshed.backgroundBrowser,input.backgroundBrowser)
  assert.equal(pending.orcaSessionId,target.expectedSessionId)
  assert.equal(current().executionTarget.agent,to)
  assert.equal(current().executionTarget.model,model(to))
  assert.equal(current().agent,from)
  const writes=calls.filter(c=>c.name===configure)
  assert.deepEqual(writes,[{name:configure,input:{...input,workerId:host}}])
  assert.equal(calls.filter(c=>c.name===catalog).at(-1).input.agent,to)
  const cancelled=await phone(configure,select(from,workerId))
  assert.ok(!cancelled.pages[0].nodes[0].executionPending)
  assert.equal(current().executionTarget,undefined)
  assert.equal(current().orcaSessionId,target.expectedSessionId)
  assert.equal(current().prompt,'saved draft')
  assert.equal(current().accessLimit,'default')
  assert.ok(calls.every(c=>[catalog,configure,'mindflow.getSnapshot'].includes(c.name)))
  await beat(host,'working')
  await assert.rejects(phone(configure,input))
  assert.equal(current().executionTarget,undefined)
})

test('ordinary paired Mac relay shares cannot request execution privileges',()=>{
  for(const name of [catalog,configure]) assert.throws(()=>checkBody({name,input:name===catalog?
    {...target,agent:'antigravity'}:select('antigravity','a'.repeat(64))}),{statusCode:403})
})

test('native Hub catalog describes the selected engine separately from the requested model list',async t=>{
  const {hub,current,beat}=await fixture(t,'codex')
  const options=await hub(catalog,{...target,agent:'antigravity'})
  assert.equal(options.agent,'antigravity')
  assert.equal(options.effective.agent,'codex')
  assert.equal(options.affectedCount,1)
  assert.deepEqual(options.workers.map(w=>w.workerId),[host])
  assert.deepEqual(options.workers[0].models.map(m=>m.id),['gemini-fixture'])
  const input=select('antigravity',host)
  for (const patch of [{workerId:'internal-other'},{includeChildren:true},{accessLimit:'inherit'},{backgroundBrowser:true}])
    await assert.rejects(hub(configure,{...input,...patch}))
  const receipt=await hub(configure,input)
  assert.equal(receipt.agent,'antigravity')
  assert.equal(receipt.effective.agent,'antigravity')
  assert.equal(receipt.effective.model,input.model)
  const pending=(await hub('mindflow.getSnapshot',{})).pages[0].nodes[0]
  assert.equal(pending.executionPending,true)
  assert.equal(pending.executionAgent,'antigravity')
  assert.equal(pending.executionModel,input.model)
  assert.equal(current().orcaSessionId,target.expectedSessionId)
  await beat(host)
})

test('relay rejects missing or wrong explicit Hub echoes without fallback or replay',async t=>{
  const {phone,calls}=await fixture(t,'codex')
  const query={...target,agent:'antigravity'}
  const {workerId}=await phone(catalog,query)
  const upstream=globalThis.fetch
  let drop=catalog
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const response=await upstream(url,options)
    if (JSON.parse(options.body).name!==drop) return response
    const result=await response.json()
    if (drop===catalog) delete result.output.agent
    else result.output.agent='codex'
    return Response.json(result)
  })
  const input=select('antigravity',workerId)
  await assert.rejects(phone(catalog,query),{statusCode:409})
  await assert.rejects(phone(configure,input),{statusCode:409})
  assert.equal(calls.filter(c=>c.name===configure).length,0)
  drop=configure
  await assert.rejects(phone(configure,input),{statusCode:409})
  assert.equal(calls.filter(c=>c.name===configure).length,1)
  assert.ok(calls.filter(c=>[catalog,configure].includes(c.name)).every(c=>c.input.agent===query.agent))
})

const run='mindflow.runNode'
const expectedEngine={agent:'antigravity',model:model('antigravity'),effort:''}
const turn={...target,requestId:'switch-first',runtime:'direct',promptOverride:'fixture turn',expectedEngine}

test('an ordinary Mac cloud share cannot redeem an engine pin',async()=>{
  const calls=[]
  await assert.rejects(cloudAction({pageId:target.pageId,device:{}},{name:run,input:turn},
    async name=>calls.push(name),{enabled:true}),{cloudSafe:true})
  assert.deepEqual(calls,[])
})

test('relay accepts only an exact ordinary first-turn engine pin, independent of field order',()=>{
  const check=input=>checkBody({name:run,input})
  check(turn)
  check({...turn,expectedEngine:{effort:'',model:model('codex'),agent:'codex'}})
  const {expectedEngine:ignored,...legacy}=turn
  check(legacy)
  for (const pin of [null,[],false,{},'codex',{...expectedEngine,agent:'remote'},
    {agent:'codex',model:'gpt'},{...expectedEngine,extra:1},{...expectedEngine,model:'codex::gpt'},
    {...expectedEngine,effort:null},{...expectedEngine,effort:['high']}])
    assert.throws(()=>check({...turn,expectedEngine:pin}),{statusCode:403})
  for(const patch of [{steer:true},{answerQuestion:true},{questionId:'q'},{runtime:'orca'},{expectedSessionId:''}])
    assert.throws(()=>check({...turn,...patch}),{statusCode:403})
  assert.throws(()=>checkBody({name:'mindflow.queue',input:{...target,op:'resume',expectedQueueRevision:0,expectedEngine}}))
})

test('Hub rejects stale, malformed and cancelled engine pins before state writes or Worker jobs',async t=>{
  const {hub,beat,state}=await fixture(t,'codex')
  await hub(configure,select('antigravity',host))
  const before=fs.readFileSync(state,'utf8')
  for (const pin of [null,[],{},false,{...expectedEngine,agent:'codex'},{...expectedEngine,model:'other'},
    {...expectedEngine,effort:'high'},{...expectedEngine,unexpected:true},{...expectedEngine,effort:undefined}]) {
    await assert.rejects(hub(run,{...turn,expectedEngine:pin}),/接手引擎或模型已变化/)
    assert.equal(fs.readFileSync(state,'utf8'),before)
  }
  await hub(configure,select('codex',host))
  const cancelled=fs.readFileSync(state,'utf8')
  await assert.rejects(hub(run,turn),/接手引擎或模型已变化/)
  await assert.rejects(hub('mindflow.queue',{...target,op:'enqueue',itemId:'q_fixture_pin',text:'turn',expectedEngine}),/接手首发/)
  assert.equal(fs.readFileSync(state,'utf8'),cancelled)
  await beat(host)
})

test('PC cancellation between phone snapshot and Hub dispatch never sends on the old engine',async t=>{
  const {hub,phone,calls,current,beat,state}=await fixture(t,'codex')
  await hub(configure,select('antigravity',host))
  const upstream=globalThis.fetch
  let cancelled
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const {name}=JSON.parse(options.body)
    if (name===run) {
      await hub(configure,select('codex',host))
      cancelled=fs.readFileSync(state,'utf8')
    }
    return upstream(url,options)
  })
  await assert.rejects(phone(run,turn),{statusCode:409})
  const writes=calls.filter(c=>c.name===run || c.name==='mindflow.queue')
  assert.deepEqual(writes.map(c=>[c.name,c.input.expectedEngine]),[[run,expectedEngine]])
  assert.equal(current().executionTarget,undefined)
  assert.equal(fs.readFileSync(state,'utf8'),cancelled)
  await beat(host)
})
