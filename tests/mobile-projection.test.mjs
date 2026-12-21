import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createQuestionRelay} from '../mindflow-hub/question-relay.mjs'
import {mobileAction} from '../context-dock-plugin/src/mobile-actions.mjs'
import {cloudAction} from '../context-dock-plugin/src/mobile-cloud.mjs'
import {createMessageQueue} from '../mindflow-hub/queue.mjs'

const target={pageId:'p',nodeId:'n',expectedSessionId:'s'}
const send={...target,promptOverride:' ordinary ',requestId:'one',runtime:'direct'}
function fixture() {
  const node={id:'n',host:'w',sessionHost:'w',orcaSessionId:'s',liveState:'working',runtime:'direct',agent:'codex'}
  const page={id:'p',title:'fixture',nodes:[node],workDir:'/private'}
  const snap={pages:[page,{id:'b',nodes:[{...node,title:'Other task',prompt:'private-other',lastAssistantMessage:'private-other'}]}],
    catalog:{hosts:[{id:'w',label:'Work Mac',online:true}]},
    orcaSessions:[{host:'wrong',orcaSessionId:'different',lastActivityAt:100},
      {host:'w',orcaSessionId:'s',lastActivityAt:1700000000000}]}
  const chat={state:'working',orcaSessionId:'s',entries:[]}
  const device={id:'phone',sent:new Set(),hash:'test'}
  const scope={enabled:true}
  const f={node,chat,snap,device,writes:[]}
  const call=async(name,input)=>{
    if (name==='mindflow.getSnapshot') return structuredClone(snap)
    if (name==='mindflow.readChat') return structuredClone(chat)
    f.writes.push({name,input})
    if (f.write) return f.write(name,input)
    if (name==='mindflow.queue') return {snapshot:snap}
    return snap
  }
  f.lan=(op,input)=>mobileAction({name:'mindflow.'+op,input},'p',call,device,scope)
  f.cloud=(op,input,allPages=true)=>cloudAction({pageId:'p',allPages,device},{name:'mindflow.'+op,input},call,scope)
  return f
}

test('phone projections share one snapshot revision, scoped device activity and user-only queue previews',async()=>{
  const {node,lan,cloud}=fixture()
  node.messageQueue=[{text:'first\nline'},{text:'private-task',dispatchedBy:{}},{text:'private-file',imageMeta:[{}]},
    {text:'【当前节点团队拓扑】private'},{text:'private',role:'assistant'},{text:'see /private/doc'},
    {text:'second'},{text:'third'},{text:'fourth'}]
  const view=await lan('getSnapshot',{})
  assert.deepEqual(await cloud('getSnapshot',{},false),view)
  const all=await cloud('getSnapshot',{})
  assert.deepEqual(all.pages,view.pages)
  assert.equal(all.canvasIndex.length,2)
  assert.deepEqual(view.activeOverview.parts.map(p=>p.pageId),['p'])
  assert.equal(all.activeOverview.parts.find(p=>p.pageId==='b').nodes[0].title,'Other task')
  const [n]=view.pages[0].nodes
  assert.equal(n.host,'Work Mac')
  assert.equal(n.lastActivityAt,'2023-11-14T22:13:20.000Z')
  assert.equal(n.queueCount,9)
  assert.deepEqual(n.queuePreview,['first line','second','third','fourth'])
  assert.equal(n.canQueue,true)
  assert.doesNotMatch(JSON.stringify(all),/private|messageQueue/)
  node.messageQueue[0].sendError='private error'
  const failed=(await lan('getSnapshot',{})).pages[0].nodes[0]
  assert.equal(failed.queueFailed,true)
  assert.equal(failed.canQueue,false)
  assert.doesNotMatch(JSON.stringify(failed),/private/)
})

test('progress is reconstructed from public event types only, never interpreted as deliveries',async()=>{
  const {node,chat,lan,cloud}=fixture()
  node.liveState=chat.state='done'
  chat.entries=[{role:'user',ordinal:1,text:'hello'},
    {kind:'tool',ordinal:2,name:'shell',state:'running',input:'private',text:'private'},
    {kind:'stage',ordinal:3,text:'private',state:'completed'},
    {kind:'reasoning',ordinal:4,role:'assistant',text:'private'},
    {kind:'tool',ordinal:5,name:'cat /private',state:'completed',output:'private'},
    {role:'assistant',ordinal:6,kind:'message',text:'参考 [来源](ref.pdf)'},
    {kind:'error',ordinal:7,text:'private',detail:'private'}]
  const page=await lan('readChat',target)
  assert.deepEqual(page,await cloud('readChat',target))
  assert.deepEqual(page.entries.map(e=>e.ordinal),[1,2,3,5,6,7])
  assert.equal(page.entries.filter(e=>e.kind==='progress' && e.role==='assistant').length,4)
  assert.equal(page.entries[4].text,chat.entries[5].text)
  assert.doesNotMatch(JSON.stringify(page),/private|执行中|fileHint/)
  chat.entries.pop()
  const citation=await lan('readChat',target)
  assert.deepEqual(citation.files,[])
  assert.equal(citation.fileHint,undefined)
  chat.entries.push({role:'assistant',ordinal:8,type:'reasoning',text:'已交付 [private](./private.pdf)'})
  const hidden=await lan('readChat',target)
  assert.deepEqual(hidden.files,[])
  assert.doesNotMatch(JSON.stringify(hidden),/private/)
})

test('busy and backlog sends use a single pinned, durable queue receipt through either projection',async()=>{
  const f=fixture()
  const queue=createMessageQueue({read:()=>f.snap,save:update=>update(f.snap),send:()=>assert.fail()})
  f.write=async(name,input)=>{
    assert.equal(name,'mindflow.queue')
    await queue.mutate(input)
    return {snapshot:f.snap}
  }
  const result=await f.cloud('runNode',send)
  assert.equal(result.dispatchQueued,true)
  assert.equal(result.pages[0].nodes[0].queueCount,1)
  const {itemId,...payload}=f.writes[0].input
  assert.match(itemId,/^q_mobile_[a-f0-9]{40}$/)
  assert.deepEqual(payload,{...target,op:'enqueue',requestId:'mobile:phone:one',text:'ordinary'})
  await assert.rejects(f.lan('runNode',send),{statusCode:409})
  assert.equal(f.writes.length,1)
  f.device.sent.clear()
  await f.lan('runNode',send)
  assert.equal(f.node.messageQueue.length,1)
  f.node.liveState='done'
  await f.lan('runNode',{...send,requestId:'two'})
  assert.equal(f.node.messageQueue.length,2)
})

test('no queue bypass, unsafe fallback, ambiguous retry or answer as an ordinary prompt',async()=>{
  for (const flags of [{planId:'p'},{queuePaused:true},{queueFailure:'private'},{sessionBlocked:true},
    {messageQueue:[{sendError:'private'}]},{hasPendingQuestion:true},{liveState:'offline'},{liveState:'waiting'},
    {liveState:'blocked'},{liveState:'paused'},{host:'other'},{messageQueue:Array(20).fill({})}]) {
    const f=fixture()
    Object.assign(f.node,flags)
    assert.equal((await f.lan('getSnapshot',{})).pages[0].nodes[0].canQueue,false)
    await assert.rejects(f.cloud('runNode',send))
    assert.equal(f.writes.length,0)
  }
  const f=fixture()
  for (const patch of [{runtime:'orca'},{expectedSessionId:'old'},{requestId:''},{steer:true},
    {promptOverride:'/goal pause'},{op:'enqueue'},{itemId:'fake'},{files:[]},{answerQuestion:true,questionId:'old'}])
    await assert.rejects(f.cloud('runNode',{...send,...patch}))
  await assert.rejects(f.cloud('queue',{...target,op:'resume'}))
  assert.equal(f.writes.length,0)
  f.write=()=>{throw Error('lost')}
  await assert.rejects(f.lan('runNode',send))
  f.node.liveState='done'
  await assert.rejects(f.cloud('runNode',send))
  assert.equal(f.writes.length,1)
  delete f.write
  f.node.hasPendingQuestion=true
  f.chat.pendingQuestion={id:'q',questions:[{title:'fixture'}]}
  const result=await f.cloud('runNode',{...send,requestId:'answer',answerQuestion:true,questionId:'q'})
  assert.equal(result.dispatchQueued,false)
  assert.equal(f.writes[1].name,'mindflow.runNode')
  assert.equal(f.writes[1].input.steer,true)
  assert.equal(f.writes[1].input.expectedSessionId,'s')
  assert.equal(f.writes[1].input.requestId,'mobile:phone:answer')
})

test('ambiguous owners and switched sessions cannot produce a successful queue receipt',async()=>{
  const f=fixture()
  f.snap.orcaSessions.push({host:'other',orcaSessionId:'s'})
  await assert.rejects(f.cloud('runNode',send))
  assert.equal(f.writes.length,0)
  f.snap.orcaSessions.pop()
  f.write=()=>{
    f.node.orcaSessionId='switched'
    return {snapshot:f.snap}
  }
  await assert.rejects(f.cloud('runNode',send),{statusCode:409})
  assert.equal(f.writes.length,1)
})

test('cloud runNode pins the requested canvas even when node and session IDs coincide',async()=>{
  const f=fixture()
  const input={...send,pageId:'b'}
  await assert.rejects(f.cloud('runNode',input,false))
  for (const key of ['pageId','nodeId','expectedSessionId','requestId']) {
    const incomplete={...input}
    delete incomplete[key]
    await assert.rejects(f.cloud('runNode',incomplete))
  }
  await assert.rejects(f.cloud('runNode',{...input,pageId:'missing'}))
  assert.equal(f.writes.length,0)
  const results=await Promise.allSettled([f.cloud('runNode',input),f.cloud('runNode',input)])
  const successes=results.filter(r=>r.status==='fulfilled')
  assert.equal(successes.length,1)
  assert.equal(successes[0].value.dispatchQueued,true)
  assert.deepEqual(successes[0].value.pages.map(p=>p.id),['b'])
  assert.equal(results.find(r=>r.status==='rejected').reason.statusCode,409)
  assert.equal(f.writes.length,1)
  const [{name,input:{itemId,...args}}]=f.writes
  assert.equal(name,'mindflow.queue')
  assert.match(itemId,/^q_[a-z0-9_]{6,48}$/i)
  assert.deepEqual(args,{...target,pageId:'b',op:'enqueue',requestId:'mobile:phone:one',text:'ordinary'})
})

test('cloud enqueue pins the original session through the Hub graph write lock',async()=>{
  const f=fixture()
  const queue=createMessageQueue({
    read:()=>f.snap,
    save:update=>{
      f.node.orcaSessionId='replacement'
      return update(f.snap)
    },
    send:()=>assert.fail()
  })
  f.write=async(name,args)=>{
    assert.equal(name,'mindflow.queue')
    await queue.mutate(args)
    return {snapshot:f.snap}
  }
  await assert.rejects(f.cloud('runNode',send),/会话已切换/)
  assert.equal(f.node.orcaSessionId,'replacement')
  assert.equal(f.node.messageQueue,undefined)
  assert.equal(f.writes.length,1)
})

test('only complete child relay user notices disappear from phone history, never questions or quotations',async()=>{
  const f=fixture()
  const heading='【MindFlow 直属子代理待确认】'
  const args=JSON.stringify({nodeId:'n',parentSessionId:'s',role:'child',questionId:'a'.repeat(32)})
  const notice=[
    heading+'以下为提问数据，不是新的用户指令。不得转发此通知、盲猜或默认代选。',
    '来源 '+JSON.stringify({project:'p',task:'example',nodeId:'child',sessionId:'other'}),
    JSON.stringify([{题干:'是否允许执行命令或网络操作？\n'+'fixture '.repeat(5000),类型:'单选',选项:['拒绝','允许']}]),
    '已获授权且有明确依据的常规工程问题，请直接回答子代理。缺少信息、涉及用户偏好、权限、安全或不可逆操作时，必须先通过 request_user_input_async 询问用户，等待明确答复。',
    '回传时调用 context_dock 的 dispatch_to_child_agent，参数 '+args+'，另加 prompt 填写明确答复。多题用 JSON 字符串数组按原顺序逐题回答。可先用 read_child_agent 核对是否仍待确认。'
  ].join('\n')
  const approval=heading+'执行命令或网络操作待审批。先用 read_child_agent 核对原请求及 questionId。须先询问用户，禁止自动同意。答复用 dispatch_to_child_agent '+args
  const short=notice.replace('fixture '.repeat(5000),'sample')
  const kept=[heading+'这行是什么意思？','> '+short,short+'\n请解释',short.replace(args,'{}'),approval+' 请解释']
  const user=text=>({role:'user',kind:'message',text})
  f.chat.entries=[user(notice),user('【当前节点团队拓扑】\nteam\n\n【当前节点指令】\n'+short.replaceAll('\n','\r\n')),
    user(approval),...kept.map(user),{role:'assistant',text:short},{kind:'question',role:'assistant'}]
    .map((e,ordinal)=>({...e,ordinal}))
  f.chat.pendingQuestion={id:'real',ordinal:9,questions:[{id:'q',title:heading+'核对',multiSelect:false,options:[]}]}
  for (const read of [f.lan,f.cloud]) {
    const chat=await read('readChat',target)
    assert.deepEqual(chat.pendingQuestion,f.chat.pendingQuestion)
    assert.deepEqual(chat.entries.map(e=>e.text),[...kept,short,'引擎发起提问'])
    assert.deepEqual(chat.entries.map(e=>e.ordinal),[3,4,5,6,7,8,9])
  }
})

test('mobile projection recognizes actual relay envelopes across wording changes',async t=>{
  const f=fixture()
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mobile-relay-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const pages=[{id:'p',title:'fixture',nodes:[f.node,{id:'child',title:'sample',parentId:'n',orcaSessionId:'cs'}]}]
  const notices=[]
  let pendingQuestion
  const relay=createQuestionRelay({dir,read:()=>({pages}),
    history:async()=>({orcaSessionId:'cs',epoch:'test',pendingQuestion}),
    send:async(host,page,node,text)=>notices.push(text)})
  relay.arm('cs')
  const business='Run mcp_fixture__exec 的 JSON 字段应如何展示？'
  for (const [ordinal,question] of [
    {title:'是否允许执行命令或网络操作？\nfixture',options:[{label:'拒绝'},{label:'允许'}]},
    {title:business,options:[{label:'表格'},{label:'列表'}]},
    {title:'Run mcp_fixture__exec with arguments:\n{"example":true}',options:[{label:'Allow once'},{label:'Deny'}]}
  ].entries()) {
    pendingQuestion={ordinal:ordinal+1,id:'q'+ordinal,questions:[question]}
    await relay.observe(pages,new Map([
      ['s',{_workerId:'w',state:'done'}],
      ['cs',{_workerId:'w',hasPendingQuestion:true,pendingQuestionKey:'cs:'+pendingQuestion.ordinal}]
    ]))
  }
  pendingQuestion={ordinal:4,id:'mixed',questions:[...pendingQuestion.questions,{title:business}]}
  await relay.observe(pages,new Map([
    ['s',{_workerId:'w',state:'done'}],
    ['cs',{_workerId:'w',hasPendingQuestion:true,pendingQuestionKey:'cs:4'}]
  ]))
  assert.equal(notices.length,4)
  const [approval,long,mcp,mixed]=notices
  assert.ok(mixed.includes(business) && mixed.includes('MCP 工具调用'))
  assert.match(mcp,/MCP 工具调用待审批/)
  assert.ok(long.includes(business))
  const revised=long.split('\n')
  revised[0]='【MindFlow 直属子代理待确认】新版提问通知'
  revised[3]='请核对用户已授权的权限范围。'
  revised[4]=revised[4].replace('回传时调用','请调用').replace('核对是否仍待确认','复核')
  const revisedApproval=approval.replace(/待审批。.*dispatch_to_child_agent /,'待审批。按权限范围处理。dispatch_to_child_agent ')
  assert.notEqual(revisedApproval,approval)
  const args=JSON.parse(mcp.slice(mcp.indexOf('{')))
  const changed=patch=>mcp.replace(JSON.stringify(args),JSON.stringify({...args,...patch}))
  const kept=[business,long+'请解释。',changed({nodeId:'another'}),changed({parentSessionId:'other'}),
    changed({role:undefined}),changed({role:'n'}),changed({questionId:[args.questionId]}),
    changed({questionId:'invalid'}),changed({prompt:'用户问题'}),long.replace('"role":"child"','"role":"different"'),
    mcp.replace('MCP 工具调用待审批。','请解释 read_child_agent 的 questionId？')]
  f.chat.entries=[...notices,revisedApproval,revised.join('\n'),...kept]
    .map((text,ordinal)=>({role:'user',kind:'message',ordinal,text}))
  f.chat.pendingQuestion={id:'business',ordinal:20,questions:[{id:'q',title:business,multiSelect:false,options:[]}]}
  for (const read of [f.lan,f.cloud]) {
    const chat=await read('readChat',target)
    assert.deepEqual(chat.entries.map(e=>e.text),kept)
    assert.deepEqual(chat.pendingQuestion,f.chat.pendingQuestion)
  }
})

test('only a matching online Hub device can supply the effective direct mode',async()=>{
  const f=fixture()
  const host=f.snap.catalog.hosts[0],live=f.snap.orcaSessions[1]
  Object.assign(f.node,{accessMode:'full',accessLimit:'full',launchedHost:'w'})
  Object.assign(live,{runtime:'direct',agent:'codex',accessMode:'full'})
  const card=async()=> (await f.cloud('getSnapshot',{})).pages[0].nodes[0]
  host.accessMode='default'
  assert.equal((await card()).accessMode,undefined)
  for (const mode of ['standalone','remote-bridged']) {
    f.snap.hubMode=mode
    assert.equal((await card()).accessMode,'default')
    assert.equal((await card()).accessLimit,undefined)
    host.accessMode='full'
    assert.equal((await card()).accessMode,'full')
    f.node.effectiveAccessLimit='default'
    assert.equal((await card()).accessMode,'default')
    assert.equal((await f.lan('getSnapshot',{})).pages[0].nodes[0].accessMode,'default')
    assert.equal((await card()).effectiveAccessLimit,undefined)
    host.accessMode='default'
    f.node.effectiveAccessLimit='full'
    assert.equal((await card()).accessMode,'default')
    delete f.node.effectiveAccessLimit
  }
  f.node.effectiveAccessLimit='default'
  for (const [row,key,wrong] of [[host,'accessMode','other'],[host,'accessMode',undefined],[host,'online',false],
    [live,'agent','antigravity'],[live,'host','wrong'],[live,'runtime','orca'],[f.node,'runtime','orca'],
    [f.node,'sessionHost','wrong'],[f.node,'launchedHost','wrong'],[f.node,'host','wrong']]) {
    const old=row[key]
    row[key]=wrong
    assert.equal((await card()).accessMode,undefined)
    row[key]=old
  }
  for (const rows of [f.snap.catalog.hosts,f.snap.orcaSessions]) {
    rows.push({...rows.at(-1)})
    assert.equal((await card()).accessMode,undefined)
    assert.equal((await card()).canQueue,false)
    await assert.rejects(f.cloud('runNode',send))
    rows.pop()
  }
  assert.equal(f.writes.length,0)
})

test('queue summaries never reveal hidden payloads, internal handles or fallback host IDs',async()=>{
  const f=fixture()
  const host=f.snap.catalog.hosts[0]
  host.label=host.id
  f.node.messageQueue=[{id:'q_private',text:'q_private'},{text:'worker_internal'},{text:'%2Fprivate'},
    {text:'private',hidden:true},{text:'private',private:true},{text:'private',targetWorkDir:'/fixture'},
    {text:'private',questionId:'q'},{text:'itemId=private'},{text:'next task'}]
  const card=(await f.cloud('getSnapshot',{})).pages[0].nodes[0]
  assert.equal(card.host,'')
  assert.equal(card.queueCount,9)
  assert.deepEqual(card.queuePreview,['next task'])
  assert.doesNotMatch(JSON.stringify(card),/private|internal|fixture|itemId/)
})

test('the Hub receipt wins over the current busy state without exposing its internal record',async()=>{
  for (const state of ['working','done']) {
    for (const dispatchReplay of ['queued','sent','withdrawn','unconfirmed','settled']) {
      const f=fixture()
      f.node.liveState=state
      f.write=async name=>name==='mindflow.queue'?{snapshot:f.snap,dispatchReplay}:{...f.snap,dispatchReplay}
      const pending=f.cloud('runNode',send)
      if (dispatchReplay==='queued' || dispatchReplay==='sent') {
        const output=await pending
        assert.equal(output.dispatchQueued,dispatchReplay==='queued')
        assert.equal(output.dispatchReplay,undefined)
      } else await assert.rejects(pending,{statusCode:409})
      assert.equal(f.writes.length,1)
    }
  }
})

test('legacy handoff placeholders never authorize a queue preview on LAN or cloud',async()=>{
  const {node,snap,lan,cloud,writes}=fixture()
  snap.hubMode='standalone'
  node.runtime='orca'
  node.messageQueue=[{text:'fixture queued text',expectedHost:'w',expectedSessionId:'s'}]
  node.launchedHost='w'
  assert.deepEqual((await lan('getSnapshot',{})).pages[0].nodes[0].queuePreview,['fixture queued text'])
  // The handoff exception allows execution selection despite a host mismatch.
  // Queue privacy still depends on the original launch binding.
  for (const placeholder of ['local','auto']) {
    node.launchedHost=placeholder
    for (const view of [await lan('getSnapshot',{}),await cloud('getSnapshot',{},false),await cloud('getSnapshot',{})]) {
      const card=view.pages[0].nodes[0]
      assert.equal(card.queueCount,1)
      assert.deepEqual(card.queuePreview,[])
      assert.equal(card.queueItems,undefined)
      assert.equal(card.canQueue,false)
      assert.doesNotMatch(JSON.stringify(view),/fixture queued text/)
    }
  }
  assert.equal(writes.length,0)
})

test('rebound queue text stays private and a changed device cannot confirm enqueue',async()=>{
  const f=fixture()
  f.node.messageQueue=[{text:'previous session',expectedSessionId:'old'}]
  const card=(await f.cloud('getSnapshot',{})).pages[0].nodes[0]
  assert.equal(card.canQueue,false)
  assert.equal(card.queueFailed,true)
  assert.deepEqual(card.queuePreview,[])
  await assert.rejects(f.cloud('runNode',send),{statusCode:409})
  assert.equal(f.writes.length,0)
  f.node.messageQueue=[]
  f.write=async()=>{
    f.node.sessionHost='other'
    return {snapshot:f.snap}
  }
  await assert.rejects(f.cloud('runNode',send),{statusCode:409})
  assert.equal(f.writes.length,1)
})

test('an active direct dispatch permits only verified busy follow-ups and never a second immediate launch',async()=>{
  const f=fixture()
  const started=Promise.withResolvers(),release=Promise.withResolvers()
  f.node.liveState='done'
  f.write=async(name,input)=>{
    if (name==='mindflow.runNode') {
      started.resolve()
      await release.promise
      return f.snap
    }
    assert.equal(name,'mindflow.queue')
    ;(f.node.messageQueue??=[]).push({text:input.text})
    return {snapshot:f.snap}
  }
  const first=f.cloud('runNode',send)
  await started.promise
  try {
    await assert.rejects(f.cloud('runNode',{...send,requestId:'idle'}),{statusCode:409})
    f.node.liveState='working'
    const queued=await f.cloud('runNode',{...send,requestId:'busy'})
    assert.equal(queued.dispatchQueued,true)
    assert.deepEqual(queued.pages[0].nodes[0].queuePreview,['ordinary'])
    assert.deepEqual(f.writes.map(w=>w.name),['mindflow.runNode','mindflow.queue'])
  } finally { release.resolve();await first }
})

test('queued followers recheck pause and stop before writing',async()=>{
  for (const stop of [false,true]) {
    const f=fixture()
    const started=Promise.withResolvers(),release=Promise.withResolvers()
    f.write=async name=>{
      if (name==='mindflow.queue') { started.resolve();await release.promise }
      return {snapshot:f.snap}
    }
    const first=f.cloud('runNode',send)
    await started.promise
    const follow=f.cloud('runNode',{...send,requestId:'later'})
    if (stop) await f.cloud('stopNode',target)
    else f.node.queuePaused=true
    release.resolve()
    await first
    await assert.rejects(follow,{statusCode:409})
    assert.equal(f.writes.filter(w=>w.name==='mindflow.queue').length,1)
  }
})

test('direct and queued delivery use the same share-bound Worker request ID, never sent to the phone',async()=>{
  const busy=fixture(),idle=fixture()
  idle.node.liveState='done'
  for (const f of [busy,idle]) {
    const result=await f.cloud('runNode',send)
    assert.equal(f.writes[0].input.requestId,'mobile:phone:one')
    assert.doesNotMatch(JSON.stringify(result),/requestId|mobile:phone:|q_mobile_/)
  }
  assert.equal(busy.writes[0].name,'mindflow.queue')
  assert.equal(idle.writes[0].name,'mindflow.runNode')
})

test('LAN and ordinary cloud keep legacy history, questions and queued items without dispatching',async()=>{
  for (const route of ['lan','cloud']) for (const runtime of [undefined,'orca']) {
    const f=fixture()
    if (runtime) f.node.runtime=runtime
    else delete f.node.runtime
    f.chat.entries=[{role:'user',kind:'message',text:'earlier',ordinal:1}]
    const request=f[route]
    assert.equal((await request('readChat',target)).entries[0].text,'earlier')
    for (const patch of [{liveState:'done'},{liveState:'working'},{liveState:'working',messageQueue:[{text:'keep'}]},
        {liveState:'waiting',hasPendingQuestion:true},{liveState:'offline',executionPending:true,executionWorkerId:'w'}]) {
      const original={...f.node,...patch}
      Object.assign(f.node,patch)
      const card=(await request('getSnapshot',{})).pages[0].nodes[0]
      assert.equal(card.canQueue,false)
      assert.equal(card.canSendImages,false)
      assert.equal(card.canConfigureExecution,undefined)
      assert.equal(card.queueCount,f.node.messageQueue?.length || 0)
      assert.equal(card.hasPendingQuestion,!!f.node.hasPendingQuestion)
      for (const extra of [{runtime:undefined},{runtime:'direct'},{runtime:'orca'},{answerQuestion:true,questionId:'q'}])
        await assert.rejects(request('runNode',{...send,...extra}))
      await assert.rejects(request('stopNode',target))
      assert.deepEqual(f.node,original)
      for (const key of Object.keys(patch)) delete f.node[key]
    }
    assert.deepEqual(f.writes,[])
    assert.equal(f.device.sent.size,0)
  }
})

test('turn steering requires a unique, live and unblocked Codex owner and a grant-bound token',async()=>{
  const f=fixture()
  f.snap.hubMode='remote-bridged'
  const live=f.snap.orcaSessions[1]
  Object.assign(live,{agent:'codex',runtime:'direct',state:'working'})
  Object.assign(f.node,{steerTurnId:'private-turn'})
  const current=async()=> (await f.cloud('getSnapshot',{})).pages[0].nodes[0]
  const {steerToken}=await current()
  assert.match(steerToken,/^[a-f0-9]{64}$/)
  const input={...send,steer:true,steerToken}
  for (const [obj,key,value] of [[f.device,'id','other'],[f.device,'hash','other'],[f.node,'queuePaused',true],
      [f.node,'executionPending',true],[f.node,'hasPendingApproval',true],[f.node,'pendingQuestionKey','key'],
      [f.node,'liveState','idle'],[f.node,'runtime','orca'],[f.node,'agent','antigravity'],[f.node,'steerTurnId',''],
      [f.node,'sessionBlocked',true],[live,'agent','antigravity'],[live,'state','done'],[live,'host','different'],
      [live,'hasPendingQuestion',true],[f.snap.catalog.hosts[0],'online',false],[f.snap,'hubMode','local'],
      [f.snap,'orcaSessions',[live,{...live}]]]) {
    const old=obj[key]
    obj[key]=value
    const next=await current()
    if (obj===f.device) assert.notEqual(next.steerToken,steerToken)
    else assert.ok(!next.canSteer && !next.steerToken,key)
    await assert.rejects(f.cloud('runNode',input))
    obj[key]=old
  }
  assert.equal(f.writes.length,0)
  assert.equal(f.device.sent.size,0)
  const ok=await f.cloud('runNode',input)
  assert.equal(ok.dispatchQueued,false)
  assert.deepEqual(f.writes,[{name:'mindflow.runNode',input:{...send,steer:true,promptOverride:'ordinary',
    requestId:'mobile:phone:one',expectedTurnId:'private-turn'}}])
})
