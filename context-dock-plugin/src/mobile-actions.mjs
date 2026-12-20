import {hubDeliveries,hubBytes} from './mobile-hub-files.mjs'
import {mobileFiles} from './mobile-files.mjs'
import {randomUUID} from 'node:crypto'
import {unpackPrompt} from './prompt-decoder.mjs'
import {isCodexThread} from './codex-native.mjs'

export function deny(message='手机端不支持该操作',statusCode=403) {
  throw Object.assign(Error(message),{statusCode,mobileSafe:true})
}
const claim='mindflow.claimDelivery'
const snapshot='mindflow.getSnapshot', read='mindflow.readChat', send='mindflow.runNode', stop='mindflow.stopNode'
const valid=(s,max=256)=>typeof s==='string' && s.length>0 && s.length<=max
const states=new Set(['working','idle','done','failed','interrupted','waiting','blocked','offline','paused'])
const state=value=>states.has(value)?value:'idle'
const value=x=>typeof x==='string'?x:''
const text=(x,max=32000)=>value(x).slice(0,max)
const allowed=n=>n.kind!=='resource' && !isCodexThread(n) && !n.readOnly
const runtime=n=>n.runtime==='direct'?'direct':'orca'

// Never forward worker errors, paths or queue contents to the phone.
function guidance(n) {
  if (n.sessionBlocked) {
    if (n.sessionBlockCause==='occupied') return '会话被占用。请在 Mac 退出占用窗口，核对待发消息后恢复。'
    if (n.sessionBlockCause==='returned') return '消息已退回。请在 Mac 核对原会话和待发消息后恢复。'
    return '投递未确认。请在 Mac 核对原会话后恢复，勿重复发送。'
  }
  if (n.liveState==='offline') return '设备离线。请唤醒执行电脑并检查网络，再刷新。'
  if (n.queueFailure || n.queuePaused) return '待发队列已暂停，请在 Mac 核对并恢复。'
  if (n.messageQueue?.length) return '消息正在排队，请等待送达，勿重复发送。'
  if (n.liveState==='failed') {
    const error=value(n.lastError)
    if (/登录|认证|unauthori[sz]ed|sign in/i.test(error)) return '请在执行电脑重新登录对应引擎，再核对任务。'
    if (/限流|额度|quota|rate limit/i.test(error)) return '请在执行电脑检查额度或限流，稍后重试。'
    if (/超时|timeout|timed out/i.test(error)) return '执行超时，请在电脑核对结果，勿重复发送。'
  }
  return ''
}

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

function taskLayout(n,visibleIds) {
  const visible=id=>id!==n.id && visibleIds.has(id)
  const parentId=visible(n.parentId)?n.parentId:null
  const extra=Array.isArray(n.extraParentIds)?n.extraParentIds:[]
  const extraParentIds=[...new Set(extra.filter(id=>visible(id) && id!==parentId))]
  // Offsets are relative to the automatic tree, not absolute screen positions.
  const {x,y}=n.offset || {}
  const placed=[x,y].every(v=>Number.isFinite(v) && Math.abs(v)<=100000)
  return {parentId,extraParentIds,...(placed && {offset:{x,y}})}
}

// Project every response, including mutation receipts. Never serialize Hub
// configuration, tools, file paths, upstream inputs or unrelated sessions.
function view(snap,pageId) {
  const page=findMobilePage(snap,pageId)
  const visible=page.nodes.filter(allowed)
  const visibleIds=new Set(visible.map(n=>n.id).filter(id=>valid(id)))
  const nodes=visible.map(n=>({
    id:value(n.id),...taskLayout(n,visibleIds),title:text(n.title,256),
    agent:value(n.agent),model:value(n.model),runtime:runtime(n),liveState:state(n.liveState),
    orcaSessionId:value(n.orcaSessionId),hasPendingQuestion:!!n.hasPendingQuestion,
    pendingQuestionKey:value(n.pendingQuestionKey),pendingQuestionTitle:text(n.pendingQuestionTitle,300),
    guidance:guidance(n),sessionBlocked:!!n.sessionBlocked,planId:value(n.planId),lastAssistantMessage:text(n.lastAssistantMessage,1200)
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

function findTask(page,id) {
  const matches=page.nodes.filter(n=>n.id===id)
  if (!valid(id) || matches.length!==1 || !allowed(matches[0])) deny()
  return matches[0]
}

async function claimHubFile(page,node,target,id,device,scope,call) {
  if (!scope.enabled || !/^hub\.[\w-]{43}$/.test(id)) deny()
  const unavailable='交付已变化或无法下载，请到执行任务的原设备领取。'
  try {
    const match=(owner,task,chat)=>hubDeliveries(owner,task,chat,device).find(f=>f.id===id)
    const item=match(page,node,await call(read,target))
    if (!item) deny(unavailable,409)
    const result=await call('mindflow.downloadTaskFile',item.input)
    const buffer=hubBytes(result,scope,item.input)
    if (!buffer) deny(unavailable,409)
    // A worker download can outlive the turn, its owner or the phone grant.
    const chat=await call(read,target)
    const fresh=findMobilePage(await call(snapshot,{}),page.id)
    if (!match(fresh,findTask(fresh,node.id),chat)) deny(unavailable,409)
    return {buffer,name:item.name}
  } catch (error) {
    if (error?.mobileSafe && error.statusCode===401) throw error
    deny(unavailable,409)
  }
}

export async function mobileAction({name,input={}},pageId,call,device,scope={}) {
  if (![snapshot,read,send,stop,claim].includes(name) || !input || typeof input!=='object' || Array.isArray(input)) deny()
  if (input.pageId!==undefined && input.pageId!==pageId) deny()
  const keys=name===snapshot?['pageId']:['pageId','nodeId','expectedSessionId']
  if (name===claim) keys.push('fileId')
  if (name===send) keys.push('promptOverride','requestId','runtime','answerQuestion','questionId','steer')
  if (Object.keys(input).some(k=>!keys.includes(k))) deny()
  const snap=await call(snapshot,{})
  const page=findMobilePage(snap,pageId)
  if (name===snapshot) return view(snap,pageId)
  const node=findTask(page,input.nodeId)
  const sid=value(node.orcaSessionId)
  if (input.expectedSessionId!==undefined && input.expectedSessionId!==sid) deny('会话已切换，请刷新')
  const target={pageId,nodeId:node.id,expectedSessionId:sid}
  if (name===claim) {
    if (!sid || input.expectedSessionId!==sid || input.pageId!==pageId || !valid(input.fileId,64)) deny()
    if (input.fileId.startsWith('hub.')) return claimHubFile(page,node,target,input.fileId,device,scope,call)
    const file=await mobileFiles(page,node,scope,device,input.fileId)
    if (!file.buffer) deny('文件已变更或不可领取，请刷新后在 Mac 核对。',409)
    return file
  }
  if (name===read) {
    const raw=await call(read,target)
    const chat=chatView(raw,sid)
    const archive=await mobileFiles(page,node,scope,device)
    const current=scope.enabled?hubDeliveries(page,node,raw,device):[]
    if (!current.length) {
      if (scope.enabled && !archive.files.length && !archive.fileHint &&
          /\]\((?!https?:)[^)]*\.[a-z0-9]{1,8}\)/i.test(chat.entries.findLast(e=>e.role==='assistant')?.text || ''))
        archive.fileHint='未能确认本轮可下载文件，请到执行任务的原设备领取。'
      return {...chat,...archive}
    }
    const files=current.map(({id,name})=>({id,name,source:'hub'}))
    return {...chat,files:[...files,...archive.files]}
  }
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
