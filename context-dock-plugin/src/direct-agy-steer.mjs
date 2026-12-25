import {deliveryRule} from './prompt-decoder.mjs'

// These verified ACP versions hand an active prompt to a second session/prompt on the
// same stream. The superseded request ends without usage. The successor
// owns the remaining output, permissions and final usage. No session/steer.
const handoffVersions=new Set(['1.6.2','1.6.4'])
const progress=new Set(['agent_message_chunk','agent_thought_chunk','tool_call','tool_call_update'])
const ambiguous=()=>Error('Antigravity 插队结果未确认')
const refused=()=>Object.assign(Error('Antigravity 当前轮次不可插队'),{beforeAgyPrompt:true})

export function agyPrompts({command,rpc,sessionId,signal,agentInfo,accessMode,onSteer,imageBlock}) {
  const supported=agentInfo?.name==='Antigravity ACP Server' && handoffVersions.has(agentInfo.version) && onSteer
  let current,next,ack,close,blocked=0,epoch=0,closed=false
  const available=()=>!closed && current?.live && !current.done && !next && !ack && !blocked && !signal?.aborted
  function start(blocks) {
    // Each ACP handoff replaces the active prompt. Keep slash commands exact.
    const prompt=command?blocks:[...blocks,{type:'text',text:deliveryRule()}]
    const ticket={live:false,done:false}
    ticket.result=rpc.call('session/prompt',{sessionId,prompt},0).then(result=>{
      ticket.done=true
      // A reply to the extra prompt before the original yielded cannot
      // establish that this was a handoff.
      if (ticket===next && !current.done) {
        ack?.reject(ambiguous())
        next=null
      }
      return result
    },error=>{
      ticket.done=true
      if (ticket===next) {
        next=null
        ack?.reject(ambiguous())
      }
      throw error
    })
    ticket.result.catch(()=>{})
    return ticket
  }
  async function send(text,images=[],recheck) {
    const before=current,revision=epoch
    if (!available() || images.length && !imageBlock) throw refused()
    const prompt=[{type:'text',text}]
    if (images.length) {
      try { prompt.push(...await Promise.all(images.map(imageBlock))) }
      catch { throw refused() }
      if (recheck && !recheck()) throw refused()
    }
    if (!available() || current!==before || epoch!==revision) throw refused()
    const receipt=Promise.withResolvers()
    next=start(prompt)
    ack=receipt
    const timer=setTimeout(()=>receipt.reject(ambiguous()),8000)
    try { await receipt.promise }
    finally { clearTimeout(timer);ack=null }
  }
  function observe(update) {
    if (!supported || !current || closed || !progress.has(update?.sessionUpdate)) return
    if (update.sessionUpdate.endsWith('_chunk')) {
      if (typeof update.content?.text!=='string' || !update.content.text.trim()) return
    } else if (typeof update.toolCallId!=='string' || !update.toolCallId.trim()) return
    current.live=true
    if (!close) close=onSteer({available,send,full:accessMode==='full',steerImages:typeof imageBlock==='function'})
    // Confirm only after the old request yielded AND its successor progressed.
    if (!next && !current.done && !signal?.aborted) ack?.resolve()
  }
  async function run(blocks) {
    current=start(blocks)
    try {
      for (;;) {
        const result=await current.result
        if (!next) {
          const tokens=result?.usage?.totalTokens
          if (result?.stopReason==='end_turn' && Number.isSafeInteger(tokens) && tokens>0 && !signal?.aborted) ack?.resolve()
          return result
        }
        if (signal?.aborted || result?.stopReason!=='end_turn' || Object.hasOwn(result,'usage')) {
          ack?.reject(ambiguous())
          closed=true
        }
        current=next
        next=null
      }
    } finally {
      closed=true
      ack?.reject(ambiguous())
      await close?.()
    }
  }
  return {run,observe,block(){blocked++;epoch++;return ()=>{blocked--}}}
}
