import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {createHash,randomUUID} from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {createAuth} from '../mindflow-relay/auth.mjs'
import {createServer} from '../mindflow-relay/server.mjs'

const target={pageId:'p',nodeId:'n',expectedSessionId:'session'}
const write={...target,promptOverride:'hello',requestId:'write-1'}
const hubToken='fixture-private-hub-token'
const share={shareId:randomUUID(),name:'Legacy Mac',label:'Board'}
const account={username:'OWNER',pageId:'p',label:'Board'}
async function listen(t,server) {
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{server.closeAllConnections();await new Promise(done=>server.close(done))})
  return 'http://127.0.0.1:'+server.address().port
}

async function fixture(t,allPages=false) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'relay-hub-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const auth=createAuth({dir})
  const {token}=await auth.register('owner','fixture-pass')
  const other=(await auth.register('other','different-pass')).token
  const mac=(await auth.login('owner','fixture-pass')).token
  const node={id:'n',title:'Node',orcaSessionId:'session',host:'worker',sessionHost:'worker',liveState:'done',
    prompt:'private-prompt',lastAssistantMessage:hubToken,runtime:'direct',agent:'codex'}
  const snapshot={hubConfig:{token:hubToken},pages:[{id:'p',title:'First',nodes:[node]},
    {id:'second',title:'Other',nodes:[{...node,title:'second-page-only'}]}],
    catalog:{hosts:[{id:'worker',label:'Test Mac',online:true}]}}
  const calls=[]
  const f={node,calls,token,other,mac,snapshot}
  const url=await listen(t,http.createServer(async(req,res)=>{
    if (req.headers.authorization!=='Bearer '+hubToken || req.url!=='/api/request' || req.method!=='POST') {
      res.writeHead(401);res.end();return
    }
    let raw=''
    for await (const part of req) raw+=part
    const {name,input}=JSON.parse(raw)
    calls.push({name,input})
    if (await f.override?.(name,res)) return
    let output=snapshot
    if (name==='mindflow.readChat') output={orcaSessionId:'session',state:'done',
      entries:[{ordinal:1,role:'assistant',text:'mock reply'}]}
    if (name==='mindflow.stopNode' || name==='mindflow.queue') output={snapshot,mode:'stopped'}
    res.end(JSON.stringify({ok:true,output}))
  }))
  const hubConfig=path.join(dir,'config.json')
  const config={url,token:hubToken,accounts:[{...account,allPages}]}
  fs.writeFileSync(hubConfig,JSON.stringify(config),{mode:0o600})
  const start=async()=>{
    const root=await listen(t,createServer({dir,hubConfig,pollMs:30}))
    return async(route,body={},owner=token)=>{
      const res=await fetch(root+'/'+route,{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),
        headers:{Authorization:'Bearer '+owner,'Content-Type':'application/json'},body:JSON.stringify(body)})
      assert.equal(res.headers.get('cache-control'),'no-store')
      const raw=await res.text()
      assert.ok(!raw.includes(hubToken) && !raw.includes(token))
      assert.doesNotMatch(raw,/private-prompt|private-error/)
      return {...JSON.parse(raw),status:res.status}
    }
  }
  const post=await start()
  const {devices:[{id}]}=await post('devices')
  const request=(name,input={},owner=token,deviceId=id)=>post('request',{deviceId,body:{name:'mindflow.'+name,input}},owner)
  return Object.assign(f,{post,start,request,id,dir,hubConfig,config,overrideHook:fn=>{f.override=fn}})
}

test('trusted account gets one stable Hub with projected cold start, old tokens and other accounts stay scoped',async t=>{
  const {post,request,id,other,mac,start,calls}=await fixture(t)
  assert.match(id,/^[a-f0-9]{32}$/)
  assert.deepEqual((await post('devices',{initialSnapshot:true},other)).devices,[])
  assert.equal((await request('getSnapshot',{},other)).status,404)
  assert.equal(calls.length,0)
  await post('poll',share,mac)
  const view=await post('devices',{initialSnapshot:true})
  assert.deepEqual(view.devices,[{id,name:'MindFlow Hub',label:'Board'}])
  assert.equal(view.initialSnapshot.deviceId,id)
  const {output}=view.initialSnapshot
  assert.match(output.connectionId,/^[a-f0-9]{64}$/)
  assert.deepEqual(output.pages.map(p=>p.id),['p'])
  assert.deepEqual(calls,[{name:'mindflow.getSnapshot',input:{}}])
  assert.deepEqual((await request('getSnapshot')).output,output)
  assert.equal((await post('poll',share,mac)).job,null)
  await post('poll',share,other)
  assert.equal((await post('devices',{},other)).devices[0].name,share.name)
  const restarted=await start()
  assert.deepEqual((await restarted('devices',{initialSnapshot:true},mac)).initialSnapshot,view.initialSnapshot)
})

test('fixed read, send and stop revalidate target, reject injected RPC and never replay writes',async t=>{
  const {request,calls,overrideHook}=await fixture(t)
  for (const [op,input] of [['queue',{...target,op:'resume'}],['getSnapshot',{pageId:'second'}],
      ['runNode',{...write,pageId:'second'}],['runNode',{...write,host:'other'}],
      ['stopNode',{pageId:'p',nodeId:'n'}],['readChat',{...target,expectedSessionId:'old'}]]) {
    assert.equal((await request(op,input)).ok,false)
  }
  assert.ok(calls.every(x=>x.name==='mindflow.getSnapshot'))
  assert.equal((await request('readChat',target)).output.entries[0].text,'mock reply')
  assert.equal((await request('runNode',write)).output.dispatchQueued,false)
  assert.equal((await request('runNode',write)).ok,false)
  const sent=calls.filter(c=>c.name==='mindflow.runNode')
  assert.equal(sent.length,1)
  assert.equal(sent[0].input.expectedSessionId,target.expectedSessionId)
  assert.match(sent[0].input.requestId,/:write-1$/)
  assert.equal((await request('stopNode',target)).output.mode,'stopped')
  overrideHook((name,res)=>{
    if (name!=='mindflow.runNode') return
    res.writeHead(307,{Location:'/private-error'});res.end('private-error');return true
  })
  const second={...write,requestId:'write-2'}
  assert.equal((await request('runNode',second)).status,504)
  assert.equal((await request('runNode',second)).ok,false)
  assert.equal(calls.filter(c=>c.name==='mindflow.runNode').length,2)
})

test('revoke while preflighting prevents write, and unsafe mappings cannot grant access',async t=>{
  const {post,request,calls,overrideHook,dir,hubConfig,config}=await fixture(t)
  overrideHook(async()=>{await post('logout')})
  assert.equal((await request('runNode',write)).status,401)
  assert.deepEqual(calls.map(c=>c.name),['mindflow.getSnapshot'])
  for (const bad of [{accounts:[{...account,username:'unregistered'}]},{accounts:[account,account]},
      {url:'https://public.invalid'},{accounts:[{...account,allPages:'true'}]}]) {
    fs.writeFileSync(hubConfig,JSON.stringify({...config,...bad}))
    assert.throws(()=>createServer({dir,hubConfig}),/配置无效/)
  }
  fs.writeFileSync(hubConfig,JSON.stringify(config))
  fs.chmodSync(hubConfig,0o644)
  assert.throws(()=>createServer({dir,hubConfig}),/配置无效/)
})

test('cold start and snapshot keep overview partitions within the authenticated grant',async t=>{
  for (const all of [false,true]) {
    const {post,request,snapshot,calls}=await fixture(t,all)
    for (const page of snapshot.pages) page.nodes[0].liveState='working'
    Object.assign(snapshot.pages[0].nodes[0],{liveState:'done',queuePaused:true,messageQueue:[{text:'private-prompt',dispatchedBy:{}}]})
    const {initialSnapshot}=await post('devices',{initialSnapshot:true})
    const view=initialSnapshot.output.activeOverview
    assert.equal(view.count,all?2:1)
    const paused=view.parts.find(p=>p.pageId==='p').nodes[0]
    assert.deepEqual([paused.liveState,paused.queueCount,paused.queuePaused,paused.queueFailed,paused.blocked],
      ['done',1,true,false,false])
    assert.deepEqual(view.parts.map(p=>p.pageId),all?['p','second']:['p'])
    assert.equal(calls.length,1)
    assert.deepEqual((await request('getSnapshot')).output.activeOverview,view)
    assert.equal(calls.length,2)
    if (!all) assert.doesNotMatch(JSON.stringify(view),/second/)
    assert.equal((await request('getSnapshot',{activeOverview:{}})).ok,false)
  }
})

test('only an explicit all-pages grant can change boards, returning one graph at a time',async t=>{
  const {request}=await fixture(t,true)
  const first=(await request('getSnapshot')).output
  assert.equal(first.allPages,true)
  assert.deepEqual(first.canvasIndex.map(p=>p.id),['p','second'])
  assert.deepEqual(first.pages.map(p=>p.id),['p'])
  const second=(await request('getSnapshot',{pageId:'second'})).output
  assert.equal(second.connectionId,first.connectionId)
  assert.deepEqual(second.pages.map(p=>p.id),['second'])
  assert.equal((await request('readChat',{...target,pageId:'second'})).ok,true)
})

test('working sends only admit a server-derived queue item; blocked, stale and forged operations stay out',async t=>{
  const {request,node,calls,id}=await fixture(t)
  Object.assign(node,{liveState:'working',lastActivityAt:1700000000000,messageQueue:[
    {text:'next'},{text:'private-prompt',dispatchedBy:{nodeId:'x'}}
  ]})
  const view=(await request('getSnapshot')).output.pages[0].nodes[0]
  assert.equal(view.host,'Test Mac')
  assert.equal(view.lastActivityAt,new Date(node.lastActivityAt).toISOString())
  assert.equal(view.canQueue,true)
  assert.equal(view.queueCount,2)
  assert.deepEqual(view.queuePreview,['next'])
  assert.equal((await request('runNode',write)).output.dispatchQueued,true)
  assert.equal((await request('runNode',write)).status,409)
  for (const extra of [{itemId:'q_injected'},{expectedSessionId:'other'},{steer:true},{promptOverride:'/goal'}]) {
    assert.equal((await request('runNode',{...write,requestId:randomUUID(),...extra})).ok,false)
  }
  for (const field of ['queuePaused','hasPendingQuestion','sessionBlocked','queueFailure']) {
    node[field]=true
    assert.equal((await request('runNode',{...write,requestId:randomUUID()})).ok,false)
    delete node[field]
  }
  const writes=calls.filter(c=>c.name!=='mindflow.getSnapshot')
  assert.equal(writes.length,1)
  assert.equal(writes[0].name,'mindflow.queue')
  const {itemId,...item}=writes[0].input
  const requestId='mobile:'+id+':'+write.requestId
  assert.equal(itemId,'q_mobile_'+createHash('sha256').update(requestId).digest('hex').slice(0,40))
  assert.deepEqual(item,{...target,op:'enqueue',requestId,text:'hello'})
})

test('only Hub probes mobile receipts and an unconfirmed enqueue never falls back to direct send',async t=>{
  const {request,node,calls,snapshot,overrideHook}=await fixture(t)
  node.liveState='working'
  overrideHook((name,res)=>{
    if (name!=='mindflow.queue') return
    res.end(JSON.stringify({ok:true,output:{snapshot,dispatchQueued:false,dispatchReplay:'unconfirmed'}}))
    return true
  })
  for (const extra of [{mobileProbe:true},{mobileSeen:false},{proof:{}},{proofId:'fake'},{mobileReceiptProbe:true}])
    assert.equal((await request('runNode',{...write,...extra})).ok,false)
  assert.equal((await request('verifyDelivery',target)).ok,false)
  assert.equal(calls.length,0)
  const denied=await request('runNode',write)
  assert.equal(denied.status,409)
  assert.equal(denied.output,undefined)
  node.liveState='done'
  assert.equal((await request('runNode',write)).status,409)
  assert.deepEqual(calls.filter(c=>c.name!=='mindflow.getSnapshot').map(c=>c.name),['mindflow.queue'])
})

test('direct chat projects safe progress and strips raw tool results and reasoning',async t=>{
  const {request,overrideHook}=await fixture(t)
  overrideHook((name,res)=>{
    if (name!=='mindflow.readChat') return
    res.end(JSON.stringify({ok:true,output:{orcaSessionId:'session',state:'working',entries:[
      {ordinal:1,role:'assistant',kind:'message',text:'visible'},
      {ordinal:2,role:'assistant',type:'reasoning',text:'private-error'},
      {ordinal:3,role:'tool',kind:'tool',state:'running',name:'shell',text:'private-error',args:'/private-error'}
    ]}}))
    return true
  })
  const {output}=await request('readChat',target)
  assert.deepEqual(output.entries.map(e=>[e.ordinal,e.role,e.kind]),[[1,'assistant','message'],[3,'assistant','progress']])
})

test('approvals validate the latest question and bypass the busy-message queue',async t=>{
  const {request,node,overrideHook,calls}=await fixture(t)
  Object.assign(node,{liveState:'working',hasPendingQuestion:true})
  overrideHook((name,res)=>{
    if (name!=='mindflow.readChat') return
    res.end(JSON.stringify({ok:true,output:{orcaSessionId:'session',state:'waiting',entries:[],
      pendingQuestion:{id:'question',ordinal:7,questions:[]}}}))
    return true
  })
  const answer={...write,answerQuestion:true,steer:true,questionId:'question'}
  assert.equal((await request('runNode',{...answer,questionId:'stale'})).ok,false)
  assert.equal((await request('runNode',answer)).ok,true)
  const writes=calls.filter(c=>['mindflow.queue','mindflow.runNode'].includes(c.name))
  assert.equal(writes.length,1)
  assert.equal(writes[0].name,'mindflow.runNode')
  assert.equal(writes[0].input.questionId,'question')
  assert.equal(writes[0].input.expectedSessionId,'session')
})

test('direct download requires a current file handle and filters server secrets',async t=>{
  const {request,node,overrideHook}=await fixture(t)
  node.workDir='/demo'
  let base64='AQD/'
  overrideHook((name,res)=>{
    if (name==='mindflow.readChat') res.end(JSON.stringify({ok:true,output:{
      orcaSessionId:'session',state:'done',entries:[{role:'user',ordinal:1,text:'报告'},
        {role:'assistant',ordinal:2,text:'已交付 [报告](./report.pdf)'}]}}))
    else if (name==='mindflow.downloadTaskFile') res.end(JSON.stringify({ok:true,output:{base64}}))
    else return
    return true
  })
  const {output}=await request('readChat',target)
  const input={...target,fileId:output.files[0].id}
  assert.equal((await request('claimDelivery',{...input,filePath:'/etc/other'})).ok,false)
  assert.equal((await request('claimDelivery',input)).base64,base64)
  base64=Buffer.from(hubToken).toString('base64')
  assert.equal((await request('claimDelivery',input)).ok,false)
})

test('mobile shares cannot set Hub limits or override engine authority while queuing',async t=>{
  const {request,calls,node,snapshot}=await fixture(t)
  node.liveState='working'
  node.accessMode='full'
  snapshot.hubMode='standalone'
  snapshot.catalog.hosts[0].accessMode='default'
  snapshot.orcaSessions=[{...target,orcaSessionId:'session',host:'worker',agent:'codex',runtime:'direct',state:'working'}]
  for (const name of ['setAccessLimit','getAccessMode','setAccessMode','queue'])
    assert.equal((await request(name,{...target,mode:'full',confirmed:true})).status,403)
  for (const field of ['accessMode','accessLimit','adminToken','expectedQueueRevision','op','itemId','host'])
    assert.equal((await request('runNode',{...write,[field]:'full'})).status,403)
  assert.equal(calls.length,0)
  const receipt=(await request('runNode',write)).output
  assert.equal(receipt.dispatchQueued,true)
  assert.equal(receipt.pages[0].nodes[0].accessMode,'default')
  assert.deepEqual(calls.map(c=>c.name),['mindflow.getSnapshot','mindflow.queue'])
  assert.doesNotMatch(JSON.stringify(receipt),/q_mobile_|accessLimit|adminToken|full/)
})

test('overlapping mobile messages reach the Hub FIFO in order and refresh each receipt',async t=>{
  const {node,request,calls,overrideHook}=await fixture(t)
  node.liveState='working'
  node.messageQueue=[]
  const first=Promise.withResolvers(),release=Promise.withResolvers()
  overrideHook(async name=>{
    if (name!=='mindflow.queue') return
    const {itemId:id,text}=calls.at(-1).input
    if (text==='first') { first.resolve();await release.promise }
    node.messageQueue.push({id,text})
  })
  const post=text=>request('runNode',{...write,promptOverride:text,requestId:text})
  const one=post('first')
  await first.promise
  const two=post('second')
  await new Promise(resolve=>setTimeout(resolve,30))
  release.resolve()
  const results=await Promise.all([one,two])
  assert.deepEqual(results.map(r=>r.status),[200,200])
  for (const [i,r] of results.entries()) {
    assert.equal(r.output.dispatchQueued,true)
    const card=r.output.pages[0].nodes[0]
    assert.equal(card.queueCount,i+1)
    assert.deepEqual(card.queuePreview,['first','second'].slice(0,i+1))
  }
  assert.deepEqual(calls.map(c=>c.name),['mindflow.getSnapshot','mindflow.queue','mindflow.getSnapshot','mindflow.queue'])
  assert.deepEqual((await request('getSnapshot')).output.pages[0].nodes[0].queuePreview,['first','second'])
})

test('relay independently rejects missing, cross-device or mismatched enqueue keys before Hub RPC',async t=>{
  const {dir,hubConfig,calls}=await fixture(t)
  // Simulate a packaged projection returning inconsistent internal arguments.
  const folder=fs.mkdtempSync(path.join(dir,'adapter-'))
  fs.mkdirSync(path.join(folder,'mobile'))
  for (const file of ['broker.mjs','hub-device.mjs'])
    fs.copyFileSync(new URL('../mindflow-relay/'+file,import.meta.url),path.join(folder,file))
  fs.writeFileSync(path.join(folder,'mobile/mobile-cloud.mjs'),`
    import {createHash} from 'node:crypto'
    export function cloudAction(share,body,call) {
      const {pageId,nodeId,expectedSessionId,promptOverride,requestId:raw}=body.input
      const requestId='mobile:'+(raw==='other-device'?'fake':share.device.id)+':'+raw
      const itemId='q_mobile_'+createHash('sha256').update(raw==='wrong-item'?'wrong':requestId).digest('hex').slice(0,40)
      return call('mindflow.queue',{pageId,nodeId,expectedSessionId,op:'enqueue',text:promptOverride,
        itemId,...(raw==='missing'?{}:{requestId})})
    }`)
  const {hubDevices}=await import(pathToFileURL(path.join(folder,'hub-device.mjs')))
  const adapter=hubDevices(hubConfig,{hasAccount:()=>true,verify:()=>({username:'owner'})}).get('owner')
  for (const requestId of ['other-device','wrong-item','missing'])
    await assert.rejects(adapter.request({name:'mindflow.runNode',input:{...write,requestId}},
      'fixture-ticket',AbortSignal.timeout(3000)),{statusCode:403})
  assert.equal(calls.length,0)
})

test('mapped all-pages discovery rejects stale Mac targets and never dispatches an Orca history card',async t=>{
  const {post,request,node,snapshot,calls,token,mac}=await fixture(t,true)
  snapshot.hubMode='standalone'
  node.runtime='orca'
  await post('poll',share,mac)
  const {devices,initialSnapshot}=await post('devices',{initialSnapshot:true})
  assert.equal(devices.length,1)
  assert.equal(devices[0].name,'MindFlow Hub')
  assert.equal(initialSnapshot.output.canConfigureExecution,true)
  assert.equal(initialSnapshot.output.pages[0].nodes[0].canConfigureExecution,true)
  const stale='0'.repeat(32)
  assert.equal((await request('runNode',write,token,stale)).status,404)
  assert.equal(calls.length,1)
  for (const liveState of ['done','working']) {
    node.liveState=liveState
    snapshot.orcaSessions=[{host:node.host,orcaSessionId:node.orcaSessionId,state:liveState}]
    for (const patch of [{},{runtime:'orca'},{runtime:'direct'}])
      assert.equal((await request('runNode',{...write,...patch})).status,409)
  }
  assert.ok(calls.every(c=>c.name==='mindflow.getSnapshot'))
})

test('cold start and pinned reads carry the same scoped PC directory through the relay',async t=>{
  const {post,request,start,snapshot,other,id}=await fixture(t,true)
  snapshot.customGroups=[{id:'private-team',title:'Team'},{id:'hidden',title:'private-empty'}]
  snapshot.tabGroups={'page:second':'custom:private-team'}
  snapshot.tabLabels={'page:second':'Second tab'}
  snapshot.pages[1].workDir='/private/path'
  const cold=(await post('devices',{initialSnapshot:true})).initialSnapshot.output
  assert.deepEqual(cold.canvasIndex,[{id:'second',title:'Second tab'},{id:'p',title:'First'}])
  assert.deepEqual(cold.canvasGroups.map(g=>[g.title,g.pageIds]),[['Team',['second']],['其他工作区',['p']]])
  assert.doesNotMatch(JSON.stringify(cold),/private-team|private-empty|private\/path|second-page-only|custom:/)
  const switched=(await request('getSnapshot',{pageId:'second'})).output
  assert.deepEqual(switched.canvasGroups,cold.canvasGroups)
  assert.equal(switched.pages.length,1)
  assert.equal(switched.pages[0].title,'Second tab')
  assert.equal((await request('getSnapshot',{pageId:'second'},other,id)).status,404)
  const restarted=await start()
  const restored=(await restarted('devices',{initialSnapshot:true})).initialSnapshot.output
  assert.deepEqual(restored.canvasGroups,cold.canvasGroups)
})

test('relay resolves a current-turn token only for its authorized page and sends a pinned Hub mutation',async t=>{
  const {request,calls,node,snapshot,other}=await fixture(t,true)
  Object.assign(node,{liveState:'working',steerTurnId:'private-turn-1'})
  Object.assign(snapshot.pages[1].nodes[0],node)
  snapshot.hubMode='standalone'
  snapshot.orcaSessions=[{host:'worker',orcaSessionId:'session',agent:'codex',runtime:'direct',state:'working'}]
  const current=async()=>{
    const {output}=await request('getSnapshot')
    assert.doesNotMatch(JSON.stringify(output),/steerTurnId|expectedTurnId|private-turn/)
    return output.pages[0].nodes[0]
  }
  const {steerToken}=await current()
  assert.match(steerToken,/^[a-f0-9]{64}$/)
  const send={...write,steer:true,steerToken}
  assert.equal((await request('runNode',send,other)).status,404)
  for (const patch of [{pageId:'second'},{nodeId:'other'},{expectedSessionId:'old'},{steerToken:'0'.repeat(64)},
      {steerToken:undefined},{steerToken:steerToken.toUpperCase()},{expectedTurnId:'raw'},{steerTurnId:'raw'},
      {steer:false},{answerQuestion:true},{questionId:'q'},{promptOverride:'/clear'},{images:[]},{requestId:''}])
    assert.equal((await request('runNode',{...send,...patch})).ok,false)
  node.steerTurnId='private-turn-2'
  assert.equal((await request('runNode',send)).ok,false)
  assert.equal(calls.filter(c=>c.name!=='mindflow.getSnapshot').length,0)
  send.steerToken=(await current()).steerToken
  const result=await request('runNode',send)
  assert.equal(result.output.dispatchQueued,false)
  assert.doesNotMatch(JSON.stringify(result),/steerTurnId|expectedTurnId|private-turn/)
  assert.equal((await request('runNode',send)).ok,false)
  const mutations=calls.filter(c=>c.name!=='mindflow.getSnapshot')
  assert.equal(mutations.length,1)
  const {requestId,...rest}=mutations[0].input
  assert.match(requestId,/^mobile:[a-f0-9]{32}:write-1$/)
  assert.deepEqual(rest,{...target,promptOverride:write.promptOverride,runtime:'direct',steer:true,expectedTurnId:'private-turn-2'})
  assert.equal(mutations[0].name,'mindflow.runNode')
  const ordinary=await request('runNode',{...write,requestId:'normal'})
  assert.equal(ordinary.output.dispatchQueued,true)
  assert.equal(calls.at(-1).name,'mindflow.queue')
  assert.equal(calls.at(-1).input.expectedTurnId,undefined)
})

test('queue handles expire across busy turns and idle transitions without changing the queue revision',async t=>{
  const {request,calls,node,snapshot,overrideHook}=await fixture(t)
  const item={id:'q_fixture',text:'first',expectedHost:'worker',expectedSessionId:'session'}
  Object.assign(node,{queueRevision:5,messageQueue:[item]})
  snapshot.hubMode='standalone'
  const live={host:'worker',agent:'codex',runtime:'direct',orcaSessionId:'session'}
  snapshot.orcaSessions=[live]
  async function show(turn){
    node.steerTurnId=turn
    live.state=node.liveState=turn?'working':'done'
    const result=await request('getSnapshot')
    assert.doesNotMatch(JSON.stringify(result),/private-turn|q_fixture|steerTurnId|expectedTurnId/)
    return result.output.pages[0].nodes[0].queueItems[0]
  }
  const now=row=>({...target,op:'sendNow',expectedQueueRevision:5,itemId:row.itemId})
  const idle=await show()
  assert.equal(idle.canSendNow,true)
  assert.equal(idle.canSteer,undefined)
  const a=await show('private-turn-A')
  assert.equal(a.canSteer,true)
  assert.equal(a.canSendNow,true)
  assert.notEqual(a.itemId,idle.itemId)
  assert.equal((await request('queue',now(idle))).ok,false)
  const b=await show('private-turn-B')
  assert.notEqual(b.itemId,a.itemId)
  assert.equal((await request('queue',now(a))).ok,false)
  await show()
  assert.equal((await request('queue',now(b))).ok,false)
  const c=await show('private-turn-C')
  for (const extra of [{expectedTurnId:'guess'},{steerToken:'0'.repeat(64)},{itemId:item.id},{steer:true}])
    assert.equal((await request('queue',{...now(c),...extra})).ok,false)
  assert.ok(calls.every(c=>c.name==='mindflow.getSnapshot'))
  overrideHook(name=>{
    if (name==='mindflow.queue') {
      node.queueRevision++
      node.messageQueue=[]
    }
  })
  assert.equal((await request('queue',now(c))).ok,true)
  assert.equal((await request('queue',now(c))).ok,false)
  assert.deepEqual(calls.filter(c=>c.name!=='mindflow.getSnapshot'),[{name:'mindflow.queue',
    input:{...now(c),itemId:item.id,expectedTurnId:'private-turn-C'}}])
})

test('relay suppresses withdrawn text if the live session turns private during mutation',async t=>{
  const {request,calls,node,snapshot,overrideHook}=await fixture(t)
  const item={id:'q_fixture',text:'fixture original',expectedHost:'worker',expectedSessionId:'session'}
  Object.assign(node,{queueRevision:5,messageQueue:[item]})
  snapshot.hubMode='standalone'
  snapshot.orcaSessions=[{host:'worker',agent:'codex',runtime:'direct',orcaSessionId:'session',state:'done'}]
  const {output}=await request('getSnapshot')
  const {itemId}=output.pages[0].nodes[0].queueItems[0]
  const input={...target,op:'withdraw',expectedQueueRevision:5,itemId}
  overrideHook((name,res)=>{
    if (name!=='mindflow.queue') return
    node.messageQueue=[]
    node.queueRevision++
    snapshot.orcaSessions[0].private=true
    res.end(JSON.stringify({ok:true,output:{snapshot,withdrawn:item}}))
    return true
  })
  const reply=await request('queue',input)
  assert.equal(reply.status,409)
  assert.doesNotMatch(JSON.stringify(reply),/fixture original|withdrawnText|q_fixture/)
  assert.equal((await request('queue',input)).status,409)
  assert.equal(calls.filter(c=>c.name==='mindflow.queue').length,1)
})
