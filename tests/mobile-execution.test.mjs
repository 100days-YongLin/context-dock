import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {hubDevices} from '../mindflow-relay/hub-device.mjs'
import {cloudAction} from '../context-dock-plugin/src/mobile-cloud.mjs'

const target={pageId:'board',nodeId:'task',expectedSessionId:'session'}
const catalog='mindflow.executionCatalog',configure='mindflow.configureExecution'
const choice={model:'test-model',effort:'high',backgroundBrowser:true,includeChildren:true}
async function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mobile-execution-'))
  const config=path.join(root,'config.json')
  const node={id:'task',runtime:'direct',agent:'codex',host:'internal-one',orcaSessionId:'session',
    workDir:'/private/work',model:'test-model',effort:'low',backgroundBrowser:false}
  const snapshot={hubMode:'standalone',pages:[{id:'board',nodes:[node]},{id:'other',nodes:[{...node,title:'private'}]}],
    catalog:{hosts:[{id:'internal-one',online:true,label:'Mini'}]}}
  const options={...target,workerId:node.host,model:node.model,effort:node.effort,backgroundBrowser:false,
    workers:[{workerId:node.host,label:'Mini',online:true,ready:true,backgroundBrowser:true,workDir:'/private',adminToken:'private',
      models:[{id:'test-model',efforts:['low','high','/private'],label:'/private'},{id:'/private'}]},
      {workerId:'internal-offline',online:false,label:'Offline',reason:'/private',ready:false},{workerId:'internal-disabled',selectable:false,label:'private'}]}
  const calls=[]
  const f={calls,options,node,snapshot,owner:'owner'}
  const server=http.createServer(async(req,res)=>{
    let data=''
    for await (const chunk of req) data+=chunk
    const {name,input}=JSON.parse(data)
    calls.push({name,input})
    let output=snapshot
    if (name===catalog) {
      output=options
      await f.onCatalog?.()
    } else if (name===configure) {
      Object.assign(node,{model:input.model,effort:input.effort,backgroundBrowser:input.backgroundBrowser})
      output={snapshot,private:'private'}
    } else if (name==='mindflow.readChat') output={orcaSessionId:'session',state:'working',entries:f.entries}
    res.end(JSON.stringify({ok:true,output}))
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{
    server.closeAllConnections()
    await new Promise(resolve=>server.close(resolve))
    fs.rmSync(root,{force:true,recursive:true})
  })
  fs.writeFileSync(config,JSON.stringify({url:'http://127.0.0.1:'+server.address().port,token:'fixture-token',
    accounts:['owner','second'].map(username=>({username,pageId:'board'}))}),{mode:0o600})
  const hubs=hubDevices(config,{hasAccount:()=>true,verify:()=>({username:f.owner})})
  f.request=async(name,input=target)=>{
    const {output}=await hubs.get(f.owner).request({name,input},'fixture-ticket',AbortSignal.timeout(5000))
    const projected={...output}
    if (name===catalog && Object.hasOwn(projected,'accessLimit')) {
      assert.ok(['default','inherit'].includes(projected.accessLimit))
      delete projected.accessLimit
    }
    assert.doesNotMatch(JSON.stringify(projected),/internal-|private|adminToken|workDir|accessLimit/)
    return output
  }
  return f
}

test('Ubuntu relay resolves a share-bound device, validates current options and projects only this canvas',async t=>{
  const {request,calls}=await fixture(t)
  const result=await request(catalog)
  assert.equal(result.workers.length,2)
  const {workerId}=result
  assert.match(workerId,/^[a-f0-9]{64}$/)
  assert.equal(result.workers[0].workerId,workerId)
  assert.equal(result.workers[0].label,'Mini')
  assert.equal(result.workers[1].ready,false)
  assert.equal(result.workers[1].reason,'设备离线或心跳过期')
  assert.deepEqual(result.workers[1].models,[])
  assert.deepEqual(result.workers[0].models[0].efforts,['low','high'])
  const view=await request(configure,{...target,...choice,workerId})
  assert.deepEqual(view.pages.map(p=>p.id),['board'])
  const [node]=view.pages[0].nodes
  assert.equal(node.host,'Mini')
  assert.equal(node.effort,'high')
  assert.equal(node.backgroundBrowser,true)
  assert.deepEqual(calls.at(-1),{name:configure,input:{...target,...choice,workerId:'internal-one'}})
  assert.equal(calls.filter(c=>c.name===catalog).length,2)
})

test('relay keeps the task limit separate from device access and forwards explicit choices only',async t=>{
  const {options,request,calls,node}=await fixture(t)
  const worker=options.workers[0]
  Object.assign(worker,{accessMode:'full',accessLimit:'default'})
  options.effective={...choice,workerId:worker.workerId,accessLimit:'default'}
  node.accessLimit='inherit'
  const legacy=await request(catalog)
  assert.ok(!Object.hasOwn(legacy,'accessLimit'))
  assert.equal(legacy.workers[0].accessMode,'full')
  const input={...target,...choice,workerId:legacy.workerId}
  for (const [current,accessLimit] of [['inherit','default'],['default','inherit']]) {
    options.accessLimit=current
    const view=await request(catalog)
    assert.equal(view.accessLimit,current)
    assert.equal(view.workers[0].accessMode,'full')
    const includeChildren=accessLimit==='default'
    await request(configure,{...input,includeChildren,accessLimit})
    assert.deepEqual(calls.filter(c=>c.name===catalog).at(-1).input,
      {...target,...(includeChildren && {includeChildren:true})})
    assert.deepEqual(calls.filter(c=>c.name===configure).at(-1).input,
      {...input,workerId:worker.workerId,includeChildren,accessLimit})
  }
  await request(configure,input)
  assert.ok(!Object.hasOwn(calls.filter(c=>c.name===configure).at(-1).input,'accessLimit'))
})

test('relay refuses elevated, malformed or unsupported task limits before writing',async t=>{
  const {options,request,calls}=await fixture(t)
  options.accessLimit='inherit'
  const input={...target,...choice,workerId:(await request(catalog)).workerId}
  for (const accessLimit of ['full','DEFAULT','inherit ','',true,0,null,{},['default'],undefined])
    await assert.rejects(request(configure,{...input,accessLimit}),{statusCode:403})
  await assert.rejects(request(catalog,{...target,accessLimit:'default'}),{statusCode:403})
  await assert.rejects(request(configure,{...input,accessMode:'full',accessLimit:'inherit'}),{statusCode:403})
  for (const accessLimit of [undefined,'full',true,null,['default'],{mode:'inherit'}]) {
    options.accessLimit=accessLimit
    assert.ok(!Object.hasOwn(await request(catalog),'accessLimit'))
    await assert.rejects(request(configure,{...input,accessLimit:'inherit'}),{statusCode:403})
  }
  assert.ok(!calls.some(c=>c.name===configure))
})

test('execution selection cannot cross grants, sessions or stale catalogs or override permissions',async t=>{
  const f=await fixture(t)
  const {workerId}=await f.request(catalog)
  const input={...target,...choice,workerId}
  for (const patch of [{pageId:'other'},{expectedSessionId:'changed'},{workerId:'internal-one'},{model:'fake'},
      {effort:'max'},{model:'default',effort:''},{accessMode:'full'},{includeChildren:1},{backgroundBrowser:'true'},{workDir:'/private'}])
    await assert.rejects(f.request(configure,{...input,...patch}),{statusCode:403})
  f.owner='second'
  await assert.rejects(f.request(configure,input),{statusCode:403})
  f.owner='owner'
  f.options.workers[0].online=false
  await assert.rejects(f.request(configure,input),{statusCode:403})
  f.options.workers[0].online=true
  f.onCatalog=()=>{f.owner='second'}
  await assert.rejects(f.request(configure,input),{statusCode:403})
  assert.ok(!f.calls.some(c=>c.name===configure))
  await assert.rejects(cloudAction({pageId:'board',device:{}},{name:configure,input},()=>assert.fail()),{statusCode:403})
})

test('tool steps use fixed labels and lifecycle states without tool input, output, path or reasoning',async t=>{
  const f=await fixture(t)
  f.entries=['exec_command','apply_patch','mcp__mindflow_browser__browser_navigate','private'].map((name,ordinal)=>
    ({kind:'tool',name,ordinal,state:'inProgress',input:'private',args:'private',text:'/private',output:'private'}))
  f.entries.push({role:'assistant',kind:'message',toolCallId:'opaque',text:'private'})
  f.entries.push({kind:'tool',name:'shell',private:true},{kind:'reasoning',text:'private'})
  const {entries}=await f.request('mindflow.readChat')
  assert.deepEqual(entries.map(e=>e.text),['命令 · 执行中','修改文件 · 执行中','打开网页 · 执行中','工具 · 执行中'])
  assert.ok(entries.every(e=>e.role==='assistant' && e.kind==='progress'))
})

test('switching machines uses only the chosen device catalog and preserves explicit false toggles',async t=>{
  const f=await fixture(t)
  f.options.workers.push({workerId:'internal-two',label:'Second Mini',online:true,
    models:[{id:'second-model',efforts:['low']}]})
  const {workers}=await f.request(catalog)
  assert.equal(workers.length,3)
  const input={...target,workerId:workers[2].workerId,model:'second-model',effort:'low',
    includeChildren:false,backgroundBrowser:false}
  await assert.rejects(f.request(configure,{...input,model:'test-model'}),{statusCode:403})
  await assert.rejects(f.request(configure,{...input,effort:'high'}),{statusCode:403})
  await f.request(configure,input)
  assert.deepEqual(f.calls.filter(c=>c.name===configure),[{name:configure,input:{...input,workerId:'internal-two'}}])
  f.options.expectedSessionId='replacement'
  await assert.rejects(f.request(catalog),{statusCode:403})
})

test('configuration cannot race another send on the same session or configure a hidden task',async t=>{
  const f=await fixture(t)
  const {workerId}=await f.request(catalog)
  const input={...target,workerId,...choice}
  const {promise,resolve}=Promise.withResolvers()
  const gate=Promise.withResolvers()
  f.onCatalog=()=>{resolve();return gate.promise}
  const pending=f.request(configure,input)
  try {
    await promise
    await assert.rejects(f.request('mindflow.runNode',{...target,promptOverride:'fixture',requestId:'one'}),{statusCode:429})
  } finally { gate.resolve() }
  await pending
  f.node.readOnly=true
  await assert.rejects(f.request(catalog),{statusCode:403})
  assert.equal(f.calls.filter(c=>c.name===configure).length,1)
})

test('effective selections and per-device readiness override stale settings without exposing raw reasons',async t=>{
  const {options,request,calls}=await fixture(t)
  options.current={workerId:'internal-one',model:'old'}
  options.effective={workerId:'internal-one',...choice}
  options.affectedCount=3
  const w=options.workers[0]
  w.accessMode='default'
  const result=await request(catalog)
  assert.equal(result.model,choice.model)
  assert.equal(result.effort,choice.effort)
  assert.equal(result.backgroundBrowser,true)
  assert.equal(result.affectedCount,3)
  assert.equal(result.workers[0].accessMode,'default')
  const input={...target,...choice,workerId:result.workerId}
  w.backgroundBrowser=false
  await assert.rejects(request(configure,input),{statusCode:403})
  w.ready=false
  w.reason='Codex 尚未登录'
  const [disabled]=(await request(catalog)).workers
  assert.equal(disabled.reason,w.reason)
  assert.deepEqual(disabled.models,[])
  await assert.rejects(request(configure,{...input,backgroundBrowser:false}),{statusCode:403})
  assert.ok(!calls.some(c=>c.name===configure))
})

test('an unconfirmed handoff never reports success or dispatches twice',async t=>{
  const {node,request,calls}=await fixture(t)
  Object.assign(node,{executionPending:true,executionWorkerId:'internal-one',liveState:'offline',runtime:'orca'})
  const input={...target,runtime:'direct',requestId:'once',promptOverride:'continue'}
  await assert.rejects(request('mindflow.runNode',input),{statusCode:409})
  await assert.rejects(request('mindflow.runNode',input),{statusCode:409})
  node.executionUnconfirmed=true
  const card=(await request('mindflow.getSnapshot',{})).pages[0].nodes[0]
  assert.equal(card.blocked,true)
  assert.equal(card.executionUnconfirmed,true)
  assert.equal(card.canConfigureExecution,false)
  await assert.rejects(request('mindflow.runNode',{...input,requestId:'next'}),{statusCode:409})
  assert.equal(calls.filter(c=>c.name==='mindflow.runNode').length,1)
})

test('only the mapped Hub exposes handoff and concrete device conflicts still deny it',async t=>{
  const {snapshot,node,request,calls}=await fixture(t)
  Object.assign(node,{runtime:'orca',sessionHost:node.host,launchedHost:'auto',liveState:'offline'})
  const body={name:'mindflow.getSnapshot',input:{}}
  const share={pageId:'board',device:{}}
  const ordinary=await cloudAction(share,body,()=>snapshot,{enabled:true})
  assert.equal(ordinary.canConfigureExecution,undefined)
  assert.equal(ordinary.pages[0].nodes[0].canConfigureExecution,undefined)
  await assert.rejects(cloudAction(share,{name:catalog,input:target},()=>assert.fail()),{statusCode:403})
  const view=await request(body.name,{})
  assert.equal(view.canConfigureExecution,true)
  assert.equal(view.pages[0].nodes[0].canConfigureExecution,true)
  assert.ok((await request(catalog)).workers.some(w=>w.ready))
  for (const patch of [{host:'other'},{launchedHost:'other'},{hasPendingQuestion:true},{queuePaused:true},
      {liveState:'working'},{sessionBlocked:true}]) {
    const saved={...node}
    Object.assign(node,patch)
    const card=(await request(body.name,{})).pages[0].nodes[0]
    assert.equal(card.canConfigureExecution,false)
    assert.equal(card.canQueue,false)
    await assert.rejects(request(catalog),{statusCode:403})
    for (const k of Object.keys(patch)) delete node[k]
    Object.assign(node,saved)
  }
  snapshot.orcaSessions=[{host:'other',orcaSessionId:node.orcaSessionId}]
  await assert.rejects(request(catalog),{statusCode:403})
  assert.equal(calls.filter(c=>c.name===catalog).length,1)
})
