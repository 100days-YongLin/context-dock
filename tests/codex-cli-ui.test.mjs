import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import {readFileSync} from 'node:fs'
import {workerPrompt} from '../mindflow-hub/context.mjs'
import {formatPromptWithAttachments} from '../mindflow-hub/images.mjs'

function section(file,start,end) {
  const src=readFileSync(new URL('../mindflow-ui/'+file+'.js',import.meta.url),'utf8')
  return src.slice(src.indexOf(start),src.indexOf(end))
}
const source=[
  section('tasks','  function canOpenDesktop','  function spawnChildBranch'),
  section('canvas','  function findModelMeta','  function renderChrome'),
  section('messages','  function extractMessageFiles','  const markdown'),
  readFileSync(new URL('../mindflow-ui/computer.js',import.meta.url),'utf8'),
  section('navigation','  function relayTargetHost','  function queueNextMessage'),
  section('chat','  function computerRecoveryHtml','  async function recoverFailedTurn')
].join('\n')
const unavailable='The browser access host is unavailable'
function fixture(message=unavailable) {
  const node={id:'n',agent:'codex-native',host:'local',orcaSessionId:'sid',liveState:'done'}
  const page={id:'p',nodes:[node]}
  const history={state:'done',nativeTurn:'t',orcaSessionId:'sid',entries:[
    {role:'user',text:'旧指令'},{role:'assistant',text:'OK'},
    {role:'user',ordinal:3,text:'打开浏览器'},{role:'assistant',text:message}
  ]}
  const button={},calls=[]
  const box={dataset:{stream:JSON.stringify(['p','n','local','sid',null])},history,contains:b=>b===button}
  const ui={inspectorOpen:true,inspectorNodeId:'n',busyNodes:new Set(),snap:{pages:[page],hubMode:'local',
    catalog:{models:[{value:'codex::real',label:'Codex · GPT-Real',efforts:['high']}]}}}
  const ctx=vm.createContext({activePage:()=>page,ui,byId:()=>box,stripLeadingEmoji:String,
    location:{hostname:'localhost',protocol:'http:'},esc:String,draftKey:id=>id,isOrcaFrame:false,showToast(){},getNodeOptimisticSends:()=>[],
    requestHub:async(name,p)=>calls.push([name,{...p}]),copyText:async text=>{calls.push(['copy',text]);return true}})
  vm.runInContext(source,ctx)
  return {ctx,node,ui,history,box,button,calls}
}

test('native model marks CLI, hides desktop placeholder and keeps model metadata',()=>{
  const {ctx}=fixture()
  for(const model of ['', 'desktop']) assert.equal(ctx.findModelMeta('codex-native',model).cleanLabel,'Codex CLI')
  assert.equal(ctx.findModelMeta('codex-native','real').cleanLabel,'Codex CLI · GPT-Real')
  assert.equal(ctx.findModelMeta('codex-native','real').efforts[0],'high')
  assert.equal(ctx.findModelMeta('codex-native','gpt-other').cleanLabel,'Codex CLI · gpt-other')
  assert.equal(ctx.findModelMeta('codex','real').cleanLabel,'Codex · GPT-Real')
})

for (const message of [unavailable,'browser access host unavailable','Computer Use was not approved']) {
  test('single CLI diagnostic offers explicit clean-text recovery: '+message,async()=>{
    const {ctx,box,history,button,calls}=fixture(message)
    history.entries[2].text=formatPromptWithAttachments(workerPrompt({title:'测试',id:'n',prompt:'打开浏览器',teamRoster:'【当前节点团队拓扑】\n内部记录\n\n'},false),
      [{name:'图.png',path:'/tmp/test.png'}],[{name:'文件.txt',path:'/tmp/test.txt'}])
    assert.match(ctx.desktopRecoveryHtml(box),/复制指令并打开原桌面会话/)
    assert.deepEqual(calls,[])
    await ctx.recoverInDesktop(button)
    assert.deepEqual(calls,[['copy','打开浏览器'],['mindflow.openDesktop',{pageId:'p',nodeId:'n',expectedSessionId:'sid'}]])
  })
}

test('done assistant reply with both CLI diagnostics offers one recovery and pins the original thread',async()=>{
  const f=fixture('Chrome 无法连接。The browser access host is unavailable.\nComputer Use was not approved.')
  assert.equal(f.history.state,'done')
  assert.equal(f.history.entries.at(-1).role,'assistant')
  assert.equal(f.ctx.desktopRecoveryHtml(f.box).match(/data-cli-recover/g)?.length,1)
  const original=f.node.orcaSessionId
  await f.ctx.openDesktopNode('p','n')
  f.node.orcaSessionId='rebound'
  await f.ctx.openDesktopNode('p','n',original)
  await f.ctx.recoverInDesktop(f.button)
  assert.deepEqual(f.calls,[])
  f.node.orcaSessionId=original
  await f.ctx.recoverInDesktop(f.button)
  assert.deepEqual(f.calls,[['copy','打开浏览器'],['mindflow.openDesktop',{pageId:'p',nodeId:'n',expectedSessionId:original}]])
})

test('no recovery on unrelated replies, earlier turns, user quotations, non-native or changed sessions',async()=>{
  for(const mutate of [f=>f.history.entries.push({role:'user',text:unavailable}),
    f=>f.node.agent='codex',f=>f.node.orcaSessionId='new',f=>f.ui.inspectorNodeId='other',
    f=>f.box.stepSid='plan',f=>f.node.liveState='working',f=>f.history.entries[3].text='ok']){
    const f=fixture()
    mutate(f)
    assert.equal(f.ctx.desktopRecoveryHtml(f.box),'')
    await f.ctx.recoverInDesktop(f.button)
    assert.deepEqual(f.calls,[])
  }
})

test('remote, stale and clipboard-failed actions cannot open a desktop thread',async()=>{
  for(const change of [f=>f.ui.snap.hubMode='standalone',f=>f.node.sessionHost='mini',
    f=>f.ctx.location.hostname='remote.invalid',f=>f.ui.snap.remoteUnavailable=true]){
    const f=fixture()
    change(f)
    assert.doesNotMatch(f.ctx.desktopRecoveryHtml(f.box),/data-cli-recover/)
    await f.ctx.recoverInDesktop(f.button)
    assert.deepEqual(f.calls,[])
  }
  for(const change of [f=>{f.node.orcaSessionId='new';return true},f=>{f.history.nativeTurn='next';return true},()=>false]){
    const f=fixture()
    f.ctx.copyText=async()=>change(f)
    await f.ctx.recoverInDesktop(f.button)
    await f.ctx.openDesktopNode('p','n','wrong')
    assert.deepEqual(f.calls,[])
  }
})

test('error detail on a local bridged worker never copies attachment-only or incomplete wrappers',async()=>{
  for (const text of ['请查看附件','【当前节点任务：半截】\n内部内容','请查看附图。','【附件文件】\n不完整']){
    const f=fixture()
    f.ui.snap.hubMode='remote-bridged'
    f.ui.snap.hubConfig={enabled:true,workerId:'mini'}
    f.node.sessionHost='mini'
    f.box.dataset.stream=JSON.stringify(['p','n','mini','sid',null])
    f.history.state=f.node.liveState='failed'
    f.history.entries[2].text=text
    f.history.entries[3]={kind:'error',detail:unavailable}
    assert.match(f.ctx.desktopRecoveryHtml(f.box),/打开原桌面会话/)
    await f.ctx.recoverInDesktop(f.button)
    assert.deepEqual(f.calls,[['mindflow.openDesktop',{pageId:'p',nodeId:'n',expectedSessionId:'sid'}]])
  }
})

const prefix='【使用 Orca 电脑操控】'
const instruction='请使用 orca-computer-use 技能和 orca computer 处理本轮明确的界面操作，遇拒绝停止。'
function computerFixture() {
  const f=fixture('本机 Chrome 和 Safari 均未获授权。')
  const {ctx,calls,node}=f, page=ctx.activePage()
  const note={dataset:{}}
  const input={value:'保留我的草稿',dataset:{key:node.id,images:'attachments'},focus(){},setSelectionRange(){},
    setRangeText(t,start,end){this.value=this.value.slice(0,start)+t+this.value.slice(end)},oninput(){this.saved=this.value}}
  Object.assign(ctx,{composer:input,byId:id=>id==='computer-note'?note:f.box,
    pendingNodeEdits:new Map(),pendingNodeCreates:new Map(),sessionRelay:()=>'',queueNextMessage:n=>n.liveState==='working',
    callHub:async(name,p)=>{calls.push([name,{...p}]);return {ready:true,accessibility:'unknown',screenshots:'unknown',reason:'权限需在运行时确认'}}})
  const prepare=()=>{
    ctx.syncComputerNote(page,node)
    return ctx.prepareComputerDraft({dataset:{computerKey:ctx.computerKey(page,node)},isConnected:true})
  }
  return {...f,note,input,page,prepare,valid:()=>ctx.checkComputerDraft(page,node,input.value.trim())}
}

test('current browser denial in Chinese and Markdown diagnostics survives a done reply, quotes and resolved incidents do not',()=>{
  const f=computerFixture()
  for(const message of ['Chrome 和 Safari 未获授权','浏览器连接目前不可用。','无法控制 Safari','Chrome 没有获得授权',
    '浏览器访问主机不可用','电脑操作未获批准','错误为 `The browser access host is unavailable`。','`Computer Use was not approved`']){
    f.history.entries.at(-1).text=message
    assert.match(f.ctx.computerRecoveryHtml(f.box),/用 Orca 电脑操控/,message)
  }
  for(const message of ['> Chrome 未获授权','「浏览器连接不可用」','示例：`The browser access host is unavailable`',
    'Chrome 未获授权。现在已恢复连接。','浏览器连接不可用，但现在可以正常操作。','之前 Safari 未获授权，现在正常。',
    'Chrome 已连接','```text\n浏览器连接不可用\n```']){
    f.history.entries.at(-1).text=message
    assert.equal(f.ctx.computerRecoveryHtml(f.box),'',message)
  }
  f.history.entries.push({role:'user',text:'Chrome 未获授权'},{role:'assistant',text:'已经完成。'})
  assert.equal(f.ctx.computerRecoveryHtml(f.box),'')
})

test('both runtimes prepare one visible prefix without importing chat or changing attachments, unknown permissions stay unknown',async()=>{
  for(const agent of ['codex','codex-native']){
    const f=computerFixture()
    f.node.agent=agent
    assert.match(f.ctx.computerRecoveryHtml(f.box),/用 Orca 电脑操控/)
    f.node.orcaSessionId=''
    assert.match(f.ctx.computerButton(f.page,f.node),/用 Orca 电脑操控/)
    await f.prepare();await f.prepare()
    assert.deepEqual(f.calls,Array(2).fill(['mindflow.computerStatus',{}]))
    assert.equal(f.input.value,prefix+'\n'+instruction+'\n保留我的草稿')
    assert.equal(f.input.saved,f.input.value)
    assert.equal(f.input.dataset.images,'attachments')
    assert.match(f.note.textContent,/权限需在运行时确认.*辅助功能 未知.*截屏 未知/)
    assert.match(f.note.textContent,agent==='codex'?/Orca 托管/:/Codex CLI/)
    assert.doesNotMatch(f.note.textContent,/已授权/)
    assert.ok(f.valid())
  }
})

test('only local Dashboard execution targets, including a pinned bridged worker, can request a check',async()=>{
  for(const change of [f=>f.ctx.location.hostname='outside.invalid',f=>f.ctx.isOrcaFrame=true,f=>f.ui.snap.hubMode='standalone',
    f=>f.node.sessionHost='other',f=>Object.assign(f.node,{sessionHost:'local',launchedHost:'other'}),f=>f.node.host='other',f=>f.ui.hubDisconnected=true,f=>f.ui.snap.remoteUnavailable=true,
    f=>f.node.planId='plan',f=>f.node.liveState='offline']){
    const f=computerFixture()
    change(f)
    await f.prepare()
    assert.equal(f.calls.length,0)
    assert.equal(f.ctx.computerButton(f.page,f.node),'')
  }
  const f=computerFixture()
  Object.assign(f.ui.snap,{hubMode:'remote-bridged',hubConfig:{enabled:true,workerId:'mini'}})
  f.node.host='auto'
  assert.equal(f.ctx.computerLocal(f.node),false)
  f.node.sessionHost='mini'
  await f.prepare()
  assert.ok(f.valid())
  f.node.host='another'
  assert.equal(f.valid(),false)
  f.node.host='auto';f.node.orcaSessionId=''
  assert.equal(f.ctx.computerLocal(f.node),false)
})

test('status failure, rebinding and intervening edits never replace the draft',async()=>{
  for(const change of [f=>f.node.orcaSessionId='different',f=>f.ui.inspectorNodeId='elsewhere',f=>f.input.value='新草稿',
    f=>f.ui.hubDisconnected=true,f=>f.input.dataset.key='other']){
    const f=computerFixture()
    const pending=f.prepare()
    change(f)
    await pending
    assert.doesNotMatch(f.input.value,/电脑操控/)
  }
  const f=computerFixture()
  f.ctx.callHub=async()=>({ready:false,accessibility:'denied',screenshots:'unknown',reason:'未就绪'})
  await f.prepare()
  assert.equal(f.input.value,'保留我的草稿')
  assert.match(f.note.textContent,/未就绪.*已拒绝/)
  f.ctx.callHub=async()=>{throw Error('检查超时')}
  await f.prepare()
  assert.match(f.note.textContent,/检查超时/)
  assert.equal(f.input.value,'保留我的草稿')
})

test('empty instructions, quotes, old bindings, offline, busy or queued drafts cannot be dispatched',async()=>{
  const f=computerFixture()
  await f.prepare()
  for(const extra of ['','> 请打开浏览器','> 老要求\n\n> 旧选项','“点击”','```\n打开页面\n```','【旧要求】打开浏览器']){
    f.input.value=prefix+'\n'+instruction+'\n'+extra
    assert.equal(f.valid(),false,extra)
  }
  f.input.value+='\n仅查看窗口标题'
  assert.ok(f.valid())
  for(const change of [g=>g.node.liveState='working',g=>g.node.messageQueue=[{}],g=>g.node.orcaSessionId='new',
    g=>g.ui.hubDisconnected=true,g=>g.ctx.pendingNodeEdits.set('n',{}),g=>g.ctx.sessionRelay=()=>'conversation']){
    const g=computerFixture()
    await g.prepare()
    change(g)
    assert.equal(g.valid(),false)
  }
})

test('only manual send carries the original local or bridged computerTarget, never steer or queue',async()=>{
  for(const bridged of [true,false]){
    const f=computerFixture(), {ctx,node,input,calls,ui}=f
    if(bridged) {
      Object.assign(ui.snap,{hubMode:'remote-bridged',hubConfig:{workerId:'mini',enabled:true}})
      Object.assign(node,{host:'auto',sessionHost:'mini',agent:'codex'})
    } else node.orcaSessionId=''
    const els={'ins-input':input,'ins-messages':f.box,'ins-send-btn':{},'target-project':{hidden:true},'computer-note':f.note}
    Object.assign(ctx,{byId:id=>els[id],document:{getElementById:id=>els[id]},pendingImages:()=>[],
      checkTarget:()=>true,checkAttachmentLimits:()=>true,resolvingAttachments:new Set(),storeDraft(){},resizeComposer(){},
      updateSendAvailability(){},mobileMedia:{matches:false},optimisticSends:new Map(),beginDispatch:()=>()=>{},
      showTaskDetails(){},renderAll(){},repaintOptimisticInPlace(){},acceptChatSnapshot(){},refreshInspectorChat(){}})
    vm.runInContext(section('chat','  async function dispatchOptimisticSend','  async function stopInspectorPrompt')+
      section('chat','  async function sendInspectorPrompt',"  document.getElementById('ins-input').addEventListener"),ctx)
    await f.prepare()
    assert.equal(calls.length,1)
    const saved=input.value
    const sid=node.orcaSessionId
    node.orcaSessionId='rebound'
    await ctx.sendInspectorPrompt()
    assert.equal(calls.length,1)
    assert.equal(input.value,saved)
    node.orcaSessionId=sid
    await ctx.sendInspectorPrompt({steer:true})
    assert.equal(calls[1][0],'mindflow.runNode')
    assert.deepEqual({...calls[1][1].computerTarget},{sessionId:sid,host:bridged?'mini':'local'})
    assert.equal(calls[1][1].steer,false)
    assert.equal(calls[1][1].promptOverride,saved)
    input.value='普通聊天'
    await ctx.sendInspectorPrompt()
    assert.equal(calls[2][0],'mindflow.runNode')
    assert.equal(Object.hasOwn(calls[2][1],'computerTarget'),false)
  }
})

test('only native preflight shows the manual local Orca path on success, refusal and errors',async()=>{
  for (const agent of ['codex-native','codex']) {
    for (const outcome of ['ready','denied','error']) {
      const f=computerFixture()
      f.node.agent=agent
      const original=f.input.value
      f.ctx.callHub=async(name,args)=>{
        f.calls.push([name,{...args}])
        if (outcome==='error') throw Error('超时')
        return {ready:outcome==='ready',reason:'检查结果',accessibility:'unknown',screenshots:'unknown'}
      }
      await f.prepare()
      assert.deepEqual(f.calls,[['mindflow.computerStatus',{}]])
      assert.equal(f.node.agent,agent)
      assert.equal(f.node.orcaSessionId,'sid')
      assert.equal(f.input.value,outcome==='ready'?prefix+'\n'+instruction+'\n'+original:original)
      assert.doesNotMatch(f.input.value,/只读沙箱/)
      if (agent==='codex-native') {
        assert.match(f.note.textContent,/Codex CLI 可能受只读沙箱限制。需要操控窗口时，建议新建本机 Orca 托管的 Codex 节点。/)
        assert.match(f.note.textContent,/＋ 新建.*执行模式.*Orca.*运行设备.*本机.*AI 模型.*Codex · OpenAI.*仅创建/)
      } else assert.doesNotMatch(f.note.textContent,/只读沙箱|＋ 新建/)
    }
  }
})
