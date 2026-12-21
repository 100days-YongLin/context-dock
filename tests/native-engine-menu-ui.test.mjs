import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import vm from 'node:vm'

function part(name,start,end) {
  const js=readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
  if (!start) return js
  const i=js.indexOf(start),j=js.indexOf(end,i)
  assert.ok(i>=0 && j>i,start)
  return js.slice(i,j)
}
const source=part('navigation','  function taskHost','  const dismissedQuestions')+
  part('navigation','  function isLegacyCodex','  function hasPausedBacklog')+part('direct-models')+
  part('tasks','  function taskEffortOptions','  const firstTaskPrompt')+
  part('actions','  const uncheckedSelections','  let hiddenSnapDirty')+
  'async function click(act,actionEl){'+part('actions',"      if (act === 'pick-node-effort')","      if (act === 'pick-node-host')")+'}'
const sid='11111111-1111-8111-8111-111111111111'
const agentModel=agent=>({id:agent+'-m',label:agent+' model',efforts:['low','high'],defaultEffort:'low',isDefault:true})
function fixture(fields={}) {
  const host={id:'pc',online:true,directEngines:{codex:true,antigravity:true},directStatus:{codex:'ready',antigravity:'ready'},
    directModels:{codex:[agentModel('codex')],antigravity:[agentModel('antigravity')]}}
  const node={id:'n',runtime:'direct',agent:'codex',model:'codex-m',effort:'high',orcaSessionId:sid,
    workDir:'/sample',host:'pc',sessionHost:'pc',liveState:'done',...fields}
  const page={id:'p',nodes:[node]}
  const ui={inspectorOpen:true,inspectorNodeId:'n',busyNodes:new Set(),snap:{nativeOnly:true,hubMode:'standalone',pages:[page],catalog:{hosts:[host]}}}
  const calls=[],menu={},noop=()=>{}
  const c=vm.createContext({ui,changingHosts:new Set(),pendingNodeEdits:new Map(),activePage:()=>page,
    byId:()=>menu,findHostMeta:()=>host,ICONS:{check:'✓'},effortLabels:{},esc:String,showTaskDetails:noop,
    closePopMenu:noop,showToast:text=>{c.toast=text},runUiTask:fn=>{c.job=fn()},updateTaskOptimistically:(_,id,patch)=>calls.push(['update',patch]),
    reloadSnapshot:noop,composer:{value:'未提交草稿'},callHub:async(name,input)=>{
      calls.push([name,structuredClone(input)])
      if (name==='mindflow.readChat') return c.history || {orcaSessionId:sid,state:'done',entries:[]}
      if (name==='mindflow.configureExecution') return {effective:{...input,...c.override}}
      assert.fail(name)
    }})
  vm.runInContext(source,c)
  const current=()=>page.nodes[0]
  const open=()=>{
    menu.engineBinding=c.engineBinding(page,current())
    return c.directMenu(host,current())
  }
  const pick=async(agent,model=agent+'-m',effort)=>{
    c.job=null
    await c.click(effort?'pick-node-effort':'pick-node-model',{dataset:{nodeId:'n',runtime:'direct',agent,model,effort}})
    await c.job
  }
  const project=fields=>{
    page.nodes=[{...current(),...fields}]
    c.verifyWorkerSelection(page,current())
    return c.nativeSelectionIssue(page,current())
  }
  return {c,page,node,host,calls,open,pick,project,current}
}
const pending=agent=>({executionPending:true,executionWorkerId:'pc',executionAgent:agent,executionModel:agent+'-m',executionEffort:'low'})
for (const [from,to] of [['codex','antigravity'],['antigravity','codex']]) {
  test(from+' to '+to+' saves only on the source, verifies the snapshot and permits cancellation',async()=>{
    const f=fixture({agent:from,model:from+'-m'})
    const menu=f.open()
    assert.match(menu,/下条普通消息/)
    assert.match(menu,new RegExp('data-agent="'+to+'"'))
    await f.pick(to)
    const target={pageId:'p',nodeId:'n',expectedSessionId:sid,agent:to,includeChildren:false}
    assert.deepEqual(f.calls,[
      ['mindflow.readChat',{pageId:'p',nodeId:'n',expectedSessionId:sid,sessionHost:'pc'}],['mindflow.configureExecution',
      {...target,workerId:'pc',model:to+'-m',effort:'low',backgroundBrowser:false}]])
    assert.equal(f.node.agent,from)
    for (const mismatch of [{executionWorkerId:'other'},{executionAgent:from},{executionModel:'other'},{executionEffort:'high'}])
      assert.match(f.project({...pending(to),...mismatch}),/核验/)
    assert.equal(f.project(pending(to)),'')
    assert.match(f.open(),/取消待接手/)
    const binding=f.c.sendBinding(f.current(),'')
    assert.equal(binding.previousSid,sid)
    assert.throws(()=>f.c.verifyTakeover({...f.current(),executionEffort:'high'},binding))
    await f.pick(to,to+'-m','high')
    assert.equal(f.calls.at(-1)[1].effort,'high')
    assert.equal(f.project({executionEffort:'high'}),'')
    f.open()
    await f.pick(from)
    assert.match(f.project({}),/核验/)
    assert.equal(f.project({executionPending:false,executionWorkerId:undefined}),'')
    assert.equal(f.c.composer.value,'未提交草稿')
    assert.deepEqual(f.calls.map(([name])=>name),[
      'mindflow.readChat','mindflow.configureExecution','mindflow.readChat','mindflow.configureExecution','mindflow.configureExecution'])
  })
}
test('authorized history can choose the other engine, never rewrite the old SID',async()=>{
  const f=fixture({runtime:'orca',orcaSessionId:'history',workDir:'',...pending('codex')})
  f.open()
  await f.pick('antigravity')
  assert.deepEqual(f.calls.map(([name])=>name),['mindflow.configureExecution'])
  assert.equal(f.calls[0][1].expectedSessionId,'history')
  assert.equal(f.project(pending('antigravity')),'')
  assert.equal(f.current().orcaSessionId,'history')
})
test('same engine keeps the original update, unsafe changes cannot write',async()=>{
  const f=fixture()
  f.open()
  await f.pick('codex')
  assert.equal(f.calls[0][0],'update')
  for(const patch of [{liveState:'working'},{messageQueue:[{}]},{hasPendingQuestion:true},{queuePaused:true},
    {sessionHost:'other'},{workDir:'relative'},{workDir:'/a/../b'},{executionUnconfirmed:true}]){
    const x=fixture(patch)
    assert.match(x.open(),/data-agent="antigravity" data-model="antigravity-m" disabled/)
    await assert.rejects(x.pick('antigravity'))
    assert.equal(x.calls.length,0)
  }
  const stale=fixture()
  stale.open()
  stale.node.orcaSessionId='other'
  await stale.pick('antigravity')
  assert.match(stale.c.toast,/已变化/)
  assert.equal(stale.calls.length,0)
})
test('a missing Codex catalog does not filter out a ready Antigravity target',async()=>{
  const f=fixture()
  f.host.directModels.codex=[]
  f.host.directStatus.codex='signed-out'
  assert.match(f.open(),/data-agent="antigravity"/)
  await f.pick('antigravity')
  assert.deepEqual(f.calls.map(([name])=>name),['mindflow.readChat','mindflow.configureExecution'])
  assert.equal(f.project(pending('antigravity')),'')
})

test('changed catalog and mismatched effective settings cannot unlock the draft',async()=>{
  const f=fixture()
  f.open()
  f.c.history=Promise.resolve().then(()=>{
    f.host.directModels.antigravity=[]
    return {orcaSessionId:sid,state:'done',entries:[]}
  })
  await assert.rejects(f.pick('antigravity'),/模型/)
  assert.equal(f.calls.length,1)
  f.host.directModels.antigravity=[agentModel('antigravity')]
  f.c.history=null
  f.c.override={agent:'codex'}
  await assert.rejects(f.pick('antigravity'),/未确认/)
  assert.match(f.project(pending('antigravity')),/核验/)
})

test('Chromium model picker saves a pending engine, adjusts effort and returns to the source without a send',
  {skip:process.env.MINDFLOW_DIALOG_TESTS!=='1'},async t=>{
  const {launchChromium,sampleSnapshot}=await import('../scripts/check-mindflow-dialogs.mjs')
  const browser=await launchChromium()
  t.after(()=>browser.close())
  const ctx=await browser.newContext({serviceWorkers:'block'})
  const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
  const f=fixture(),snap=sampleSnapshot(),page=snap.pages[0],node=page.nodes[0],calls=[],errors=[]
  Object.assign(node,f.node,{parentId:null})
  Object.assign(page,{nodes:[node],projectHost:'pc',workDir:'/sample'})
  Object.assign(snap,{nativeOnly:true,hubMode:'standalone',defaultWorker:'pc',pages:[page],orcaSessions:[],plans:[],
    catalog:{hosts:[{...f.host,label:'PC',orcaAvailable:false}],models:[],projects:[]}})
  await ctx.route('**/*',route=>{
    const r=route.request()
    if (r.url()==='http://localhost:31234/') return route.fulfill({contentType:'text/html',body:html})
    if (!r.url().endsWith('/api/request')) return route.abort()
    const {name,input}=r.postDataJSON()
    const reply=output=>route.fulfill({json:{ok:true,output}})
    if (name==='mindflow.getSnapshot' || input.op==='selectNode') return reply(snap)
    if (name==='mindflow.readChat') return reply({orcaSessionId:sid,state:'done',entries:[{ordinal:1,role:'assistant',text:'示例记录'}]})
    calls.push(name)
    if (name!=='mindflow.configureExecution') return route.abort()
    if (input.agent==='codex') {
      for (const k of Object.keys(pending('antigravity'))) delete node[k]
    } else Object.assign(node,pending(input.agent),{executionEffort:input.effort})
    return reply({effective:input})
  })
  const p=await ctx.newPage()
  p.setDefaultTimeout(3500)
  p.on('pageerror',e=>errors.push(e.message))
  await p.goto('http://localhost:31234/')
  await p.click('.wf-node .task-row')
  await p.fill('#ins-input','测试草稿')
  const model=p.locator('#ins-meta [data-action=open-model-popover]')
  await model.click()
  await p.click('#pop-menu [data-model=antigravity-m]')
  await p.locator('#relay-note').filter({hasText:'新建 Antigravity'}).waitFor()
  await p.click('#ins-meta [data-action=open-effort-popover]')
  await p.click('#pop-menu [data-effort=high]')
  await p.locator('#ins-meta .effort-pill').filter({hasText:'High'}).waitFor()
  await model.click()
  await p.click('#pop-menu [data-model=codex-m]')
  await model.filter({hasText:'Codex'}).waitFor()
  assert.equal(await p.inputValue('#ins-input'),'测试草稿')
  assert.equal(node.orcaSessionId,sid)
  assert.equal(node.executionPending,undefined)
  assert.deepEqual(calls,Array(3).fill('mindflow.configureExecution'))
  assert.deepEqual(errors,[])
})

test('cross-engine save stops on mismatched, busy, offline or stale history',async()=>{
  for (const row of [{orcaSessionId:'other'},{host:'other'},{workerId:'other'},{nodeId:'other'},
    {agent:'antigravity'},{state:'working'},{offline:true},{hasPendingQueue:true},{pendingQuestion:{}}]) {
    const f=fixture()
    f.open()
    f.c.history={orcaSessionId:sid,state:'done',entries:[],...row}
    await assert.rejects(f.pick('antigravity'),/历史|空闲/)
    assert.deepEqual(f.calls.map(([name])=>name),['mindflow.readChat'])
    assert.equal(f.c.composer.value,'未提交草稿')
  }
  const f=fixture()
  let finish
  f.c.history=new Promise(resolve=>{finish=resolve})
  f.open()
  const choosing=f.pick('antigravity')
  await new Promise(resolve=>setImmediate(resolve))
  f.node.sessionHost='other'
  finish({orcaSessionId:sid,state:'done',entries:[]})
  await assert.rejects(choosing,/已变化/)
  assert.equal(f.calls.length,1)
})

test('the pending target controls send even when the old model is gone and a Codex browser turn was enabled',()=>{
  const f=fixture()
  const {c,host,page,node}=f
  const drafts=new Map([['mf-browser-turn:draft','on']])
  Object.assign(c,{readDraft:key=>drafts.get(key),clientLocal:()=>true,isOrcaFrame:false,
    pendingImages:()=>[],isNodeStoppable:()=>false})
  c.composer.dataset={key:'draft'}
  Object.assign(c.ui.snap,{hubMode:'remote-bridged',hubConfig:{workerId:'pc',enabled:true}})
  const send={dataset:{}},fields={'ins-send-btn':send,'ins-steer-btn':{dataset:{}},'ins-stop-btn':{dataset:{icon:'stop'}},
    'ins-messages':{querySelector:()=>null}}
  c.byId=id=>fields[id]
  vm.runInContext(part('browser-draft','  const browserMarker','  function browserDraftButton')+
    part('navigation','  function updateSendAvailability','  composer.oninput'),c)
  assert.ok(c.browserTarget(page,node))
  assert.ok(c.browserTurnEnabled())
  host.directModels.codex=[]
  assert.match(c.directIssue(node,host),/未列出模型/)
  Object.assign(node,pending('antigravity'))
  assert.equal(c.browserTarget(page,node),'')
  assert.equal(c.browserTurnEnabled(),false)
  send.dataset.blocked=String(Boolean(c.directIssue(node,host)))
  c.updateSendAvailability()
  assert.equal(send.disabled,false)
  node.executionModel='unavailable'
  assert.match(c.directIssue(node,host),/未列出模型/)
  node.executionPending=false
  assert.equal(c.browserTurnEnabled(),true)
  assert.equal(c.composer.value,'未提交草稿')
})

test('direct group shortcuts browse only, and stay out of single-engine menus',async()=>{
  const f=fixture()
  assert.equal(f.open().match(/data-action="jump-direct-group"/g).length,2)
  let focused=false
  const menu={scrollTop:25,querySelector:id=>{
    assert.equal(id,'#direct-group-antigravity')
    return {getBoundingClientRect:()=>({top:420}),nextElementSibling:{
      classList:{contains:()=>false},matches:()=>true,focus:opts=>{focused=opts.preventScroll}
    }}
  }}
  await f.c.click('jump-direct-group',{closest:()=>menu,getAttribute:()=>'direct-group-antigravity',
    parentElement:{getBoundingClientRect:()=>({bottom:80})}})
  assert.equal(menu.scrollTop,363)
  assert.equal(focused,true)
  assert.deepEqual(f.calls,[])
  f.c.ui.snap.nativeOnly=false
  assert.doesNotMatch(f.open(),/jump-direct-group/)
})

test('Chromium source menu keeps both shortcuts visible and scrolls only the 17-model picker',
  {skip:process.env.MINDFLOW_DIALOG_TESTS!=='1'},async t=>{
  const {launchChromium}=await import('../scripts/check-mindflow-dialogs.mjs')
  const browser=await launchChromium()
  t.after(()=>browser.close())
  const p=await browser.newPage({viewport:{width:390,height:600}})
  await p.route('**/*',route=>route.abort())
  const f=fixture()
  for (const [agent,count] of [['codex',9],['antigravity',8]])
    f.host.directModels[agent]=Array.from({length:count},(_,i)=>({...agentModel(agent),id:agent+i}))
  for (const name of ['styles','dialogs'])
    await p.addStyleTag({content:readFileSync(new URL('../mindflow-ui/'+name+'.css',import.meta.url),'utf8')})
  await p.addScriptTag({content:f.c.jumpDirectGroup.toString()})
  await p.evaluate(markup=>{
    document.documentElement.style.overflow='auto'
    document.body.style.height='2000px'
    window.scrollTo(0,300)
    const menu=document.createElement('div')
    menu.id='pop-menu'
    menu.className='pop-menu open'
    Object.assign(menu.style,{top:'100px',left:'20px',maxHeight:'260px'})
    menu.innerHTML=markup
    document.body.append(menu)
    menu.onclick=e=>jumpDirectGroup(e.target)
  },f.open())
  assert.equal(await p.evaluate(()=>scrollY),300)
  for (const agent of ['antigravity','codex']) {
    const jump=p.locator('[aria-controls="direct-group-'+agent+'"]')
    await jump.press('Enter')
    const bar=await p.locator('.direct-jumps').boundingBox()
    const label=await p.locator('#direct-group-'+agent).boundingBox()
    assert.ok(bar.y>=100 && bar.y<110 && Math.abs(label.y-bar.y-bar.height-2)<2)
    assert.equal(await p.evaluate(()=>document.activeElement.dataset.agent),agent)
    assert.equal(await p.evaluate(()=>scrollY),300)
  }
})

test('SID drift before verification holds the draft until a fresh explicit model selection',async()=>{
  const f=fixture(),{c,page}=f
  const next='22222222-2222-8222-8222-222222222222'
  f.open()
  await f.pick('antigravity')
  assert.match(f.project({...pending('antigravity'),orcaSessionId:next}),/会话已变化.*重新选择模型/)
  assert.match(f.project({orcaSessionId:sid}),/重新选择模型/)
  assert.match(f.project({orcaSessionId:next,executionPending:false,executionWorkerId:undefined}),/重新选择模型/)
  assert.equal(c.nativeSelectionIssue({id:'another'},f.current()),'')
  assert.equal(c.nativeSelectionIssue(page,{...f.current(),id:'another'}),'')
  assert.match(c.nativeDraftIssue(page,f.current(),{text:c.composer.value}),/发送已暂停/)
  const send={dataset:{},setAttribute(){}},steer={dataset:{}}
  const controls={'ins-send-btn':send,'ins-steer-btn':steer,'ins-stop-btn':{dataset:{icon:'stop'}},
    'ins-messages':{querySelector:()=>null}}
  const original=c.byId
  Object.assign(c,{byId:id=>controls[id] || original(id),queueNextMessage:()=>false,pendingImages:()=>[],
    browserDraftIssue:()=>'',browserTurnEnabled:()=>false,isNodeStoppable:()=>false,isOrcaFrame:false})
  c.composer.dataset={}
  vm.runInContext(part('workspace','  function renderSendControls','  function bindInspectorResizer')+
    part('navigation','  function updateSendAvailability','  composer.oninput')+
    part('runtime','  async function requestHub','  /* ================= 全局状态'),c)
  const render=()=>c.renderSendControls(f.current(),f.host,'',!!c.nativeSelectionIssue(page,f.current()))
  render()
  assert.ok(send.disabled && steer.disabled)
  for (const name of ['mindflow.runNode','mindflow.queue'])
    await assert.rejects(c.requestHub(name,{pageId:'p',nodeId:'n',expectedSessionId:next,op:'enqueue',promptOverride:'fixture'}),/消息未发送/)
  await f.pick('codex') // stale menu
  f.open()
  await f.pick('codex','codex-m','low')
  assert.equal(f.calls.length,2)
  await f.pick('codex')
  assert.equal(f.calls.at(-1)[1].expectedSessionId,next)
  assert.match(c.nativeSelectionIssue(page,f.current()),/核验/)
  assert.equal(f.project({}),'')
  render()
  assert.equal(send.disabled,false)
  assert.equal(c.composer.value,'未提交草稿')
})

test('verified takeover releases the card before the normal first-message SID change',async()=>{
  const f=fixture()
  f.open()
  await f.pick('antigravity')
  assert.equal(f.project(pending('antigravity')),'')
  assert.equal(f.c.sendBinding(f.current(),'').previousSid,sid)
  assert.equal(f.project({orcaSessionId:'new-thread',executionPending:false,executionWorkerId:undefined,
    agent:'antigravity',model:'antigravity-m',effort:'low'}),'')
  assert.equal(f.c.nativeDraftIssue(f.page,f.current(),{text:'fixture'}),'')
})
