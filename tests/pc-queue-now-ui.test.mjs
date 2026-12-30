import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import vm from 'node:vm'

const source=name=>readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
const chat=source('chat'), nav=source('navigation')
const scripts=[source('browser-draft'),nav.slice(nav.indexOf('  function isLegacyCodex'),nav.indexOf('  function selfNodeRunning')),
  chat.slice(chat.indexOf('  const queueTray ='),chat.indexOf('  async function dispatchOptimisticSend')),
  chat.slice(chat.indexOf('  function deliveryUnconfirmed'),chat.indexOf('  async function stopInspectorPrompt'))].join('\n')
const sid='11111111-1111-8111-8111-111111111111',turn='22222222-2222-4222-8222-222222222222'
const pins={pageId:'p',nodeId:'n',itemId:'q',op:'sendNow',expectedSessionId:sid,expectedQueueRevision:7}

function fixture(patch={},item={}) {
  const node={id:'n',agent:'codex',runtime:'direct',host:'book',orcaSessionId:sid,liveState:'working',
    steerTurnId:turn,steerAttachments:true,queueRevision:7,messageQueue:[{id:'q',text:'检查附件',expectedSessionId:sid,expectedHost:'book',
      imageMeta:[{name:'z.png'},{name:'a.png'}],fileMeta:[],...item}],...patch}
  const page={id:'p',nodes:[node]}, requests=[],notes=[],refreshes=[],optimisticSends=new Map()
  let handler,button
  const tray={dataset:{},classList:{contains:()=>false},contains:el=>!!el && el===button,
    addEventListener(type,fn){if(type==='click')handler=fn},
    set innerHTML(html){
      this.html=html
      const match=html.match(/<button\b[^>]*data-queue-op="sendNow"[^>]*>/)
      button=match && {dataset:{queueOp:'sendNow',qid:'q'},disabled:/\bdisabled\b/.test(match[0])}
    }}
  const c=vm.createContext({ui:{snap:{pages:[page],nativeOnly:true,hubMode:'standalone'},inspectorNodeId:'n'},
    composer:{dataset:{},value:'保留草稿'},document:{},ICONS:{},esc:String,queueDisplayText:q=>q.text,
    byId:id=>id==='compose-queue'?tray:{messages:[]},activePage:()=>page,showTaskDetails(){},
    optimisticSends,getNodeOptimisticSends:id=>optimisticSends.get(id)||[],repaintOptimisticInPlace(){},
    showToast:text=>notes.push(text),reloadSnapshot:()=>refreshes.push(true),renderWorkflowTrees(){},refreshInspectorChat(){},
    callHub:(name,input)=>new Promise((resolve,reject)=>requests.push({name,input:structuredClone(input),resolve,reject}))})
  vm.runInContext(scripts,c)
  const cache=vm.runInContext('localQueuedAttachments',c)
  const render=()=>c.renderQueueTray(page,node)
  render()
  const click=(target=button)=>handler({target:{closest:()=>target}})
  const receipt=(changes={})=>({snapshot:{pages:[{id:'p',nodes:[{...node,queueRevision:8,messageQueue:[],...changes}]}]}})
  return {node,render,click,resume:()=>c.resumeMessageQueue(page,node),cache,notes,requests,refreshes,receipt,tray,composer:c.composer,get button(){return button}}
}

for(const [name,item] of Object.entries({caption:{},photos:{text:''},text:{imageMeta:[]},
    files:{text:'',imageMeta:[],fileMeta:[{name:'z.txt'},{name:'a.txt'}]},
    mixed:{imageMeta:[{name:'a.png'}],fileMeta:[{name:'note.txt'}]}})){
  test('PC '+name+' steers exactly the saved queue ID in the displayed Codex turn',async()=>{
    const f=fixture({},item)
    assert.match(f.tray.html,/插队到当前轮/)
    if(name!=='text')assert.match(f.tray.html,/queue-att-tag[^>]*>.*2<\/span>/)
    const q=f.node.messageQueue[0]
    const names=[...q.imageMeta,...q.fileMeta].map(a=>a.name)
    if(names.length)assert.ok(f.tray.html.includes(names.join('、')))
    f.cache.set(q.id,{images:q.imageMeta,files:q.fileMeta})
    const button=f.button,pending=f.click()
    await f.click(button)
    assert.equal(f.requests.length,1)
    assert.equal(f.requests[0].name,'mindflow.queue')
    assert.deepEqual(f.requests[0].input,{...pins,expectedTurnId:turn})
    f.requests[0].resolve(f.receipt())
    await pending
    assert.equal(f.node.messageQueue.length,0)
    assert.deepEqual(f.notes,[])
    assert.equal(f.composer.value,'保留草稿')
  })
}

test('missing ownership or injected payload cannot steer a saved attachment',async()=>{
  for(const item of [{expectedHost:undefined},{expectedHost:'other'},{files:[{localPath:'/fixture/file'}]},
      {imageMeta:[],fileMeta:[{name:'note.txt'}],expectedHost:undefined}]){
    const f=fixture({},item)
    assert.ok(f.button.disabled)
    await f.click()
    assert.equal(f.requests.length,0)
    assert.equal(f.node.messageQueue.length,1)
  }
})

test('a cached path reference blocks the entire mixed steer before any request',async()=>{
  const f=fixture({},{imageMeta:[{name:'a.png'}],fileMeta:[{name:'note.txt'}]})
  f.cache.set('q',{images:[{}],files:[{localPath:'/fixture/note.txt'}]})
  f.render()
  assert.ok(f.button.disabled)
  assert.match(f.tray.html,/路径不可插队/)
  await f.click()
  assert.equal(f.requests.length,0)
  assert.equal(f.node.messageQueue.length,1)
  assert.ok(f.cache.has('q'))
})

test('worker refusal keeps both attachments and draft without retry or fallback',async()=>{
  const f=fixture({},{imageMeta:[{name:'a.png'}],fileMeta:[{name:'note.txt'}]})
  const original=structuredClone(f.node.messageQueue)
  const cache={images:[{name:'a.png'}],files:[{name:'note.txt',dataUrl:'data:text/plain;base64,QQ=='}]}
  f.cache.set('q',cache)
  const pending=f.click()
  assert.deepEqual(f.requests[0].input,{...pins,expectedTurnId:turn})
  f.requests[0].reject(Error('执行设备未确认支持文件附件'))
  await pending
  assert.equal(f.requests.length,1)
  assert.deepEqual(structuredClone(f.node.messageQueue),original)
  assert.equal(f.cache.get('q'),cache)
  assert.equal(f.composer.value,'保留草稿')
  assert.deepEqual(f.notes,['执行设备未确认支持文件附件'])
  assert.equal(f.refreshes.length,1)
})

test('idle send cannot silently switch to steering a new turn',async()=>{
  const f=fixture({liveState:'done',steerTurnId:undefined})
  assert.match(f.tray.html,/立即发送/)
  const pending=f.click()
  assert.deepEqual(f.requests[0].input,pins)
  f.requests[0].resolve(f.receipt())
  await pending
})

test('progress alone, questions, pauses, mismatched ownership and stale buttons cannot authorize a steer',async()=>{
  for(const patch of [{steerTurnId:undefined},{steerTurnId:'bad'},{hasPendingQuestion:true},{pendingApproval:true},
      {queuePaused:true},{liveState:'waiting'},{host:'other'},{executionPending:true}]){
    const f=fixture(patch)
    assert.ok(f.button.disabled)
    await f.click()
    assert.equal(f.requests.length,0)
  }
  for(const patch of [{steerTurnId:turn.replace('2','3')},{orcaSessionId:'changed'},{liveState:'idle',steerTurnId:null},
      {queueRevision:8},{hasPendingQuestion:true}]){
    const f=fixture()
    f.node.messageQueue=[...f.node.messageQueue]
    Object.assign(f.node,patch)
    await f.click()
    assert.equal(f.requests.length,0)
    assert.equal(f.node.messageQueue.length,1)
  }
  const f=fixture({steerTurnId:null})
  f.node.steerTurnId=turn
  f.render()
  assert.equal(f.button.disabled,false)
})

test('mismatched attachment cache blocks steering and lost or wrong receipts never retry',async()=>{
  const f=fixture()
  f.cache.set('q',{images:[{}],files:[]})
  await f.click()
  assert.equal(f.requests.length,0)
  for(const fail of [r=>r.reject(Error('请求超时')), (r,g)=>r.resolve(g.receipt({orcaSessionId:'other'})),
      (r,g)=>r.resolve(g.receipt({messageQueue:[{id:'q'}]}))]){
    const g=fixture()
    g.cache.set('q',{images:[{},{}],files:[]})
    const pending=g.click()
    fail(g.requests[0],g)
    await pending
    assert.ok(g.button.disabled)
    assert.ok(g.cache.has('q'))
    assert.match(g.node.messageQueue[0].sendError,/未确认/)
    assert.equal(g.requests.length,1)
    assert.equal(g.refreshes.length,1)
    assert.equal(g.composer.value,'保留草稿')
  }
})

test('interrupted direct queue offers a pinned new message only after the stop is confirmed',async()=>{
  const stopped={liveState:'interrupted',steerTurnId:undefined,queuePaused:true}
  for(const patch of [{steerTurnId:turn},{dispatching:true},{hasPendingQuestion:true},
    {pendingApproval:true},{sessionOccupied:true},{queueFailure:'held'},{busy:true}]){
    const f=fixture({...stopped,...patch})
    assert.ok(f.button.disabled)
    await f.click()
    assert.equal(f.requests.length,0)
  }
  const f=fixture(stopped)
  assert.match(f.tray.html,/立即发送/)
  const sent=f.click()
  assert.deepEqual(f.requests[0].input,pins)
  f.requests[0].resolve(f.receipt())
  await sent
})


test('continue pins the stopped queue once and refuses pending questions',async()=>{
  const stopped={liveState:'interrupted',steerTurnId:undefined,queuePaused:true}
  const blocked=fixture({...stopped,hasPendingQuestion:true})
  await blocked.resume()
  assert.equal(blocked.requests.length,0)
  const f=fixture(stopped)
  const first=f.resume()
  await f.resume()
  assert.equal(f.requests.length,1)
  assert.deepEqual(f.requests[0].input,{op:'resume',pageId:'p',nodeId:'n',expectedSessionId:sid,expectedQueueRevision:7})
  f.requests[0].resolve(f.receipt({queuePaused:false}))
  await first
  assert.equal(f.composer.value,'保留草稿')
})

test('old Hub or Worker only blocks busy attachment steer, preserving draft and ordinary sending',async()=>{
  for (const steerAttachments of [false,undefined]) {
    const f=fixture({steerAttachments})
    assert.ok(f.button.disabled)
    assert.match(f.tray.html,/附件仅排队/)
    assert.match(f.tray.html,/更新目标设备/)
    await f.click()
    assert.equal(f.requests.length,0)
    assert.equal(f.node.messageQueue[0].imageMeta.length,2)
    assert.equal(f.composer.value,'保留草稿')
    assert.equal(fixture({steerAttachments},{imageMeta:[]}).button.disabled,false)
    assert.equal(fixture({steerAttachments,liveState:'done',steerTurnId:undefined}).button.disabled,false)
    f.node.steerAttachments=true
    f.render()
    assert.equal(f.button.disabled,false)
  }
})

test('active turn distinguishes a held backlog and pins explicit recovery',async()=>{
  const f=fixture({queuePaused:true,queueFailure:sid+':old'})
  assert.match(f.tray.html,/当前轮仍在执行/)
  assert.match(f.tray.html,/恢复排队/)
  assert.equal(f.requests.length,0)
  const first=f.resume()
  await f.resume()
  assert.equal(f.requests.length,1)
  assert.deepEqual(f.requests[0].input,{op:'resume',pageId:'p',nodeId:'n',expectedSessionId:sid,expectedQueueRevision:7})
  f.requests[0].resolve(f.receipt({queuePaused:false,queueFailure:undefined}))
  await first
  assert.match(fixture({liveState:'failed',queuePaused:true,queueFailure:sid+':new'}).tray.html,/本轮执行失败/)
})
