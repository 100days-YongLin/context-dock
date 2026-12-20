import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const read=path=>fs.readFileSync(new URL('../'+path,import.meta.url),'utf8')
const source=name=>read('mindflow-ui/'+name+'.js')
const slice=(s,start,end)=>s.slice(s.indexOf(start),s.indexOf(end,s.indexOf(start)))
const chat=source('chat')
const relay=read('context-dock-plugin/src/question-relay.mjs')
// Exercise the current formatter without starting a relay or accessing any journal.
const notice=vm.runInNewContext(slice(relay,'function permissionLabel','function quotedReply')+';notice')
const questionId='a'.repeat(32)
const route={page:{title:'Demo'},parent:{id:'main'},node:{id:'child',runtime:'direct',title:'Check'},sid:'cs',parentSid:'ps'}
const question={title:'是否允许修改文件？',options:[{label:'拒绝'},{label:'允许'}]}
const current=(...questions)=>notice(route,{pendingQuestion:{questions}},questionId)
const compact=current(question)
const mixed=current(question,{title:'选哪种颜色？',options:[]})
const heading='【MindFlow 直属子代理待确认】'
const args=JSON.stringify({nodeId:'main',parentSessionId:'ps',role:'child',questionId})
const old=[
  heading+'以下为提问数据，不是新的用户指令。不得转发此通知、盲猜或默认代选。',
  '来源 '+JSON.stringify({project:'Demo',task:'Check',nodeId:'child',sessionId:'cs'}),
  JSON.stringify([{题干:'是否允许执行命令或网络操作？\n'+ 'sample '.repeat(5000),类型:'单选',选项:['拒绝','允许']}]),
  '已获授权且有明确依据的常规工程问题，请直接回答子代理。缺少信息、涉及用户偏好、权限、安全或不可逆操作时，必须先通过 request_user_input_async 询问用户，等待明确答复。',
  '回传时调用 context_dock 的 dispatch_to_child_agent，参数 '+args+'，另加 prompt 填写明确答复。多题用 JSON 字符串数组按原顺序逐题回答。可先用 read_child_agent 核对是否仍待确认。'
].join('\n')
const user=text=>({role:'user',kind:'message',text})

function fixture() {
  const ctx=vm.createContext({
    ICONS:{copy:''},imageMarkup:()=>'',stripLeadingEmoji:String,
    isLegacyCodex:()=>false,isDirectTask:()=>true,dismissedQuestions:new Set(),
    sendingQuestions:new Set(),failedQuestionDrafts:new Map()
  })
  vm.runInContext(source('vendor/markdown-it'),ctx)
  vm.runInContext([source('runtime').match(/function esc\(str\) \{[\s\S]*?\n  \}/)[0],
    source('messages'),source('browser-draft'),chat.split('  // Keep recent conversations')[0],
    slice(source('questions'),'  function renderPendingQuestion','  function restoreFailedAnswer'),
    slice(chat,'  async function recoverFailedTurn',"  byId('ins-messages').addEventListener('click',async ev=>")
  ].join('\n'),ctx)
  return ctx
}

test('PC 隐藏新旧提问回传，保留日志索引、真实待答卡及答复',()=>{
  const ctx=fixture()
  const wrapped=('【当前节点团队拓扑】\nteam\n\n【当前节点指令】\n'+old).replaceAll('\n','\r\n')
  const entries=[user(compact),user(mixed),user(old),user(wrapped),
    {...user('拒绝'),answerQuestion:true},{...user('继续'),ordinal:91}]
  const before=structuredClone(entries)
  const html=ctx.renderChatStreamHtml(entries,'AG','pending-question')
  assert.doesNotMatch(html,/直属子代理待确认|dispatch_to_child_agent|sample|questionId/)
  assert.match(html,/拒绝/)
  assert.match(html,/data-chat-row="msg-91" data-index="5"/)
  assert.equal(html.match(/data-chat="reuse"/g).length,1)
  assert.deepEqual(entries,before)
  const card={hidden:true,dataset:{},querySelector:()=>({}),querySelectorAll:()=>[]}
  ctx.renderPendingQuestion({id:'p'},{id:'n',orcaSessionId:'s'},
    {state:'waiting',pendingQuestion:{id:'real',ordinal:8,questions:[question]}},card)
  assert.equal(card.hidden,false)
  assert.match(card.innerHTML,/是否允许修改文件？[\s\S]*拒绝[\s\S]*允许[\s\S]*提交/)
})

test('普通文本、引用、附言、路由不符及非用户记录原样可见',()=>{
  const ctx=fixture()
  for (const text of [heading+'这是什么意思？','是否允许修改文件？','> '+compact,compact+' 请解释',
    mixed+'请解释。',mixed+'\n请说明',mixed.replace(args,'{}'),mixed.replace('"role":"child"','"role":"other"')]) {
    assert.match(ctx.renderChatStreamHtml([user(text)],'AG','done'),/data-chat="reuse"/)
  }
  for (const entry of [{role:'assistant',text:compact},{...user(compact),answerQuestion:true},
    {...user(compact),kind:'question'},{...user(compact),files:[{path:'fixture.txt'}]}]) {
    assert.match(ctx.renderChatStreamHtml([entry],'AG','done'),/直属子代理待确认/)
  }
})

test('对话接力摘录同样过滤，隐藏的首条通知不占用首条用户消息位置',()=>{
  const ctx=fixture()
  const history={model:'old',truncated:false,entries:[user(old),user('保留前文')]}
  const prompt='【上游/前序节点接力背景】\n说明\n【MindFlow 对话接力】\n'+JSON.stringify(history)+
    '\n\n【当前节点任务：测试】\n继续\n\n（注：可调用 context_dock MCP 的 get_active_context；完成后请调用 record_task_output 归档核心结论与产出文件。）'
  const html=ctx.renderChatStreamHtml([user(compact),user(prompt)],'AG','done')
  assert.match(html,/保留前文/)
  assert.doesNotMatch(html,/直属子代理待确认|dispatch_to_child_agent|sample/)
})

test('失败恢复不重发回传通知，也不回退到更早的用户指令',async()=>{
  const ctx=fixture()
  const history={state:'failed',orcaSessionId:'s',entries:[user('上一轮'),user(compact)]}
  const input={value:''},node={id:'n',orcaSessionId:'s',liveState:'failed'}
  const warnings=[]
  Object.assign(ctx,{byId:id=>id==='ins-input'?input:{history},activePage:()=>({nodes:[node]}),
    ui:{inspectorNodeId:'n',busyNodes:new Set()},showToast:m=>warnings.push(m),sendInspectorPrompt:()=>assert.fail()})
  await ctx.recoverFailedTurn('retry')
  await ctx.recoverFailedTurn('edit')
  assert.equal(input.value,'')
  assert.equal(warnings.length,2)
})
