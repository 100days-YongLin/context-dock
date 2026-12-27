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

function switching(from,to) {
  const host='internal-one',session={host,agent:from,runtime:'direct',state:'done',orcaSessionId:'session'}
  const node={...session,id:'task',liveState:'done',sessionHost:host,model:'source',effectiveAccessLimit:'default'}
  const snapshot={nativeOnly:true,hubMode:'standalone',pages:[{id:'board',nodes:[node]}],orcaSessions:[session],
    catalog:{hosts:[{id:host,online:true,label:'Book',accessMode:'full'}]}}
  const device={id:'fixture',hash:'fixture-hash',sent:new Set()}
  const share={pageId:'board',device},calls=[]
  const query={...target,agent:to}
  const configured={workerId:host,agent:to,model:'shared',effort:'high',backgroundBrowser:false}
  const workers=[{workerId:host,online:true,ready:true,models:[{id:'shared',efforts:['high']}]}]
  const f={node,session,snapshot,calls,query,configured,workers,receipt:{},after:{},sent:{}}
  function call(name,input) {
    calls.push({name,input})
    if (name==='mindflow.getSnapshot') return structuredClone(snapshot)
    if (name===catalog) {
      assert.ok([from,to].includes(input.agent))
      assert.deepEqual(input,{...target,agent:input.agent})
      return {agent:input.agent,...f.catalogPatch,workers,affectedCount:1,effective:node.executionPending?configured:{agent:from,workerId:host,model:'source'}}
    }
    if (name===configure) {
      assert.deepEqual(input,{...target,...configured,includeChildren:false})
      Object.assign(node,{executionPending:true,executionWorkerId:host,executionEngineSwitch:true,executionAgent:to,
        executionModel:'shared',executionEffort:'high'},f.after)
      return {agent:to,workers,affectedCount:1,effective:{...configured,...f.receipt}}
    }
    assert.equal(name,'mindflow.runNode')
    Object.assign(node,{executionPending:false,orcaSessionId:'new-session',agent:to,model:'shared',effort:'high'},f.sent)
    return structuredClone(snapshot)
  }
  f.request=(name,input)=>cloudAction(share,{name,input},call,{execution:true})
  f.input=async()=>({...query,...choice,backgroundBrowser:false,includeChildren:false,model:'shared',
    workerId:(await f.request(catalog,query)).workerId})
  return f
}

for (const [from,to] of [['codex','antigravity'],['antigravity','codex']])
test('mobile '+from+' to '+to+' keeps the binding until an ordinary photo turn',async()=>{
  const f=switching(from,to)
  const input=await f.input()
  assert.equal((await f.request(catalog,f.query)).agent,to)
  assert.equal((await f.request(catalog,{...target,agent:from})).workerId,input.workerId)
  const result=await f.request(configure,input)
  assert.equal(result.agent,to)
  const read=()=>f.request('mindflow.getSnapshot',{})
  for (const response of [result,await read()]) {
    const card=response.pages[0].nodes[0]
    assert.equal(card.executionPending,true)
    assert.equal(card.orcaSessionId,'session')
    assert.equal(card.workerId,input.workerId)
    assert.deepEqual([card.agent,card.model,card.effort],[to,'shared','high'])
    assert.equal(card.executionAgent,to)
    assert.equal(card.executionModel,'shared')
    assert.equal(card.executionEffort,'high')
    assert.equal(card.canQueue,false)
    assert.equal(card.canSendImages,true)
    assert.equal(card.accessMode,'default')
    assert.doesNotMatch(JSON.stringify(card),/internal-one/)
  }
  f.session.state='working'
  const busy=(await read()).pages[0].nodes[0]
  assert.deepEqual([busy.executionAgent,busy.executionModel,busy.executionEffort],[to,'shared','high'])
  assert.equal(busy.canConfigureExecution,false)
  assert.equal(busy.canSendImages,false)
  f.session.state='done'
  const expectedEngine={agent:to,model:input.model,effort:input.effort}
  const send='mindflow.runNode',turn={...target,promptOverride:'continue',requestId:'one',expectedEngine}
  for (const patch of [{model:'other'},{agent:from},{effort:'low'},{extra:1}])
    await assert.rejects(f.request(send,{...turn,expectedEngine:{...expectedEngine,...patch}}),{statusCode:409})
  for (const patch of [{steer:true},{answerQuestion:true},{promptOverride:'/goal'},{agent:to}])
    await assert.rejects(f.request(send,{...turn,...patch}))
  assert.ok(!f.calls.some(c=>c.name===send))
  const images=[{name:'photo.png',mimeType:'image/png',dataUrl:'data:image/png;base64,iVBORw0KGgo='}]
  const next=(await f.request(send,{...turn,images})).pages[0].nodes[0]
  assert.equal(next.agent,to)
  assert.equal(next.orcaSessionId,'new-session')
  assert.deepEqual(f.calls.filter(c=>c.name===send).map(c=>c.input),
    [{...target,promptOverride:'continue',requestId:'mobile:fixture:one',runtime:'direct',images,expectedEngine}])
})

test('explicit mobile engine requests fail closed on permissions, state, ownership and stale receipts',async()=>{
  const f=switching('codex','antigravity')
  const input=await f.input()
  for (const patch of [{includeChildren:true},{accessLimit:'inherit'},{agent:'unknown'},{backgroundBrowser:true},
    {model:'antigravity::shared'},{workerId:'0'.repeat(64)},{expectedSessionId:''}])
    await assert.rejects(f.request(configure,{...input,...patch}))
  for (const agent of [undefined,'codex']) {
    f.catalogPatch={agent}
    await assert.rejects(f.request(configure,input))
  }
  delete f.catalogPatch
  for (const [obj,key,val] of [[f.snapshot,'nativeOnly',false],[f.node,'queuePaused',true],[f.node,'hasPendingQueue',true],
    [f.node,'pendingQuestionKey','q'],[f.node,'hasPendingApproval',true],[f.node,'workDirHost','other'],
    [f.node,'sessionOccupied',true],[f.session,'state','working'],[f.workers[0],'ready',false]]) {
    const saved=obj[key]
    obj[key]=val
    await assert.rejects(f.request(configure,input))
    obj[key]=saved
  }
  assert.ok(!f.calls.some(c=>c.name===configure))
  for (const [part,patch] of [['receipt',{agent:'codex'}],['receipt',{model:'wrong'}],
    ['after',{executionEngineSwitch:false}],['after',{executionAgent:'codex'}],['after',{executionWorkerId:'other'}],['after',{executionEffort:'low'}],
    ['after',{executionModel:undefined}],['after',{executionPending:false}]]) {
    const g=switching('codex','antigravity')
    g[part]=patch
    await assert.rejects(g.request(configure,await g.input()),{statusCode:409})
    assert.equal(g.calls.filter(c=>c.name===configure).length,1)
    assert.ok(!g.calls.some(c=>c.name==='mindflow.runNode'))
  }
})

test('invalid pending engine and incorrect first-turn confirmation never fall back or replay',async()=>{
  const f=switching('codex','antigravity')
  await f.request(configure,await f.input())
  const send=()=>f.request('mindflow.runNode',{...target,promptOverride:'continue',requestId:'one'})
  for (const agent of [undefined,'unknown']) {
    f.node.executionAgent=agent
    await assert.rejects(send())
    const card=(await f.request('mindflow.getSnapshot',{})).pages[0].nodes[0]
    assert.equal(card.executionUnconfirmed,true)
    assert.equal(card.canSendImages,false)
  }
  f.node.executionAgent='antigravity'
  f.sent.agent='codex'
  await assert.rejects(send(),{statusCode:409})
  await assert.rejects(send())
  assert.equal(f.calls.filter(c=>c.name==='mindflow.runNode').length,1)
})

function archiveChain(start=1) {
  const read='mindflow.readChat'
  const node={id:'task',orcaSessionId:'session',runtime:'direct',agent:'codex'}
  const device={id:'phone',hash:'fixture'}
  const f={calls:[],rows:i=>[{role:'user',text:'archive '+i,ordinal:1,images:[{path:'/fixture/old.png'}]}],
    link:i=>i?{previous:i-1}:null}
  const call=async(name,input)=>{
    if (name==='mindflow.getSnapshot') return {pages:[{id:'board',nodes:[node]}]}
    assert.equal(name,read)
    if (!input.cursor) return {orcaSessionId:'session',cursor:{previous:start},state:'done',
      entries:[{role:'assistant',ordinal:1,text:'current'}],...f.head}
    const i=input.cursor.previous
    assert.deepEqual(input,{...target,cursor:{previous:i}})
    f.calls.push(i)
    return {orcaSessionId:'session',readOnly:true,offline:true,source:{pageId:'board',nodeId:'task',orcaSessionId:'private'},
      commands:['help'],pendingQuestion:{text:'private'},entries:f.rows(i),cursor:f.link(i),...f.patch?.(i)}
  }
  f.get=(extra={},execution=true)=>cloudAction({device,pageId:'board'},{name:read,input:{...target,...extra}},call,{execution})
  return f
}

test('successive engine archives are ordered once without disclosing cursors, old handles or controls',async()=>{
  const f=archiveChain()
  const chat=await f.get()
  assert.deepEqual(f.calls,[1,0])
  assert.deepEqual(chat.entries.map(e=>[e.ordinal,e.text]),[[-2,'archive 0'],[-1,'archive 1'],[1,'current']])
  assert.equal(chat.entries[0].imageCount,1)
  assert.doesNotMatch(JSON.stringify(chat),/private|imageIds|fixture|previous|cursor|olderToken|help/)
  assert.equal(chat.state,'done')
  await assert.rejects(f.get({cursor:{previous:0}}))
  assert.equal((await f.get({},false)).entries.length,1)
  assert.deepEqual(f.calls,[1,0])
})

test('the gateway stops at legacy, repeated, skipped or nested archive links and checks every binding',async()=>{
  const wrong=archiveChain()
  wrong.head={nodeId:'other'}
  await assert.rejects(wrong.get(),{statusCode:403})
  assert.deepEqual(wrong.calls,[])
  for (const cursor of [undefined,{previous:3},{previous:1},{previous:4},{previous:2,cursor:{before:4}}]) {
    const f=archiveChain(3)
    f.link=()=>cursor
    assert.equal((await f.get()).entries.length,2)
    assert.deepEqual(f.calls,[3])
  }
  for (const patch of [{source:{pageId:'other',nodeId:'task'}},{source:{pageId:'board',nodeId:'other'}},
    {orcaSessionId:'other'},{readOnly:false},{offline:false}]) {
    const f=archiveChain()
    f.patch=i=>i===0?patch:{}
    await assert.rejects(f.get(),{statusCode:403})
    assert.deepEqual(f.calls,[1,0])
  }
})

test('archive traversal caps calls, visible rows and encoded bytes while keeping the latest messages',async()=>{
  const f=archiveChain(100)
  assert.equal((await f.get()).entries.length,9)
  assert.equal(f.calls.length,8)
  for (const [body,large] of [['short',false],['\u0001'.repeat(32000),true]]) {
    const g=archiveChain()
    g.rows=()=>Array.from({length:100},(_,i)=>({role:'assistant',text:body+i,ordinal:i+1}))
    const {entries}=await g.get()
    assert.deepEqual(g.calls,[1])
    assert.equal(entries.at(-1).text,'current')
    assert.ok(Buffer.byteLength(JSON.stringify(entries))<=4*1024*1024)
    if (large) assert.ok(entries.length>1 && entries.length<100)
    else assert.deepEqual([entries.length,entries[0].text],[100,'short1'])
  }
})

test('same-device ordinary Codex handoffs never require an explicit engine catalog',async()=>{
  for (const flag of [false,undefined]) {
    const f=switching('antigravity','codex')
    Object.assign(f.node,{executionPending:true,executionWorkerId:f.node.host,executionAgent:'codex',
      executionModel:'shared',executionEffort:'high',executionEngineSwitch:flag,liveState:'offline'})
    const card=(await f.request('mindflow.getSnapshot',{})).pages[0].nodes[0]
    assert.equal(card.executionPending,true)
    assert.equal(card.canConfigureExecution,true)
    assert.equal(card.liveState,'idle')
    assert.equal(card.agent,'codex')
    for (const key of ['executionAgent','executionModel','executionEffort','executionEngineSwitch'])
      assert.ok(!Object.hasOwn(card,key))
    await assert.rejects(f.request('mindflow.runNode',{...target,promptOverride:'continue',requestId:'one',
      expectedEngine:{agent:'codex',model:'shared',effort:'high'}}),{statusCode:409})
    const result=await f.request('mindflow.runNode',{...target,promptOverride:'continue',requestId:'one'})
    assert.equal(result.pages[0].nodes[0].orcaSessionId,'new-session')
  }
})

test('a stale first-turn pin cannot fall through to direct send or queue, or consume a request ID',async()=>{
  const f=switching('codex','antigravity')
  await f.request(configure,await f.input())
  f.calls.length=0
  const expectedEngine={effort:'high',model:'shared',agent:'antigravity'}
  const turn={...target,expectedEngine,promptOverride:'continue',requestId:'same-id'}
  const run='mindflow.runNode'
  for (const pin of [null,false,[],{},'antigravity',{agent:'antigravity',model:'shared'},
    {...expectedEngine,effort:['high']},{...expectedEngine,workerId:'other'}])
    await assert.rejects(f.request(run,{...turn,expectedEngine:pin}),{statusCode:409})
  const saved={...f.node}
  for (const patch of [{executionPending:false},{executionPending:false,liveState:'working'},
    {executionWorkerId:'other'},{executionModel:'changed'},{executionEffort:'low'},
    {executionUnconfirmed:true},{executionEngineSwitch:false},{messageQueue:[{id:'already-queued'}]}]) {
    Object.assign(f.node,patch)
    await assert.rejects(f.request(run,turn),{statusCode:409})
    for (const key of Object.keys(patch)) delete f.node[key]
    Object.assign(f.node,saved)
  }
  f.snapshot.nativeOnly=false
  await assert.rejects(f.request(run,turn),{statusCode:409})
  f.snapshot.nativeOnly=true
  f.node.agent=f.session.agent='antigravity'
  await assert.rejects(f.request(run,turn),{statusCode:409})
  f.node.agent=f.session.agent='codex'
  assert.ok(f.calls.every(c=>c.name==='mindflow.getSnapshot'))
  await f.request(run,turn)
  assert.deepEqual(f.calls.filter(c=>c.name===run).map(c=>c.input.expectedEngine),[expectedEngine])
})

test('mobile manual switch accepts only an idle Antigravity location rejection',async()=>{
  const f=switching('antigravity','codex')
  for(const row of [f.node,f.session]) Object.assign(row,{state:'failed',lastErrorCode:'DIRECT_LOCATION_UNSUPPORTED'})
  f.node.liveState='failed'
  const input=await f.input()
  f.session.lastErrorCode='DIRECT_LOGIN_REQUIRED'
  await assert.rejects(f.request(configure,input))
  f.session.lastErrorCode=f.node.lastErrorCode
  assert.equal((await f.request(configure,input)).agent,'codex')
  assert.ok(!f.calls.some(c=>c.name==='mindflow.runNode'))
})
