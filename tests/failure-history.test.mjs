import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const read=name=>fs.readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
function fixture() {
  const root={id:'root',title:'主控',liveState:'working',orcaSessionId:'current',host:'mac'}
  const child={id:'child',parentId:root.id,subagent:true,subagentFromSid:'current',host:'mac',orcaSessionId:'sid',
    title:'新子任务',duty:'产品经理',liveState:'failed',failureKey:'epoch:2',lastError:'fetch failed secret'}
  const page={id:'page',nodes:[root,child]}
  const ui={snap:{pages:[page],plans:[],orcaSessions:[]},busyNodes:new Set(),inspectorNodeId:root.id}
  const noop=()=>{}
  const c=vm.createContext({ui,findHostMeta:id=>({id,online:true}),activePage:()=>page,
    showToast:noop,showTaskDetails:noop,resolveNodeDuty:n=>n.duty})
  const ws=read('workspace')
  vm.runInContext(read('navigation').split('  function locateTask')[0]+read('desk')+
    read('runtime').match(/function esc\(str\) \{[\s\S]*?\n  \}/)[0]+
    ws.slice(ws.indexOf('  function childTaskLabel'),ws.indexOf('  function showTaskDetails')),c)
  c.syncNotificationUi=noop
  c.deskEntries=()=>page.nodes.map(node=>({page,node,item:{editKey:page.id},key:node.id,updated:1}))
  const draw=()=>{
    const notifications=c.computeNotifications()
    return {...c.downstreamPanel(page,root),notifications,holds:c.blockedTasks()}
  }
  return {root,child,page,ui,c,draw}
}

test('old parent session has inspectable history without active notification, new failure resurfaces',()=>{
  const {child,draw}=fixture()
  child.subagentFromSid='previous'
  const {blockersHtml,notifications,holds}=draw()
  assert.match(blockersHtml,/历史失败 · 1/)
  assert.match(blockersHtml,/open-node-chat.*data-node-id="child"/)
  assert.match(blockersHtml,/产品经理/)
  assert.match(blockersHtml,/网络连接异常/)
  assert.doesNotMatch(blockersHtml,/secret|需处理|新子任务/)
  assert.equal(holds.length,0)
  assert.ok(!notifications.some(n=>n.failed || n.attention))
  child.failureKey='epoch:3'
  assert.match(draw().blockersHtml,/下游需处理 · 1/)
  assert.equal(draw().holds.length,1)
})

test('only a witnessed new turn retires the same failure, never elapsed time',()=>{
  const {child,root,draw}=fixture()
  child.createdAt=1
  root.createdAt=Date.now()
  assert.equal(draw().blockers.length,1)
  root.liveState='waiting'
  assert.equal(draw().blockers.length,1)
  root.liveState='done'
  assert.equal(draw().blockers.length,1)
  root.liveState='working'
  assert.equal(draw().blockers.length,0)
  child.failureKey='new:2'
  assert.equal(draw().blockers.length,1)
})

test('live uncertainty, multiple parents, queue, plans and questions override old failures',()=>{
  const {child,draw,ui}=fixture()
  child.subagentFromSid='previous'
  assert.equal(draw().holds.length,0)
  for(const patch of [{sessionBlocked:true},{messageQueue:[{sendError:'请求超时'}]},
    {lastError:'投递结果未知'},{recovery:{state:'checking',reason:'network'}},
    {recovery:{state:'failed',reason:'receipt'}},{extraParentIds:['another']},{parentPlanId:'running'},
    {hasPendingQuestion:true,liveState:'waiting',pendingQuestionKey:'sid:10'}]){
    const initial={...child}
    Object.assign(child,patch)
    const result=draw()
    assert.equal(result.holds.length,1)
    assert.doesNotMatch(result.blockersHtml,/移入历史|历史失败/)
    for(const key of Object.keys(patch)) delete child[key]
    Object.assign(child,initial)
  }
  ui.hasUnconfirmedSend=()=>true
  assert.match(draw().blockersHtml,/送达未确认/)
})

test('filing and restoring apply only to the exact device, session and failure',()=>{
  const {c,child,page,draw}=fixture()
  const click=history=>{
    const {owner,key}=c.failureRecord(page,child)
    return ()=>c.fileChildFailure({isConnected:true,dataset:{nodeId:child.id,owner,key,history:String(history)}})
  }
  draw()
  const stale=click(false)
  child.host='other'
  stale()
  assert.equal(draw().holds.length,1)
  click(false)()
  assert.equal(draw().holds.length,0)
  click(true)()
  assert.equal(draw().holds.length,1)
  child.failureKey=''
  assert.doesNotMatch(draw().blockersHtml,/移入历史/)
})

test('generic titles prefer duty then the matching device session, preserving manual names',()=>{
  const {child,c,ui}=fixture()
  child.title='…'
  child.prompt='secret'
  assert.equal(c.displayTaskTitle(child),'产品经理')
  child.duty=''
  ui.snap.orcaSessions=['other','mac'].map(host=>({host,orcaSessionId:'sid',title:host+' 调研'}))
  assert.equal(c.displayTaskTitle(child),'mac 调研')
  child.manualTitle=true
  assert.equal(c.displayTaskTitle(child),'…')
})

test('same long-lived Orca controller shows two terminal records without assuming their turn or requiring dismissal',()=>{
  const {child,root,page,ui,c,draw}=fixture()
  Object.assign(child,{runtime:'orca',agent:'antigravity',subagentFromSid:'old',duty:'设备升级',
    dispatchedBy:{nodeId:root.id,sessionId:root.orcaSessionId},
    lastError:'FAILED_PRECONDITION (code 400): User location is not supported for the API use secret'})
  const other={...child,id:'product',orcaSessionId:'product-session',agent:'codex',failureKey:undefined,duty:'产品经理',
    lastError:"Codex couldn't finish this response. Open Details for more information. secret"}
  page.nodes.push(other)
  ui.expandedNotifGroups=new Set()
  for(const state of ['working','waiting','done']) {
    root.liveState=state
    const {notifications,holds,blockersHtml,blockers}=draw()
    assert.equal(holds.length,0)
    assert.equal(blockers.length,0)
    assert.ok(!notifications.some(n=>n.attention || n.failed))
    for(const n of notifications) assert.match(c.notifChildren(n),/2 个失败记录/)
    assert.match(blockersHtml,/<details class="past-failures"><summary>失败记录 · 2/)
    assert.match(blockersHtml,/当前地区不支持此 API/)
    assert.match(blockersHtml,/Codex 未能完成回复/)
    for(const node of [child,other]){
      assert.ok(blockersHtml.includes('data-action="open-node-chat" data-node-id="'+node.id+'"'))
      assert.equal(c.cardStatus(node,{online:true},null,page).state,'failed')
    }
    assert.doesNotMatch(blockersHtml,/需处理|历史失败|已完成|secret|file-failure/)
  }
  assert.equal(c.loadNotifStore().childFailures,undefined)
})

test('same-session failures leave the records section as soon as current risk appears',()=>{
  const {child,root,draw,ui}=fixture()
  child.dispatchedBy={nodeId:root.id,sessionId:root.orcaSessionId}
  assert.match(draw().blockersHtml,/失败记录 · 1/)
  for(const patch of [{queuePaused:true},{messageQueue:[{id:'q'}]},{sessionBlocked:true},
    {lastError:'操作结果不明'},{lastError:'Orca 投递结果未知'},{recovery:{reason:'receipt',state:'failed'}},
    {recovery:{reason:'network',state:'checking'}},{liveState:'waiting',hasPendingQuestion:true},
    {dispatchedBy:{...child.dispatchedBy,turnId:'current-turn'}},{dispatchedBy:{nodeId:'other',sessionId:'different'}}]){
    const original={...child}
    Object.assign(child,patch)
    const {holds,blockersHtml}=draw()
    assert.equal(holds.length,1)
    assert.doesNotMatch(blockersHtml,/失败记录|历史失败/)
    for(const key of Object.keys(patch)) delete child[key]
    Object.assign(child,original)
  }
  ui.hasUnconfirmedSend=()=>true
  assert.match(draw().blockersHtml,/送达未确认/)
})
