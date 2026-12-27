import {observeAgyCatalog} from './direct-catalog.mjs'
import {agyPrompts} from './direct-agy-steer.mjs'
import {selectAgyModel} from './direct-agy-model.mjs'
import {nativeCommands,unsupported} from './direct-command.mjs'
import {setTimeout as delay} from 'node:timers/promises'
import {readFile} from 'node:fs/promises'

async function imageBlock({path}) {
  const bytes=await readFile(path)
  const header=bytes.toString('latin1',0,12)
  const mimeType=header.startsWith('\x89PNG')?'image/png':header.startsWith('\xff\xd8\xff')?'image/jpeg':
    /^GIF8[79]a/.test(header)?'image/gif':/^RIFF[\s\S]{4}WEBP/.test(header)?'image/webp':''
  if (!mimeType) throw Error('不支持的直连图片格式')
  return {type:'image',mimeType,data:bytes.toString('base64')}
}

const toolKinds=new Set(['read','edit','delete','move','search','execute','fetch'])
async function permission({options,toolCall},ask,full) {
  // Never turn a single answer into a persistent grant.
  if (full && (!Array.isArray(options) || options.some(o=>typeof o?.optionId!=='string' || !o.optionId.trim()) ||
      new Set(options.map(o=>o.optionId)).size!==options.length || options.filter(o=>o.kind==='allow_once').length>1))
    return {outcome:{outcome:'cancelled'}}
  const allow=options.find(o=>o.kind==='allow_once')
  const reject=options.find(o=>o.kind==='reject_once')
  if (full && allow && toolKinds.has(toolCall?.kind) && typeof toolCall.toolCallId==='string' && toolCall.toolCallId.trim())
    return {outcome:{outcome:'selected',optionId:allow.optionId}}
  const title=[toolCall?.title || '允许执行工具？',JSON.stringify(toolCall?.rawInput)].filter(Boolean).join('\n')
  const choice=allow && await ask(title,['拒绝','允许一次'])==='允许一次'?allow:reject
  return {outcome:choice?{outcome:'selected',optionId:choice.optionId}:{outcome:'cancelled'}}
}

export async function runAgy(rpc,{mcp,cwd,prompt,model,effort,images,providerId,save,emit,ask,command,onCommands,onModel,onSteer,signal,beforeRetry,accessMode}) {
  const observeCatalog=observeAgyCatalog()
  const {agentCapabilities:caps,agentInfo}=await rpc.call('initialize',{
    protocolVersion:1,clientCapabilities:{},clientInfo:{name:'mindflow',version:'1.0.0'}
  })
  if (images.length && !caps?.promptCapabilities?.image) throw Error('当前 agy 不支持图片')
  const mcpServers=[{...mcp,name:'context_dock',env:Object.entries(mcp.env).map(([name,value])=>({name,value}))}]
  const params={cwd,mcpServers}
  if (providerId) params.sessionId=providerId
  const capability=caps?.sessionCapabilities?.resume
  const allowResume=capability===true || (capability!=null && typeof capability==='object' && !Array.isArray(capability))
  const resume=caps?.loadSession===true?'session/load':allowResume?'session/resume':''
  if (providerId && !resume) throw Error('当前 agy 不支持续接')
  // ACP can advertise commands before session/new returns, or during replay.
  // Cache only allowlisted names, never descriptions or private workflow names.
  const catalogs=new Map()
  const ready=Promise.withResolvers()
  let sessionId,updates=Promise.resolve()
  function publish(names) {
    updates=updates.then(()=>onCommands?.([...names]))
    updates.catch(()=>{})
  }
  function discover(method,p) {
    if (method!=='session/update' || p.update?.sessionUpdate!=='available_commands_update') return
    if (sessionId && p.sessionId!==sessionId) return
    const names=nativeCommands.filter(name=>p.update.availableCommands?.some(c=>c.name===name))
    catalogs.set(p.sessionId,names)
    if (sessionId) {
      publish(names)
      ready.resolve()
    }
  }
  rpc.event=discover
  const session=providerId?await rpc.resume(resume,params,{allowResume,beforeRetry}):await rpc.call('session/new',params)
  sessionId=session.sessionId ?? providerId
  await save(sessionId)
  observeCatalog?.(session)
  signal?.throwIfAborted()
  if (catalogs.has(sessionId)) publish(catalogs.get(sessionId))
  else if (command) await Promise.race([ready.promise,delay(3000,undefined,{ref:false})])
  if (!catalogs.has(sessionId)) publish([])
  await updates
  // Help is also the local discovery entry point before the first prompt.
  if (command?.name==='help' && !catalogs.get(sessionId)?.includes('help')) {
    const names=catalogs.get(sessionId) || []
    const list=names.length?'当前可用指令 · '+names.map(n=>n==='goal'?'/goal 目标文本':'/'+n).join('、'):'尚未收到可用指令。'
    emit({kind:'message',role:'assistant',text:'Antigravity 未公布原生 /help。'+list})
    return
  }
  // ACP advertises a goal objective, not Codex goal-management verbs.
  if (command?.name==='goal' && (!command.arg || /^(pause|resume|clear)$/i.test(command.arg))) throw unsupported()
  if (command && !catalogs.get(sessionId)?.includes(command.name)) throw unsupported()
  await selectAgyModel(rpc,session,sessionId,model,effort,onModel)
  const blocks=command?[{type:'text',text:command.raw}]:[{type:'text',text:prompt},...await Promise.all(images.map(imageBlock))]
  const prompts=agyPrompts({command,rpc,sessionId,signal,agentInfo,accessMode,onSteer:command?undefined:onSteer,
    imageBlock:caps?.promptCapabilities?.image===true?imageBlock:undefined})
  rpc.request=async(method,p)=>{
    if (p.sessionId!==sessionId) return method==='session/request_permission'?{outcome:{outcome:'cancelled'}}:undefined
    const release=prompts.block()
    try {
      if (method==='session/request_permission')
        return !signal?.aborted?await permission(p,ask,accessMode==='full'):{outcome:{outcome:'cancelled'}}
    } finally { release() }
  }
  rpc.cancel=()=>rpc.notify('session/cancel',{sessionId})
  // ACP can report a provider rejection as ordinary streamed assistant text.
  // Bound the candidate and wait for end_turn in case later chunks explain it.
  let candidate=''
  let received=false
  const names=new Map()
  rpc.event=(method,p)=>{
    discover(method,p)
    if (method!=='session/update' || p.sessionId!==sessionId) return
    const u=p.update
    prompts.observe(u)
    if (u.sessionUpdate==='agent_message_chunk' && u.content?.type==='text' && u.content.text) {
      received=true
      if (candidate!==null) {
        candidate=(candidate+u.content.text).trimStart()
        if (candidate.length>256) candidate=null
      }
      emit({kind:'message',role:'assistant',text:u.content.text})
    }
    if (u.sessionUpdate==='tool_call' || u.sessionUpdate==='tool_call_update') {
      if (u.title) names.set(u.toolCallId,u.title)
      emit({kind:'tool',name:names.get(u.toolCallId) || u.kind || 'tool',state:u.status || 'running'})
    }
  }
  if (command && !catalogs.get(sessionId)?.includes(command.name)) throw unsupported()
  signal?.throwIfAborted()
  const result=await prompts.run(blocks)
  await updates
  if (result.stopReason!=='end_turn') throw Error('Antigravity 本轮未正常完成')
  if (candidate && /^(?:⚠\uFE0F?\s*)?FAILED_PRECONDITION \(code 400\): User location is not supported for the API use\.$/.test(candidate.trimEnd()))
    throw Object.assign(Error('Antigravity 当前地区不支持 API 调用'),{code:'DIRECT_LOCATION_UNSUPPORTED'})
  if (command && !received) emit({kind:'message',role:'assistant',text:'Antigravity 已结束 /'+command.name+' 指令，未返回文本。'})
}
