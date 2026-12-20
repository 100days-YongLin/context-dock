import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {questionRef} from './question-relay.mjs'
import {sendQuestionAnswer} from './handoff.mjs'
import {readOrcaHistory} from './history.mjs'

const refuse=message=>Object.assign(Error(message),{notSent:true})

// The same question can be answered from a drawer, canvas, or via MCP. Share
// the relay's on-disk claim across processes and never store the answer text.
export async function answerLocalOrca({root,run,read,node,expectedSessionId:sid,text,questionId,requestId,
  environment='local',signal,relay=false}) {
  const options={verify:true,environment,signal,questionId,requestId}
  if (questionId===undefined && requestId===undefined)
    return sendQuestionAnswer(run,node,sid,text,options) // legacy internal callers
  if (typeof questionId!=='string' || !questionId.trim() ||
      (requestId!=null && (typeof requestId!=='string' || !requestId.trim())))
    throw refuse('请刷新原会话并重新确认问题')
  const dir=path.join(root,'.mindflow-questions')
  const claimed=[]
  const release=()=>{for (const file of claimed) fs.rmSync(file,{force:true})}
  function claim(key) {
    const file=path.join(dir,'reply-'+createHash('sha256').update(JSON.stringify(key)).digest('hex'))
    try { fs.writeFileSync(file,'',{flag:'wx',mode:0o600});claimed.push(file) }
    catch { throw refuse('该问题已提交或无法锁定，请核对原会话') }
  }
  let pinned
  async function checkedRun(args,opts) {
    if (args[0]==='agent' && args[1]==='send') {
      const current=environment==='local' ? readOrcaHistory(run,sid,null,'',{questionOnly:true}) : read(sid)
      const chat=await current.catch(()=>{throw refuse('暂时无法核对原问题，未发送，请刷新后再试')})
      const ref=questionRef(sid,chat)
      if (!ref || chat.orcaSessionId!==sid || chat.archived || chat.readOnly ||
          (pinned && pinned!==ref) || (relay?ref:chat.pendingQuestion.id)!==questionId ||
          (requestId?.startsWith('opt_') && requestId!=='opt_'+sid+':'+chat.pendingQuestion.ordinal+':'+questionId))
        throw refuse('问题已变化，请刷新后再答复')
      if (!pinned && !relay) {
        fs.mkdirSync(dir,{recursive:true,mode:0o700})
        claim(ref)
        if (requestId) claim([sid,requestId])
      }
      pinned=ref
    }
    return run(args,opts)
  }
  try { return await sendQuestionAnswer(checkedRun,node,sid,text,options) }
  catch (error) {
    if (error.notSent===true) release()
    throw error
  }
}
