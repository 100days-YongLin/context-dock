import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import fs from 'node:fs'

function loadChatPolicy(ctx) {
  const read=name=>fs.readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
  const nav=read('navigation')
  vm.runInContext(nav.slice(nav.indexOf('  function isLegacyCodex'),nav.indexOf('  function sessionRelay'))+read('browser-draft'),ctx)
}

function panel() {
  const pages = ['a','b','c'].map(id=>({id}))
  const ui = {snap:{pages,activePageId:'a'}}
  const requests = [], elements = {stage:{},'project-loading':{},'canvas-plane':{}}
  const noop = ()=>{}
  const context = vm.createContext({
    ui,byId:key=>elements[key],closePopMenu:noop,closeInspector:noop,
    resetViewport:noop,renderAll:noop,renderChrome:noop,showToast:noop,
    callHub:(_,input)=>new Promise((resolve,reject)=>requests.push({input,resolve,reject}))
  })
  for (const name of ['projects','canvas']) {
    const source = fs.readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
    vm.runInContext(name==='canvas'?source.split('  function resolveSelectedNodeInPage')[0]:source,context)
  }
  return {context,requests,elements}
}
const tick = ()=>new Promise(resolve=>setImmediate(resolve))

test('tabs paint synchronously, skip intermediate saves, and ignore older selections',async()=>{
  const {context:c,requests}=panel()
  c.selectPage('b')
  assert.equal(c.activePage().id,'b')
  c.selectPage('a')
  c.selectPage('c')
  assert.equal(c.activePage().id,'c')
  requests[0].resolve({activePageId:'b'})
  await tick()
  assert.deepEqual(requests.map(r=>r.input.pageId),['b','c'])
  c.ui.snap.activePageId='b'
  assert.equal(c.activePage().id,'c')
  requests[1].resolve({})
  await tick()
})

test('opening a new project can be superseded or rolled back on failure',async()=>{
  const {context:c,requests,elements}=panel()
  const item={host:'mac',dir:'/d',label:'D',project:{title:'D',workDir:'/d'}}
  c.openProject(item)
  assert.equal(elements.stage.inert,true)
  c.selectPage('c')
  requests[0].resolve({activePageId:'d'})
  await tick()
  assert.equal(c.activePage().id,'c')
  requests[1].resolve({})
  await tick()
  c.openProject(item)
  requests[2].reject(Error('offline'))
  await tick()
  assert.equal(elements.stage.inert,false)
  assert.equal(c.activePage().id,'c')
})

test('project list joins by session ID, retaining manual tasks, branches and same-title chats',()=>{
  const page={workDir:'/repo',projectHost:'mac',nodes:[
    {id:'manual',title:'same'},
    {id:'child',parentId:'manual',orcaSessionId:'linked',title:'renamed'}
  ]}
  const session={host:'mac',workDir:'/repo',title:'same',orcaSessionId:'other'}
  const ui={snap:{catalog:{projects:[]},orcaSessions:[
    {...session,orcaSessionId:'linked'},session,session,
    {...session,agent:'codex-native',orcaSessionId:'legacy'}, {...session,orcaSessionId:'codex-native:id'},
    {...session,host:'mini',orcaSessionId:'foreign'}
  ]}}
  const c=vm.createContext({ui})
  loadChatPolicy(c)
  vm.runInContext(fs.readFileSync(new URL('../mindflow-ui/sessions.js',import.meta.url),'utf8'),c)
  const rows=c.projectEntries(page)
  assert.equal(rows.length,3)
  assert.equal(rows[0].node.id,'manual')
  assert.equal(rows[1].node.parentId,'manual')
  assert.equal(rows[1].session.orcaSessionId,'linked')
  assert.equal(rows[1].node.title,'renamed')
  assert.equal(rows[2].unlinked,true)
  assert.equal(page.nodes.length,2)
  page.nodes.push({id:'imported',orcaSessionId:'other'})
  assert.equal(c.projectEntries(page).length,3)
  assert.ok(!c.projectEntries(page).some(r=>r.unlinked))
})

function loadTaskStatus(c) {
  const nav=fs.readFileSync(new URL('../mindflow-ui/navigation.js',import.meta.url),'utf8')
  vm.runInContext(nav.slice(nav.indexOf('  const stateLabels'),nav.indexOf('  function locateTask')),c)
}

test('desk indexes unopened workspaces without creating pages and tracks unread per device',()=>{
  const project={id:'repo',hostId:'mac',workDir:'/repo',title:'repository'}
  const session={host:'mac',workDir:'/repo',title:'chat',orcaSessionId:'s',messageVersion:'v1'}
  const ui={snap:{catalog:{projects:[project,{...project,hostId:'mini'}]},pages:[],
    orcaSessions:[session,{...session,host:'mini'}]}}
  const c=vm.createContext({ui,byId:()=>null,document:{hidden:true},findHostMeta:()=>({online:true})})
  loadTaskStatus(c)
  for (const name of ['projects','sessions','desk']) {
    vm.runInContext(fs.readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8'),c)
  }
  c.trackChanges()
  assert.equal(c.deskEntries().length,2)
  assert.equal(c.deskEntries().filter(r=>r.unread).length,0)
  session.messageVersion='v2'
  c.trackChanges()
  const unread=c.deskEntries().filter(r=>r.unread)
  assert.equal(unread.length,1)
  assert.equal(unread[0].item.host,'mac')
  assert.equal(ui.snap.pages.length,0)
})

test('notifications track running -> finished transitions, jump-and-dismiss, manual dismiss and clear-all without historical flood', async () => {
  const store = new Map()
  const localStorage = {
    getItem: k => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v))
  }
  const now = Date.now()
  const project = { id: 'repo', hostId: 'mac', workDir: '/repo', title: 'ContextDock' }
  const oldDone = { host: 'mac', workDir: '/repo', title: '昨日旧任务', orcaSessionId: 'old1', state: 'done', messageVersion: 'v0', updatedAt: now - 86400000 }
  const liveRun = { host: 'mac', workDir: '/repo', title: 'Astra 子代理任务', orcaSessionId: 'run1', agent: 'codex', model: 'gpt-6.3-astra', state: 'working', messageVersion: 's1', updatedAt: now }
  const page = {
    id: 'p1',
    title: 'ContextDock',
    workDir: '/repo',
    projectHost: 'mac',
    nodes: [
      { id: 'n_old', title: '昨日旧任务', host: 'mac', sessionHost: 'mac', orcaSessionId: 'old1', liveState: 'done', lastAssistantMessage: 'old' },
      { id: 'n_run', parentId: 'n_old', subagent: true, title: 'Astra 子代理任务', agent: 'codex', model: 'gpt-6.3-astra', host: 'mac', sessionHost: 'mac', orcaSessionId: 'run1', liveState: 'working' }
    ]
  }
  const elements = new Map([
    ['notif-btn', { classList: { toggle() {} }, setAttribute() {}, getBoundingClientRect: () => ({ right: 320, bottom: 38 }) }],
    ['notif-popover', { style: {}, classList: { add() {}, remove() {}, contains: () => false } }]
  ])
  const jumped = []
  const ui = {
    snap: { catalog: { projects: [project], hosts: [{ id: 'mac', label: 'MacBook Pro', online: true }], models: [] }, pages: [page], activePageId: 'p1', orcaSessions: [oldDone, liveRun] },
    busyNodes: new Set(),
    expandedNotifGroups: new Set(),
    notifOpen: false
  }
  const c = vm.createContext({
    ui,
    localStorage,
    ICONS: { bell: '<svg></svg>', close: 'x' },
    esc: s => String(s ?? ''),
    stripLeadingEmoji: s => String(s ?? ''),
    findHostMeta: () => ({ id: 'mac', label: 'MacBook Pro', online: true }),
    findModelMeta: (a, m) => ({ cleanLabel: m || a }),
    findNodePlan: () => null,
    activity: n => n.liveState === 'working' ? '运行中' : '已就绪',
    activePage: () => page,
    closeModal: () => {},
    closeInspector: () => {},
    selectPage: () => {},
    locateTask: id => jumped.push(id),
    byId: id => elements.get(id),
    window: { innerWidth: 1280, innerHeight: 800 },
    document: { hidden: false, getElementById: id => elements.get(id) }
  })
  loadTaskStatus(c)
  for (const name of ['projects', 'sessions', 'browser-draft', 'desk']) {
    vm.runInContext(fs.readFileSync(new URL('../mindflow-ui/' + name + '.js', import.meta.url), 'utf8'), c)
  }

  const canvas=fs.readFileSync(new URL('../mindflow-ui/canvas.js',import.meta.url),'utf8')
  let redraws=0
  Object.assign(ui,{expandedInputs:[],expandedOutputs:[]})
  Object.assign(c,{resourceLayout:()=>({positions:new Map(),free:''}),resolveSelectedNodeInPage:()=>null,
    cleanNodeOutputs:()=>[],renderWorkflowTrees(force){assert.equal(force,false);redraws++}})
  vm.runInContext(canvas.slice(canvas.indexOf('  function computeTreeSignature'),canvas.indexOf('  function isUserEditingInCanvas'))+
    canvas.slice(canvas.indexOf('  function taskTreeHtml'),canvas.indexOf('  function highlightSelectedNodeDomOnly')),c)
  const cards=(p=page)=>c.taskTreeHtml(p,'')
  // 1. First boot seeds historical done task (old1), only surfaces active running task (run1)
  c.trackChanges()
  assert.equal(c.activeNotifications().length, 1)
  assert.equal(c.activeNotifications()[0].kind, 'running')
  assert.match(elements.get('notif-btn').innerHTML, /运行中 1/)
  assert.doesNotMatch(cards(),/is-finished/)

  // An optimistic send lights the tab but a rejected send is not a completion.
  ui.busyNodes.add('n_old')
  c.trackChanges()
  assert.equal(c.activeNotifications().length,1)
  assert.equal(c.activeNotifications()[0].members.length,2)
  ui.busyNodes.clear()
  c.trackChanges()
  assert.equal(c.activeNotifications().length,1)

  const [group]=c.activeNotifications()
  assert.equal(group.row.node.id,'n_old')
  assert.equal(c.cardStatus(page.nodes[0],{online:true}).state,'waiting-children')
  assert.match(c.renderNotifRowHtml(group),/notif-group.*等待子任务.*notif-sublist.*data-member-id="n_run"/s)
  await c.jumpToNotification(group.key)
  assert.deepEqual(jumped.splice(0),['n_old'])
  assert.equal(c.activeNotifications().length,1)

  // 2. Manual dismiss on running task stays muted even when streaming chunks update messageVersion
  const runKey = c.activeNotifications()[0].key
  c.dismissNotification(runKey)
  assert.equal(c.activeNotifications().length, 0)
  liveRun.messageVersion = 's2'
  c.trackChanges()
  assert.equal(c.activeNotifications().length, 0)

  page.nodes[1].liveState='blocked'
  c.trackChanges()
  assert.equal(c.activeNotifications()[0].attention,true)
  assert.equal(c.activeNotifications()[0].key,runKey)

  page.nodes[1].liveState='failed'
  page.nodes[1].lastError='连接失败'
  c.trackChanges()
  assert.equal(c.activeNotifications()[0].kind,'failed')
  assert.match(elements.get('notif-btn').innerHTML,/需处理 1/)
  assert.match(c.renderNotifRowHtml(c.activeNotifications()[0]),/连接失败/)
  page.nodes[1].liveState='working'
  c.trackChanges()
  // 3. Running task finishes -> immediately surfaces as finished notification!
  liveRun.state = 'done'
  liveRun.messageVersion = 'final1'
  page.nodes[1].liveState = 'done'
  page.nodes[1].lastAssistantMessage = '已完成全部修改'
  c.trackChanges()
  assert.equal(c.activeNotifications().length, 1)
  assert.equal(c.activeNotifications()[0].kind, 'finished')
  assert.match(elements.get('notif-btn').innerHTML, /已完成 1/)

  const unreadSig=c.computeTreeSignature(page)
  assert.match(cards(),/wf-node is-finished[^>]+id="wf-node-n_old"[^]*finished-check[^]*✓ 已完成/)
  assert.equal(cards().split('finished-check').length,2)
  assert.doesNotMatch(cards({...page,id:'other'}),/is-finished/)
  assert.match(cards(structuredClone(page)),/is-finished/)
  page.nodes.push({id:'busy',title:'后台',liveState:'working',host:'mac'},
    {id:'res',kind:'resource',title:'资料',liveState:'working'})
  const notifications=c.computeNotifications()
  assert.deepEqual(Array.from(notifications,n=>n.kind),['running','finished'])
  const pop={}
  c.paintNotifPopover(pop,[notifications[0]],[notifications[1]],[])
  assert.match(pop.innerHTML,/运行中 · 1[\s\S]*已完成 · 1/)
  page.nodes.splice(2)
  c.computeNotifications()

  // 4. Late-connecting worker with historical old session does NOT flood finished notifications
  ui.snap.orcaSessions.push({
    host: 'mac', workDir: '/repo', title: '三天前旧对话', orcaSessionId: 'ancient', state: 'done', messageVersion: 'a0', updatedAt: now - 3 * 86400000
  })
  c.trackChanges()
  assert.equal(c.activeNotifications().length, 1)

  // 5. Clicking notification jumps to task AND clears the finished notification
  assert.equal(c.cardStatus(page.nodes[0],{online:true}).state,'done')
  const before=redraws
  await c.jumpToNotification(runKey,'n_run')
  assert.equal(redraws,before+1)
  assert.notEqual(c.computeTreeSignature(page),unreadSig)
  assert.doesNotMatch(cards(),/is-finished|finished-check/)
  assert.deepEqual(jumped, ['n_run'])
  assert.equal(c.activeNotifications().length, 0)
  assert.doesNotMatch(elements.get('notif-btn').innerHTML, /已完成/)

  // 6. Fast new completion (v1 -> v2) triggers finished notification and clearAllNotifications dismisses it
  liveRun.messageVersion = 'final2'
  c.trackChanges()
  assert.match(cards(),/is-finished/)
  assert.equal(c.activeNotifications().length, 1)
  c.clearAllNotifications()
  assert.doesNotMatch(cards(),/is-finished/)
  assert.equal(c.activeNotifications().length, 0)
  // A single orphaned task is a root. A real card click acknowledges its session key.
  const single={id:'solo',parentId:'missing',host:'mac',title:'独立任务',orcaSessionId:'solo',liveState:'working'}
  page.nodes.push(single)
  c.trackChanges()
  single.liveState='done'
  single.lastAssistantMessage='新结果'
  c.trackChanges()
  assert.match(cards(),/wf-node is-finished[^>]+id="wf-node-solo"/)
  assert.equal(c.activeNotifications()[0].key,c.activeNotifications()[0].row.key)
  const chat=fs.readFileSync(new URL('../mindflow-ui/chat.js',import.meta.url),'utf8')
  Object.assign(c,{sessionIntent:0,highlightSelectedNodeDomOnly(){},refreshInspectorChat(){}})
  elements.set('inspector',{classList:{remove(){}}})
  vm.runInContext(chat.slice(chat.indexOf('  async function openNodeChat'),chat.indexOf('  function closeInspector')),c)
  await c.openNodeChat('solo')
  assert.doesNotMatch(cards(),/finished-check/)
  vm.runInContext('notifStore=null',c)
  c.trackChanges()
  assert.doesNotMatch(cards(),/finished-check/)
  page.nodes.pop()
  Object.assign(page.nodes[1],{hasPendingQuestion:true,pendingQuestionKey:'sid:34'})
  const [question]=c.computeNotifications()
  assert.equal(question.kind,'running')
  assert.ok(question.attention && question.question)
  assert.match(c.renderNotifRowHtml(question),/待确认/)
})

test('default view mode is mindmap and refresh restores persisted active page and selected node', () => {
  const runtimeSrc = fs.readFileSync(new URL('../mindflow-ui/runtime.js', import.meta.url), 'utf8')
  const store = new Map()
  const localStorage = {
    getItem: k => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v))
  }
  const inspectorEl = { closed: true, classList: { remove(cls) { if (cls === 'closed') inspectorEl.closed = false } } }
  const calls = []
  const makeCtx = (viewAttr = 'map') => {
    const ctx = vm.createContext({
      window: {},
      localStorage,
      AbortSignal,
      fetch: async () => ({ ok: true, json: async () => ({ ok: true, output: {} }) }),
      document: {
        documentElement: {
          getAttribute: attr => attr === 'data-view' ? viewAttr : 'dark',
          setAttribute: () => {}
        },
        body: { classList: { toggle() {}, add() {}, remove() {} } },
        getElementById: id => id === 'inspector' ? inspectorEl : { innerHTML: '', textContent: '', style: {} }
      }
    })
    vm.runInContext(runtimeSrc.split('  mobileMedia.addEventListener')[0].replace('const mobileMedia = window.matchMedia(\'(max-width: 768px)\');', 'const mobileMedia = { matches: false };'), ctx)
    ctx.callHub = async (name, input) => { calls.push([name, input]); return {} }
    return vm.runInContext('({ ui, savePersistedNavState, restoreInitialNavFromSnapshot })', ctx)
  }

  // 1. Default view mode (when data-view is 'map' / unset) is Mindmap (listView === false)
  const boot1 = makeCtx('map')
  assert.equal(boot1.ui.listView, false)
  boot1.ui.snap = {
    activePageId: 'page_a',
    selectedNodeId: 'n1',
    pages: [
      { id: 'page_a', workDir: '/proj/a', projectHost: 'mac', nodes: [{ id: 'n1' }] },
      { id: 'page_b', workDir: '/proj/b', projectHost: 'mac', nodes: [{ id: 'b1' }, { id: 'b2' }] }
    ]
  }
  // User switches to page_b, opens b2 in inspector, keeps mindmap mode
  boot1.ui.viewPageId = 'page_b'
  boot1.ui.inspectorNodeId = 'b2'
  boot1.ui.inspectorOpen = true
  store.set('mindflow_view_mode','list')
  boot1.savePersistedNavState('page_b')
  const html=fs.readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
  assert.doesNotMatch(html,/class="mode-tabs"|data-action="(?:list-view|map-view|plan)"|id="plan-count"/)
  assert.match(html,/data-drop-choice="input"/)
  assert.doesNotMatch(html,/id="server-dock"|class="work-tools"|class="work-hint"/)

  // 2. Simulate full browser refresh where server activePageId was left on page_a
  const boot2 = makeCtx(store.get('mindflow_view_mode'))
  assert.equal(boot2.ui.listView, false)
  boot2.ui.persistedNav = JSON.parse(store.get('mindflow_client_nav_v1'))
  boot2.ui.snap = {
    activePageId: 'page_a',
    selectedNodeId: 'n1',
    pages: [
      { id: 'page_a', workDir: '/proj/a', projectHost: 'mac', nodes: [{ id: 'n1' }] },
      { id: 'page_b', workDir: '/proj/b', projectHost: 'mac', nodes: [{ id: 'b1' }, { id: 'b2' }] }
    ]
  }
  boot2.restoreInitialNavFromSnapshot()
  assert.equal(boot2.ui.viewPageId, 'page_b')
  assert.equal(boot2.ui.inspectorOpen, true)
  assert.equal(boot2.ui.inspectorNodeId, 'b2')
  assert.equal(inspectorEl.closed, false)
})

test('custom group and item ranks precede new entries in default order',()=>{
  const {context:c}=panel()
  const projects=['a','b','c','d','e','f','g'].map((id,i)=>({
    id,title:id,hostId:'mac',workDir:'/'+id,groupId:i<4?'a':id,groupOrder:9-i,projectOrder:9-i
  }))
  const snapshot={pages:[],catalog:{projects}}
  const group=id=>'group:["mac","'+id+'"]'
  const item=id=>'project:["mac","'+id+'"]'
  assert.deepEqual(Array.from(c.projectGroups(snapshot),g=>g.key),['g','f','e','a'].map(id=>group(id).slice(6)))
  snapshot.tabOrders={groups:[group('a'),group('e')],'items:["mac","a"]':[item('a'),item('b')]}
  const groups=c.projectGroups(snapshot)
  assert.deepEqual(Array.from(groups,g=>g.editKey),['a','e','g','f'].map(group))
  assert.deepEqual(Array.from(groups[0].items,i=>i.editKey),['a','b','d','c'].map(item))
})

test('rapid tab moves stay optimistic and roll back only the failed row',async()=>{
  const {context:c,requests}=panel()
  const rows=['a','b','c'].map(id=>({editKey:'group:'+id}))
  c.moveTab(rows,'groups',0,0)
  assert.equal(requests.length,0)
  c.moveTab(rows,'groups',0,2)
  const first=['group:b','group:c','group:a']
  assert.deepEqual(c.ui.snap.tabOrders.groups,first)
  c.saveTabOrder('groups',[])
  assert.equal(c.ui.snap.tabOrders.groups,undefined)
  assert.equal(requests.length,1)
  requests[0].resolve({})
  await tick()
  assert.deepEqual(requests[1].input.keys,[])
  c.ui.snap.tabOrders['items:custom']=['page:p']
  requests[1].reject(Error('offline'))
  await tick()
  assert.deepEqual(c.ui.snap.tabOrders.groups,first)
  assert.deepEqual(c.ui.snap.tabOrders['items:custom'],['page:p'])
})

test('tab drag distinguishes clicks, cancellation, refresh and an actual drop',()=>{
  const {context:c,requests}=panel()
  const rows=['a','b','c'].map(id=>({editKey:'group:'+id}))
  const children=rows.map((_,i)=>({
    classList:new Set(),isConnected:true,setPointerCapture(){},
    getBoundingClientRect:()=>({left:100*i,width:100})
  }))
  const track={children,classList:new Set(),addEventListener(){},removeEventListener(){}}
  for (const entry of [track,...children]) entry.classList.remove=entry.classList.delete
  const button=children[0]
  let frame
  Object.assign(c,{requestAnimationFrame:fn=>{frame=fn},cancelAnimationFrame:()=>{frame=null},setTimeout})
  const down={button:0,isPrimary:true,currentTarget:button,pointerId:1,clientX:50,clientY:5,type:'pointerdown'}
  const start=x=>{
    c.startTabDrag(down,track,rows,'groups',0)
    button.onpointermove({...down,clientX:x})
  }
  start(55)
  assert.equal(button.classList.size,0)
  button.onpointerup({...down,type:'pointerup'})
  start(160)
  assert.ok(children[2].classList.has('drop-before'))
  button.onpointercancel({...down,type:'pointercancel'})
  assert.equal(track.classList.size,0)
  start(170)
  button.isConnected=false
  frame()
  assert.equal(frame,null)
  assert.equal(requests.length,0)
  button.isConnected=true
  start(270)
  assert.ok(children[2].classList.has('drop-after'))
  button.onpointerup({...down,type:'pointerup',clientX:270})
  assert.deepEqual(requests[0].input.keys,['group:b','group:c','group:a'])
  assert.equal(track.classList.size,0)
})

test('hidden SSE keeps the latest snapshot and renders it before foreground reconciliation',async()=>{
  const source=fs.readFileSync(new URL('../mindflow-ui/actions.js',import.meta.url),'utf8')
  const events={},calls=[],timers=[]
  let now=0,stream
  const ui={snap:{hubMode:'remote-bridged',hubConfig:{enabled:true}},busyNodes:new Set()}
  const document={hidden:true,addEventListener:(type,cb)=>{events[type]=cb}}
  const ctx=vm.createContext({
    ui,document,window:document,isOrcaFrame:false,hiddenSnapDirty:false,Date:{now:()=>now},
    EventSource:class {
      constructor(){stream=this}
      addEventListener(type,cb){events[type]=cb}
    },
    setTimeout:(fn,ms)=>timers.push({fn,ms}),
    renderAll:()=>calls.push(['render',ui.snap.totalRunning]),
    reloadSnapshot:()=>calls.push(['reload',now])
  })
  vm.runInContext(source.slice(source.indexOf('  function startLiveUpdates()'))+'\nstartLiveUpdates()',ctx)
  stream.onopen()
  for(const totalRunning of [2,1]) events['mindflow.changed']({data:JSON.stringify({totalRunning})})
  assert.equal(ui.snap.totalRunning,1)
  assert.equal(ui.snap.hubConfig.enabled,true)
  assert.deepEqual(calls,[])
  document.hidden=false
  events.visibilitychange()
  assert.deepEqual(calls,[['render',1],['reload',0]])
  for(let i=0;i<2;i++) {
    const timer=timers.shift()
    now+=timer.ms
    timer.fn()
    await tick()
  }
  assert.deepEqual(calls.at(-1),['reload',4500])
})

test('same-directory native and custom tabs retain separate keys, including legacy quoted paths',()=>{
  const {context:c}=panel()
  const pages=[{id:'extra',title:'皮咔鹦AI绘本',workDir:"'/Pic Tale'",customPage:true},{id:'orig',title:'绘本与故事',workDir:'/Pic Tale'}]
  const projects=[{id:'book',hostId:'mac',workDir:'/Pic Tale',title:'绘本与故事',groupName:'科研'}]
  const snap={pages,catalog:{projects},customGroups:[{id:'x',title:'教研'}]}
  assert.equal(c.projectGroups(snap).find(g=>g.key==='custom:x').items.length,0)
  for (const flag of [true,false]) {
    pages[0].customPage=flag
    snap.tabGroups={}
    const items=c.projectGroups(snap).flatMap(g=>g.items)
    assert.equal(items.find(i=>i.editKey==='project:["mac","book"]').page.id,'orig')
    assert.equal(items.find(i=>i.editKey==='page:extra').dir,'/Pic Tale')
    snap.tabGroups={'page:extra':'custom:x'}
    const groups=c.projectGroups(snap)
    assert.equal(groups.length,2)
    const moved=groups.find(g=>g.key==='custom:x').items[0]
    assert.equal(moved.defaultGroupKey,'custom')
    assert.equal(moved.hasGroupOverride,true)
    assert.equal(moved.page.id,'extra')
  }
})

test('a lone child tab can move vertically to another group and roll back on failure',async()=>{
  const {context:c,requests}=panel()
  const button={classList:new Set(),setPointerCapture(){}}
  const track={id:'ws-tabs',children:[button],classList:new Set(),addEventListener(){},removeEventListener(){}}
  const group={dataset:{groupKey:'custom:x',groupLabel:'X'},classList:new Set()}
  for (const el of [button,track,group]) el.classList.remove=el.classList.delete
  Object.assign(c,{document:{elementFromPoint:()=>({closest:()=>group})},setTimeout,requestAnimationFrame(){},cancelAnimationFrame(){}})
  c.startTabDrag({button:0,isPrimary:true,currentTarget:button,clientX:10,clientY:60},track,[{editKey:'page:a'}],'items:custom',0)
  button.onpointermove({clientX:10,clientY:20})
  assert.ok(group.classList.has('drop-group-target'))
  button.onpointerup({type:'pointerup',clientX:10,clientY:20})
  assert.equal(c.ui.snap.tabGroups['page:a'],'custom:x')
  assert.equal(requests[0].input.op,'setTabGroup')
  requests[0].reject(Error('offline'))
  await tick()
  assert.equal(c.ui.snap.tabGroups['page:a'],undefined)
})

test('drawer width clamps, persists across both stores and supports keyboard and pointer reset',()=>{
  const read=name=>fs.readFileSync(new URL('../'+name,import.meta.url),'utf8')
  const html=read('mindflow-hub/public/index.html')
  assert.match(html,/<aside id="inspector"[^>]*>\s*<div id="inspector-resizer"/)
  assert.match(html,/clamp\(320px, var\(--user-chat-width, var\(--default-chat-width\)\), calc\(100% - 260px\)\)/)
  const records=[],values={},classes=new Set()
  classes.remove=classes.delete
  const handle={setPointerCapture(){},setAttribute(k,v){values[k]=v}}
  const stage={classList:classes,getBoundingClientRect:()=>({right:1100,width:1000})}
  let px,flush
  const drawer={getBoundingClientRect:()=>({width:parseInt(px)||540})}
  const style={setProperty(k,v){px=v},removeProperty(){px=null}}
  const runtime=read('mindflow-ui/runtime.js'), workspace=read('mindflow-ui/workspace.js')
  const store={setItem:(k,v)=>records.push([k,v])}
  vm.runInNewContext(runtime.slice(runtime.indexOf('  const chatWidthKey'),runtime.indexOf('  async function loadPersistedTheme'))+
    workspace.slice(workspace.indexOf('  function bindInspectorResizer')),{
      byId:id=>({'inspector-resizer':handle,stage,inspector:drawer})[id],document:{documentElement:{style}},
      localStorage:store,window:{orca:{storage:{set:store.setItem}}},mobileMedia:{matches:false},requestAnimationFrame(fn){flush=fn;return 1},cancelAnimationFrame(){flush=null},drawEdges(){}
    })
  const ev={button:0,pointerId:1,preventDefault(){},stopPropagation(){}}
  handle.onpointerdown(ev)
  handle.onpointermove({...ev,clientX:0})
  assert.equal(px,undefined)
  flush()
  assert.equal(px,'740px')
  handle.onpointermove({...ev,clientX:1099})
  handle.onpointerup(ev)
  assert.equal(classes.size,0)
  assert.equal(values['aria-valuenow'],'320')
  assert.deepEqual(records,[['mindflow_chat_width_v1','320'],['mindflow_chat_width_v1','320']])
  handle.onkeydown({...ev,key:'ArrowLeft',shiftKey:true})
  assert.equal(px,'384px')
  handle.onkeydown({...ev,key:'ArrowRight'})
  assert.equal(px,'360px')
  handle.ondblclick()
  assert.equal(px,null)
  assert.equal(records.at(-1)[1],'')
})

test('Chrome project tabs share the subproject surface and keep drop markers separate from corners',()=>{
  for (const file of ['mindflow-hub/public/index.html','context-dock-plugin/src/editor.html']) {
    const html=fs.readFileSync(new URL('../'+file,import.meta.url),'utf8')
    assert.match(html,/id="group-tabs"[^>]*><\/div>\s*<button id="add-group-tab-btn"/)
    assert.match(html,/id="quick-group-title"/)
    for (const [theme,strip,surface] of [[':root {','#0a0b0e','#181a20'],[':root[data-theme="light"] {','#dfe3ec','#ffffff']]) {
      const start=html.indexOf(theme)
      assert.ok(start>=0)
      const block=html.slice(start,html.indexOf('}',start))
      assert.ok(block?.includes('--chrome-strip-bg: '+strip))
      assert.ok(block.includes('--chrome-tab-surface: '+surface))
      for (const token of ['hover','edge','sep']) assert.ok(block.includes('--chrome-tab-'+token+':'))
    }
    assert.match(html,/#group-tabs \.ws-tab\.active\s*\{[^}]*background:var\(--chrome-tab-surface\)/)
    assert.match(html,/\.subprojects\s*\{[^}]*background:var\(--chrome-tab-surface\)/)
    assert.match(html,/#group-tabs \.ws-tab\.active::before,#group-tabs \.ws-tab\.active::after\s*\{[^}]*radial-gradient/)
    assert.match(html,/#group-tabs \.ws-tab:is\(\.drop-before,\.drop-after\) \.tab-drop-line/)
  }
})

test('canvas cards separate repository identity and show full task telemetry',()=>{
  const section=(file,start,end)=>{
    const code=fs.readFileSync(new URL('../mindflow-ui/'+file+'.js',import.meta.url),'utf8')
    return code.slice(code.indexOf(start),code.indexOf(end))
  }
  const ui={busyNodes:new Set(),snap:{catalog:{hosts:[{id:'mac',label:'MacBook Pro',online:true},{id:'mini',label:'Mac Mini',online:true}],models:[{value:'codex::gpt-6.3-astra',label:'Codex · GPT-6.3-Astra'}]}}}
  const {resourceCard,renderBranchHtml}=vm.runInNewContext([
    section('runtime','  const ICONS =','  const isOrcaFrame'),
    section('runtime','  function stripLeadingEmoji','  let toastTimer'),
    section('navigation','  const byId','  function locateTask'),
    section('resources','  function resourceLayout','  async function resourceMutation'),
    section('canvas','  function findHostMeta','  function renderChrome'),
    section('canvas','  function shortNodeModel','  function highlightSelectedNodeDomOnly'),
    ';({resourceCard,renderBranchHtml})'
  ].join('\n'),{ui,esc:String,URL})
  const repo={id:'r',resourceType:'github',repoSlug:'100days-YongLin/context-dock',branch:'main'}
  assert.match(resourceCard(repo,[],true),/kind-github.*res-backdrop.*<svg.*>context-dock<.*>@100days-YongLin</s)
  assert.match(resourceCard({...repo,manualTitle:true,title:'核心'},[],true),/>核心<.*>context-dock · 100days-YongLin</s)
  assert.match(resourceCard({id:'f',resourceType:'feishu',url:'https://example.feishu.cn/wiki/demo',content:'abc'},[],true),/kind-feishu.*res-backdrop.*<svg.*飞书 Wiki · 云文档 · 已同步正文/s)
  const task={id:'t',title:'主控',agent:'codex',model:'gpt-6.3-astra',lastAssistantMessage:'残句'}
  const child={...task,id:'c',parentId:'t',sessionHost:'mini',orcaSessionId:'s'}
  const html=renderBranchHtml({...task,liveState:'working'},new Map([['t',[child]]]),'t',new Map(),{projectHost:'mac'})
  assert.match(html,/card-telemetry.*运行中.*GPT-6.3-Astra.*MacBook Pro.*已完成.*GPT-6.3-Astra.*Mac Mini/s)
  assert.doesNotMatch(html,/残句|class="grip"/)
  assert.match(renderBranchHtml(task,new Map(),'t',new Map(),{projectHost:'mac'}),/待启动.*GPT-6.3-Astra/s)
  const build=fs.readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
  assert.match(build,/\.card-title,\.res-title\s*\{[^}]*-webkit-line-clamp:\s*2/)
})

test('built inspector aligns relationship chips, exposes effort and keeps global tools on row two',()=>{
  const html=fs.readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
  const second=html.match(/<nav class="subprojects"[^>]*>(.*?)<\/nav>/s)[1]
  assert.doesNotMatch(second,/find-task|工作台|desk-count/)
  assert.match(html,/快速查找任务与对话/)
  assert.match(second,/id="ws-tabs".*id="add-ws-tab-btn".*class="top-right".*id="notif-btn".*id="theme-toggle-btn"/s)
  assert.doesNotMatch(html.match(/<header class="topbar">(.*?)<\/header>/s)[1],/top-right/)
  for (const mark of ['ins-meta-grid','ins-state-badge','ins-edit-btn','pendingNodeCreates','open-effort-popover','grid-template-columns:62px minmax(0,1fr)']) assert.ok(html.includes(mark),mark)
})

test('tab activity follows stable project keys, muted running work and unread completions',()=>{
  const {context:c}=panel()
  const groups=[{items:[{editKey:'page:a',page:{runningCount:2}},{editKey:'project:b'}]},{items:[]}]
  const hit=(editKey,kind,muted=false)=>({row:{item:{editKey}},kind,muted})
  c.applyTabActivity(groups,[hit('page:a','running'),hit('project:b','running',true),
    hit('project:b','finished'),hit('project:b','finished'),hit('page:a','finished',true)])
  assert.deepEqual(groups.map(g=>[g.busy,g.done]),[[2,2],[0,0]])
  assert.deepEqual(groups[0].items.map(i=>[i.busy,i.done]),[[1,0],[1,2]])
  c.applyTabActivity(groups,[])
  assert.deepEqual([groups[0].busy,groups[0].done],[2,0])
})

test('tabs use static state indicators and resource edges show flow direction',()=>{
  const html=fs.readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
  for(const selector of ['.ws-tab.is-running','.ws-tab.is-finished','.tab-running-dot','.tab-done-badge','marker-end="url(#mf-arrow-','orient="auto"'])
    assert.ok(html.includes(selector),selector)
  const render=html.slice(html.indexOf('function renderAll('),html.indexOf('let hiddenSnapDirty'))
  assert.match(render,/trackChanges\(\);\s*renderChrome\(\);/)
  assert.doesNotMatch(html,/tab-fx|mfTabSweep|mfTabGlow/)
  assert.match(html,/\.edge-curve\.data-flow\s*\{[^}]*animation:none/)
  const tabs=html.slice(html.indexOf('function paintTabs('),html.indexOf('function applyTabActivity('))
  assert.doesNotMatch(tabs,/run-orbit|dot working/)
})

test('nested activity excludes resources and offline sessions and groups native descendants without cycles',()=>{
  const root={id:'root',host:'mac',orcaSessionId:'s',liveState:'done',messageQueue:[{}]}
  const page={id:'p',nodes:[root,
    {id:'middle',parentId:'root',orcaSessionId:'mid',liveState:'done'},
    {id:'step',parentId:'middle',planStepState:'sending'},
    {id:'busy',parentId:'middle'},
    {id:'off',parentId:'root',host:'offline',liveState:'working'},
    {id:'doc',parentId:'root',kind:'resource',liveState:'working'}]}
  const c=vm.createContext({ui:{snap:{pages:[page]},busyNodes:new Set(['busy'])},activePage:()=>page,
    findHostMeta:id=>({online:id!=='offline'})})
  loadTaskStatus(c)
  vm.runInContext(fs.readFileSync(new URL('../mindflow-ui/desk.js',import.meta.url),'utf8'),c)
  assert.equal(c.activity(root),'等待子任务 · 2 · 队列1')
  const item={editKey:'page:p'}
  const rows=page.nodes.slice(0,4).map(node=>({page,item,node}))
  rows.push({page,item,node:{orcaSessionId:'native',liveState:'working'},session:{parentSessionId:'mid'},unlinked:true})
  const trees=Array.from(c.notificationTrees(rows))
  assert.equal(trees.length,1)
  assert.equal(trees[0].length,5)
  root.parentId='middle'
  assert.equal(c.runningDescendants(page,root).length,2)
  assert.equal(Array.from(c.notificationTrees(rows)).length,1)
})

test('inspector summary toggles the optional relations grid and persists across surfaces',()=>{
  for (const file of ['mindflow-hub/public/index.html','context-dock-plugin/src/editor.html']) {
    const html=fs.readFileSync(new URL('../'+file,import.meta.url),'utf8')
    for (const token of ['insMetaOpen: false','mindflow_ins_meta_open_v1','data-action="toggle-ins-meta"',
      'aria-expanded="${ui.insMetaOpen}"','const rows = !ui.insMetaOpen','saveInsMetaOpen(!ui.insMetaOpen)',
      'storage.set(insMetaKey','localStorage.setItem(insMetaKey','class="ins-meta-grid"']) assert.ok(html.includes(token),token)
  }
})

test('notification previews keep the parent summary and prioritize at most two actionable children',()=>{
  const ui={expandedNotifGroups:new Set()}
  const c=vm.createContext({ui,esc:String,ICONS:{close:'×'}})
  vm.runInContext(fs.readFileSync(new URL('../mindflow-ui/desk.js',import.meta.url),'utf8'),c)
  c.syncNotificationUi=()=>{}
  const row={node:{title:'开题报告撰写总控',lastAssistantMessage:'已完成\n终审',model:'GPT-6.3-Astra'}}
  const children=Array.from({length:7},(_,i)=>({node:{id:'n'+i,title:'子代理'+i,model:'Gemini 4 Carbon'}}))
  const hit={row,key:'tree:p:n',members:[row,...children],kind:'finished'}
  const html=c.renderNotifRowHtml(hit)
  assert.match(html,/Astra 6.3.*已完成 终审.*toggle-notif-group.*已完成 7 个子代理/s)
  assert.doesNotMatch(html,/notif-member|协同 8 节点/)
  c.toggleNotifGroup(hit.key)
  const expanded=c.renderNotifRowHtml(hit)
  assert.equal(expanded.match(/class="notif-member"/g).length,7)
  assert.equal(expanded.match(/title="Gemini 4 Carbon">Carbon/g).length,7)
  assert.doesNotMatch(expanded,/✓|已就绪/)
  assert.match(expanded,/收起子代理明细（共 7 个）/)
  c.toggleNotifGroup(hit.key)
  hit.kind='running'
  hit.members=hit.members.slice(0,5)
  children[3].node.id='n_run'
  children[3].running=true
  const running=c.renderNotifRowHtml(hit)
  assert.match(running,/data-member-id="n_run".*另有 3 个已完成子代理/s)
  assert.equal(running.match(/class="notif-member"/g).length,1)
  children[0].running=true
  children[1].plan={failed:1}
  assert.match(c.renderNotifRowHtml(hit),/data-member-id="n1".*需处理.*data-member-id="n0".*展开其余 1 个运行中 · 1 个已完成/s)
  hit.kind='finished'
  hit.failed=true
  children[0].running=children[3].running=false
  assert.match(c.renderNotifRowHtml(hit),/data-member-id="n1".*需处理.*另有 3 个已完成子代理/s)
  assert.equal(c.notifMicroModel({model:'Antigravity · Claude Sonnet 4.6'}),'Sonnet 4.6')
})

test('legacy drawer counts and draggable indexes use the same cleaned outputs',async()=>{
  const {cleanNodeOutputs}=await import('../mindflow-hub/context.mjs')
  const page={nodes:[{id:'p',outputs:[
    {title:'draft.xml',filePath:'/a/draft.xml'},
    {title:'result.md',filePath:'/outputs/new/result.md'},
    {title:'draft.xml',filePath:'/a//draft.xml'},
    {title:'文稿',filePath:'/b/doc.md'},
    {title:'result.md',filePath:'/outputs/old/result.md'}
  ]}]}
  const node=page.nodes[0], listeners={}
  const pill={dataset:{nodeId:'p',outIdx:'1'},addEventListener:(event,fn)=>listeners[event]=fn}
  const ctx=vm.createContext({cleanNodeOutputs,node,page,ui:{expandedOutputs:new Set()},esc:String,ICONS:{},
    byId:()=>({querySelectorAll:()=>[pill]}),document:{body:{classList:{add(){}}}}})
  const read=name=>fs.readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
  const src=read('workspace'), canvas=read('canvas')
  vm.runInContext(src.slice(src.indexOf('  function renderOutputRail'),src.indexOf('  function showTaskDetails')),ctx)
  const html=ctx.renderOutputRail(node,cleanNodeOutputs(node.outputs))
  assert.match(html,/产出 · 2/)
  assert.equal(html.match(/class="out-pill"/g).length,2)
  assert.doesNotMatch(html,/result\.md/)
  const start=canvas.indexOf('  function bindOutputs(')
  vm.runInContext(canvas.slice(start,canvas.indexOf('\n  }',start)+4),ctx)
  ctx.bindOutputs(page)
  let payload
  listeners.dragstart({dataTransfer:{setData:(_,json)=>payload=JSON.parse(json)}})
  assert.equal(payload.filePath,'/b/doc.md')
})

test('task panel filters by host, adapts effort and never spawns a duplicate card',async()=>{
  const page={id:'p',nodes:[]},calls=[],noop=()=>{}
  const ui={snap:{pages:[page]},busyNodes:new Set()}
  const c=vm.createContext({ui,effortLabels:{low:'Low',high:'High',max:'Max'},cleanNodeOutputs:()=>[],draftKey:noop,storeDraft:noop,renderAll:noop,locateTask:noop,pendingNodeEdits:new Map(),pendingNodeCreates:new Map(),
    callHub:async(name,input)=>{calls.push(input.op||name);return name==='mindflow.spawnSubagent'?{snapshot:ui.snap}:ui.snap},
    requestHub:async name=>{calls.push(name);return ui.snap}})
  const runtime=fs.readFileSync(new URL('../mindflow-ui/runtime.js',import.meta.url),'utf8')
  Object.assign(c,{setTimeout,clearTimeout})
  vm.runInContext(runtime.slice(runtime.indexOf('  const dispatchTimers'),runtime.indexOf('  function showToast')),c)
  loadChatPolicy(c)
  vm.runInContext(fs.readFileSync(new URL('../mindflow-ui/tasks.js',import.meta.url),'utf8'),c)
  const models=[{value:'a'},{value:'b',efforts:['low','high'],defaultEffort:'high'}]
  const {selected}=c.taskModelOptions({modelKeys:['b']},models,'a')
  assert.equal(selected,models[1])
  assert.equal(c.taskEffortOptions(selected,'max').selected,'high')
  assert.equal(c.taskEffortOptions(selected,'low').selected,'low')
  const fields={agent:'codex',model:'a',prompt:'执行'}
  for (const agent of ['codex-native','codex-desktop']) {
    await c.createTask(page,null,null,{...fields,agent},true)
    await c.createTask(page,{id:'parent',agent},null,fields,true)
  }
  assert.equal(page.nodes.length,0)
  assert.equal(calls.length,0)
  const pending=c.createTask(page,{id:'parent'},null,fields,true)
  assert.equal(page.nodes.length,1)
  await pending
  await c.createTask(page,null,{id:'doc'},fields,true)
  assert.deepEqual(calls,['mindflow.spawnSubagent','addNode','linkResource','mindflow.runNode'])
  const html=fs.readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
  for (const anchor of ['openDownstreamAt','data-drop-choice="agent"','data-drop-choice="resource"','create-from-resource','task-host','task-model','task-effort','mf-form','mf-danger-btn','mf-foot','mf-dropzone','mf-action-pill']) assert.ok(html.includes(anchor),anchor)
})

test('Hub connection modal blocks offline workspaces, allows local fallback and closes on recovery',()=>{
  const source=fs.readFileSync(new URL('../mindflow-ui/actions.js',import.meta.url),'utf8')
  const settings={},overlay={querySelector:()=>settings,showModal(){this.open=true},close(){this.open=false}}
  const ui={snap:{remoteUnavailable:true,hubMode:'remote-bridged'}}
  const c=vm.createContext({ui,closeDropCreate(){},isOrcaFrame:false,byId:id=>id==='sync-note'?overlay:{}})
  vm.runInContext(source.slice(source.indexOf('  function syncConnectionOverlay'),source.indexOf('  function renderAll')),c)
  c.syncConnectionOverlay()
  assert.equal(overlay.hidden,false)
  assert.equal(settings.hidden,false)
  ui.snap={};ui.hubDisconnected=true
  c.syncConnectionOverlay()
  assert.equal(settings.hidden,true)
  ui.hubDisconnected=false
  c.syncConnectionOverlay()
  assert.ok(overlay.hidden && !overlay.open)
  assert.match(source,/retry-hub-connect.*reloadSnapshot\(true\)/)
  assert.match(source,/offline \? 1800/)
})

test('pending questions take precedence over done and ignore restores normal state',()=>{
  const source=fs.readFileSync(new URL('../mindflow-ui/navigation.js',import.meta.url),'utf8')
  const node={id:'n',orcaSessionId:'s',liveState:'done',hasPendingQuestion:true,pendingQuestionKey:'s:34'}
  const page={id:'p',nodes:[node]},ui={busyNodes:new Set()}
  const c=vm.createContext({ui,activePage:()=>page,renderAll(){},findHostMeta:()=>({online:true})})
  vm.runInContext(source.slice(0,source.indexOf('  function locateTask')),c)
  vm.runInContext(fs.readFileSync(new URL('../mindflow-ui/questions.js',import.meta.url),'utf8'),c)
  assert.equal(c.activity(node),'待确认')
  assert.equal(c.quotedAnswers([{title:'选择'},{title:'补充'}],[['甲','乙'],['自定义']]),'> 选择\n\n甲、乙\n\n> 补充\n\n自定义')
  const card={replaceChildren(){}}
  c.hideQuestion(card,{id:'call_test'},node.pendingQuestionKey)
  assert.ok(card.hidden)
  assert.equal(c.activity(node),'已完成')
})

test('question card submits a choice directly, bypassing queue and hiding before acknowledgement',()=>{
  const node={id:'n',orcaSessionId:'s'},page={id:'p',nodes:[node]}
  const option=()=>({classList:{toggle(){}},firstElementChild:{},setAttribute(){}})
  const field={},rows=[option(),option(),option()],close={},submit={}
  const section={querySelector:()=>field,querySelectorAll:()=>rows}
  const card={hidden:true,dataset:{},replaceChildren(){},querySelectorAll:()=>[section],
    querySelector:sel=>sel==='.question-submit'?submit:close}
  const sent=[]
  const c=vm.createContext({ui:{inspectorNodeId:'n'},activePage:()=>page,byId:()=>card,
    dismissedQuestions:new Set(),esc:String,markdown:{renderInline:String},renderAll(){},optimisticSends:new Map(),
    getNodeOptimisticSends:()=>[],dispatchOptimisticSend:entry=>sent.push([entry.text,entry.steer,card.hidden])})
  loadChatPolicy(c)
  vm.runInContext(fs.readFileSync(new URL('../mindflow-ui/questions.js',import.meta.url),'utf8'),c)
  const questions=[{title:'选一个',options:[{label:'甲'},{label:'乙'}]}]
  c.renderPendingQuestion(page,node,{state:'working',pendingQuestion:{id:'a',ordinal:34,questions}})
  assert.match(card.innerHTML,/1<\/i>甲.*2<\/i>乙[\s\S]*自定义回复/)
  rows[1].onclick()
  submit.onclick()
  c.renderPendingQuestion(page,node,{state:'done',pendingQuestion:{id:'b',ordinal:55,questions}})
  field.value='自己的回答'
  field.oninput()
  submit.onclick()
  assert.deepEqual(sent,[['> 选一个\n\n乙',true,true],['> 选一个\n\n自己的回答',true,true]])
})

test('canvas draws duties and resource captions but no fallback model labels',async()=>{
  const {resolveNodeDuty}=await import('../mindflow-hub/team.mjs')
  const source=fs.readFileSync(new URL('../mindflow-ui/edges.js',import.meta.url),'utf8')
  const svg={children:[]},box={getBoundingClientRect:()=>({left:0,top:0,width:100,height:50})}
  box.querySelectorAll=()=>['p','c','doc'].map(nodeId=>({...box,dataset:{nodeId}}))
  const child={id:'c',parentId:'p',title:'CodingAgent',model:'GPT-6.3-Astra'}
  const c=vm.createContext({ui:{busyNodes:new Set()},draggingTask:false,byId:id=>id==='edges-static-layer'?svg:box,
    activePage:()=>({id:'p0',nodes:[child]}),resolveSelectedNodeInPage:()=>null,resolveNodeDuty,esc:String,frozenLink:null,
    resourceLayout:()=>({edges:[{id:'doc',parentId:'p',task:{id:'p'},r:{id:'doc'},direction:'downstream',label:'输出 → 飞书文档'}]})})
  const resources=fs.readFileSync(new URL('../mindflow-ui/resources.js',import.meta.url),'utf8')
  loadTaskStatus(c)
  c.findHostMeta=()=>({online:true})
  vm.runInContext(resources.slice(resources.indexOf('  function disconnectAttrs'),resources.indexOf('  function relationLabel'))+source,c)
  c.drawEdges()
  assert.match(svg.innerHTML,/>代码<.*输出 → 飞书文档/s)
  assert.match(svg.innerHTML,/data-action="unlink-parent" data-page-id="p0" data-node-id="c"/)
  child.planStepId='step'
  c.drawEdges()
  assert.doesNotMatch(svg.innerHTML,/unlink-parent/)
  delete child.planStepId
  child.duty='绘图'
  c.drawEdges()
  assert.match(svg.innerHTML,/>绘图</)
  child.title='助手'
  child.duty=''
  c.drawEdges()
  assert.doesNotMatch(svg.innerHTML,/GPT|Astra|class="edge-above-label .*duty"/)
  assert.match(svg.innerHTML,/输出 → 飞书文档/)
})

test('overview includes whole active trees, drops stale siblings and isolates workspace offsets',()=>{
  const now=1700000000000,old=now-10800000
  const page=(id,nodes)=>({id,title:id,nodes:nodes.map(n=>({createdAt:old,...n}))})
  const a=page('A',[{id:'root',offset:{x:600,y:400}},{id:'child',parentId:'root'},
    {id:'live',parentId:'child',liveState:'working',upstreamIds:['doc']},
    {id:'idle',parentId:'root',downstreamIds:['doc']},{id:'stale'},
    {id:'doc',kind:'resource',freePosition:true,offset:{x:-80,y:0}},{id:'extra',kind:'resource'}])
  const b=page('B',[{id:'recent',orcaSessionId:'s'}])
  const stale=page('C',[{id:'old',liveState:'done'}])
  const snapshot={pages:[stale,a,b],tabOrders:{'items:custom':['page:C','page:A','page:B']},orcaSessions:[{orcaSessionId:'s',lastActivityAt:now-1200000}]}
  const {context:c}=panel()
  loadTaskStatus(c)
  c.esc=String
  for (const name of ['desk','overview']) vm.runInContext(fs.readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8'),c)
  const parts=c.collectActiveOverviewPartitions(snapshot,now)
  assert.deepEqual(Array.from(parts,p=>p.page.id),['A','B'])
  assert.deepEqual([...parts[0].activeNodesSet].sort(),['child','idle','live','root'])
  assert.deepEqual(parts[0].attachedResources.map(n=>n.id),['doc'])
  assert.ok(c.overviewPage(parts[0]).nodes.every(n=>!n.offset && !n.freePosition))
  assert.equal(a.nodes[0].offset.x,600)
  assert.match(c.partitionHtml(parts[0],'tree'),/overview-partition.*data-page-id="A"[\s\S]*partition-badge[\s\S]*进入画布[\s\S]*partition-frame">tree/)
  assert.equal(c.collectActiveOverviewPartitions(snapshot,now+2400001).length,1)
  stale.nodes[0].messageQueue=[{}]
  stale.nodes[0].queuePaused=true
  const paused=c.collectActiveOverviewPartitions(snapshot,now).find(part=>part.page.id==='C')
  assert.ok(paused && !paused.hasLive)
  stale.nodes[0].queuePaused=false
  const pinned=[]
  c.pinOverviewParts(parts,pinned)
  const awakened=c.collectActiveOverviewPartitions(snapshot,now)
  assert.deepEqual(Array.from(awakened,p=>p.page.id),['C','A','B'])
  assert.deepEqual(Array.from(c.pinOverviewParts(awakened,pinned),p=>p.page.id),['A','B','C'])
  a.nodes[2].liveState='done'
  a.nodes[2].updatedAt=now-1000
  a.nodes[4].liveState='working'
  b.nodes[0].liveState='working'
  const flipped=c.pinOverviewParts(c.collectActiveOverviewPartitions(snapshot,now),pinned)
  assert.deepEqual(Array.from(flipped,p=>p.page.id),['A','B','C'])
  assert.deepEqual(Array.from(flipped[0].roots,n=>n.id),['root','stale'])
  assert.ok(flipped[0].hasLive)
  stale.nodes[0].messageQueue=[]
  stale.nodes[0].hasPendingQuestion=true
  stale.nodes[0].pendingQuestionKey='q'
  assert.equal(c.collectActiveOverviewPartitions(snapshot,now).length,3)
  assert.equal(c.collectActiveOverviewPartitions(snapshot,now,{dismissed:new Set(['q'])}).length,2)
})

test('overview aligns chat ownership without exiting until a normal project is selected',async()=>{
  const {context:c}=panel()
  const ui=c.ui
  Object.assign(ui,{activeOverview:true,viewPageId:'a',inspectorOpen:false})
  for (const p of ui.snap.pages) p.nodes=[{id:'node-'+p.id}]
  Object.assign(c,{cancelLinkMode(){},closeDropCreate(){},savePersistedNavState(){},sessionIntent:0,currentNotifItems:[],
    document:{getElementById:()=>({classList:{remove(){}}})},mobileMedia:{matches:true},highlightSelectedNodeDomOnly(){},refreshInspectorChat(){}})
  vm.runInContext(fs.readFileSync(new URL('../mindflow-ui/overview.js',import.meta.url),'utf8'),c)
  const chat=fs.readFileSync(new URL('../mindflow-ui/chat.js',import.meta.url),'utf8')
  vm.runInContext(chat.slice(chat.indexOf('  async function openNodeChat'),chat.indexOf('  function closeInspector')),c)
  await c.openNodeChat('node-b')
  assert.equal(c.activePage().id,'b')
  assert.equal(ui.activeOverview,true)
  c.openProject({page:c.activePage()})
  assert.equal(ui.activeOverview,false)
  assert.equal(c.activePage().id,'b')
})

test('edge drag updates only adjacent paths from cached local rectangles',()=>{
  const attributes=()=>({setAttribute(k,v){this[k]=v}})
  const nodes=['a','b','c'].map((id,i)=>({id,parentId:i?['a','b'][i-1]:null}))
  let reads=0
  const cards=nodes.map(({id},i)=>({dataset:{nodeId:id},getBoundingClientRect(){reads++;return {left:i*200,top:0,width:100,height:50}}}))
  const layer={children:Array.from({length:4},attributes)},elements={'edges-static-layer':layer,
    'canvas-plane':{getBoundingClientRect:()=>({left:0,top:0})},'trees-root':{querySelectorAll:()=>cards}}
  const c=vm.createContext({byId:id=>elements[id],ui:{busyNodes:new Set()},activePage:()=>({nodes}),resolveSelectedNodeInPage:()=>null,
    draggingTask:false,resourceLayout:()=>({edges:[]}),resolveNodeDuty:()=> '代码',esc:String,frozenLink:null})
  loadTaskStatus(c)
  c.findHostMeta=()=>({online:true})
  vm.runInContext(fs.readFileSync(new URL('../mindflow-ui/edges.js',import.meta.url),'utf8'),c)
  c.drawEdges()
  for(let i=1;i<=30;i++) c.moveCardEdges(cards[0],i,0)
  assert.equal(reads,3)
  assert.match(layer.children[0].d,/^M 130 25 .*200 25$/)
  assert.equal(layer.children[1].x,67)
  assert.equal(layer.children[2].d,undefined)
})

test('endpoint menu combines device overrides, the Hub and SSH without inventing connectivity',async()=>{
  const {serverStatus}=await import('../mindflow-hub/context.mjs')
  const read=file=>fs.readFileSync(new URL('../mindflow-ui/'+file,import.meta.url),'utf8')
  const snap={catalog:{hosts:[{id:'auto'},{id:'mac',label:'MacBook Pro',online:true},{id:'mini',label:'Mac Mini',online:false}]},
    hubMode:'standalone',hubHostname:'shared-hub',deployTargets:[
      {id:'t',transport:'device',name:'Mac Mini',deviceId:'mini',deployPath:'/app'},
      {id:'external',name:'测试机',transport:'ssh',sshTarget:'user@host'}]}
  const c=vm.createContext({URL,serverStatus,stripLeadingEmoji:String,ui:{snap},esc:String,ICONS:{serverBadge:'badge',serverMark:'mark'}})
  vm.runInContext(read('deploy.js')+read('resources.js').split('  async function resourceMutation')[0],c)
  const targets=c.resolveDeployTargets(snap)
  assert.deepEqual(Array.from(targets,t=>t.name+' '+t.status),['MacBook Pro 在线','Mac Mini 离线','Hub 主机 在线','测试机 已配置'])
  const server={...targets[1],kind:'resource',resourceType:'server',title:'Mac Mini'}
  const layout=c.resourceLayout({nodes:[server,{id:'task',downstreamIds:['t']}]})
  assert.equal(layout.edges[0].label,'部署 → Mac Mini')
  assert.match(layout.positions.get('task').downstream[0],/kind-server.*mark.*离线.*\/app/s)
  vm.runInContext(read('bots.js'),c)
  snap.botTargets=[{id:'b',name:'研发群',mode:'webhook',maskedToken:'••••abcd',status:'ready',notifyOnDone:true,hookToken:'mock_private_abcd'}]
  const bot={kind:'resource',resourceType:'feishu-bot',id:'r',botId:'b',title:'研发群'}
  const notifications=c.resourceLayout({nodes:[bot,{id:'task',downstreamIds:['r']}]})
  assert.equal(notifications.edges[0].label,'通知 → 研发群')
  const card=notifications.positions.get('task').downstream[0]
  assert.match(card,/kind-feishu-bot.*已就绪.*完成自动推送.*••••abcd/s)
  assert.doesNotMatch(card+c.botChoices(),/mock_private|class="link-port"/)
  assert.doesNotMatch(read('shell.html'),/work-tools|server-dock|work-hint/)
  assert.match(read('shell.html'),/class="zoom-hud">\s*<button[^>]+data-action="add-root-task"/)
  assert.match(read('canvas.js'),/class="in-port"/)
  snap.hubConfig={hubUrl:'https://host:18960'}
  assert.equal(c.resolveDeployTargets(snap).length,3)
  snap.hubMode='local'
  snap.hubConfig.enabled=false
  snap.catalog.hosts.push({id:'env:design',kind:'environment',label:'设计环境',online:true},
    {id:'placeholder',kind:'placeholder',online:true},{id:'mac',label:'MacBook Pro',online:true})
  assert.equal(c.deviceSummary(snap,snap.hubConfig).online,1)
  assert.equal(c.resolveDeployTargets(snap).some(t=>t.transport==='hub'),false)
  snap.hubMode='standalone'
  snap.deployTargets.push({id:'custom',transport:'hub',deviceId:'shared-hub',name:'制作中心'})
  const configured=c.resolveDeployTargets(snap).filter(t=>t.transport==='hub')
  assert.deepEqual(Array.from(configured,t=>t.name),['制作中心'])
})

test('bot input and task output toggle only downstream, shared cards retain their first owner or free coordinates',async()=>{
  const {mutateResources}=await import('../mindflow-hub/team.mjs')
  const read=name=>fs.readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
  const bot={id:'bot',name:'进度群'}
  const sink={id:'r',kind:'resource',resourceType:'feishu-bot',botId:bot.id,title:bot.name}
  const page={id:'p',nodes:[{id:'a'},{id:'b'},sink]}
  const calls=[]
  const context=vm.createContext({ui:{snap:{botTargets:[bot],pages:[page]}},activePage:()=>page,
    cancelLinkMode(){},esc:String,ICONS:{},showToast(){},renderAll(){},
    async callHub(name,data){
      calls.push([data.op,data.taskId,data.resourceId,data.direction])
      mutateResources(page,data.op,data,null,null,[],[bot])
      return context.ui.snap
    }})
  const canvas=read('canvas')
  loadChatPolicy(context)
  vm.runInContext(read('bots')+read('resources').split('  async function inspectResource')[0]+
    canvas.slice(canvas.indexOf('  async function finishManualLink'),canvas.indexOf('  async function unlinkNodeParent')),context)
  await context.finishManualLink('r','b','p',true)
  const before=context.resourceLayout(page).positions.get('b').downstream[0]
  assert.match(before,/class="in-port"/)
  assert.match(before,/class="unlink-port"/)
  await context.finishManualLink('a','r','p',false)
  const shared=context.resourceLayout(page)
  assert.equal(shared.edges.length,2)
  assert.equal(shared.free,'')
  assert.match(shared.positions.get('b').downstream[0],/class="unlink-port" data-action="open-resource-unlink-menu"/)
  assert.equal(context.botImpact('bot'),'共享配置 · 影响 2 个任务')
  await context.finishManualLink('r','a','p',true)
  assert.equal(context.botImpact('bot'),'共享配置 · 影响 1 个任务')
  Object.assign(sink,{freePosition:true,offset:{x:12,y:24}})
  assert.match(context.resourceLayout(page).free,/free-resource.*translate\(12px,24px\)/s)
  await context.finishManualLink('b','r','p',false)
  assert.deepEqual(calls,[['linkResource','b','r','downstream'],['linkResource','a','r','downstream'],
    ['unlinkResource','a','r','downstream'],['unlinkResource','b','r','downstream']])
})

test('endpoint menus align two-line actions and route saved, empty and upstream choices',()=>{
  const events=[],page={id:'p'},task={id:'task'},offset={x:43,y:65}
  const record=action=>(...args)=>events.push([action,...args])
  const env=vm.createContext({
    clientLocal:s=>s.local,clientUI:{bind:record('client')},ICONS:{flow:'flow',hzpj:'hzpj',spark:'spark',serverBadge:'server',botBadge:'bot',feishu:'doc',paperclip:'file',plus:'plus',chevRight:'right'},
    esc:s=>String(s).replaceAll('<','&lt;'),resolveDeployTargets:s=>s.targets,botLabel:()=> '已就绪',
    openHzpj:record('hzpj'),openTaskModal:record('task'),openResourceModal:record('resource'),placeBot:record('bot'),
    placeServer:record('server'),editDeployTarget:record('editServer'),editBot:record('editBot'),
    byId:()=>({addEventListener(){}}),document:{addEventListener(){}},window:{addEventListener(){}}
  })
  // Keep the real picker and its Dashboard dependencies out of the menu harness.
  const hzpj=fs.readFileSync(new URL('../mindflow-ui/hzpj.js',import.meta.url),'utf8')
  env.hzpjUsage=vm.runInNewContext(hzpj+'\nhzpjUsage')
  loadChatPolicy(env)
  vm.runInContext(fs.readFileSync(new URL('../mindflow-ui/endpoints.js',import.meta.url),'utf8'),env)
  const snap={targets:[],botTargets:[]}
  const menu=(src,input=false)=>env.endpointRows(src,input,offset,snap)
  function verify(rows,titles) {
    assert.deepEqual(Array.from(rows,r=>r.title),titles)
    for(const row of rows) {
      const html=env.dropRow(row)
      assert.match(html,/<button type="button".*<span class="mf-symbol[^"]*">[^<]+<\/span>.*class="drop-copy"[^>]*>[^<]+<small>[^<]+<\/small>/s)
      assert.equal(html.includes('class="drop-chev"'),!!row.items)
      assert.doesNotMatch(html,/section|bot-chip|server-chip|undefined|mock_private|<script>/)
    }
  }
  snap.local=true
  const local=menu(task)
  assert.equal(local[4].title,'连接 MindFlow 客户端')
  local[4].select(page)
  assert.deepEqual(events.pop(),['client',page,task,offset])
  assert.ok(!menu(task,true).some(r=>r.title.includes('客户端')))
  snap.local=false
  const empty=menu(task)
  verify(empty,['新建下游 Agent','绑定部署服务器','绑定飞书机器人通知','连接 HZPJ 项目','连接飞书文档 / GitHub 仓库'])
  assert.ok(empty.every(row=>!row.items))
  empty[1].select(page)
  empty[2].select(page)
  menu(null)[2].select(page)
  assert.equal(events[0][3].direction,'downstream')
  assert.equal(events[1][2].taskId,task.id)
  assert.equal(events[2][2].offset,offset)
  const target={id:'mini',name:'Mac Mini',status:'在线',sshTarget:'user@mac',deployPath:'/opt/apps'}
  const bot={id:'b',name:'飞鸡',mode:'webhook',notifyOnDone:true,maskedToken:'••••abcd',hookToken:'mock_private'}
  snap.targets.push(target)
  snap.botTargets.push(bot)
  const [,servers,bots]=menu(task)
  assert.equal(servers.detail,'Mac Mini')
  assert.equal(bots.detail,'飞鸡 · 完成自动推送')
  verify(servers.items,['Mac Mini','新增 SSH 服务器'])
  verify(bots.items,['飞鸡','新增飞书机器人'])
  assert.match(servers.items[0].detail,/在线 · user@mac · \/opt\/apps/)
  assert.match(bots.items[0].detail,/已就绪 · Webhook ••••abcd/)
  servers.items[0].edit(page)
  bots.items[0].edit(page)
  bots.items[0].select(page)
  assert.deepEqual(events[3],['editServer',target])
  assert.equal(events[4][2].taskId,'task')
  assert.deepEqual(events[5],['bot',page,'b','task',null])
  const up=menu(task,true),blank=menu(null)
  assert.equal(empty[3].detail,'可按指令更新事项、提交交付物')
  assert.match(up[2].detail,/只读/)
  assert.doesNotMatch(blank[3].detail,/只读|更新/)
  verify(up,['添加上游输入资料','上游环境参考服务器','添加 HZPJ 项目'])
  verify(blank,['新建 AI 根任务','添加输入资料','放置飞书机器人','添加 HZPJ 项目'])
  up[1].items[0].select(page)
  blank[2].items[0].select(page)
  assert.deepEqual(events[6],['server',page,target,'task',null,'upstream'])
  assert.deepEqual(events[7],['bot',page,'b',null,offset])
  for (const [row,direction,id] of [[empty[3],'downstream','task'],[up[2],'upstream','task'],[blank[3],'upstream',undefined]]) {
    row.select(page)
    const [action,owner,params]=events.at(-1)
    assert.equal(action,'hzpj')
    assert.equal(owner,page)
    assert.deepEqual({...params},{direction,taskId:id,offset})
  }
  snap.botTargets.push({...bot,id:'c',name:'<script>'})
  assert.equal(menu(task)[2].detail,'飞鸡 等 2 个已配机器人')
  verify(menu(task)[2].items,['飞鸡','<script>','新增飞书机器人'])
})

test('stop controls follow the running owner, pending attachments, relay and plan state',()=>{
  const node={id:'n',orcaSessionId:'s',sessionHost:'online',host:'offline',liveState:'working'}
  const page={nodes:[node]}, ui={snap:{plans:[{id:'p',state:'running'}]},inspectorNodeId:'n',busyNodes:new Set(),stoppingNodes:new Set()}
  const stop={dataset:{}}, send={dataset:{}}, steer={dataset:{available:'true'}}
  const elements={'ins-stop-btn':stop,'ins-send-btn':send,'ins-steer-btn':steer,'ins-messages':{querySelector:()=>null}}
  const composer={value:'',dataset:{}}, images=[]
  const ctx=vm.createContext({ui,composer,pendingImages:()=>images,activePage:()=>page,byId:id=>elements[id],
    findHostMeta:id=>({online:id==='online'}),ICONS:{spinner:'waiting',stop:'square'}})
  loadTaskStatus(ctx)
  const source=fs.readFileSync(new URL('../mindflow-ui/navigation.js',import.meta.url),'utf8')
  loadChatPolicy(ctx)
  vm.runInContext(source.slice(source.indexOf('  function isNodeStoppable'),source.indexOf('  composer.oninput')),ctx)
  const check=(...visible)=>{
    ctx.updateSendAvailability()
    assert.deepEqual([stop,steer,send].map(el=>!el.hidden),visible)
  }
  check(true,false,false)
  images.push({localPath:'/file'})
  check(true,true,true)
  steer.dataset.available='false'
  ui.stoppingNodes.add(node.id)
  check(true,false,true)
  assert.equal(stop.disabled,true)
  assert.equal(stop.innerHTML,'waiting')
  assert.equal(images.length,1)
  ui.stoppingNodes.clear()
  node.liveState='done'
  check(false,false,true)
  node.planId='p'
  check(true,false,false)
  ui.snap.plans[0].state='paused'
  check(false,false,true)
  ui.snap.remoteUnavailable=true
  ui.snap.plans[0].state='running'
  check(false,false,true)
})

test('readChat updates the owner, counters, stop control and canvas in one pass, including overview switches',()=>{
  const source=fs.readFileSync(new URL('../mindflow-ui/chat.js',import.meta.url),'utf8')
  const node={id:'n',orcaSessionId:'s',liveState:'done'}
  const page={id:'p',nodes:[node],runningCount:0}
  const ui={snap:{pages:[page],totalRunning:0,orcaSessions:[{orcaSessionId:'s',state:'done'}],
    hubMode:'remote-bridged',hubConfig:{enabled:true}},activeOverview:true,viewPageId:'other',busyNodes:new Set()}
  const optimistic=[],calls=[]
  const ctx=vm.createContext({ui,getNodeOptimisticSends:()=>optimistic,
    showTaskDetails:(p,n)=>calls.push(['detail',p.id,n.liveState]),trackChanges:()=>calls.push('notifications'),
    renderChrome:()=>calls.push('tabs'),renderWorkflowTrees:force=>calls.push(['trees',force])})
  vm.runInContext(source.slice(source.indexOf('  function acceptChatSnapshot'),source.indexOf('  function mergeHistory')),ctx)
  for (const state of ['working','waiting','done']) {
    calls.length=0
    assert.equal(ctx.syncChatState(page,node,state),state)
    assert.equal(ui.snap.orcaSessions[0].state,state)
    assert.equal(page.runningCount,state==='done'?0:1)
    assert.equal(ui.snap.totalRunning,page.runningCount)
    assert.deepEqual(calls,[['detail','p',state],'notifications','tabs',['trees',false]])
  }
  ui.busyNodes.add(node.id)
  assert.equal(ctx.syncChatState(page,node,'done'),'working')
  ui.busyNodes.clear()
  optimistic.push({state:'sent',sentAt:Date.now()})
  assert.equal(ctx.syncChatState(page,node,'done'),'working')
  optimistic[0].sentAt-=5000
  assert.equal(ctx.syncChatState(page,node,'done'),'done')
  const next={pages:[page,{id:'other'}]}
  ctx.acceptChatSnapshot(next)
  assert.equal(ui.snap,next)
  assert.equal(ui.snap.hubMode,'remote-bridged')
  assert.ok(ui.snap.hubConfig.enabled && ui.activeOverview)
  assert.equal(ui.viewPageId,'other')
})

test('overview edge and shared resource menu unlink only the chosen direction on its owner page',async()=>{
  const {mutateResources}=await import('../mindflow-hub/team.mjs')
  const read=name=>fs.readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
  const r={kind:'resource',resourceType:'feishu',id:'doc',title:'中文写作模范',url:'https://example.invalid/wiki/demo'}
  const a={id:'a',title:'开题报告撰写总控',upstreamIds:['doc']}
  const b={id:'b',title:'联网中文文献搜索',downstreamIds:['doc']}
  const page={id:'research',nodes:[r,a,b]},other={id:'other',nodes:[]}
  const ui={activeOverview:true,overviewPages:[page],snap:{pages:[other,page]},busyNodes:new Set()}
  const box={getBoundingClientRect:()=>({left:0,top:0,width:316,height:100})}
  const panel={querySelectorAll:()=>page.nodes.map(n=>({...box,dataset:{nodeId:n.id}}))}
  const layer={children:[]},els={'edges-static-layer':layer,'canvas-plane':box,'trees-root':{children:[panel]}}
  let click,menu,mutation
  const ctx=vm.createContext({ui,ICONS:{},esc:String,URL,byId:id=>els[id],activePage:()=>other,
    resolveNodeDuty:()=>'',draggingTask:false,frozenLink:null,renderAll(){},runUiTask:fn=>mutation=fn(),
    document:{addEventListener:(_,fn)=>click=fn},openPopMenuAt:(_,key,html)=>menu={key,html},
    async callHub(name,input){
      assert.equal(name,'mindflow.mutate')
      assert.equal(input.pageId,page.id)
      assert.equal(input.op,'unlinkResource')
      mutateResources(page,input.op,input)
      return ui.snap
    }})
  loadTaskStatus(ctx)
  ctx.findHostMeta=()=>({online:true})
  const actions=read('actions')
  vm.runInContext(read('resources').split('  async function inspectResource')[0]+read('edges')+
    actions.slice(actions.indexOf("  document.addEventListener('click', async (ev)"),actions.indexOf('  /* ================= 串行防重入')),ctx)
  const card=ctx.resourceLayout(page).positions.get('a').upstream[0]
  assert.match(card,/class="unlink-port" data-action="open-resource-unlink-menu" data-page-id="research" data-resource-id="doc"/)
  const press=async tag=>{
    const dataset=Object.fromEntries([...tag.matchAll(/data-([a-z-]+)="([^"]+)"/g)].map(([,k,v])=>[k.replace(/-(.)/g,(_,c)=>c.toUpperCase()),v]))
    const target={dataset,closest:q=>q==='[data-action]'?target:null}
    await click({target})
    await mutation
  }
  await press(card.match(/<button[^>]+unlink-port[^>]+>/)[0])
  assert.equal(menu.key,'unlink-res:research:doc')
  assert.match(menu.html,/输入到 → 开题报告撰写总控.*接收输出自 ← 联网中文文献搜索/s)
  ctx.drawEdges()
  const buttons=layer.innerHTML.match(/<button[^>]+edge-unlink[^>]+>/g)
  assert.equal(buttons.length,2)
  for(const [i,direction] of ['upstream','downstream'].entries()){
    const attrs='data-page-id="research" data-task-id="'+[a,b][i].id+'" data-resource-id="doc" data-direction="'+direction+'"'
    assert.ok(buttons[i].includes(attrs) && menu.html.includes(attrs))
  }
  await press(buttons[1])
  assert.deepEqual(a.upstreamIds,['doc'])
  assert.deepEqual(b.downstreamIds,[])
  assert.ok(page.nodes.includes(r))
  assert.match(ctx.resourceLayout(page).positions.get('a').upstream[0],/class="unlink-port" data-action="disconnect-resource"/)
})

test('readChat done to working enables steering and queueing as soon as a draft is typed',()=>{
  const read=name=>fs.readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
  const node={id:'n',host:'mac',orcaSessionId:'sid',liveState:'done'}
  const page={id:'p',nodes:[node]},host={online:true}
  const ui={snap:{pages:[page]},inspectorNodeId:'n',busyNodes:new Set(),stoppingNodes:new Set()}
  const composer={dataset:{},value:''}, steer={dataset:{}}, send={dataset:{},setAttribute(k,v){this[k]=v}}
  const els={'ins-stop-btn':{dataset:{}},'ins-send-btn':send,'ins-steer-btn':steer,'ins-messages':{querySelector:()=>null}}
  const ctx=vm.createContext({ui,composer,activePage:()=>page,byId:id=>els[id],findHostMeta:()=>host,
    ICONS:{stack:'queue'},pendingImages:()=>[],renderChrome(){},renderWorkflowTrees(){},trackChanges(){},
    showTaskDetails:(_,n)=>ctx.renderSendControls(n,host,false,false)})
  loadChatPolicy(ctx)
  loadTaskStatus(ctx)
  for(const [name,start,end] of [['navigation','function isNodeStoppable','composer.oninput'],
    ['workspace','function renderSendControls','function bindInspectorResizer'],
    ['chat','const chatBusy=','function mergeHistory']]){
    const src=read(name)
    vm.runInContext(src.slice(src.indexOf(start),src.indexOf(end)),ctx)
  }
  ctx.syncChatState(page,node,'working')
  assert.equal(steer.hidden,true)
  composer.value='继续'
  ctx.updateSendAvailability()
  assert.equal(steer.hidden,false)
  assert.equal(steer.disabled,false)
  assert.equal(send['aria-label'],'加入待发队列')
  assert.equal(send.innerHTML,'queue')
  assert.equal(send.disabled,false)
})

test('only the owner session drives execution after binding and abandoned dispatches expire',()=>{
  const node={id:'c',host:'old',sessionHost:'mini',orcaSessionId:'s',liveState:'done',planStepState:'running'}
  const page={id:'p',nodes:[node]}
  const ui={snap:{pages:[page]},busyNodes:new Set()}
  const timers=[]
  const c=vm.createContext({ui,activePage:()=>page,findHostMeta:id=>({online:id==='mini'}),
    setTimeout:fn=>timers.push(fn),clearTimeout(){},renderAll(){}})
  loadTaskStatus(c)
  const runtime=fs.readFileSync(new URL('../mindflow-ui/runtime.js',import.meta.url),'utf8')
  vm.runInContext(runtime.slice(runtime.indexOf('  const dispatchTimers'),runtime.indexOf('  function showToast')),c)
  const status=()=>c.cardStatus(node,c.taskHost(node),null,page).state
  assert.equal(status(),'done')
  node.planStepState='sending'
  assert.equal(status(),'done')
  const late=c.beginDispatch(node.id)
  c.beginDispatch(node.id)
  late()
  assert.equal(status(),'working')
  timers.at(-1)()
  assert.equal(status(),'done')
  node.liveState='working'
  assert.equal(status(),'working')
  node.hasPendingQuestion=true
  assert.equal(status(),'pending-question')
  assert.equal(c.executing(node,c.taskHost(node)),true)
  node.liveState='done'
  assert.equal(c.executing(node,c.taskHost(node)),false)
})

test('canvas redraws for question, owner, plan and execution changes; only executing cards animate',()=>{
  const node={id:'n',title:'PaperWriter',host:'offline',sessionHost:'mini',orcaSessionId:'sid',liveState:'done'}
  const page={id:'p',nodes:[node]}, plan={id:'plan',rev:1,state:'paused'}
  const ui={snap:{pages:[page],plans:[plan]},busyNodes:new Set(),expandedInputs:[],expandedOutputs:[]}
  const ctx=vm.createContext({ui,unreadRootIds:()=>new Set(),activePage:()=>page,resolveSelectedNodeInPage:()=>node,cleanNodeOutputs:()=>[],
    ICONS:{},esc:String,stripLeadingEmoji:String,shortNodeModel:()=>'',findHostMeta:id=>({id,label:id,online:id==='mini'})})
  loadTaskStatus(ctx)
  const src=fs.readFileSync(new URL('../mindflow-ui/canvas.js',import.meta.url),'utf8')
  vm.runInContext(src.slice(src.indexOf('  function computeTreeSignature'),src.indexOf('  function isUserEditingInCanvas'))+
    src.slice(src.indexOf('  function renderBranchHtml'),src.indexOf('  function highlightSelectedNodeDomOnly')),ctx)
  let previous
  function check(label,animated) {
    const sig=ctx.computeTreeSignature(page)
    assert.notEqual(sig,previous)
    previous=sig
    const html=ctx.renderBranchHtml(node,new Map(),'',new Map(),page)
    assert.ok(html.includes(label))
    for(const cls of ['beam-clip','run-orbit']) assert.equal(html.includes(cls),animated)
  }
  check('已完成',false)
  node.liveState='failed'
  check('执行失败',false)
  node.liveState='working'
  check('运行中',true)
  node.hasPendingQuestion=true
  check('待确认',true)
  node.liveState='done'
  check('待确认',false)
  Object.assign(node,{hasPendingQuestion:false,sessionHost:'offline',liveState:'working'})
  check('离线',false)
  node.sessionHost='mini'
  check('运行中',true)
  Object.assign(node,{planId:'plan',orcaSessionId:'',liveState:'idle'})
  check('已暂停',false)
  plan.state='running'
  check('运行中',true)
})

test('both shipped pages have parseable inline scripts and an explicit async entry point',()=>{
  for (const file of ['context-dock-plugin/src/editor.html','mindflow-hub/public/index.html']) {
    const html=fs.readFileSync(new URL('../'+file,import.meta.url),'utf8')
    const scripts=[...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    assert.ok(scripts.some(([,code])=>code.includes('async function startMindFlow()')))
    for (const [,code] of scripts) assert.doesNotThrow(()=>new Function(code),file)
  }
})
