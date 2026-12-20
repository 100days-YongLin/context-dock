import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source=name=>fs.readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
function fixture() {
  const node={id:'parent',orcaSessionId:'session',sessionHost:'mini',liveState:'working',
    hasPendingQuestion:true,pendingQuestionKey:'session:42'}
  const page={id:'owner',nodes:[node]}
  const field={},submit={},close={}
  const rows=Array.from({length:3},()=>({classList:{toggle(){}},firstElementChild:{},setAttribute(){}}))
  const form={dataset:{},isConnected:true,replaceChildren(){},
    querySelectorAll:()=>[{querySelector:()=>field,querySelectorAll:()=>rows}],
    querySelector:s=>s==='.question-submit'?submit:close}
  const drawer={dataset:{key:'unrelated:7'},replaceChildren(){assert.fail('unrelated drawer was cleared')}}
  const chat={state:'working',orcaSessionId:'session',entries:[{role:'user'}],
    pendingQuestion:{id:'call',ordinal:42,questions:[{title:'选项',multiSelect:true,options:[{label:'甲'},{label:'乙'}]}]}}
  const sent=[],requests=[],optimisticSends=new Map()
  const ui={snap:{pages:[page]},activeOverview:true,inspectorNodeId:'other'}
  const c=vm.createContext({ui,activePage:()=>({id:'other',nodes:[]}),esc:String,markdown:{renderInline:String},
    requestAnimationFrame(){},drawEdges(){},renderAll(){},showToast(){},optimisticSends,
    getNodeOptimisticSends:id=>optimisticSends.get(id)||[],dispatchOptimisticSend:async entry=>{sent.push(entry)},
    callHub:async(name,input)=>{requests.push([name,{...input}]);return chat}})
  vm.runInContext(source('navigation').split('  function locateTask')[0]+source('browser-draft')+source('questions'),c)
  c.document={getElementById(id){assert.equal(id,'pending-question-card');return drawer}}
  const load=()=>c.loadCanvasQuestion(form,page,node,c.canvasQuestionKey(node))
  return {node,page,form,chat,load,requests,field,submit,rows,sent,c}
}

test('only the original root with a live, undismissed question can show a bubble',()=>{
  const {c,node}=fixture()
  assert.equal(c.canvasQuestionKey(node),'session:42')
  for (const patch of [{agent:'codex-native'},{agent:'codex-desktop'},{parentId:'p'},{kind:'resource'},{orcaSessionId:''},{liveState:'failed'},
    {liveState:'offline'},{hasPendingQuestion:false},{pendingQuestionKey:''}]) {
    assert.equal(c.canvasQuestionKey({...node,...patch}),'')
  }
  c.hideQuestion({replaceChildren(){}},{id:'call'},node.pendingQuestionKey)
  assert.equal(c.canvasQuestionKey(node),'')
})

test('overview answers the owning page once without using the open inspector or its history',async()=>{
  const {load,requests,rows,field,submit,sent,form}=fixture()
  await load()
  assert.deepEqual(requests,[['mindflow.readChat',{pageId:'owner',nodeId:'parent',sessionHost:'mini',expectedSessionId:'session'}]])
  rows[1].onclick()
  field.value='补充'
  field.oninput()
  await submit.onclick()
  await submit.onclick()
  assert.equal(sent.length,1)
  assert.deepEqual([sent[0].pageId,sent[0].nodeId,sent[0].steer,sent[0].baselineUserCount,sent[0].text],
    ['owner','parent',true,1,'> 选项\n\n乙、补充'])
  assert.equal(form.hidden,true)
})

test('a stale read or detached control cannot answer another session or question',async()=>{
  const stale=fixture()
  stale.chat.pendingQuestion.ordinal=100
  await stale.load()
  assert.match(stale.form.innerHTML,/重试/)
  assert.equal(stale.submit.onclick,undefined)
  for (const invalidate of [
    f=>{f.node.pendingQuestionKey='session:43'},
    f=>{f.node.parentId='p'},
    f=>{f.form.isConnected=false},
    f=>{f.page.nodes=[{...f.node,orcaSessionId:'new'}]}
  ]) {
    const f=fixture()
    await f.load()
    f.rows[0].onclick()
    invalidate(f)
    await f.submit.onclick()
    assert.deepEqual(f.sent,[])
  }
})

for (const runtime of ['orca','direct']) for (const surface of ['drawer','canvas'])
test(surface+' '+runtime+' rejects missing, retired or replaced questions even at the same ordinal',async()=>{
  for (const change of ['missing','retired','replacement','detached','new session','new host']) {
    const {node,page,form,rows,chat,submit,load,c,sent}=fixture()
    node.runtime=runtime
    if (change==='missing') chat.pendingQuestion.id='  '
    node.pendingQuestion=chat.pendingQuestion
    Object.assign(c,{activePage:()=>page,showToast(){},document:{getElementById:id=>id==='pending-question-card'?form:{messages:[]}}})
    c.ui.inspectorNodeId=node.id
    if (surface==='drawer') c.renderPendingQuestion(page,node,chat)
    else await load()
    rows[0].onclick()
    if (change==='retired') Object.assign(node,{hasPendingQuestion:false,pendingQuestionKey:'',pendingQuestion:null})
    if (change==='replacement') node.pendingQuestion={...node.pendingQuestion,id:'new'}
    if (change==='detached') form.isConnected=false
    if (change==='new session') node.orcaSessionId='other'
    if (change==='new host') node.sessionHost='other'
    await submit.onclick()
    assert.deepEqual(sent,[],change)
  }
})

test('the same question has a stable identity across surfaces and a replacement gets its own ID',async()=>{
  async function answer(id,surface) {
    const {node,page,form,rows,chat,submit,load,c,sent}=fixture()
    chat.pendingQuestion.id=id
    node.pendingQuestion=chat.pendingQuestion
    node.messageQueue=[{text:'later'}]
    c.ui.inspectorNodeId=node.id
    Object.assign(c,{activePage:()=>page,document:{getElementById:key=>key==='pending-question-card'?form:{messages:[]}}})
    if (surface==='drawer') c.renderPendingQuestion(page,node,chat)
    else await load()
    rows[0].onclick()
    await submit.onclick()
    assert.equal(sent.length,1)
    assert.equal(sent[0].questionId,id)
    assert.equal(node.messageQueue.length,1)
    return sent[0].id
  }
  const id=await answer('original','canvas')
  assert.equal(await answer('original','drawer'),id)
  assert.notEqual(await answer('new','drawer'),id)
})

test('an unsuccessful direct send restores eligibility for the question',async()=>{
  const {c,load,node,rows,submit}=fixture()
  c.dispatchOptimisticSend=async entry=>{entry.state='failed'}
  await load()
  rows[0].onclick()
  await submit.onclick()
  assert.equal(c.canvasQuestionKey(node),'session:42')
})

for (const runtime of [undefined,'direct']) for (const state of ['working','waiting','blocked','done']) for (const surface of ['drawer','canvas'])
test(surface+' '+(runtime || 'legacy')+' '+state+' answers steer the original session even with a pending model switch',async()=>{
  const {c,node,page,form,rows,chat,submit,load}=fixture()
  node.runtime=runtime
  node.liveState=chat.state=state
  Object.assign(node,{model:'new',launchedModel:'old',effort:'high',launchedEffort:'low'})
  const calls=[]
  Object.assign(c,{activePage:()=>page,document:{getElementById:id=>id==='pending-question-card'?form:{messages:[]}},
    beginDispatch:()=>()=>{},showTaskDetails(){},repaintOptimisticInPlace(){},acceptChatSnapshot(){},
    refreshInspectorChat(){},callHub:async(name,args)=>{calls.push({name,...args});return c.ui.snap}})
  if (surface==='drawer') {
    c.ui.inspectorNodeId=node.id
    c.renderPendingQuestion(page,node,chat)
  } else {
    node.pendingQuestion=chat.pendingQuestion
    await load()
  }
  const js=source('chat')
  vm.runInContext(js.slice(js.indexOf('  async function dispatchOptimisticSend'),js.indexOf('  async function stopInspectorPrompt')),c)
  rows[0].onclick()
  await submit.onclick()
  assert.equal(calls.length,1)
  const [request]=calls
  assert.deepEqual([request.name,request.answerQuestion,request.expectedSessionId,request.nodeId,request.promptOverride],
    ['mindflow.runNode',true,'session','parent','> 选项\n\n甲'])
  assert.equal(request.steer,true)
  assert.equal(request.runtime,runtime)
  assert.equal(request.questionId,'call')
  assert.ok(request.requestId)
  assert.equal(node.model,'new')
  assert.equal(node.effort,'high')
})

for (const surface of ['drawer','canvas']) test(surface+' preserves choices and free text on failure and retries once without queueing',async()=>{
  const {c,node,page,form,rows,field,chat,submit,load}=fixture()
  node.liveState=chat.state='waiting'
  const calls=[],saved=[]
  const composer={value:'下一轮草稿',images:['附件']}
  const drawer=surface==='drawer'?form:{dataset:{}}
  Object.assign(c,{activePage:()=>page,document:{getElementById:id=>id==='pending-question-card'?drawer:
    id==='ins-input'?composer:{messages:[]}},localStorage:{setItem:(k,v)=>saved.push(v)},
    beginDispatch:()=>()=>{},showTaskDetails(){},repaintOptimisticInPlace(){},acceptChatSnapshot(){},showToast(){},
    refreshInspectorChat(){},callHub:async(name,args)=>{
      calls.push({name,...args})
      if(calls.length===1) throw Error('offline')
      return c.ui.snap
    }})
  const js=source('chat')
  vm.runInContext(js.slice(js.indexOf('  async function dispatchOptimisticSend'),js.indexOf('  async function stopInspectorPrompt')),c)
  node.pendingQuestion=chat.pendingQuestion
  if(surface==='drawer'){
    c.ui.inspectorNodeId=node.id
    c.renderPendingQuestion(page,node,chat)
  }else await load()
  rows[0].onclick()
  field.value='保留自定义输入'
  field.oninput()
  const attempt=submit.onclick()
  await submit.onclick()
  await attempt
  assert.equal(calls.length,1)
  assert.equal(saved.length,0)
  assert.equal(c.getNodeOptimisticSends(node.id).length,0)
  if(surface==='canvas') {
    field.value=''
    await load()
  }
  assert.equal(form.hidden,false)
  assert.equal(field.value,'保留自定义输入')
  assert.equal(submit.disabled,false)
  await submit.onclick()
  assert.equal(calls.length,2)
  assert.ok(calls[0].requestId)
  assert.equal(calls[1].requestId,calls[0].requestId)
  for(const call of calls) assert.deepEqual(
    [call.name,call.steer,call.answerQuestion,call.expectedSessionId,call.promptOverride,call.files.length,call.images.length],
    ['mindflow.runNode',true,true,'session','> 选项\n\n甲、保留自定义输入',0,0])
  assert.equal(form.hidden,true)
  assert.equal(saved.length,1)
  assert.doesNotMatch(saved[0],/保留自定义输入/)
  assert.deepEqual(composer,{value:'下一轮草稿',images:['附件']})
})

function queueFixture() {
  const f=fixture()
  const {c}=f
  vm.runInContext(source('messages').split('  const markdown =')[0]+
    source('runtime').match(/function esc\(str\) \{[\s\S]*?\n  \}/)[0],c)
  c.ICONS={stack:'≡'}
  c.document.createElement=()=>({isConnected:true,setAttribute(k,v){this[k]=v},addEventListener(){}})
  return f
}

test('canvas queue limits numbered previews, unpacks user text and never exposes private metadata',()=>{
  const {c,node,page}=queueFixture()
  const [current,legacy]=vm.runInContext('browserHeaders',c)
  const raw='【本节点挂载的输入上下文】\nprivate-context\n\n【当前节点任务：示例】\n'+current+'检查\n  <img>\n\n（注：可调用 context_dock MCP 的 get_active_context；完成后请调用 record_task_output 归档核心结论与产出文件。）'
  node.messageQueue=[{text:raw,sendError:'private-error'},{text:legacy+'继续'},
    {imageMeta:[{name:'private-image'}],fileMeta:[{name:'private-file'}]},{text:'hidden fourth'}]
  const summary=c.canvasQueueSummary(node)
  assert.deepEqual([...summary.rows],['检查 <img>','继续','1 张图片 · 1 个文件'])
  const button=c.canvasQueueBubble(page,node,summary)
  assert.match(button.innerHTML,/待发 4.*发送失败.*查看全部.*检查 &lt;img&gt;.*继续/s)
  assert.doesNotMatch(button.innerHTML,/private|<img>|mindflow_browser|仅本轮|hidden fourth/)
  assert.equal(c.canvasQueuePreview({text:'【当前节点团队拓扑】\nprivate'}),'含上下文的消息')
  assert.equal(c.canvasQueuePreview({text:'【当前节点团队拓扑】\nprivate\n\n【用户指令】\n查看结果'}),'查看结果')
  assert.equal(c.canvasQueuePreview({text:'文'.repeat(500)}),'文'.repeat(60)+'…')
  assert.equal(c.canvasQueuePreview({text:'讨论【后台浏览器 · 仅本轮】'}),'讨论【后台浏览器 · 仅本轮】')
  for(const patch of [{kind:'resource'},{planId:'p'},{agent:'codex-native'},{messageQueue:[]}]){
    assert.equal(c.canvasQueueSummary({...node,...patch}),null)
  }
})

test('queue bubble opens the exact overview owner and ignores link gestures and detached clicks',()=>{
  const {c,node,page}=queueFixture()
  Object.assign(node,{parentId:'root',messageQueue:[{text:'下一步'}],queuePaused:true})
  const opened=[]
  let current={id:'another',nodes:[{id:node.id}]}
  Object.assign(c,{activePage:()=>current,runUiTask:fn=>fn(),openNodeChat:id=>opened.push([current.id,id]),
    useOverviewOwner:id=>{assert.equal(id,page.id);current=page}})
  const btn=c.canvasQueueBubble(page,node,c.canvasQueueSummary(node))
  assert.match(btn.innerHTML,/已暂停/)
  const click=()=>btn.onclick({stopPropagation(){}})
  c.ui.linkingFromId='link'
  click()
  c.ui.linkingFromId=''
  btn.isConnected=false
  click()
  assert.deepEqual(opened,[])
  btn.isConnected=true
  click()
  assert.deepEqual(opened,[[page.id,node.id]])
})

test('canvas signature changes on same-size reorder, edits, pause and clear',()=>{
  const {c,node,page}=queueFixture()
  Object.assign(c,{resolveSelectedNodeInPage:()=>null,unreadRootIds:()=>[],cleanNodeOutputs:()=>[]})
  Object.assign(c.ui,{busyNodes:[],expandedInputs:[],expandedOutputs:[]})
  const js=source('canvas')
  vm.runInContext(js.slice(js.indexOf('  function computeTreeSignature'),js.indexOf('  function isUserEditingInCanvas')),c)
  const sig=()=>c.computeTreeSignature(page)
  const empty=sig()
  node.messageQueue=[{text:'one'},{text:'two'}]
  const first=sig()
  node.messageQueue.reverse()
  const second=sig()
  node.messageQueue[0].text='edited'
  const edit=sig()
  node.queuePaused=true
  assert.equal(new Set([empty,first,second,edit,sig()]).size,5)
  node.messageQueue=[]
  assert.equal(sig(),empty)
})

test('vertical connectors leave the queued card from the side in either direction',()=>{
  const c=vm.createContext({})
  vm.runInContext(source('edges'),c)
  const upper={top:0,left:0,width:316,height:80,queueBelow:true}
  const lower={...upper,top:300,queueBelow:false}
  assert.match(c.edgeGeometry(upper,lower).d,/^M 316 40 H .* V .* H 316$/)
  assert.match(c.edgeGeometry(lower,upper).d,/^M 316 340 H .* V .* H 316$/)
  upper.queueBelow=false
  assert.match(c.edgeGeometry(upper,lower).d,/^M 158 80 C /)
})

test('drawer rechecks the same question and owner when history leads the snapshot',async()=>{
  for (const change of ['same host','new host','new session','new inspector','new epoch','invalid id','missing id','changed answer','retired']) {
    const {node,page,form,rows,chat,submit,c,sent}=fixture()
    const notices=[]
    if (change==='invalid id') chat.pendingQuestion.id='bad\nkey'
    if (change==='missing id') delete chat.pendingQuestion.id
    chat.epoch='first'
    Object.assign(node,{hasPendingQuestion:false,pendingQuestionKey:''})
    c.ui.inspectorNodeId=node.id
    let reads=0
    Object.assign(c,{activePage:()=>page,showToast:text=>notices.push(text),reloadSnapshot(){},
      document:{getElementById:id=>id==='pending-question-card'?form:{messages:[]}},
      callHub:async(name,input)=>{
        reads++
        assert.equal(name,'mindflow.readChat')
        assert.equal(input.expectedSessionId,'session')
        assert.equal(input.sessionHost,'mini')
        return {...chat,epoch:change==='new epoch'?'other':chat.epoch,
          pendingQuestion:change==='retired'?null:chat.pendingQuestion}
      }})
    c.renderPendingQuestion(page,node,chat)
    rows[0].onclick()
    const attempt=submit.onclick()
    page.nodes=[{...node,sessionHost:change==='new host'?'remote':'mini',
      orcaSessionId:change==='new session'?'other':'session'}]
    if (change==='new inspector') c.ui.inspectorNodeId='other'
    if (change==='changed answer') rows[1].onclick()
    await submit.onclick()
    await attempt
    assert.equal(reads,['invalid id','missing id'].includes(change)?0:1,change)
    assert.equal(sent.length,change==='same host'?1:0,change)
    if (change!=='same host') assert.match(notices.join(' '),/刷新|核对|变化/,change)
  }
})
