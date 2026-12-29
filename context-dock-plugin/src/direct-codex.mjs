import {deliveryRule} from './prompt-decoder.mjs'
import {browserConfig} from './direct-browser.mjs'
import {codexModels,modelMismatch,validModelId} from './direct-catalog.mjs'
import {codexQuery,runCodexCommand} from './direct-command-codex.mjs'
const tools=new Set(['commandExecution','fileChange','mcpToolCall','dynamicToolCall','webSearch','imageView','imageGeneration','collabAgentToolCall'])
const nonempty=value=>typeof value==='string' && !!value.trim()

async function answer(method,p,ask,paths,full) {
  if (method==='item/tool/requestUserInput') {
    const answers=Object.create(null)
    for (const q of p.questions) {
      const choices=q.options?.map(o=>o.label) || []
      if (q.isSecret || !choices.length) continue
      const text=await ask(q.question,choices)
      if (text) answers[q.id]={answers:[text]}
    }
    return {answers}
  }
  if (method==='mcpServer/elicitation/request') return {action:'decline',content:null,_meta:null}
  const command=method==='item/commandExecution/requestApproval'
  const permissions=method==='item/permissions/requestApproval'
  if (!command && !permissions && method!=='item/fileChange/requestApproval') return
  if (full) {
    // Never persist an approval, expand a write root or amend a policy.
    if (permissions) {
      const keys=Object.keys(p.permissions || {})
      if (keys.length && keys.every(k=>k==='fileSystem' || k==='network'))
        return {permissions:p.permissions,scope:'turn'}
      return {permissions:{},scope:'turn'}
    }
    const identified=command?nonempty(p.command) || nonempty(p.networkApprovalContext?.host):nonempty(p.itemId)
    const once=p.availableDecisions==null || (Array.isArray(p.availableDecisions) && p.availableDecisions.includes('accept'))
    return {decision:identified && once && !p.grantRoot?'accept':'decline'}
  }
  const detail=command?p.command || JSON.stringify(p.networkApprovalContext):
    permissions?JSON.stringify(p.permissions):[paths,p.grantRoot && '本会话写入目录 '+p.grantRoot].filter(Boolean).join('\n')
  const label=command?'执行命令或网络操作':permissions?'授予本轮权限':'修改文件'
  const title=['是否允许'+label+'？',p.cwd,detail,p.reason].filter(Boolean).join('\n')
  const allowed=(!command || !p.availableDecisions || p.availableDecisions.includes('accept')) &&
    await ask(title,['拒绝','允许'])==='允许'
  if (permissions) return {permissions:allowed?p.permissions:{},scope:'turn'}
  return {decision:allowed?'accept':'decline'}
}

export async function runCodex(rpc,options) {
  const {mcp,cwd,prompt,model,effort,images,providerId,save,emit,ask,command}=options
  const completed=Promise.withResolvers()
  // Deltas and ordinary chat history may mix commentary and final text.
  // Only a completed, explicitly public answer from the acknowledged turn counts.
  const finals=new Map()
  function capture(id,item) {
    if (!options.onGroupFinal || !nonempty(id) || item?.type!=='agentMessage' || item.phase!=='final_answer') return
    const text=!item.hidden && !item.private && !item.truncated && nonempty(item.text)?item.text:null
    const prior=finals.get(id)
    if (!prior) finals.set(id,{itemId:item.id,text})
    else if (prior.itemId!==item.id || prior.text!==text) prior.text=null
  }
  const streamed=new Set()
  const message=text=>emit({kind:'message',role:'assistant',text})
  let threadId,turnId,startTurn,finished=false,requests=0
  const changes=new Map()
  const full=options.accessMode==='full'
  const respond=(method,p)=>options.signal?.aborted?undefined:answer(method,p,ask,changes.get(p.itemId),full)
  rpc.request=async(method,p)=>{
    if (!startTurn || p.threadId!==threadId || !p.turnId) return
    // readline can deliver an approval in the same chunk as the start response.
    // Bind cancellation to the confirmed turn before exposing the question.
    requests++
    try {
      await startTurn
      if (p.turnId!==turnId || finished) return
      return await respond(method,p)
    } finally { requests-- }
  }
  rpc.event=(method,p)=>{
    if (mcp!==null && method==='mcpServer/startupStatus/updated' && p.name==='context_dock' && p.status==='failed')
      throw Error('ContextDock MCP 启动失败')
    if (!startTurn || p.threadId!==threadId) return
    const id=p.turnId || p.turn?.id
    if (turnId && id && id!==turnId) return
    if (method==='item/completed' && !finished) capture(p.turnId,p.item)
    if (method==='turn/started') turnId=p.turn.id
    if (method==='turn/completed') {finished=true;completed.resolve(p.turn)}
    render(method,p)
  }
  // Only count output from an observed command in the same native turn.
  // Do not send stdout to history or renew on repeated status lines.
  const commands=new Map()
  function render(method,p) {
    if (method==='item/commandExecution/outputDelta') {
      const command=commands.get(p.itemId)
      if (command && command.turn===p.turnId && nonempty(p.delta) && command.last!==p.delta) {
        command.last=p.delta
        options.onProgress?.()
      }
      return
    }
    if (method==='error' && !p.willRetry) throw Error('Codex 本轮执行失败')
    if (method==='item/agentMessage/delta' && p.delta) {
      streamed.add(p.itemId)
      message(p.delta)
    }
    if (method!=='item/started' && method!=='item/completed') return
    const item=p.item
    const done=method==='item/completed'
    if (item.type==='commandExecution' && nonempty(item.id) && nonempty(p.turnId)) {
      if (done) commands.delete(item.id)
      else if (commands.get(item.id)?.turn!==p.turnId) {
        commands.set(item.id,{turn:p.turnId})
        options.onProgress?.()
      }
    }
    if (item.type==='fileChange' && !done) changes.set(item.id,item.changes?.map(c=>c.path).join('\n'))
    if (item.type==='imageView') {
      if (done) emit({kind:'imageView',item})
      return
    }
    if (done && item.type==='agentMessage' && item.text && !streamed.has(item.id)) message(item.text)
    if (tools.has(item.type)) emit({kind:'tool',name:item.tool || item.type,state:done?item.status || 'completed':'running'})
  }
  rpc.cancel=()=>{
    if (threadId && turnId) rpc.call('turn/interrupt',{threadId,turnId}).catch(()=>{})
  }
  await rpc.call('initialize',{clientInfo:{name:'mindflow',version:'1.0.0'}})
  rpc.notify('initialized',{})
  if (await codexQuery(rpc,options,message)) return
  // Only the router's unwrapped user message may authorize browser access.
  const params={cwd,approvalPolicy:full?'never':'on-request',approvalsReviewer:'user',
    ...(full && {sandbox:'danger-full-access'}),
    config:{mcp_servers:{context_dock:mcp===null?{enabled:false,command:process.execPath,args:[]}:{...mcp,required:true},...browserConfig(command?'':options.browserPrompt)}}}
  const level=effort && effort!=='default'?effort:''
  const models=model || level?await codexModels(rpc):[]
  if (model) {
    const selected=models.find(m=>m.id===model)
    if (!selected || (level && !selected.efforts.includes(level))) throw modelMismatch()
    params.model=model
  }
  if (level) params.config.model_reasoning_effort=level
  if (providerId) params.threadId=providerId
  const result=providerId?await rpc.resume('thread/resume',params,{beforeRetry:options.beforeRetry}):await rpc.call('thread/start',params)
  threadId=result.thread.id
  // An empty new thread is not resumable. Reject a substituted model before
  // binding it locally or dispatching a prompt / auto-starting a goal.
  const actual=result.model || result.thread.model
  if (model && model!==actual) throw modelMismatch()
  if (level && (!models.find(m=>m.id===actual)?.efforts.includes(level) ||
      (result.reasoningEffort ?? result.thread.reasoningEffort)!==level)) throw modelMismatch()
  await save(threadId)
  if (validModelId(actual)) await options.onModel?.(actual)
  options.signal?.throwIfAborted()
  if (command) return runCodexCommand(rpc,{command,threadId,message,answer:respond,render})
  const turnInput=(text,pictures)=>[{type:'text',text,text_elements:[]},
    ...pictures.map(({path})=>({type:'localImage',path}))]
  const turnParams={threadId,input:turnInput(prompt,images)}
  // Keep the raw instruction and localImage order intact. A steer inherits
  // this same turn; commands and permission replies keep their native shape.
  turnParams.input.push({type:'text',text:deliveryRule(),text_elements:[]})
  if (model) turnParams.model=model
  if (level) turnParams.effort=level
  startTurn=rpc.call('turn/start',turnParams).then(({turn})=>{
    if (!turn.id || turnId && turn.id!==turnId) throw Error('Codex 轮次不匹配')
    turnId=turn.id
    if (turn.status && turn.status!=='inProgress') finished=true
    return turn
  })
  const turn=await startTurn
  const available=()=>!finished && !requests && !options.signal?.aborted
  const close=!finished && turn.status==='inProgress' && nonempty(turnId) && options.onSteer?.({
    available,full,
    async send(text,pictures=[]) {
      const result=await rpc.call('turn/steer',{threadId,expectedTurnId:turn.id,
        input:turnInput(text,pictures)},8000)
      if (result?.turnId!==turn.id) throw Error('插队回执不匹配')
    }
  })
  try {
    const final=turn.status && turn.status!=='inProgress'?turn:await completed.promise
    if (!turnId || final.id!==turnId || final.status!=='completed') throw Error('Codex 本轮未正常完成')
    if (options.onGroupFinal && !final.error) {
      if (Array.isArray(final.items)) for (const item of final.items) capture(turnId,item)
      const text=finals.get(turnId)?.text
      if (text) options.onGroupFinal(text)
    }
  } finally {
    finished=true
    if (close) await close()
  }
}
