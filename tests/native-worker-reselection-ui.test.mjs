import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import vm from 'node:vm'

function part(file,start,end) {
  const source=readFileSync(new URL('../mindflow-ui/'+file+'.js',import.meta.url),'utf8')
  const from=source.indexOf(start),to=source.indexOf(end,from)
  assert.ok(from>=0 && to>from)
  return source.slice(from,to)
}
const tick=()=>new Promise(resolve=>setImmediate(resolve))
const snapshot=fields=>({nativeOnly:true,hubMode:'standalone',pages:[{id:'page',nodes:[
  {id:'task',agent:'codex',runtime:'orca',orcaSessionId:'old',liveState:'offline',...fields}
]}]})
const selected={executionPending:true,executionWorkerId:'pc'}
const ready={workers:[{workerId:'pc',online:true,ready:true}],effective:{workerId:'pc'}}
function fixture(fields={}) {
  const ui={snap:snapshot(fields),busyNodes:new Set(),inspectorOpen:true,inspectorNodeId:'task'}
  const calls=[],composer={dataset:{}},noop=()=>{}
  const page=()=>ui.snap.pages[0],node=()=>page().nodes[0]
  const c=vm.createContext({ui,composer,activePage:page,changingHosts:new Set(),navigationVersion:0,
    byId:()=>({}),queueKey:noop,clientQueueLedger:new Map(),overlayPendingNodes:noop,trackChanges:noop,
    syncConnectionOverlay:noop,restoreInitialNavFromSnapshot:noop,renderChrome:noop,renderWorkflowTrees:noop,
    syncDirectCatalogs:noop,welcomeUI:{sync:noop},document:{querySelector:noop},refreshInspectorChat:noop,
    browserInputChanged:noop,updateSendAvailability:noop,resizeComposer:noop,renderImages:noop,
    restoreBrowserText:(_,value)=>value,showTaskDetails:noop,
    callHub:async(name,input)=>{
      calls.push({name,input})
      if(name==='mindflow.executionCatalog') return c.catalog
      if(name==='mindflow.configureExecution') return c.result
      if(name==='mindflow.getSnapshot') return c.next
      assert.fail('unexpected action '+name)
    },catalog:ready,result:ready,next:snapshot(selected)})
  vm.runInContext(part('navigation','  function isLegacyCodex','  function hasPausedBacklog')+
    part('navigation','  const drafts =','  function resizeComposer')+
    part('navigation','  composer.oninput','  async function focusInOrca')+
    part('actions','  function renderAll','  let debounceReloadTimer'),c)
  c.restoreComposer('task')
  composer.value='保留草稿'
  composer.oninput()
  const checkDraft=()=>{
    assert.equal(composer.value,'保留草稿')
    assert.equal(c.readDraft(composer.dataset.key),'保留草稿')
  }
  return {c,ui,calls,checkDraft,pick:()=>c.selectNativeWorker(page(),node(),'pc'),
    issue:()=>c.nativeDraftIssue(page(),node(),{text:composer.value})}
}

test('unbound legacy card can retry after a denied catalog and accept an authorized projection',async()=>{
  const {c,ui,calls,checkDraft,pick,issue}=fixture()
  c.catalog={workers:[]}
  await assert.rejects(pick(),/未获当前项目授权/)
  assert.equal(issue(),'')
  assert.match(c.directIssue(ui.snap.pages[0].nodes[0],{}),/项目授权/)
  checkDraft()
  c.catalog=ready
  ui.snap=snapshot(selected)
  await pick()
  assert.equal(issue(),'')
  assert.deepEqual(calls.map(x=>x.name),['mindflow.executionCatalog','mindflow.executionCatalog'])
  checkDraft()
})

test('a refresh already in flight cannot strand a confirmed choice or unlock the wrong target',async()=>{
  const {c,ui,calls,checkDraft,pick,issue}=fixture()
  let release
  c.next=new Promise(resolve=>{release=resolve})
  const read=c.reloadSnapshot()
  await pick()
  assert.match(issue(),/核验/)
  c.next=snapshot({...selected,executionWorkerId:'other'})
  release(snapshot())
  await read
  await tick()
  assert.match(issue(),/核验/)
  for (const patch of [{orcaSessionId:'different'},{executionUnconfirmed:true},{hasPendingQuestion:true}]){
    ui.snap=snapshot({...selected,...patch})
    c.renderAll()
    ui.snap=snapshot()
    assert.match(issue(),/核验/)
  }
  ui.snap=snapshot(selected)
  c.renderAll()
  assert.equal(issue(),'')
  assert.deepEqual(calls.map(x=>x.name),['mindflow.getSnapshot','mindflow.executionCatalog','mindflow.configureExecution','mindflow.getSnapshot'])
  assert.equal(calls[2].input.expectedSessionId,'old')
  assert.equal(calls[2].input.includeChildren,false)
  checkDraft()
})

test('a lost configuration reply still requires explicit verification and cannot silently fall back',async()=>{
  const {c,ui,calls,checkDraft,pick,issue}=fixture({...selected,executionWorkerId:'other'})
  c.result=undefined
  await assert.rejects(pick(),/未确认/)
  ui.snap=snapshot(selected)
  c.renderAll()
  assert.match(issue(),/重新选择/)
  c.catalog={...ready,workers:[{workerId:'pc',online:true,ready:false,reason:'未就绪'}]}
  await assert.rejects(pick(),/未就绪/)
  assert.match(issue(),/重新选择/)
  c.catalog=ready
  await pick()
  assert.equal(issue(),'')
  assert.equal(calls.filter(x=>x.name==='mindflow.configureExecution').length,1)
  checkDraft()
})

test('catalog refresh can authorize this selection while the picker is open, never another session',async()=>{
  for (const rebound of [false,true]) {
    const {c,ui,calls,checkDraft,pick,issue}=fixture()
    let release
    c.catalog=new Promise(resolve=>{release=resolve})
    const choosing=pick()
    assert.match(issue(),/正在切换/)
    ui.snap=snapshot({...selected,...(rebound && {orcaSessionId:'new'})})
    release(ready)
    if (rebound) await assert.rejects(choosing,/已变化/)
    else await choosing
    assert.equal(issue(),'')
    assert.equal(calls.length,1)
    checkDraft()
  }
})
