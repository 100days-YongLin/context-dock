import {readFile} from 'node:fs/promises'

async function imageBlock({path}) {
  const bytes=await readFile(path)
  const header=bytes.toString('latin1',0,12)
  const mimeType=header.startsWith('\x89PNG')?'image/png':header.startsWith('\xff\xd8\xff')?'image/jpeg':
    /^GIF8[79]a/.test(header)?'image/gif':/^RIFF[\s\S]{4}WEBP/.test(header)?'image/webp':''
  if (!mimeType) throw Error('不支持的直连图片格式')
  return {type:'image',mimeType,data:bytes.toString('base64')}
}

async function permission({options,toolCall},ask) {
  // Never turn a single answer into a persistent grant.
  const allow=options.find(o=>o.kind==='allow_once')
  const reject=options.find(o=>o.kind==='reject_once')
  const title=[toolCall?.title || '允许执行工具？',JSON.stringify(toolCall?.rawInput)].filter(Boolean).join('\n')
  const choice=allow && await ask(title,['拒绝','允许一次'])==='允许一次'?allow:reject
  return {outcome:choice?{outcome:'selected',optionId:choice.optionId}:{outcome:'cancelled'}}
}

export async function runAgy(rpc,{mcp,cwd,prompt,model,effort,images,providerId,save,emit,ask}) {
  const {agentCapabilities:caps}=await rpc.call('initialize',{
    protocolVersion:1,clientCapabilities:{},clientInfo:{name:'mindflow',version:'1.0.0'}
  })
  if (images.length && !caps?.promptCapabilities?.image) throw Error('当前 agy 不支持图片')
  const mcpServers=[{...mcp,name:'context_dock',env:Object.entries(mcp.env).map(([name,value])=>({name,value}))}]
  const params={cwd,mcpServers}
  if (providerId) params.sessionId=providerId
  const resume=caps?.loadSession?'session/load':caps?.sessionCapabilities?.resume?'session/resume':''
  if (providerId && !resume) throw Error('当前 agy 不支持续接')
  // session/load replays previous messages. Only consume updates during this prompt.
  const session=await rpc.call(providerId?resume:'session/new',params)
  const sessionId=session.sessionId ?? providerId
  await save(sessionId)
  const config=session.configOptions || []
  if (model && model!==session.models?.currentModelId) {
    const option=config.find(o=>o.category==='model' || o.id==='model')
    if (option) await rpc.call('session/set_config_option',{sessionId,configId:option.id,value:model})
    else await rpc.call('session/set_model',{sessionId,modelId:model})
  }
  const reasoning=config.find(o=>o.category==='thought_level' || o.id==='reasoning_effort')
  if (reasoning && effort && effort!=='default')
    await rpc.call('session/set_config_option',{sessionId,configId:reasoning.id,value:effort})
  const blocks=[{type:'text',text:prompt},...await Promise.all(images.map(imageBlock))]
  rpc.request=(method,p)=>{
    if (method==='session/request_permission')
      return p.sessionId===sessionId?permission(p,ask):{outcome:{outcome:'cancelled'}}
  }
  rpc.cancel=()=>rpc.notify('session/cancel',{sessionId})
  const names=new Map()
  rpc.event=(method,p)=>{
    if (method!=='session/update' || p.sessionId!==sessionId) return
    const u=p.update
    if (u.sessionUpdate==='agent_message_chunk' && u.content?.type==='text')
      emit({kind:'message',role:'assistant',text:u.content.text})
    if (u.sessionUpdate==='tool_call' || u.sessionUpdate==='tool_call_update') {
      if (u.title) names.set(u.toolCallId,u.title)
      emit({kind:'tool',name:names.get(u.toolCallId) || u.kind || 'tool',state:u.status || 'running'})
    }
  }
  const result=await rpc.call('session/prompt',{sessionId,prompt:blocks},0)
  if (result.stopReason!=='end_turn') throw Error('Antigravity 本轮未正常完成')
}
