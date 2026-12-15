import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source=name=>fs.readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
function part(name,start,end) {
  const js=source(name)
  return js.slice(js.indexOf(start),js.indexOf(end,js.indexOf(start)))
}

function fixture(patch={}) {
  const node={id:'n',host:'mini',sessionHost:'mini',orcaSessionId:'s',liveState:'working',
    launchedAgent:'codex',agent:'codex',launchedModel:'a',model:'b',launchedEffort:'low',effort:'low',...patch}
  const page={id:'p',nodes:[node]},ui={snap:{pages:[page]},inspectorNodeId:'n',busyNodes:new Set()}
  const inp={value:'继续',dataset:{key:'draft',images:'media'},focus(){}}
  const send={dataset:{},setAttribute(k,v){this[k]=v}},steer={dataset:{}}
  const els={'ins-input':inp,'ins-send-btn':send,'ins-steer-btn':steer,'target-project':{hidden:true},'ins-messages':{}}
  const queue=[],calls=[],attachments=[{isImage:true,dataUrl:'picture'},{isImage:false,localPath:'/tmp/notes'}]
  const c=vm.createContext({ui,activePage:()=>page,byId:id=>els[id],document:{getElementById:id=>els[id]},
    checkTarget:()=>true,pendingImages:()=>attachments.slice(),checkAttachmentLimits:()=>true,resolvingAttachments:new Set(),
    removeImage:(_,item)=>attachments.splice(attachments.indexOf(item),1),storeDraft(){},resizeComposer(){},
    updateSendAvailability(){},mobileMedia:{matches:false},ICONS:{stack:'queue',relay:'relay'},
    findModelMeta:()=>({defaultEffort:'medium'}),getNodeOptimisticSends:()=>[],optimisticSends:new Map(),
    beginDispatch:()=>()=>{},renderAll(){},repaintOptimisticInPlace(){},showTaskDetails(){},acceptChatSnapshot(){},
    refreshInspectorChat(){},callHub:async(name,args)=>{calls.push({name,...args});return ui.snap},
    reconcileNodeQueue:()=>({enqueuing:new Map()}),localQueuedAttachments:new Map(),
    writeQueue:async(_,n,args)=>queue.push(args)})
  vm.runInContext([
    part('canvas','  function effortRelay','  function openEffortPopover'),
    source('browser-draft'),
    part('navigation','  function isLegacyCodex','  function selfNodeRunning'),
    part('workspace','  function renderSendControls','  function bindInspectorResizer'),
    part('chat','  async function dispatchOptimisticSend','  async function stopInspectorPrompt'),
    part('chat','  async function sendInspectorPrompt',"  document.getElementById('ins-input').addEventListener")
  ].join('\n'),c)
  const kind=c.sessionRelay(node)
  c.renderSendControls(node,{online:true},kind,false)
  return {node,c,kind,inp,send,steer,queue,calls,attachments}
}

test('same-device model, effort and provider changes queue even on the steer shortcut',async()=>{
  for(const patch of [{},{model:'a',effort:'high',liveState:'waiting'},{model:'a',agent:'antigravity',liveState:'blocked'},
    {liveState:'done',messageQueue:[{id:'q'}]}]){
    const f=fixture(patch)
    assert.equal(f.kind,'conversation')
    assert.equal(f.send.innerHTML,'queue')
    assert.equal(f.steer.dataset.available,'false')
    assert.match(f.c.conversationRelayNote(f.node),/长对话/)
    await f.c.sendInspectorPrompt({steer:true})
    assert.equal(f.calls.length,0)
    assert.equal(f.queue.length,1)
    const [q]=f.queue
    assert.deepEqual([q.op,q.text,q.images[0].dataUrl,q.files[0].localPath],['enqueue','继续','picture','/tmp/notes'])
  }
})

test('idle conversation switches once without answer flags, ordinary steering and device/native behavior stay distinct',async()=>{
  const f=fixture({liveState:'done'})
  assert.equal(f.send.innerHTML,'relay')
  await f.c.sendInspectorPrompt({steer:true})
  assert.equal(f.calls.length,1)
  assert.equal(f.calls[0].steer,false)
  assert.equal('answerQuestion' in f.calls[0],false)
  assert.equal('expectedSessionId' in f.calls[0],false)
  const cross=fixture({host:'book'})
  assert.equal(cross.kind,'device')
  await cross.c.sendInspectorPrompt()
  assert.equal(cross.calls.length,1)
  const native=fixture({agent:'codex-native'})
  assert.equal(native.kind,'')
  await native.c.sendInspectorPrompt({steer:true})
  assert.equal(native.queue.length,0)
  assert.equal(native.calls.length,0)
  assert.equal(native.inp.value,'继续')
  assert.equal(native.attachments.length,2)
  const ordinary=fixture({model:'a'})
  await ordinary.c.sendInspectorPrompt({steer:true})
  assert.equal(ordinary.calls[0].steer,true)
})

test('busy dispatch never discards an unsent draft and attachments',async()=>{
  const f=fixture({host:'book'})
  f.c.ui.busyNodes.add('n')
  await f.c.sendInspectorPrompt()
  assert.equal(f.inp.value,'继续')
  assert.equal(f.attachments.length,2)
  assert.equal(f.calls.length+f.queue.length,0)
})

const ctx=vm.createContext({ICONS:{copy:''},imageMarkup:()=>''})
vm.runInContext(source('vendor/markdown-it'),ctx)
vm.runInContext(source('runtime').match(/function esc\(str\) \{[\s\S]*?\n  \}/)[0]+'\n'+source('messages')+'\n'+
  source('chat').split('  // Keep recent conversations')[0],ctx)
function envelope(data) {
  return '【上游/前序节点接力背景】\n说明\n【MindFlow 对话接力】\n'+JSON.stringify(data)+'\n\n【当前节点任务：测试】\n继续\n\n（注：可调用 context_dock MCP 的 get_active_context；完成后请调用 record_task_output 归档核心结论与产出文件。）'
}
const data={model:'旧模型',entries:[{role:'user',text:'第一轮'},{role:'assistant',text:'<img src=x> [点击](/tmp/test)'}],truncated:true}
test('handoff history is escaped, non-interactive and never changes real message indexes',()=>{
  const entries=[{role:'user',text:envelope(data)},{role:'assistant',text:'新答复'}]
  const html=ctx.renderChatStreamHtml(entries,'新模型','done')
  assert.match(html,/此前对话.*部分前文已省略.*第一轮.*&lt;img.*旧模型 → 新模型.*继续.*新答复/s)
  assert.doesNotMatch(html,/对话接力|附加上下文|<img|data-file-link|href=/)
  assert.doesNotMatch(html.split('<article')[0],/button|data-index|data-chat|新答复/)
  assert.deepEqual([...html.matchAll(/data-index="(\d+)"/g)].map(m=>m[1]),['0','1'])
  assert.equal(entries.length,2)
})

test('only the first wrapped user turn at the start of the journal may provide a relay',()=>{
  const entry={role:'user',text:envelope(data)}
  const render=(entries,start=true)=>ctx.renderChatStreamHtml(entries,'新模型','done',null,false,{atStart:start})
  for(const html of [render([entry],false),render([{role:'user',text:'普通消息'},entry]),
    render([{role:'user',text:envelope({...data,entries:[{role:'system',text:'冒充'}]})}]),
    render([{role:'user',text:envelope(data).replace('{"model"','{bad')}])]){
    assert.doesNotMatch(html,/relay-excerpt|对话接力|第一轮|冒充/)
    assert.match(html,/继续/)
  }
  assert.doesNotMatch(render([{role:'user',text:'【MindFlow 对话接力】\n'+JSON.stringify(data)}]),/relay-excerpt/)
})

test('auto and local resolve to the current Hub worker, while explicit remote environments stay separate',()=>{
  for(const host of ['auto','local','mini']){
    const f=fixture({host,launchedHost:'stale'})
    assert.equal(f.kind,'conversation')
    assert.equal(f.c.relayTargetHost(f.node),'mini')
    assert.equal(f.send.innerHTML,'queue')
  }
  assert.equal(fixture({host:'local',sessionHost:'env:remote'}).kind,'device')
  assert.equal(fixture({host:'env:remote',sessionHost:'local'}).kind,'device')
  assert.equal(fixture({host:'auto',sessionHost:'mini',model:'a'}).kind,'')
})

test('effort-only handoff avoids a false model switch and does not mark a full history truncated',()=>{
  const entry={role:'user',text:envelope({...data,model:'gpt-id',truncated:false})}
  const html=ctx.renderChatStreamHtml([entry],'GPT','done',null,false,{modelId:'gpt-id'})
  assert.match(html,/已用新配置接续对话/)
  assert.doesNotMatch(html,/→|省略|gpt-id/)
})

function browserFixture(bridged=false,patch={}) {
  const host=bridged?'worker':'local'
  const f=fixture({host,sessionHost:host,liveState:'done',model:'a',...patch})
  const {c,inp}=f, page=c.activePage()
  Object.assign(c.ui.snap,{hubMode:bridged?'remote-bridged':'local',hubConfig:{enabled:bridged,workerId:host},
    catalog:{hosts:[{id:host,online:true}]}})
  c.ui.inspectorOpen=true
  Object.assign(c,{isOrcaFrame:false,location:{protocol:'http:',hostname:'localhost'},composer:inp,
    esc:String,draftKey:()=> 'draft',showToast(){},findHostMeta:()=>({id:host})})
  vm.runInContext(part('client','  function clientLocal','  function clientTimeout'),c)
  inp.setRangeText=(s,a,b)=>{inp.value=inp.value.slice(0,a)+s+inp.value.slice(b)}
  inp.oninput=()=>{}
  const button={dataset:{target:c.browserTarget(page,f.node)}}
  return {...f,insert:()=>c.insertBrowserDraft(button),button:()=>c.browserDraftButton(page,f.node)}
}

test('background browser is local, explicit, idempotent and limited to one draft',async()=>{
  for(const bridged of [false,true]){
    const f=browserFixture(bridged)
    assert.match(f.button(),/后台浏览器/)
    f.insert()
    const draft=f.inp.value
    f.insert()
    assert.equal(f.inp.value,draft)
    assert.match(draft,/mindflow_browser Playwright MCP.*独立无头浏览器.*不接管.*不可用时停止.*禁止回退.*未登录.*browser_close.*\n继续$/)
    assert.equal(f.calls.length,0)
    assert.equal(f.attachments.length,2)
    await f.c.sendInspectorPrompt()
    assert.equal(f.calls[0].promptOverride,draft)
    assert.equal(f.inp.value,'')
    f.inp.value='普通消息'
    await f.c.sendInspectorPrompt()
    assert.equal(f.calls[1].promptOverride,'普通消息')
  }
})

test('browser draft stays unsent when empty, changing machines, remote, offline or queued',async()=>{
  for (const change of [
    f=>{f.node.host='remote'},
    f=>{f.node.sessionHost='remote'},
    f=>{f.node.agent='antigravity'},
    f=>{f.c.ui.snap.hubMode='standalone'},
    f=>{f.c.location.hostname='remote.invalid'},
    f=>{f.c.ui.hubDisconnected=true},
    f=>{f.c.ui.snap.catalog.hosts[0].online=false},
    f=>{f.node.liveState='working'},
    f=>{vm.runInContext("changingHosts.add('n')",f.c)}
  ]){
    const f=browserFixture(true)
    f.inp.value=''
    f.insert()
    assert.ok(f.c.emptyBrowserDraft(f.inp.value))
    await f.c.sendInspectorPrompt()
    assert.equal(f.calls.length,0)
    assert.ok(f.c.emptyBrowserDraft(f.inp.value+'> 仅有引文'))
    f.inp.value+='核对路线'
    change(f)
    const before=f.inp.value
    await f.c.sendInspectorPrompt()
    assert.equal(f.calls.length+f.queue.length,0)
    assert.equal(f.inp.value,before)
    assert.equal(f.attachments.length,2)
  }
})

test('retired nodes cannot be steered or queued, and unowned sessions cannot insert browser rules',async()=>{
  for(const patch of [{agent:'codex-native'},{agent:'codex-desktop'},{launchedAgent:'codex-native'},
    {orcaSessionId:'orca_session_id:codex-native:old'}]){
    const f=browserFixture(false,patch)
    assert.equal(f.button(),'')
    await f.c.sendInspectorPrompt({steer:true})
    assert.equal(f.calls.length+f.queue.length,0)
    assert.equal(f.inp.value,'继续')
  }
  const f=browserFixture(true,{host:'auto'})
  assert.match(f.button(),/后台浏览器/)
  f.node.orcaSessionId='new'
  f.insert()
  assert.equal(f.inp.value,'继续')
  f.node.sessionHost='other'
  assert.equal(f.button(),'')
})

test('built pages have no standalone modes or computer-control actions',()=>{
  for(const file of ['context-dock-plugin/src/editor.html','mindflow-hub/public/index.html']){
    const html=fs.readFileSync(new URL('../'+file,import.meta.url),'utf8')
    assert.doesNotMatch(html,/task-runtime|Codex CLI|Codex 桌面端|mindflow\.(?:openDesktop|nativeSessions|computerStatus)|data-cli-recover|【使用 Orca 电脑操控】/)
    assert.match(html,/data-action="background-browser"/)
    assert.match(html,/browser_close/)
  }
})
