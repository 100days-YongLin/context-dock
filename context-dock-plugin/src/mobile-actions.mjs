import {randomUUID} from 'node:crypto'
import {unpackPrompt} from './prompt-decoder.mjs'
import {isCodexThread} from './codex-native.mjs'

export function deny(message='手机端不支持该操作',statusCode=403) {
  throw Object.assign(Error(message),{statusCode,mobileSafe:true})
}
const snapshot='mindflow.getSnapshot', read='mindflow.readChat', send='mindflow.runNode', stop='mindflow.stopNode'
const valid=(s,max=256)=>typeof s==='string' && s.length>0 && s.length<=max
const states=new Set(['working','idle','done','failed','interrupted','waiting','blocked','offline','paused'])
const state=value=>states.has(value)?value:'idle'
const value=x=>typeof x==='string'?x:''
const text=(x,max=32000)=>value(x).slice(0,max)
const allowed=n=>n.kind!=='resource' && !isCodexThread(n) && !n.readOnly
const runtime=n=>n.runtime==='direct'?'direct':'orca'

function visibleQuestion(q) {
  if (!q || !valid(q.id,512) || !Array.isArray(q.questions)) return null
  return {id:q.id,ordinal:Number(q.ordinal),questions:q.questions.map(item=>({
    id:text(item.id,512),title:text(item.title),multiSelect:!!item.multiSelect,
    options:(item.options || []).map(o=>({id:text(o.id,512),label:text(o.label)}))
  }))}
}

export function findMobilePage(snap,pageId) {
  if (!snap || snap.remoteUnavailable) deny('当前画布暂不可用，请在 Mac 检查连接',503)
  const pages=snap.pages?.filter(p=>p.id===pageId)
  if (!valid(pageId) || pages?.length!==1) deny('请在 Mac 重新选择画布')
  return pages[0]
}

// Project every response, including mutation receipts. Never serialize Hub
// configuration, tools, file paths, upstream inputs or unrelated sessions.
function view(snap,pageId) {
  const page=findMobilePage(snap,pageId)
  const nodes=page.nodes.filter(allowed).map(n=>({
    id:value(n.id),parentId:value(n.parentId) || null,title:text(n.title,256),
    agent:value(n.agent),model:value(n.model),runtime:runtime(n),liveState:state(n.liveState),
    orcaSessionId:value(n.orcaSessionId),hasPendingQuestion:!!n.hasPendingQuestion,
    pendingQuestionKey:value(n.pendingQuestionKey),pendingQuestionTitle:text(n.pendingQuestionTitle,300),
    sessionBlocked:!!n.sessionBlocked,planId:value(n.planId),lastAssistantMessage:text(n.lastAssistantMessage,1200)
  }))
  return {activePageId:pageId,pages:[{id:pageId,title:text(page.title,256),nodes}]}
}

const commands=new Set(['goal','status','compact','skills','model','usage','help'])
function chatView(chat,sid) {
  if (!chat || (chat.orcaSessionId && chat.orcaSessionId!==sid)) deny('会话已切换，请刷新')
  const entries=(chat.entries || []).filter(e=>['user','assistant'].includes(e.role) && (!e.kind || e.kind==='message'))
    .slice(-100).map(e=>{
      let body=value(e.text)
      if (e.role==='user') {
        body=unpackPrompt(body)
        if (/^【(?:本节点挂载的输入上下文|当前节点团队拓扑|上游\/前序节点接力背景)】/.test(body)) body='[已隐藏挂载上下文]'
      }
      return {ordinal:Number(e.ordinal),kind:'message',role:e.role,text:text(body)}
    })
  return {orcaSessionId:sid,state:state(chat.state),entries,pendingQuestion:visibleQuestion(chat.pendingQuestion),
    commandsKnown:Array.isArray(chat.commands) && chat.commandsKnown!==false,
    commands:Array.isArray(chat.commands)?[...new Set(chat.commands.filter(c=>commands.has(c)))]:[]}
}

export async function mobileAction({name,input={}},pageId,call,device) {
  if (![snapshot,read,send,stop].includes(name) || !input || typeof input!=='object' || Array.isArray(input)) deny()
  if (input.pageId!==undefined && input.pageId!==pageId) deny()
  const keys=name===snapshot?['pageId']:['pageId','nodeId','expectedSessionId']
  if (name===send) keys.push('promptOverride','requestId','runtime','answerQuestion','questionId','steer')
  if (Object.keys(input).some(k=>!keys.includes(k))) deny()
  const snap=await call(snapshot,{})
  const page=findMobilePage(snap,pageId)
  if (name===snapshot) return view(snap,pageId)
  const node=page.nodes.find(n=>n.id===input.nodeId)
  if (!node || !valid(input.nodeId) || !allowed(node)) deny()
  const sid=value(node.orcaSessionId)
  if (input.expectedSessionId!==undefined && input.expectedSessionId!==sid) deny('会话已切换，请刷新')
  const target={pageId,nodeId:node.id,expectedSessionId:sid}
  if (name===read) return chatView(await call(read,target),sid)
  if (name===stop) {
    if (!sid && !node.planId) deny('没有可停止的会话')
    const result=await call(stop,target)
    return {mode:text(result.mode,32),snapshot:view(result.snapshot,pageId)}
  }
  const prompt=value(input.promptOverride).trim()
  if (!valid(prompt,12000)) deny('请输入 1 至 12000 字的消息',400)
  if (node.planId || node.sessionBlocked || (input.runtime!==undefined && input.runtime!==runtime(node))) deny('请先在 Mac 核对任务状态')
  const answer=input.answerQuestion===true
  if (answer) {
    if (!sid || input.expectedSessionId!==sid || !valid(input.questionId,512)) deny('请刷新后重新确认提问')
    const q=chatView(await call(read,target),sid).pendingQuestion
    if (q?.id!==input.questionId) deny('提问已变化，请刷新')
  } else if (input.steer || input.questionId || node.hasPendingQuestion) deny('请先处理当前提问')
  else if (node.liveState==='working') deny('任务正在运行，请结束后再发送',409)
  const id=input.requestId ?? randomUUID()
  if (!valid(id,128) || device.sent.has(id)) deny('请求已处理或标识无效，请刷新核对',409)
  device.sent.add(id)
  const result=await call(send,{...target,runtime:runtime(node),promptOverride:prompt,
    requestId:'mobile:'+device.id+':'+id,...(answer && {answerQuestion:true,questionId:input.questionId,steer:true})})
  return {...view(result,pageId),dispatchQueued:result.dispatchQueued===true,
    ...(answer && {answerDelivery:result.answerDelivery==='confirmed'?'confirmed':'requested'})}
}
