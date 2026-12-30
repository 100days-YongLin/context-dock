// Customizations are local one-shot jobs. Keep their messages and provider IDs
// out of directAgents(), Worker snapshots and normal conversation history.
import {randomUUID} from 'node:crypto'
import {runProvider} from './direct-provider.mjs'
import {directDevice} from './direct-device.mjs'
import {validateDirectModel} from './direct-models.mjs'
import {directCompletion} from './client-engine.mjs'
import {customInstruction} from './client-orca.mjs'

const jobs=new Map()
export const hasActiveCustomizations=()=>jobs.size>0
export {directDevice}

export function validate(options) {
  if (typeof options.model!=='string' || !options.model ||
      (options.effort!==undefined && typeof options.effort!=='string')) throw Error('请重新选择直连模型')
  validateDirectModel(directDevice(),options)
}

function active(row) {
  const job=jobs.get(row.id)
  return job && job.sid===row.sessionId ? job : null
}

export function status(row) {
  const job=active(row)
  if (!job) return {state:directCompletion(row.id,row.sessionId)?'done':'failed'}
  return {state:'working',question:job.question}
}

export function control(row,{op,questionId,index}) {
  const job=active(row)
  if (!job) throw Error('定制任务已结束，请刷新')
  if (op==='stop') job.controller.abort()
  else {
    const q=job.question
    if (!q || q.id!==questionId || !Number.isSafeInteger(index) || !Object.hasOwn(q.options,index))
      throw Error('定制提问已变化，请刷新')
    job.resolve(q.options[index])
  }
  return {ok:true}
}

export function sessionId() {
  const uuid=randomUUID()
  return uuid.slice(0,14)+'8'+uuid.slice(15)
}

export function launch({id,workDir},{agent,model,effort,prompt},sid) {
  const controller=new AbortController()
  const job={sid,controller}
  jobs.set(id,job)
  const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(3600000)])
  setImmediate(async()=>{
    let confirmed=false
    try {
      await runProvider({sid,cwd:workDir,agent,model,effort,signal,prompt:customInstruction(prompt),
        onSession(){confirmed=true},
        onEvent(){},
        onQuestion({title,options}) {
          if (signal.aborted || !title || !options.length) return
          return new Promise(resolve=>{
            const cancel=()=>job.resolve()
            job.question={id:randomUUID(),title,options}
            job.resolve=value=>{
              signal.removeEventListener('abort',cancel)
              delete job.question
              delete job.resolve
              resolve(value)
            }
            signal.addEventListener('abort',cancel,{once:true})
          })
        }
      })
      if (confirmed && !signal.aborted && !job.question) directCompletion(id,sid,true)
    } catch { /* Never forward provider errors, prompts or local paths. */ }
    finally {
      job.resolve?.()
      jobs.delete(id)
    }
  })
}
