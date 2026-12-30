import { requireManaged } from './codex-native.mjs'
import { readOrcaHistory } from './history.mjs'
import {beginDirectDispatch,isDirectSid} from './direct-store.mjs'

const instruction='【MindFlow停止指令】用户已点击停止：请立即中止当前回合所有后续工具调用、文件修改与子任务，不要再执行任何操作，仅简短回复“已停止。”并等待下一条指令。'
const active=state=>['working','waiting','blocked'].includes(state)

// Controllers belong to this executor only. Never signal the Orca host or other processes.
export function createDispatchRegistry() {
  const byKey=new Map()
  const keys=(nodeId,sid)=>[nodeId && 'node:'+nodeId,sid && 'sid:'+sid].filter(Boolean)
  return {
    begin(node) {
      const controller=new AbortController()
      const ids=keys(node.id,node.orcaSessionId)
      const finish=node.runtime==='direct' || isDirectSid(node.orcaSessionId) ? beginDirectDispatch() : null
      for (const id of ids) {
        if (!byKey.has(id)) byKey.set(id,new Set())
        byKey.get(id).add(controller)
      }
      return {signal:controller.signal,release(){
        finish?.()
        for (const id of ids) {
          const set=byKey.get(id)
          set.delete(controller)
          if (!set.size) byKey.delete(id)
        }
      }}
    },
    abort(nodeId,sid) {
      let found=false
      for (const id of keys(nodeId,sid)) for (const controller of byKey.get(id) || []) {
        controller.abort()
        found=true
      }
      return found
    }
  }
}

export async function interruptSession(run,registry,{nodeId,orcaSessionId:sid,environment=''}) {
  requireManaged({orcaSessionId:sid})
  const aborted=registry.abort(nodeId,sid)
  const result=mode=>({ok:true,mode,orcaSessionId:sid})
  if (!sid) return result(aborted?'aborted':'already_done')
  const cli=args=>run([...args,...(environment?['--environment',environment]:[]),'--json'],{timeoutMs:8000})
  const selector='orca_session_id:'+sid
  const data=await cli(['agent','show',selector])
  const session=data.agent || data.session || data
  const places=(session.places || data.places || []).filter(Boolean)
  const terminalId=p=>p.terminalId || p.terminal?.id || (typeof p.terminal==='string' && p.terminal) || p.handle
  const terminal=places.find(p=>p.kind==='terminal' && terminalId(p) && (!p.state || active(p.state)))
  if (session.kind==='terminal' || terminal || places.some(p=>p.kind==='terminal' && terminalId(p))) {
    const place=terminal || places.find(p=>(p.kind==='terminal' || !p.kind) && terminalId(p)) || session
    const state=place.state || session.state
    if (state && !active(state)) return result('already_done')
    const handle=terminalId(place)
    if (!handle) throw Error('未找到目标终端')
    const args=['terminal','send','--terminal',handle]
    try { await cli([...args,'--interrupt']) }
    catch (err) {
      if (!/unknown (option|flag)|unexpected argument|unrecognized option|unsupported.*interrupt/i.test(err.message)) throw err
      await cli([...args,'--text','\x03'])
    }
    return result('interrupt')
  }
  // A new send can wake a finished session. Never trust a cached canvas status.
  const running=places.some(p=>p.state) ? places.some(p=>active(p.state))
    : session.state!=='done' && (await readOrcaHistory(run,sid,undefined,environment)).state==='working'
  if (!running) return result('already_done')
  await cli(['agent','send',selector,instruction,'--now'])
  return result('requested')
}

// Never trust a graph's saved progress as a stop lease. A legacy Worker
// advertises only its steer handle, which the Hub can check up to pickup.
export function bindStop(input,live) {
  const expected=input.expectedStopTurnId
  const pin=live?.stopTurnId
  if (expected!==undefined && (!input.expectedSessionId || typeof expected!=='string' ||
      !expected || expected!==(pin || live?.steerTurnId))) throw Error('停止目标轮次已变化，请刷新')
  const stopSource=['button','keyboard','mobile','plan'].includes(input.stopSource)?input.stopSource:'unknown'
  return {stopSource,...(pin && {expectedStopTurnId:pin})}
}

export function stopTarget(state,{pageId,nodeId,expectedSessionId,expectedStopTurnId}) {
  const node=state.pages.find(p=>p.id===pageId)?.nodes.find(n=>n.id===nodeId)
  if (!node || node.kind==='resource') throw Error('未找到目标任务节点')
  requireManaged(node)
  if (expectedSessionId && node.orcaSessionId!==expectedSessionId) throw Error('会话已切换，请刷新')
  if (expectedStopTurnId!==undefined && (node.planId || node.executionTarget || !expectedSessionId))
    throw Error('停止目标已变化，请刷新')
  return node
}

export async function stopPlan(plans,id,interrupt) {
  const plan=await plans.action({op:'get',id})
  if (plan.state!=='running') return {ok:true,mode:'already_done'}
  const steps=plan.steps.filter(s=>['sending','running'].includes(s.state) && (s.sid || s.state==='sending'))
  await plans.action({op:'pause',id,rev:plan.rev})
  const results=await Promise.allSettled(steps.map(s=>interrupt(s.host,{nodeId:s.id,orcaSessionId:s.sid})))
  if (results.some(r=>r.status==='rejected')) throw Error('计划已暂停，部分步骤未确认停止，请检查对应设备')
  return {ok:true,mode:'paused'}
}
