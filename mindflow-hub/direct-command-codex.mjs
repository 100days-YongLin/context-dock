import {codexModels} from './direct-catalog.mjs'
import {unsupported} from './direct-command.mjs'

const statuses={active:'激活',paused:'暂停',blocked:'受阻',usageLimited:'用量受限',budgetLimited:'预算已用完',complete:'已完成'}
function checkedGoal(goal,threadId) {
  if (goal?.threadId!==threadId || typeof goal.objective!=='string' || !goal.objective.trim() ||
      !Object.hasOwn(statuses,goal.status)) throw Error('目标回执无效')
  return goal
}
function goalText(goal) {
  if (!goal) return '当前会话没有目标。'
  return ['目标状态 · '+(statuses[goal.status] || '未知'),goal.objective,
    Number.isSafeInteger(goal.tokensUsed) && goal.tokensUsed>=0?'已用 '+goal.tokensUsed+' tokens':''].filter(Boolean).join('\n')
}

const descriptions={
  goal:'/goal [目标文本] · 查看或执行目标\n/goal pause · 暂停\n/goal resume · 恢复\n/goal clear · 清除',
  status:'/status · 会话状态',compact:'/compact · 压缩上下文',skills:'/skills · 技能',
  model:'/model · 模型',usage:'/usage · 用量',help:'/help · 查询可用指令',
  mcp:'/mcp · MCP 服务',hooks:'/hooks · 已启用的钩子事件',plugins:'/plugins · 已安装插件'
}

// Never expose hook commands, endpoint URLs, auth details, or local paths.
function inventory(label,values,more=false) {
  const names=[...new Set(values.filter(v=>typeof v==='string' && /^[\p{L}\p{N}_.@-]{1,100}$/u.test(v)))]
  return label+' · '+(names.slice(0,80).join('、') || '无可显示项')+(more || names.length>80?'（仅显示部分）':'')
}

// Metadata operations must not resume an active goal or create an empty,
// non-resumable Codex thread on the first command.
export async function codexQuery(rpc,{command,cwd,providerId:threadId,model,onCommands,commandNames},message) {
  if (commandNames) await onCommands?.([...commandNames])
  if (!command) return false
  const {name,arg}=command
  if (!commandNames?.includes(name)) throw unsupported()
  if (name==='help') message(commandNames.length===1?'未检测到其他可用的 Codex 原生指令。':
    commandNames.map(key=>descriptions[key]).join('\n'))
  else if (name==='mcp') {
    const {data,nextCursor}=await rpc.call('mcpServerStatus/list',{limit:80,detail:'toolsAndAuthOnly'})
    message(inventory('MCP 服务',data.map(row=>row.name),!!nextCursor))
  } else if (name==='hooks') {
    const {data}=await rpc.call('hooks/list',{cwds:[cwd]})
    message(inventory('已启用的钩子事件',data.flatMap(row=>row.hooks.filter(h=>h.enabled===true).map(h=>h.eventName))))
  } else if (name==='plugins') {
    const {marketplaces}=await rpc.call('plugin/installed',{cwds:[cwd]})
    message(inventory('已安装插件',marketplaces.flatMap(row=>row.plugins.filter(p=>p.installed===true).map(p=>p.name))))
  } else if (name==='skills') {
    const {data}=await rpc.call('skills/list',{cwds:[cwd]})
    const names=data.flatMap(row=>row.skills.filter(s=>s.enabled).map(s=>s.name))
    message(names.length?'可用技能（'+names.length+'）\n'+names.join('、'):'未发现已启用的技能。')
  } else if (name==='model') {
    const data=await codexModels(rpc)
    const current=threadId?(await rpc.call('thread/read',{threadId,includeTurns:false})).thread.model:null
    const names=data.map(m=>m.id)
    message('当前模型 · '+(current || model || data.find(m=>m.isDefault)?.id || 'CLI 默认')+
      (names.length?'\n可用模型 · '+names.join('、'):''))
  } else if (name==='status') {
    if (!threadId) message('Codex 已连接，尚未建立引擎会话。')
    else {
      const {thread}=await rpc.call('thread/read',{threadId,includeTurns:false})
      const labels={notLoaded:'当前进程未加载',idle:'空闲',systemError:'异常',active:'运行中'}
      const flags=thread.status.activeFlags || []
      message(['Codex · '+(labels[thread.status.type] || '未知状态'),thread.model,
        flags.includes('waitingOnApproval')?'等待审批':'',flags.includes('waitingOnUserInput')?'等待输入':''].filter(Boolean).join(' · '))
    }
  } else if (name==='usage') {
    const {summary,threadUsage}=await rpc.call('account/usage/read',threadId?{threadId}:{})
    if (!threadId) message(summary?.lifetimeTokens!=null?'账号累计 '+summary.lifetimeTokens+' tokens':'当前账号未提供用量。')
    else {
      const groups=threadUsage?.groups || []
      const total=groups.length && groups.every(g=>Number.isFinite(g.totalTokens))?groups.reduce((n,g)=>n+g.totalTokens,0):null
      message(total!=null?'会话累计 '+total+' tokens':'当前引擎未提供该会话的 token 用量。')
    }
  } else if (name==='goal' && !arg) {
    const goal=threadId?(await rpc.call('thread/goal/get',{threadId})).goal:null
    message(goalText(goal===null?null:checkedGoal(goal,threadId)))
  } else if (name==='goal' && (arg==='pause' || arg==='clear')) {
    if (!threadId) message(goalText(null))
    else if (arg==='clear') {
      const {cleared}=await rpc.call('thread/goal/clear',{threadId,origin:'user'})
      if (typeof cleared!=='boolean') throw Error('清除未确认')
      message(cleared?'目标已清除。':goalText(null))
    } else {
      const {goal}=await rpc.call('thread/goal/set',{threadId,origin:'user',status:'paused'})
      if (checkedGoal(goal,threadId).status!=='paused') throw Error('暂停未确认')
      message(goalText(goal))
    }
  } else {
    if (!threadId && (name==='compact' || arg==='resume')) throw unsupported()
    if (name==='goal' && [...arg].length>4000) throw unsupported()
    return false
  }
  return true
}

// Both operations launch turns themselves. Never follow a goal mutation with
// turn/start: the engine owns the continuation loop and may start many turns.
export async function runCodexCommand(rpc,{command,threadId,message,answer,render}) {
  const compact=command.name==='compact'
  const done=Promise.withResolvers()
  let turnId,lastTurnId,goal,started=false,compacted=false,timer,stopping=false
  function waitForTurn() {
    clearTimeout(timer)
    timer=setTimeout(()=>done.resolve(false),15000)
    timer.unref()
  }
  rpc.request=(method,p)=>{
    if (!stopping && turnId && p.threadId===threadId && p.turnId===turnId) return answer(method,p)
  }
  rpc.event=(method,p)=>{
    if (p.threadId!==threadId || stopping) return
    // Resume replays the previous paused goal before the new active update.
    // Never finish a command from a snapshot that predates its first turn.
    if (method==='thread/goal/updated' && !compact && started) {
      if (p.turnId!=null && p.turnId!==(turnId || lastTurnId)) return
      const update=checkedGoal(p.goal,threadId)
      const objective=command.arg==='resume'?goal?.objective:command.arg
      if (objective && update.objective!==objective) return
      goal=update
      if (!turnId && goal.status!=='active') done.resolve(true)
      return
    }
    if (method==='thread/goal/cleared' && !compact && started) { done.resolve(false);return }
    if (method==='turn/started' && p.turn?.id && !turnId) {
      clearTimeout(timer)
      started=true
      turnId=p.turn.id
    }
    if (!turnId || (p.turnId || p.turn?.id)!==turnId) return
    if (method==='item/completed' && p.item.type==='contextCompaction') compacted=true
    if (method==='turn/completed') {
      lastTurnId=turnId
      turnId=null
      if (p.turn.status!=='completed') done.resolve(false)
      else if (compact) done.resolve(compacted)
      else if (goal && goal.status!=='active') done.resolve(true)
      else waitForTurn()
    } else render(method,p)
  }
  rpc.cancel=async()=>{
    stopping=true
    const id=turnId
    if (!compact && (!goal || goal.status==='active')) {
      await rpc.call('thread/goal/set',{threadId,status:'paused',origin:'user'},1200).catch(()=>{})
    }
    if (id) rpc.call('turn/interrupt',{threadId,turnId:id}).catch(()=>{})
  }
  try {
    if (compact) await rpc.call('thread/compact/start',{threadId})
    else {
      const params={threadId,status:'active',origin:'user'}
      if (command.arg!=='resume') params.objective=command.arg
      const result=await rpc.call('thread/goal/set',params)
      const accepted=checkedGoal(result.goal,threadId)
      if (accepted.status!=='active' || (params.objective && accepted.objective!==params.objective) ||
          (goal && goal.objective!==accepted.objective)) throw Error('目标未激活')
      goal ??= accepted
    }
    if (!turnId) waitForTurn()
    if (!await done.promise) throw Error('未确认指令完成')
    message(compact?'上下文已压缩。':'\n'+goalText(goal))
  } finally { clearTimeout(timer) }
}
