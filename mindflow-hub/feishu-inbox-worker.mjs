// Deliberately independent of the CLI, project preparation and session stores.
const fields=['requestId','model','effort','presetPrompt','history','text']
const efforts=['none','minimal','low','medium','high','xhigh']
const only=(value,keys)=>value && typeof value==='object' && !Array.isArray(value) &&
  Object.keys(value).every(key=>keys.includes(key))
const valid=(s,max)=>typeof s==='string' && !!s.trim() && s.length<=max && !s.includes('\0')
const refused=message=>Object.assign(Error(message),{notSent:true})

function request(payload,model) {
  if (!only(payload,fields)) throw refused('飞书任务仅支持文本')
  const {requestId,model:selected='default',effort='',presetPrompt='',history=[],text}=payload
  if (!valid(requestId,256) || !valid(text,4000) || typeof presetPrompt!=='string' ||
      presetPrompt.length>4000 || presetPrompt.includes('\0') || !Array.isArray(history) || history.length>12 ||
      !history.every(row=>only(row,['role','text']) && ['user','assistant'].includes(row.role) &&
        valid(row.text,row.role==='user'?4000:8000))) throw refused('飞书文本或历史不符合要求')
  if (!['','default',model].includes(selected) || (effort!=='' && !efforts.includes(effort)))
    throw refused('飞书专用模型或推理强度不匹配')
  return {
    model,store:false,tools:[],tool_choice:'none',max_output_tokens:8192,
    ...(effort && {reasoning:{effort}}),
    instructions:['只根据本话题提供的文字作答。无法访问文件、其他会话或工具，不得声称已执行外部操作。',presetPrompt].join('\n'),
    input:[...history.map(row=>({role:row.role,content:row.text})),{role:'user',content:text}]
  }
}

function answer(data) {
  if (data?.status!=='completed' || data.error || !Array.isArray(data.output)) throw Error()
  const parts=[]
  for (const item of data.output) {
    if (item.type==='reasoning') continue
    if (item.type!=='message' || item.role!=='assistant' || (item.status && item.status!=='completed') ||
        !Array.isArray(item.content)) throw Error()
    for (const part of item.content) {
      if (part.type!=='output_text' || typeof part.text!=='string') throw Error()
      parts.push(part.text)
    }
  }
  const text=parts.join('\n').trim()
  if (!valid(text,8000)) throw Error()
  return {text}
}

export function createFeishuInboxWorker(env,send=fetch) {
  const {MINDFLOW_FEISHU_OPENAI_API_KEY:key,MINDFLOW_FEISHU_OPENAI_MODEL:model}=env
  if (typeof key!=='string' || !/^[!-~]+$/.test(key) || typeof model!=='string' ||
      model==='default' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/.test(model)) return null
  return async payload=>{
    const body=JSON.stringify(request(payload,model))
    try {
      const res=await send('https://api.openai.com/v1/responses',{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(90000),
        headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body
      })
      if (!res.ok) { await res.body?.cancel(); throw Error() }
      return answer(await res.json())
    } catch {
      // Never forward provider diagnostics, request bodies or credentials to the Hub.
      throw Error('飞书专用推理未取得完整文本回复')
    }
  }
}
