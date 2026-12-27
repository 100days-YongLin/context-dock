import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source=name=>fs.readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
const nav=source('navigation'), chat=source('chat')
const slice=(code,start,end)=>code.slice(code.indexOf(start),code.indexOf(end))
const tools=['read_child_agent','ask_question'].map(name=>({kind:'tool',state:'running',name}))
const pending={liveState:'waiting',hasPendingQuestion:true,pendingQuestionKey:'session:6'}
const question={ordinal:6,id:'ask',questions:[{title:'确认？',options:[]}]}

function fixture() {
  const node={id:'task',host:'mac',orcaSessionId:'session',agent:'antigravity',liveState:'working',hasPendingQuestion:false}
  const page={id:'page',nodes:[node],runningCount:1}
  const session={host:'mac',orcaSessionId:'session',lastActivityAt:Date.now()}
  const ui={inspectorOpen:true,inspectorNodeId:node.id,chatReqSeq:0,busyNodes:new Set(),
    snap:{pages:[page],orcaSessions:[session],totalRunning:1}}
  const box={dataset:{}},noop=()=>{}
  const ctx=vm.createContext({ui,document:{getElementById:()=>box},composer:{value:''},
    activePage:()=>page,findHostMeta:()=>({online:true}),findModelMeta:()=>({cleanLabel:'AG'}),
    ICONS:{spinner:'SPIN'},esc:String,queueKey:()=>'',pendingNodeCreates:new Map(),recentChats:new Map(),
    directCommands:{hide:noop,refresh:noop},chatViewport:()=>({before:noop}),restoreComposer:noop,showTaskDetails:noop,
    renderWorkflowTrees:noop,renderChrome:noop,trackChanges:noop,getNodeOptimisticSends:()=>[],
    repaintOptimisticInPlace:noop,turnFiles:{clear:noop,show:noop,fallback:noop},
    paintChat:(_,html)=>{box.html=html},renderPendingQuestion:(_,n,data)=>{box.question=data?.pendingQuestion}})
  vm.runInContext([nav.split('  function locateTask')[0],slice(nav,'  function isNodeStoppable','  function updateSendAvailability'),
    chat.split('  function renderRelayHistory')[0],slice(chat,'  const chatBusy=','  const queueTray')].join('\n'),ctx)
  async function read(data={}) {
    ctx.callHub=async method=>{
      assert.equal(method,'mindflow.readChat')
      return {orcaSessionId:'session',state:'working',entries:tools,...data}
    }
    assert.equal(await ctx.refreshInspectorChat(true),true,box.html)
  }
  return {ctx,box,page,node,session,read}
}

test('waiting snapshot wins over running tools, question and stop stay attached to the owner',async()=>{
  const {ctx,box,node,page,read}=fixture()
  Object.assign(node,pending)
  await read({pendingQuestion:question})
  assert.equal(box.question.id,'ask')
  assert.equal(ctx.cardStatus(node,{online:true}).label,'待确认')
  assert.equal(ctx.executing(node,{online:true}),false)
  assert.equal(ctx.isNodeStoppable(page,node),true)
  assert.match(box.html,/待确认/)
  assert.doesNotMatch(box.html,/SPIN|正在执行|正在处理|running/)
  await read({pendingQuestion:{...question,ordinal:5}})
  assert.equal(box.question,null)
  assert.match(box.html,/刷新核查/)
  const child={...node,id:'form',parentId:node.id,orcaSessionId:'child',pendingQuestionKey:'child:9'}
  page.nodes.push(child)
  assert.equal(ctx.downstreamBlockers(page,node)[0].node,child)
})

test('late read cannot restore a retired question, spinner or stop after completion, even on retry failure',async()=>{
  const {ctx,box,node,page,read}=fixture()
  await read()
  assert.match(box.html,/SPIN.*正在执行/)
  let finish
  ctx.callHub=()=>new Promise(resolve=>{finish=resolve})
  const inflight=ctx.refreshInspectorChat(true)
  const latest={...node,liveState:'done'}
  page.nodes=[latest]
  await ctx.refreshInspectorChat()
  assert.doesNotMatch(box.html,/SPIN|停止/)
  finish({entries:tools,state:'working',pendingQuestion:question})
  await inflight
  assert.equal(box.question,null)
  assert.equal(ctx.isNodeStoppable(page,latest),false)
  ctx.callHub=async()=>{throw Error('unavailable')}
  await ctx.refreshInspectorChat(true)
  assert.match(box.html,/刷新失败/)
  assert.doesNotMatch(box.html,/SPIN|停止|待确认/)
})

test('terminal, waiting, read-only and empty histories never animate old tools',()=>{
  const {ctx}=fixture()
  for(const state of ['done','interrupted','cancelled','stopped','blocked','waiting','idle','failed']) {
    for(const entries of [tools,[],[{text:''}]]) {
      assert.doesNotMatch(ctx.renderChatStreamHtml(entries,'AG',state,null,true),/SPIN|正在执行|正在处理|running|stop-inspector/)
    }
  }
  assert.doesNotMatch(ctx.renderChatStreamHtml(tools,'AG','working',null,true,{readOnly:true}),/SPIN|正在执行/)
})

test('silent session offers verification without changing state, then resumes on fresh activity',async()=>{
  const {ctx,node,page,box,session,read}=fixture()
  session.lastActivityAt-=310000
  await read()
  assert.match(box.html,/刷新核查/)
  assert.doesNotMatch(box.html,/SPIN|重发|重试|已失败/)
  assert.equal(node.liveState,'working')
  assert.equal(ctx.isNodeStoppable(page,node),true)
  session.lastActivityAt=Date.now()
  await read()
  assert.match(box.html,/SPIN/)
  assert.doesNotMatch(box.html,/刷新核查/)
})

test('a completed journal retires the old form and prevents stale tool records from restarting it',async()=>{
  const {ctx,node,session,page,box,read}=fixture()
  Object.assign(node,pending)
  await read({pendingQuestion:question})
  const journal={lastTurnState:'completed',lastActivityAt:session.lastActivityAt+1}
  await read({journal,state:'done'})
  assert.equal(node.liveState,'done')
  assert.equal(box.question,null)
  await read({journal:{...journal,lastActivityAt:session.lastActivityAt}})
  assert.equal(ctx.isNodeStoppable(page,node),false)
  assert.doesNotMatch(box.html,/SPIN|待确认|正在执行/)
})
