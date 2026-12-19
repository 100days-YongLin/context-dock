import {createHash,randomUUID} from 'node:crypto'
import {buildLegacyHistory} from './direct-orca-archive.mjs'
import {handoffBusy,resolveSessionOwnerHost} from './handoff.mjs'
import {contextHeader,workerPrompt} from './context.mjs'

const uncertain='未确认接力会话，保留原绑定。任务可能已启动，请在目标设备核对，勿重复派发'
const changed='原会话或配置已变化，已停止接力，请刷新核对'
const keyFor=(host,sid)=>JSON.stringify([host,sid])

// Keep only a receipt, never the prompt or the journal. A lost HTTP response,
// a Hub restart or another click may retry verification but never the launch.
export function legacyHandoffs({read,save,dispatch,live}) {
  const active=new Map()
  function pending(state,host,sid) {
    return state.legacyHandoffs?.[keyFor(host,sid)]
  }
  function cancel(lock) {
    const attempt=active.get(lock)
    if (!attempt) return false
    attempt.cancelled=true
    return true
  }
  async function run(lock,pageId,target,payload) {
    const {node,workDir,images,files}=payload
    const host=target.id, source=node.orcaSessionId, key=keyFor(host,source)
    const hash=createHash('sha256').update(JSON.stringify([pageId,node.id,node.agent,node.model,
      node.effort,workDir,node.prompt,images,files])).digest('hex')
    const attempt={cancelled:false}
    active.set(lock,attempt)
    const send=(type,body,timeout)=>dispatch(host,type,body,timeout,true)
    const chat=(orcaSessionId,cursor)=>send('readChat',{orcaSessionId,cursor},10000)
    function check(state,sid) {
      const page=state.pages.find(p=>p.id===pageId)
      const current=page?.nodes.find(n=>n.id===node.id)
      const sessions=live()
      if (attempt.cancelled || !current || ['orcaSessionId','agent','model','effort','host'].some(k=>current[k]!==node[k]) ||
          (current.workDir || page.workDir)!==workDir || resolveSessionOwnerHost(current,sessions)!==host) throw Error(changed)
      const old=sessions.get(source)
      if (old?.hasPendingQuestion || ['working','waiting','blocked'].includes(old?.state)) throw Error(handoffBusy)
      if (sid && (state.pages.some(p=>p.nodes.some(n=>n.orcaSessionId===sid)) ||
          (sessions.has(sid) && sessions.get(sid)._workerId!==host))) throw Error(uncertain)
    }
    function store(record) {
      save(state=>{
        state.legacyHandoffs ??= {}
        if (record) state.legacyHandoffs[key]=record
        else delete state.legacyHandoffs[key]
        return state
      })
    }
    let receipt
    try {
      receipt=pending(read(),host,source)
      if (!receipt) {
        // The old workflow branch requires a real directory, passes the prompt
        // verbatim and disables its latest-agent fallback. Never let a guessed
        // ID receive vault writes on a worker with managed inputs.
        const original=live().get(source)
        const folder=String(original?.worktreeId || '').split('::')[1] || original?.folderPath
        const dir=workDir || (original?._workerId===host && folder?.startsWith('/') ? folder : '')
        if (!dir && target.managedInputs) throw Error('请先选择原项目目录或更新 Worker，原会话已保留')
        const history=await buildLegacyHistory(node,host,chat)
        const marker='【MindFlow 接力校验 '+randomUUID()+'】'
        const background=marker+'\n'+history
        const fresh={...node,orcaSessionId:'',previousInputs:undefined,lastAssistantMessage:''}
        fresh.prompt ||= images?.length && !files?.length ? '请查看附图。' : '请查看并处理所附文件。'
        if (dir) fresh.prompt=workerPrompt(fresh,true,background)
        else {
          // Without a project the old worker adds its own task envelope.
          fresh.teamRoster=contextHeader(node.inputs,background)+(node.teamRoster || '')
          fresh.inputs=[]
        }
        const state=read()
        check(state)
        if (pending(state,host,source)) throw Error(uncertain)
        const existing=live()
        receipt={hash,marker}
        store(receipt)
        let result
        try {
          result=await send('runNode',{...payload,node:fresh,workDir:dir,workflow:Boolean(dir),
            forceNewLaunch:true,modelChanged:true,chatHandoff:false,steer:false},28000)
        } catch (error) {
          if (error.notSent) {
            store(null)
            throw Error('未确认接力会话，任务未派发，原绑定已保留，请重试')
          }
          throw Error(uncertain)
        }
        const sid=result?.orcaSessionId
        if (typeof sid!=='string' || !/^[\w.-]+$/.test(sid) || sid===source || existing.has(sid) ||
            (result.workerId && result.workerId!==host) || (result.mode && result.mode!=='launched')) throw Error(uncertain)
        if (state.pages.some(p=>p.nodes.some(n=>n.orcaSessionId===sid))) throw Error(uncertain)
        receipt={...receipt,sid,effort:result.launchedEffort}
        store(receipt)
      }
      if (!receipt.sid) throw Error(uncertain+'。无可靠回执，已阻止再次启动')
      if (receipt.hash!==hash) throw Error(uncertain+'。请用原配置和原消息重新核验')
      const {sid,marker}=receipt
      check(read(),sid)
      const page=await chat(sid).catch(()=>null)
      if (page?.archived || page?.orcaSessionId!==sid || page.state==='offline' || !Array.isArray(page.entries) ||
          !page.entries.some(e=>e?.role==='user' && (!e.kind || e.kind==='message') &&
            typeof (e.text ?? e.content)==='string' && (e.text ?? e.content).includes(marker))) {
        throw Error(uncertain+'。用相同内容重试只会重新核验')
      }
      return {
        result:{orcaSessionId:sid,workerId:host,launchedEffort:receipt.effort},
        commit(state) {
          try {check(state,sid)} catch {throw Error(uncertain)}
          if (pending(state,host,source)?.marker!==marker) throw Error(uncertain)
          delete state.legacyHandoffs[key]
        }
      }
    } catch (error) {
      if (receipt && (error.message===handoffBusy || error.message===changed)) throw Error(uncertain)
      throw error
    } finally {active.delete(lock)}
  }
  return {run,pending,cancel}
}
