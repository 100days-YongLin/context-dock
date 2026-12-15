import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import {readFileSync} from 'node:fs'

const source=name=>readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
const sid='codex-native:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const other='codex-native:bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'

function fixture(bridged=false) {
  const host=bridged?'mini':'local'
  const node={agent:'codex-desktop',model:'desktop',host,id:'n',title:'示例',liveState:'idle',orcaSessionId:''}
  const page={id:'p',nodes:[node]}
  const ui={snap:{pages:[page,{id:'q',nodes:[{id:'cli',agent:'codex-native',orcaSessionId:other}]}],
    catalog:{hosts:[{id:host,online:true}]},hubMode:bridged?'remote-bridged':'local',
    hubConfig:bridged?{enabled:true,workerId:host}:{}},inspectorOpen:true,inspectorNodeId:'n',busyNodes:new Set()}
  const calls=[],drafts=new Map(),tools={dataset:{},querySelector:q=>buttons[q]},buttons={
    '[data-desktop-open]':{isConnected:true},'[data-desktop-bind]':{},small:{}}
  const composer={dataset:{key:'n',images:'images'},value:'只查看当前窗口标题',focus(){}}
  const noop=()=>{}
  const call=async(name,data)=>{
    calls.push([name,{...data}])
    if(name==='mindflow.openDesktop')return {opened:true,prefilled:!!data.prompt}
    if(name==='mindflow.nativeSessions')return [{orcaSessionId:other,title:'已占用'},{orcaSessionId:sid,title:'示例'}]
    if(name==='mindflow.mutate'){
      if(data.op==='addNode')return structuredClone(ui.snap)
      else if(data.nodeId)Object.assign(node,{orcaSessionId:data.orcaSessionId})
      else page.nodes.push({...data,id:'imported'})
      return ui.snap
    }
    throw Error(name)
  }
  const c=vm.createContext({ui,composer,activePage:()=>page,location:{protocol:'http:',hostname:'127.0.0.1'},isOrcaFrame:false,
    byId:id=>id==='desktop-tools'?tools:composer,document:{getElementById:()=>composer},ICONS:{external:'open'},esc:String,
    pendingNodeCreates:new Map(),pendingNodeEdits:new Map(),draftKey:id=>id,storeDraft:(key,v)=>drafts.set(key,v),
    requestHub:call,callHub:call,copyText:async text=>{calls.push(['copy',text]);return true},showToast:noop,
    acceptChatSnapshot:noop,renderAll:noop,runUiTask:fn=>fn(),pendingImages:()=>[],locateTask:noop,refreshInspectorChat:noop,
    Option:class {constructor(label,value){this.label=label;this.value=value}}})
  const chat=source('chat')
  vm.runInContext([source('client').split('  function clientTimeout')[0],source('desktop'),source('tasks'),
    source('navigation').split('  function locateTask')[0].replace('  const byId = id => document.getElementById(id);',''),
    chat.slice(chat.indexOf('  async function sendInspectorPrompt'),chat.indexOf("  document.getElementById('ins-input').addEventListener"))
  ].join('\n'),c)
  const open=async()=>{c.desktopTools(page,node);await buttons['[data-desktop-open]'].onclick()}
  return {c,ui,node,page,host,calls,composer,drafts,open,buttons}
}

for (const bridged of [false,true]) {
  test((bridged?'bridged':'local')+' desktop creation and manual open never dispatch a turn',async()=>{
    const {c,page,host,calls,drafts,composer}=fixture(bridged)
    await c.createTask(page,null,null,{agent:'codex-desktop',model:'desktop',host,prompt:'草稿'},true)
    assert.equal(calls.length,1)
    const [name,p]=calls[0]
    assert.equal(name,'mindflow.mutate')
    assert.deepEqual([p.op,p.host,p.model,p.agent,p.payload],['addNode',host,'desktop','codex-desktop',undefined])
    assert.equal(drafts.get(p.nodeId),'草稿')
    assert.equal(page.nodes.at(-1).liveState,'idle')
    await c.sendInspectorPrompt({steer:true})
    assert.equal(calls.length,1)
    assert.equal(composer.value,'只查看当前窗口标题')
    await c.createTask(page,null,{id:'file'},{agent:'codex-desktop',host},false)
    assert.equal(calls.length,1)
  })

  test((bridged?'bridged':'local')+' prefill, bind in place, then copy only and open exact thread',async()=>{
    const {c,page,node,calls,host,open,composer}=fixture(bridged)
    const prompt=composer.value
    await open()
    assert.deepEqual(calls.shift(),['mindflow.openDesktop',{pageId:'p',nodeId:'n',expectedSessionId:'',prompt}])
    assert.equal(c.cardStatus(node,{online:true},null,page).label,'待绑定')
    const bound=await c.bindDesktopThread('p','n',sid,host)
    assert.equal(bound.id,'n')
    assert.deepEqual(calls.shift(),['mindflow.mutate',{op:'importSession',pageId:'p',nodeId:'n',host,agent:'codex-desktop',model:'desktop',orcaSessionId:sid}])
    assert.equal(c.cardStatus(node,{online:true},null,page).label,'已绑定')
    node.liveState='working'
    assert.equal(c.cardStatus(node,{online:true},null,page).state,'working')
    assert.equal(c.queueNextMessage(node,''),false)
    assert.equal(c.sessionRelay(node),'')
    await open()
    assert.deepEqual(calls,[['copy',prompt],['mindflow.openDesktop',{pageId:'p',nodeId:'n',expectedSessionId:sid}]])
    assert.equal(composer.value,prompt)
  })
}

test('desktop picker excludes CLI bindings across pages and imports only an explicitly selected thread',async()=>{
  const {c,host,calls}=fixture()
  const select={isConnected:true,replaceChildren(...items){this.items=items}}
  await c.loadDesktopChoices(select,'请选择',host)
  assert.deepEqual(select.items.map(o=>o.value),['',sid])
  await assert.rejects(c.bindDesktopThread('p',null,other,host),/未绑定/)
  const saved=await c.bindDesktopThread('p',null,sid,host,{title:'导入示例'})
  assert.equal(saved.id,'imported')
  assert.equal(calls.length,2)
  assert.equal(Object.hasOwn(calls[1][1],'nodeId'),false)
  await assert.rejects(c.bindDesktopThread('p','n',sid,host),/未绑定/)
})

test('remote, foreign, offline and stale clipboard targets fail closed',async()=>{
  for(const change of [f=>f.ui.snap.hubMode='standalone',f=>f.c.location.hostname='remote.invalid',f=>f.c.isOrcaFrame=true,
    f=>f.ui.hubDisconnected=true,f=>f.node.host='foreign',f=>f.node.sessionHost='foreign',f=>f.ui.snap.remoteUnavailable=true]){
    const f=fixture(true)
    change(f)
    assert.equal(f.c.localDesktopNode(f.node),false)
    await assert.rejects(f.c.bindDesktopThread('p','n',sid,f.host))
    assert.equal(f.calls.length,0)
  }
  for(const change of [f=>f.node.orcaSessionId=other,f=>f.composer.value='修订',f=>f.ui.inspectorNodeId='other',f=>f.ui.snap.remoteUnavailable=true]){
    const f=fixture()
    f.node.orcaSessionId=sid
    f.c.copyText=async()=>{change(f);return true}
    await f.open()
    assert.equal(f.calls.length,0)
  }
})

test('desktop is a separate runtime without Orca control or automatic execution',()=>{
  const tasks=source('tasks')
  assert.match(tasks,/!spawning && !resource && \(!editing \|\| task\?\.agent==='codex-desktop'\)/)
  assert.doesNotMatch(tasks,/\\\$\{/)
  assert.match(tasks,/task\?\.agent==='codex-desktop'\?'disabled'/)
  for (const name of ['desktop','chat','workspace','actions','runtime']) {
    assert.doesNotMatch(source(name),/mindflow\.computerStatus|use-computer|使用 Orca 电脑操控|computerTarget/)
  }
  assert.doesNotMatch(source('desktop'),/mindflow\.(runNode|queue|spawnSubagent|stopNode)/)
})
