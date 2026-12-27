import {contextGroups,outputInput,outputReferences} from './context.mjs'
import {validateDirectModel} from './direct-models.mjs'
import { isCodexThread, requireManaged } from './codex-native.mjs'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {isDirectSid} from './direct-store.mjs'
import {stepRuntime,definition,dependency,matchingParent,repairBranch,findStep,generatedDefinition,instruction,parseReceipt} from './plan-graph.mjs'

const uid=()=>randomUUID().replaceAll('-','')
const active=s=>['running','sending'].includes(s.state)
const done=s=>['done','skipped'].includes(s.state)
const assert=(value,msg)=>{if(!value) throw Error(msg)}
const copy=structuredClone

function checkBinding(step,sid) {
  const runtime=stepRuntime(step)
  assert(!sid || (runtime==='direct')===isDirectSid(sid),'计划会话与运行方式不匹配，请核对原会话')
  return runtime
}

// A late upstream is still a valid step result, but cannot replace its downstream delivery.
function conclusion(p) {
  const upstream=new Set()
  let latest
  for (const s of p.steps.slice().reverse()) {
    const completed=s.state==='done' && s.result
    if (completed && !upstream.has(s.id) && (!latest || s.ended>latest.ended ||
        (s.ended===latest.ended && s.finishRev>latest.finishRev))) latest=s
    if (completed || upstream.has(s.id)) for (const d of s.deps) upstream.add(d.id)
  }
  return latest?.result || ''
}

function resetAttempt(s) {
  Object.assign(s,{state:'pending',result:'',verdict:'',error:'',token:''})
  for (const field of ['started','ended','finishRev','lastRead','unconfirmed']) delete s[field]
}

function directoryKey(dir) {
  return path.resolve('/',dir).normalize('NFC')
}

// Keep file references together when several outputs share a summary. Never
// produce a truncated file path when the remaining material budget is small.
function attachOutputs(first,inputs,goal) {
  let left=24000-first.materials.reduce((sum,i)=>sum+i.body.length,0)
  const existing=new Set([...goal.split('\n\n'),...first.materials.map(i=>i.body)])
  for (const {input,members} of contextGroups(inputs.filter(i=>i.kind==='output'))) {
    if (!left) break
    const limit=Math.min(left,16000)
    let body=String(input.content || '').trim().slice(0,Math.min(limit,2000))
    for (const ref of outputReferences(members)) {
      const line=(body?'\n':'')+'参考文件：'+ref
      if (body.length+line.length<=limit) body+=line
    }
    if (!body || existing.has(body)) continue
    first.materials.push({title:String(input.title || '上级产出').slice(0,200),body})
    existing.add(body)
    left-=body.length
  }
}

// Tree membership never depends on the execution graph.
export function planTree(saveGraph,locks,outputs=n=>n.outputs || []) {
  return (p,{creating=false,quick=false}={})=>saveGraph(st=>{
    const page=st.pages.find(x=>x.id===p.pageId)
    let node=page?.nodes.find(n=>n.id===p.nodeId && n.planId===p.id)
    if (isCodexThread(node)) return st
    if (creating) {
      assert(page,'找不到所属项目')
      const source=page.nodes.find(n=>n.id===p.source)
      requireManaged(source)
      assert(!p.source || source,'任务已移除，请重新打开派活')
      assert(!source || !locks.has(page.id+'::'+source.id),'任务正在派发，请稍后再试')
      if (source && !source.orcaSessionId && !source.planId && !source.messageQueue?.length) {
        node=source
        node.usePlanTitle=!node.titleEdited && /^(新子任务|新任务|子分支任务|新建子分支任务|新主事项|新建独立主事项|.*主控事项)$/.test(node.title)
      } else {
        node={id:'node_'+uid(),parentId:source?.id || null,usePlanTitle:true,
          workDir:source?.workDir || '',workDirHost:source?.workDirHost || source?.launchedHost || page.projectHost,
          host:source?.host || page.projectHost || 'local',agent:source?.agent || 'antigravity',model:source?.model || '',
          inputs:source?outputs(source).map(o=>({id:'in_'+uid(),...outputInput(o)})):[],
          outputs:[],orcaSessionId:'',prompt:'',createdAt:Date.now()}
        page.nodes.push(node)
      }
      if (quick) attachOutputs(p.steps[0],node.inputs || [],p.goal)
      node.planId=p.id
      p.nodeId=node.id
      p.parentId=node.parentId || null
      page.selectedNodeId=node.id
      if (st.activePageId===page.id) st.selectedNodeId=node.id
    }
    if (!node) return st
    if (node.usePlanTitle) node.title=p.title
    const first=p.steps.find(s=>s.kind!=='human')
    node.host=first?.host || node.host
    if (first && !node.orcaSessionId) {
      node.runtime=stepRuntime(first)
      const [agent,model]=first.model.split('::')
      Object.assign(node,{agent,model,effort:first.effort || ''})
    }
    const result=conclusion(p)
    node.lastAssistantMessage=result
    node.outputs=(node.outputs || []).filter(o=>o.id!==p.id)
    if (result) node.outputs.push({id:p.id,title:p.title+' · 派活结论',summary:result.slice(0,2000)})
    if (!p.generating && p.steps.length > 1) {
      for (let idx = 1; idx < p.steps.length; idx++) {
        const s = p.steps[idx]
        if (s.kind === 'human') continue
        const [sAgent, sModel] = String(s.model || '').split('::')
        let stepNode = page.nodes.find(n => n.parentPlanId === p.id && n.planStepId === s.id)
        if (!stepNode) {
          if (!active(s) && !['done','failed'].includes(s.state)) continue
          stepNode = {
            id: 'node_' + uid(),
            parentId: node.id,
            parentPlanId: p.id,
            planStepId: s.id,
            subagent: true,
            usePlanTitle: true,
            workDir: s.dir || node.workDir || '',
            workDirHost: s.host || node.workDirHost || page.projectHost,
            host: s.host || node.host,
            agent: sAgent || 'codex',
            model: sModel || '',
            launchedAgent: sAgent || 'codex',
            launchedModel: sModel || '',
            launchedHost: s.host || node.host,
            inputs: [],
            outputs: [],
            orcaSessionId: s.sid || '',
            prompt: s.prompt || '',
            lastAssistantMessage: '',
            createdAt: Date.now()
          }
          page.nodes.push(stepNode)
        }
        if (stepNode.usePlanTitle && !stepNode.titleEdited) stepNode.title = s.title
        stepNode.runtime = stepRuntime(s)
        stepNode.host = s.host || stepNode.host
        stepNode.agent = sAgent || stepNode.agent
        stepNode.model = sModel || stepNode.model
        stepNode.effort = s.effort || ''
        stepNode.planStepState = s.state
        stepNode.orcaSessionId = s.sid || ''
        if (s.sid) {
          stepNode.launchedAgent = sAgent || stepNode.agent
          stepNode.launchedModel = sModel || stepNode.model
          stepNode.launchedEffort = stepNode.effort
          stepNode.launchedHost = s.host || stepNode.host
        }
        const outId = p.id + ':' + s.id
        stepNode.outputs = (stepNode.outputs || []).filter(o => o.id !== outId)
        stepNode.lastAssistantMessage = s.result || s.error || ''
        if (s.state==='done' && s.result) {
          stepNode.outputs.push({ id: outId, title: s.title + ' · 结果', summary: s.result.slice(0, 2000) })
        }
      }
    }
    return st
  })
}

// Bound sessions outrank persisted dispatch flags, which can outlive a crash.
export function taskExecution(node,live,planStates,online,launching) {
  if (isCodexThread(node)) return {readOnly:true,liveState:node.orcaSessionId?'offline':'idle'}
  const planState=planStates.get(node.planId)
  const parentRunning=planStates.get(node.parentPlanId)==='running'
  const pending=['sending','running'].includes(node.planStepState)
  let liveState
  if (node.orcaSessionId) liveState=live?.state || (online===false?'offline':'done')
  else if (planState==='running' || (pending && (parentRunning || launching))) liveState='working'
  else liveState=planState==='done' || node.planStepState==='done'?'done':'idle'
  const stale=pending && !['working','waiting','blocked'].includes(liveState)
  const failure=liveState==='failed' ? {lastError:live.lastError || '执行失败',failureKey:live.failureKey,
    ...(live.lastErrorCode==='DIRECT_LOCATION_UNSUPPORTED' && {lastErrorCode:live.lastErrorCode})} : {}
  return {liveState,...failure,...(stale && {planStepState:liveState==='done'?'done':undefined})}
}

// Single writer. Persist dispatch intent before talking to a worker. Never replay an
// ambiguous launch after a restart. A running step is resumed by reading its exact chat.
export function workflows({dataDir,write,worker,dispatch,pages,changed,onPlanSync,nativeOnly=false}) {
  // Keep legacy and mixed plans intact for review. Do not advance a branch
  // past an old approval or an unconfirmed launch during a native cutover.
  const frozen=p=>nativeOnly && p.steps.some(s=>s.kind!=='human' && s.runtime!=='direct')
  const file=path.join(dataDir,'plans.json')
  const db=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{plans:[],templates:[]}
  const pending=new Set()
  const canModify=s=>s.kind==='work'||s.kind==='task'
  const persist=()=>write(file,db)
  function stamp(p,sync=true) {
    p.rev++
    p.updated=Date.now()
    persist()
    if (sync && p.nodeId) onPlanSync?.(p)
    changed()
  }
  function log(p,s,message) {
    p.events.push({at:Date.now(),step:s?.title || '',message,sid:s?.sid || '',host:s?.host || ''})
  }
  function stop(p,s,why,dispatchError) {
    // An unclaimed job removed by the Hub never acquired the directory.
    // A lost receipt or restart still needs reconciliation before another write.
    if (s.state==='sending' && dispatchError?.notSent!==true) s.unconfirmed=true
    s.state='failed'
    s.error=why
    log(p,s,why)
  }
  function checkPreviousSession(s) {
    const matches=s.sid ? worker(s.host)?.agents?.filter(a=>a.orcaSessionId===s.sid) || [] : []
    assert(!matches.some(a=>a.sessionOccupied || ['working','waiting','blocked'].includes(a.state)),
      '原会话仍在执行，请先等待结束或停止后再操作')
    // A missing heartbeat cannot resolve an uncertain launch. An interruption
    // already observed by inspect remains definitive after the agent disappears.
    if (s.unconfirmed || s.state==='running') {
      assert(matches.length===1 && ['done','failed','interrupted'].includes(matches[0].state),
        '尚未确认原会话已结束，请核对执行设备和会话状态后再操作')
    }
  }
  function summary(p) {
    return {nodeId:p.nodeId || '',parentId:p.parentId || null,failed:p.steps.filter(s=>s.state==='failed').length,
      goal:(p.goal || '').slice(0,140),summary:conclusion(p).slice(0,160),id:p.id,title:p.title,pageId:p.pageId,source:p.source,state:p.state,rev:p.rev,updated:p.updated,
      count:p.steps.length,finished:p.steps.filter(done).length,attention:p.steps.filter(s=>['approval','failed','manual'].includes(s.state)).length}
  }
  const list=()=>db.plans.map(summary).sort((a,b)=>b.updated-a.updated)
  for(const p of db.plans) if(!frozen(p)) for(const s of p.steps) if(s.state==='sending') {
    stop(p,s,'重启时派发未确认，请先核对会话再重试')
    stamp(p)
  }
  function validateTarget(s) {
    requireManaged({model:s.model,orcaSessionId:s.sid})
    const w=worker(s.host)
    assert(w,'设备离线，请恢复连接后重试')
    if (checkBinding(s,s.sid)==='direct') {
      const [agent,model]=s.model.split('::')
      validateDirectModel(w,{agent,model,effort:s.effort})
      assert(path.isAbsolute(s.dir),'直连计划需要目标设备上的绝对工作目录')
      return w
    }
    assert(w.orcaAvailable!==false,'目标设备的 Orca 不可用')
    assert(s.dir && w.projects.some(x=>x.workDir===s.dir),'该设备上找不到指定项目目录')
    assert(w.models.some(m=>m.value===s.model),'该设备未列出所选模型')
    return w
  }
  function settle(p,s,verdict,result) {
    delete s.unconfirmed
    s.result=result
    s.verdict=verdict
    s.ended=Date.now()
    s.finishRev=p.rev+1
    s.state='done'
    s.attempts.push({at:s.ended,sid:s.sid,verdict,result})
    log(p,s,verdict==='pass'?'已通过':'未通过')
    if (p.generating) {
      if (verdict==='fail') return stop(p,s,'生成计划失败')
      try {
        const generated=generatedDefinition(p,result)
        generated.steps[0].materials=copy(s.materials)
        p.generator=copy(s)
        p.versions.push({at:Date.now(),plan:copy(generated)})
        Object.assign(p,generated,{state:'draft',generating:false})
        log(p,null,'已生成草稿，请检查模型、目录与依赖再运行')
      } catch {stop(p,s,'无法解析计划，请检查生成的 JSON 或重新生成')}
      return
    }
    if(verdict==='pass') return
    if (s.repair) {
      if(p.fixes>=p.maxFix) return stop(p,s,'达到返工上限，等待人工处理')
      const target=findStep(p,s.repair)
      const reset=repairBranch(p,target.id)
      if (!reset.has(s.id)) return stop(p,s,'返工目标不在本次采用的分支，请人工核对')
      if(p.steps.some(n=>reset.has(n.id)&&(active(n)||n.unconfirmed)&&n!==s)) return stop(p,s,'相关分支仍在执行，请结束后手动退回')
      p.fixes++
      for(const n of p.steps.filter(n=>reset.has(n.id))) {
        // Keep the chosen input pinned while its replacement is being produced.
        resetAttempt(n)
        n.approved=false
        n.feedback=''
        if(n!==target) n.sid=''
      }
      target.feedback=result
      log(p,target,'退回修复 · 第 '+p.fixes+' 轮')
      return
    }
    const routed=p.steps.some(n=>n.deps.some(d=>d.id===s.id && d.on==='fail'))
    if (!routed || !['condition','human','review'].includes(s.kind)) stop(p,s,'未通过，请核对结果后处理')
  }
  async function dispatchStep(p,s,prompt,timeout) {
    const [agent,model]=s.model.split('::')
    const runtime=checkBinding(s,s.sid)
    const result=await dispatch(s.host,'runNode',{workDir:s.dir,workflow:true,planId:p.id,
      ...(runtime==='direct' && {requestId:p.id+':'+s.token}),
      node:{id:s.id,title:s.title,runtime,agent,model,effort:s.effort || '',prompt,workDir:s.dir,orcaSessionId:s.sid || ''},
      modelChanged:false,forceNewLaunch:!s.sid},timeout)
    assert(result?.orcaSessionId && (!s.sid || result.orcaSessionId===s.sid),'未确认会话，请核实后重试')
    checkBinding(s,result.orcaSessionId)
    s.sid=result.orcaSessionId
    assert(!result.remappedWorkDir && (!result.execWorkDir || result.execWorkDir===s.dir),'实际执行目录不匹配，已停止后续派发')
    s.state='running'
    s.lastRead=0
  }
  async function launch(p,s) {
    try {
      validateTarget(s)
      assert(p.used<p.budget,'已达到本次模型调用上限')
      s.token=uid()
      const prompt=instruction(p,s)
      assert(Buffer.byteLength(prompt)<115000,'步骤上下文太长，请精简资料后再运行')
      p.used++
      s.started=Date.now()
      s.state='sending'
      log(p,s,'派发至 '+s.host+' · '+s.model)
      stamp(p)
      await dispatchStep(p,s,prompt,32000)
      log(p,s,'等待本轮结果')
    } catch(e) {stop(p,s,e.message,e)}
    stamp(p)
  }
  async function supplement(p,s,message) {
    try {
      validateTarget(s)
      assert(p.used<p.budget,'已达到本次模型调用上限')
      p.used++
      s.token=uid()
      s.state='sending'
      delete s.supplements
      log(p,s,'补充执行要求')
      stamp(p)
      const prompt=message+'\n请用新标记结束本轮，最后单独一行写 MF_'+s.token+' PASS 或 MF_'+s.token+' FAIL。'
      await dispatchStep(p,s,prompt,20000)
      s.started=Date.now()
    } catch(e) {stop(p,s,e.message,e)}
    stamp(p)
  }
  async function inspect(p,s) {
    try { checkBinding(s,s.sid) } catch (e) { stop(p,s,e.message);stamp(p);return }
    const w=worker(s.host)
    if(Date.now()-s.started>p.timeout*60000) {
      s.unconfirmed=true
      stop(p,s,'等待结果超时，请检查会话，原会话可能仍在运行')
      stamp(p)
      return
    }
    if(!w) return
    const agent=w.agents?.find(a=>a.orcaSessionId===s.sid)
    if(!agent || ['working','waiting','blocked'].includes(agent.state)) return
    if (agent.state==='interrupted') { stop(p,s,'步骤已停止，请核对会话后重试'); stamp(p); return }
    if (agent.state==='failed') { stop(p,s,agent.lastError || '执行失败'); stamp(p); return }
    let receipt=parseReceipt(agent.lastAssistantMessage,s.token)
    if(!receipt) {
      // Some versions truncate the heartbeat preview. Read the actual final message.
      if(Date.now()-s.started<5000 || Date.now()-(s.lastRead||0)<12000) return
      const token=s.token
      s.lastRead=Date.now()
      try {
        const chat=await dispatch(s.host,'readChat',{orcaSessionId:s.sid},12000)
        if(s.token!==token || s.state!=='running' || p.state==='cancelled' || chat.state==='working') return
        if (chat.orcaSessionId && chat.orcaSessionId!==s.sid) return
        if (['waiting','blocked'].includes(chat.state)) return
        if (chat.state==='interrupted') { stop(p,s,'步骤已停止，请核对会话后重试'); stamp(p); return }
        if (chat.state==='failed') { stop(p,s,chat.lastError || '执行失败'); stamp(p); return }
        const last=chat.entries?.findLast(e=>e.role==='assistant'||e.role==='user')
        if(last?.role==='assistant') receipt=parseReceipt(last.text,s.token)
      } catch {return}
    }
    if(receipt) {
      if (s.runtime==='direct' && s.supplements?.length) {
        if (p.state==='running') await supplement(p,s,s.supplements.join('\n\n'))
        return
      }
      settle(p,s,receipt.verdict,receipt.result)
      stamp(p)
    } else if(Date.now()-s.started>90000 && agent.state==='done') {
      stop(p,s,'缺少本轮完成标记，请检查对话后人工确认或重试')
      stamp(p)
    }
  }
  function track(p,s,fn) {
    const key=p.id+':'+s.id
    if(pending.has(key)) return
    pending.add(key)
    void fn(p,s).catch(()=>console.error('MindFlow plan update failed',p.id)).finally(()=>pending.delete(key))
  }
  function tick() {
    for(const p of db.plans) {
      if(frozen(p) || !['running','paused'].includes(p.state)) continue
      for(const s of p.steps) if(s.state==='running') track(p,s,inspect)
      if(p.state!=='running') continue
      let dirty=false
      for(const s of p.steps) {
        if(s.state!=='pending') continue
        const dep=dependency(p,s)
        if(dep==='wait') continue
        if(dep==='skip') {s.state='skipped';dirty=true;continue}
        if(s.waitFor==='any' && s.deps.length && !s.selectedParent) {
          s.selectedParent=matchingParent(p,s).id
          dirty=true
        }
        if(s.kind==='human' || (!s.approved && (s.waitFor==='manual' || s.confirm || (p.mode==='semi' && canModify(s))))) {
          s.state='approval';log(p,s,'等待人工确认');dirty=true;continue
        }
        if(p.mode==='manual' && !s.approved) {s.state='manual';dirty=true;continue}
        if(p.steps.filter(active).length>=p.parallel) continue
        if(db.plans.some(other=>['paused','running'].includes(other.state) && other.steps.some(n=>
          (active(n)||n.unconfirmed) && n.host===s.host && (canModify(n)||canModify(s)) &&
          directoryKey(n.dir)===directoryKey(s.dir)))) continue
        track(p,s,launch)
      }
      if(p.steps.every(done)) {p.state='done';log(p,null,'流程结束');dirty=true}
      if(dirty) stamp(p)
    }
  }
  function begin(p) {
    for(const s of p.steps) if(s.kind!=='human') validateTarget(s)
    p.state='running'
    p.used=0
    p.fixes=0
    for(const s of p.steps) Object.assign(s,{state:'pending',attempts:[]})
    log(p,null,p.generating?'请求生成计划':'启动计划')
  }

  async function action(input) {
    const {op,id,stepId}=input
    let p=db.plans.find(x=>x.id===id)
    if(op==='list') return {plans:list(),templates:db.templates}
    if(op==='save' || op==='generate') {
      const page=pages().find(x=>x.id===input.pageId)
      assert(page,'找不到所属项目')
      requireManaged(page.nodes?.find(n=>n.id===(input.nodeId || input.source)))
      const def=definition(input.plan)
      if(id) {
        assert(p && p.pageId===page.id && p.state==='draft' && p.rev===input.rev,'草稿已变化，请重新打开')
        if (p.nodeId) assert(page.nodes?.some(n=>n.id===p.nodeId && n.planId===p.id),'关联任务已移除，请复制为新草稿')
        p={...copy(p),...def}
      } else {
        p={...def,id:uid(),pageId:page.id,source:input.nodeId || input.source || '',state:'draft',events:[],rev:0,versions:[]}
      }
      if(op==='generate') {
        assert(def.steps.length===1 && def.steps[0].kind==='plan','规划请求无效')
        p.generating=true
        const planner=def.steps[0]
        p.implementModel=String(input.implementModel || (planner.runtime==='direct'?planner.model:'codex::gpt-6.3-astra'))
        p.implementEffort=input.implementEffort ?? (planner.model===p.implementModel?planner.effort:'')
        p.implementRuntime=stepRuntime({runtime:input.implementRuntime ?? planner.runtime,model:p.implementModel,effort:p.implementEffort})
        if (p.implementRuntime==='direct') validateTarget({...planner,runtime:'direct',model:p.implementModel,effort:p.implementEffort})
        p.requestedMode=p.mode
        p.mode='auto'
        p.steps[0].confirm=false
        begin(p)
      }
      if (!id) onPlanSync?.(p,{creating:true,quick:input.quick!==false})
      if (op==='save') {
        p.versions.push({at:Date.now(),plan:copy(def)})
        p.versions=p.versions.slice(-20)
        log(p,null,'保存草稿')
      }
      if (!id) db.plans.push(p)
      else db.plans[db.plans.findIndex(x=>x.id===id)]=p
      stamp(p,Boolean(id))
      tick()
      return copy(p)
    }
    assert(p,'未找到计划')
    const s=findStep(p,stepId)
    if(op==='get') return copy(p)
    if (frozen(p) && !['pause','cancel','template','chat'].includes(op))
      throw Error('旧计划已保留，请在新草稿中配置直连步骤')
    if(op==='chat') {
      const sid=input.sid || s?.sid
      const owner=[...p.steps,p.generator].find(n=>n && (n.sid===sid || n.attempts?.some(a=>a.sid===sid)))
      assert(sid && owner,'找不到本次执行的对话')
      checkBinding(owner,sid)
      return dispatch(owner.host,'readChat',{orcaSessionId:sid,cursor:input.cursor},11000)
    }
    assert(input.rev===p.rev,'计划已更新，请刷新后再操作')
    if(op==='steer') {
      assert(p.state==='running' && s?.state==='running' && s.sid && !p.generating,'只可补充正在执行的步骤')
      const message=String(input.note || '').trim()
      assert(message && message.length<=3000 && p.used<p.budget,'请检查指令长度和剩余额度')
      validateTarget(s)
      if (s.runtime==='direct') {
        // The CLI accepts only one turn at a time. Keep the original token
        // until its final receipt and persist notes before acknowledging them.
        assert((s.supplements?.length || 0)<20,'补充指令队列已满')
        s.supplements ??= []
        s.supplements.push(message)
        log(p,s,'补充指令已排队，当前回合结束后发送')
        stamp(p)
      } else await supplement(p,s,message)
      return copy(p)
    }
    if(op==='template') {
      const plan=definition(p)
      db.templates.push({id:uid(),plan})
      persist()
      return copy(p)
    }
    if(op==='start') {
      assert(p.state==='draft','请复制为新草稿再运行')
      if (p.nodeId) assert(pages().find(x=>x.id===p.pageId)?.nodes.some(n=>n.id===p.nodeId && n.planId===p.id),'关联任务已移除，请复制为新草稿')
      begin(p)
    } else if(op==='pause' || op==='resume') {
      assert(p.state===(op==='pause'?'running':'paused'),'当前状态不能切换')
      p.state=op==='pause'?'paused':'running'
      log(p,null,op==='pause'?'暂停后续派发':'继续运行')
    } else if(op==='cancel') {
      assert(['running','paused'].includes(p.state),'当前计划没有运行')
      p.state='cancelled'
      log(p,null,'取消后续派发，已启动的会话保留')
    } else {
      assert(p.state==='running' && s,'请先启动或恢复计划')
      const note=String(input.note||'').trim().slice(0,3000)
      if(op==='approve') {
        assert(['approval','manual'].includes(s.state),'当前步骤不可启动')
        if(s.kind==='human') settle(p,s,'pass',note || '人工通过')
        else {s.approved=true;s.state='pending';s.feedback=[s.feedback,note].filter(Boolean).join('\n')}
        log(p,s,'人工确认 '+note)
      } else if(op==='reject') {
        assert(s.state==='approval' && note,'请填写修改意见')
        settle(p,s,'fail',note)
      } else if(op==='retry') {
        assert(s.state==='failed' && (s.kind==='human' || p.used<p.budget),'当前无法重试，请检查状态与额度')
        checkPreviousSession(s)
        s.feedback=note || s.result || s.feedback
        resetAttempt(s)
        if (s.supplements?.length) {
          s.feedback=[s.feedback,...s.supplements].filter(Boolean).join('\n\n')
          delete s.supplements
        }
        if(!['work','plan'].includes(s.kind)) s.sid=''
        log(p,s,'手动重试')
      } else if(op==='override') {
        assert(['failed','running'].includes(s.state) && !p.generating && note,'请填写人工验收结论')
        checkPreviousSession(s)
        settle(p,s,'pass',note)
        log(p,s,'人工标记完成')
      } else throw Error('未知计划操作')
    }
    stamp(p)
    tick()
    return copy(p)
  }
  function cancelNodes(nodes) {
    const ids=new Set(nodes.map(n=>n.planId).filter(Boolean))
    for (const p of db.plans) if (ids.has(p.id) && ['running','paused'].includes(p.state)) {
      p.state='cancelled'
      log(p,null,'任务已移除，取消后续派发')
      stamp(p,false)
    }
  }
  return {action,list,tick,cancelNodes}
}
