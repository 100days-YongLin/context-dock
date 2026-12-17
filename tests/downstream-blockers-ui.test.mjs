import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'

const readUi = name => fs.readFileSync(new URL(`../mindflow-ui/${name}`, import.meta.url), 'utf8')

function createNavContext({ busy = [], unconfirmed = new Set(), plans = [], hosts = [] } = {}) {
  const ui = {
    snap: { catalog: { hosts, models: [], projects: [] }, plans },
    busyNodes: new Set(busy),
    hasUnconfirmedSend: (_page, node) => unconfirmed.has(node.id)
  }
  const ctx = vm.createContext({
    ui,
    document: { getElementById: () => null },
    localStorage: { getItem: () => null },
    findHostMeta: id => hosts.find(h => h.id === id) || { id: id || 'local', label: 'MacBook Pro', online: true },
    activePage: () => null,
    effortRelay: () => false
  })
  vm.runInContext(readUi('navigation.js').split('  function locateTask')[0], ctx)
  return ctx
}

test('downstreamBlockers discovers deep failed/paused descendants, dedupes multi-parent diamonds and duplicate sessions, and handles cycles', () => {
  const ctx = createNavContext({ unconfirmed: new Set(['unconf']) })
  const page = {
    id: 'p1',
    projectHost: 'local',
    nodes: [
      { id: 'root', parentId: null, title: '主控', liveState: 'waiting-children', orcaSessionId: 's-root' },
      { id: 'mid-a', parentId: 'root', title: '研发A', liveState: 'done', orcaSessionId: 's-a' },
      { id: 'mid-b', parentId: 'root', title: '研发B', liveState: 'working', orcaSessionId: 's-b' },
      // Multi-parent diamond deep blocker + cycle back to mid-a
      { id: 'deep-paused', parentId: 'mid-a', extraParentIds: ['mid-b'], title: '后端构建', duty: '代码', sessionBlocked: true, sessionBlockReason: 'conversationOpenElsewhere', orcaSessionId: 's-shared' },
      // Duplicate session binding with same host + sid + reason -> deduped
      { id: 'deep-dup', parentId: 'mid-b', title: '后端构建副本', sessionBlocked: true, sessionBlockReason: 'conversationOpenElsewhere', orcaSessionId: 's-shared' },
      // Deep failed descendant under blocked node
      { id: 'deep-fail', parentId: 'deep-paused', title: '回归测试', duty: '测试验收', liveState: 'failed', lastError: '命令退出码 1', orcaSessionId: 's-fail' },
      // Unconfirmed optimistic send
      { id: 'unconf', parentId: 'mid-a', title: '前端样式', liveState: 'done', orcaSessionId: 's-unconf' },
      // Two distinct unlaunched failed nodes with empty orcaSessionId must NOT be collapsed
      { id: 'cold-fail-1', parentId: 'mid-a', title: '子任务1', liveState: 'failed', orcaSessionId: '' },
      { id: 'cold-fail-2', parentId: 'mid-b', title: '子任务2', liveState: 'failed', orcaSessionId: '' }
    ]
  }
  // Introduce a cycle edge
  page.nodes[1].extraParentIds = ['deep-paused']

  const list = ctx.downstreamBlockers(page, page.nodes[0])
  assert.deepEqual(Array.from(list,x => x.node.id), ['deep-paused', 'unconf', 'cold-fail-1', 'cold-fail-2', 'deep-fail'])
  assert.equal(list[0].depth, 2)
  assert.equal(list[0].reason, '会话被占用 · 已暂停派发')
  assert.equal(list[1].reason, '送达未确认 · 待核对')
  assert.equal(list[4].depth, 3)
  assert.equal(list[4].reason, '执行失败 · 命令执行失败')
})

test('downstreamBlockers ignores healthy working/done nodes, legacy codex, resources, retrying nodes, and stale error/pause flags', () => {
  const ctx = createNavContext({ busy: ['retrying-fail'] })
  const page = {
    id: 'p1',
    projectHost: 'local',
    nodes: [
      { id: 'root', parentId: null, title: '主控', liveState: 'working', orcaSessionId: 's-root' },
      // Healthy working with stale lastError & stale sessionBlockReason
      { id: 'ok-work', parentId: 'root', title: '正常执行中', liveState: 'working', lastError: 'old error', sessionBlocked: false, sessionBlockReason: 'old', orcaSessionId: 's1' },
      // Healthy done with stale lastError & stale queuePaused on empty queue
      { id: 'ok-done', parentId: 'root', title: '已完成', liveState: 'done', lastError: 'stale', queuePaused: true, queueFailure: 'old', messageQueue: [], orcaSessionId: 's2' },
      // Healthy working with normal non-paused non-errored queue
      { id: 'ok-queue', parentId: 'root', title: '正常排队中', liveState: 'working', queuePaused: false, messageQueue: [{ id: 'q1', text: 'next' }], orcaSessionId: 's3' },
      // Failed node currently retrying (in busyNodes)
      { id: 'retrying-fail', parentId: 'root', title: '正在重试', liveState: 'failed', lastError: 'transient', orcaSessionId: 's4' },
      // Legacy codex & resource
      { id: 'legacy', parentId: 'root', title: '旧历史', agent: 'codex-native', liveState: 'failed', sessionBlocked: true },
      { id: 'res', parentId: 'root', kind: 'resource', resourceType: 'file', title: '说明.md' }
    ]
  }
  const list = ctx.downstreamBlockers(page, page.nodes[0])
  assert.equal(list.length,0)
})

test('downstreamBlockers surfaces queue sendError, queuePaused with items, and failed/paused plans', () => {
  const ctx = createNavContext({
    plans: [
      { id: 'plan-fail', state: 'failed', failed: 1 },
      { id: 'plan-pause', state: 'paused' },
      { id: 'plan-ok', state: 'running' }
    ]
  })
  const page = {
    id: 'p1',
    projectHost: 'local',
    nodes: [
      { id: 'root', parentId: null, title: '主控' },
      { id: 'q-err', parentId: 'root', title: '队列异常', liveState: 'done', messageQueue: [{ id: 'q1', text: 'hi', sendError: 'Orca 投递结果未知' }] },
      { id: 'q-pause', parentId: 'root', title: '队列暂停', liveState: 'done', queuePaused: true, messageQueue: [{ id: 'q2', text: 'hi' }] },
      { id: 'p-fail', parentId: 'root', title: '派活失败节点', planId: 'plan-fail' },
      { id: 'p-pause', parentId: 'root', title: '派活暂停节点', planId: 'plan-pause' },
      { id: 'p-ok', parentId: 'root', title: '派活正常节点', planId: 'plan-ok' }
    ]
  }
  const list = ctx.downstreamBlockers(page, page.nodes[0])
  assert.deepEqual(Array.from(list,x => [x.node.id, x.reason]), [
    ['q-err', '送达未确认 · 队列待处理'],
    ['q-pause', '队列已暂停'],
    ['p-fail', '派活失败'],
    ['p-pause', '派活已暂停']
  ])
})

test('offline devices only block actual queued work and raw errors stay private',()=>{
  const ctx=createNavContext({hosts:[{id:'remote',online:false}]})
  const root={id:'main',liveState:'done'}, child={id:'child',parentId:'main',sessionHost:'remote',liveState:'done'}
  const page={nodes:[root,child]}
  const reason=()=>ctx.downstreamBlockers(page,root)[0]?.reason
  assert.equal(reason(),undefined)
  child.messageQueue=[{text:'private'}]
  assert.equal(reason(),'设备离线 · 1 条待发')
  child.sessionHost='local'
  assert.equal(reason(),undefined)
  child.liveState='offline'
  assert.equal(reason(),'设备离线 · 1 条待发')
  child.liveState='failed'
  child.lastError='token=private'
  assert.equal(reason(),'执行失败')
  child.lastError='authentication required: private'
  assert.equal(reason(),'执行失败 · 需要登录')
})

test('network failures and receipt stages use fixed downstream labels only',()=>{
  const ctx=createNavContext()
  const root={id:'main'}, child={id:'child',parentId:'main',liveState:'failed'}
  const page={nodes:[root,child]}
  const reason=()=>ctx.downstreamBlockers(page,root)[0]?.reason
  for (const error of ['There was a network issue connecting to the server','fetch failed',
    'TypeError: Failed to fetch','read ECONNRESET','NetworkError when attempting to fetch resource']) {
    child.lastError=error+' private'
    assert.equal(reason(),'执行失败 · 网络连接异常')
  }
  child.messageQueue=[{sendError:'ECONNRESET private'}]
  assert.equal(reason(),'网络连接异常 · 队列待处理')
  child.sessionBlocked=true
  child.sessionBlockReason='Orca 投递结果未知 private'
  for (const [cause,label] of [['journal_pending','交接待确认'],['journal_unavailable','回执库不可用'],
    ['receipt_missing','缺少回执'],['cli_unknown','CLI响应未确认'],['history_unconfirmed','会话记录未确认'],
    ['constructor','送达未确认']]) {
    child.sessionBlockCause=cause
    assert.equal(reason(),label+' · 已暂停派发')
  }
  Object.assign(child,{sessionBlocked:false,sessionBlockCause:'receipt_missing',liveState:'done',messageQueue:[]})
  assert.equal(reason(),undefined)
})

test('controller chat shows actionable descendants and clears on recovery',{
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1' && 'Set MINDFLOW_DIALOG_TESTS=1 for Chromium'
},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  const html=readUi('../mindflow-hub/public/index.html')
  const snap=sampleSnapshot(), page=snap.pages[0]
  snap.pages=[page]
  snap.tabLabels={}
  const names=['版本发布主控','客户端','服务端','构建与接口验证','发布文档','端到端测试','设备兼容性']
  const [root,a,b,failed,paused,offline,queued]=page.nodes
  page.nodes.forEach((n,i)=>Object.assign(n,{title:names[i],duty:'',note:'',prompt:'',liveState:'done',
    orcaSessionId:'session-'+i,sessionHost:'local'}))
  Object.assign(failed,{parentId:a.id,extraParentIds:[b.id],liveState:'failed',lastError:'There was a network issue connecting to the server private'})
  Object.assign(paused,{parentId:failed.id,sessionBlocked:true,sessionBlockCause:'journal_pending',sessionBlockReason:'Orca 投递结果未知 private'})
  Object.assign(offline,{liveState:'offline',messageQueue:[{id:'q1',text:'private'}]})
  queued.messageQueue=[{id:'q2',text:'private',sendError:'Orca 已退回 private'}]
  const p=await browser.newPage({viewport:{width:1440,height:900},serviceWorkers:'block'})
  p.setDefaultTimeout(5000)
  const errors=[]
  p.on('pageerror',e=>errors.push(e.message))
  await p.route('**/*',route=>{
    const req=route.request()
    if (req.url()==='https://mindflow.invalid/') return route.fulfill({contentType:'text/html',body:html})
    if (!req.url().endsWith('/api/request')) return route.abort()
    const {name,input}=req.postDataJSON()
    const reply=output=>route.fulfill({json:{ok:true,output}})
    if (name==='mindflow.getSnapshot' || (name==='mindflow.mutate' && input.op==='selectNode')) return reply(snap)
    if (name==='mindflow.readChat') {
      const node=page.nodes.find(n=>n.id===input.nodeId)
      return reply({state:node.liveState,orcaSessionId:node.orcaSessionId,
        entries:[{role:'assistant',text:node.title+' · 已整理当前进展',ordinal:1}]})
    }
    errors.push(name)
    return route.abort()
  })
  await p.goto('https://mindflow.invalid/')
  await p.click('#wf-node-'+root.id+' .task-row')
  const strip=p.locator('.downstream-blockers'),rows=strip.locator('button')
  await strip.waitFor()
  assert.equal(await rows.count(),4)
  assert.doesNotMatch(await strip.innerHTML(),/private|send-inspector-prompt|resume-message-queue/)
  assert.match(await strip.innerText(),/设备离线 · 1 条待发/)
  assert.match(await strip.innerText(),/Orca 已退回/)
  assert.match(await strip.innerText(),/交接待确认 · 已暂停派发/)
  assert.match(await strip.innerText(),/执行失败 · 网络连接异常/)
  assert.match(await p.locator('.ins-state-badge').innerText(),/本任务已完成/)
  const composer=p.locator('#ins-input')
  await composer.fill('未发出的草稿')
  for (const [width,height] of [[1440,900],[375,667]]) {
    await p.setViewportSize({width,height})
    await p.waitForFunction(()=>document.getElementById('ins-input').getBoundingClientRect().right<=innerWidth)
    await p.locator('#inspector').evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)))
    assert.ok(await composer.evaluate(el=>{
      const r=el.getBoundingClientRect()
      return r.bottom<=innerHeight && r.top>document.querySelector('.downstream-blockers').getBoundingClientRect().bottom &&
        document.elementFromPoint(r.left+10,r.top+10)===el
    }))
    assert.ok(await rows.evaluateAll(els=>els.every(el=>el.scrollWidth<=el.clientWidth)))
  }
  const target=rows.filter({hasText:'发布文档'})
  await target.scrollIntoViewIfNeeded()
  assert.ok(await strip.locator('.downstream-blocker-list').evaluate(el=>el.scrollTop>0))
  await target.click()
  await p.locator('#ins-messages').getByText('发布文档 · 已整理当前进展').waitFor()
  await p.click('#ins-close-btn')
  await p.click('#wf-node-'+root.id+' .task-row')
  await strip.waitFor()
  assert.equal(await composer.inputValue(),'未发出的草稿')
  paused.sessionBlocked=false
  failed.liveState=offline.liveState='done'
  queued.messageQueue=[]
  await p.evaluate(()=>window.dispatchEvent(new Event('online')))
  await strip.waitFor({state:'detached'})
  assert.equal(await composer.inputValue(),'未发出的草稿')
  assert.deepEqual(errors,[])
})
