import {withDeliveryRule} from './prompt-decoder.mjs'
import { requireManaged } from './codex-native.mjs'
import path from 'node:path'
import { normalizeDuty } from './labels.mjs'

// Shared model catalog defaults & fuzzy sub-agent model resolver (e.g. "astra6.3" -> codex::gpt-6.3-astra).
export const DEFAULT_MODELS = [
  { value: 'antigravity::gemini-4-neon', agent: 'antigravity', model: 'gemini-4-neon', label: 'Gemini 4 Neon' },
  { value: 'antigravity::gemini-4-carbon', agent: 'antigravity', model: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
  { value: 'antigravity::gemini-4-hydrogen', agent: 'antigravity', model: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' },
  { value: 'antigravity::claude-opus-5-5', agent: 'antigravity', model: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
  { value: 'antigravity::claude-sonnet-5-5', agent: 'antigravity', model: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  { value: 'codex::gpt-6.3-astra', agent: 'codex', model: 'gpt-6.3-astra', label: 'Codex · GPT-6.3-Astra' },
  { value: 'codex::gpt-6.2-astra', agent: 'codex', model: 'gpt-6.2-astra', label: 'Codex · GPT-6.2-Astra' },
  { value: 'codex::gpt-6.2-sol', agent: 'codex', model: 'gpt-6.2-sol', label: 'Codex · GPT-6.2-Sol' },
  { value: 'codex::gpt-6-sol', agent: 'codex', model: 'gpt-6-sol', label: 'Codex · GPT-6-Sol' },
  { value: 'codex::gpt-6-luna', agent: 'codex', model: 'gpt-6-luna', label: 'Codex · GPT-6-Luna' }
].map(m => {
  const codex = m.agent === 'codex'
  const levels = ['low','medium','high','xhigh','max'].slice(0,codex ? 5 : /neon|hydrogen/.test(m.model) ? 4 : 3)
  return {...m, efforts:levels.map(value=>({value,label:value,description:''})),defaultEffort:codex?'medium':'high'}
})

const legacyEfforts = new Set(['minimal','low','medium','high','xhigh','max'])
const codexEffort = /^[a-z][a-z0-9_-]{0,31}$/

function codexOptions(rows) {
  const levels=new Map(),defaults=[]
  for (const m of rows) {
    for (const list of [m.efforts,m.supportedReasoningEfforts]) {
      if (!Array.isArray(list)) continue
      for (const e of list) {
        const value=typeof e==='string'?e:e?.value ?? e?.reasoningEffort
        if (typeof value!=='string' || !codexEffort.test(value) || levels.has(value)) continue
        levels.set(value,{value,...(typeof e.label==='string' && {label:e.label}),
          ...(typeof e.description==='string' && {description:e.description})})
      }
    }
    defaults.push(m.defaultEffort,m.declaredDefaultEffort,m.defaultReasoningEffort)
  }
  return {efforts:[...levels.values()],defaultEffort:defaults.find(v=>levels.has(v)) || ''}
}

// Merge exact Orca model IDs only within this response, never across workers
// or via a display label. A live row replaces the entire built-in fallback.
export function codexCatalog(rows) {
  const models=new Map()
  for (const m of Array.isArray(rows)?rows:[]) {
    const id=m?.id || m?.model
    if (typeof id!=='string' || !id || m.hidden) continue
    if (!models.has(id)) models.set(id,[])
    models.get(id).push(m)
  }
  return [...models].map(([model,group])=>{
    const label=String(group[0].label || group[0].name || model).trim()
    return {value:'codex::'+model,agent:'codex',model,...codexOptions(group),
      label:label.toLowerCase().startsWith('codex')?label:'Codex · '+label}
  })
}

export function effortOptions(m,agent=m.agent) {
  if (agent==='codex') return codexOptions([m])
  const efforts = (m.efforts || []).map(e=>typeof e==='string'?{value:e}:e).filter(e=>legacyEfforts.has(e?.value))
  return {efforts,defaultEffort:m.defaultEffort || m.declaredDefaultEffort || ''}
}

function modelFor(node,models) {
  const value = node.agent+'::'+node.model
  if (node.agent==='codex') {
    const row=models?.find(m=>m?.value===value && (!m.agent || m.agent===node.agent) && (!m.model || m.model===node.model))
    // Legacy heartbeats omit the field entirely. An explicit [] always wins.
    if (row && ('efforts' in row || 'supportedReasoningEfforts' in row)) return effortOptions(row,'codex')
    if (!row && models?.length) return
    return DEFAULT_MODELS.find(m=>m.value===value)
  }
  return models?.find(m=>m.value===value && Array.isArray(m.efforts)) || DEFAULT_MODELS.find(m=>m.value===value)
}

export function updateEffort(node,payload,models) {
  if (payload.effort===undefined && payload.model===undefined && payload.agent===undefined) return
  const meta=modelFor(node,models)
  const supports=value=>meta?.efforts.some(e=>(e.value || e)===value)
  if (payload.effort!==undefined) {
    if (payload.effort!=='' && (!supports(payload.effort) || (node.agent!=='codex' && !legacyEfforts.has(payload.effort)))) throw Error('模型不支持该思考强度')
    node.effort=payload.effort
  } else if (node.effort && !supports(node.effort)) {
    node.effort=supports(meta?.defaultEffort) ? meta.defaultEffort : ''
  }
}

export function effortChanged(node,models) {
  return Boolean(node.effort && node.effort !== (node.launchedEffort || modelFor(node,models)?.defaultEffort || ''))
}

// A directory can be shared by a repository worktree and several virtual workspaces.
export function exactWorktreeSelector(worktrees,dir) {
  const normalize=value=>path.normalize(value).normalize('NFC').replace(/\/+$/,'') || '/'
  const target=normalize(dir)
  const ids=worktrees.filter(w=>w?.path && w.worktreeId && normalize(w.path)===target).map(w=>w.worktreeId)
  const id=ids.find(id=>!id.includes('::workspace:') && !id.startsWith('folder:')) ||
    ids.find(id=>id.startsWith('folder:')) || ids[0]
  return !id || id.startsWith('folder:') ? id : 'id:'+id
}

export async function launchWithEffort(run,args,options,node,models) {
  if (node.agent==='codex' && node.effort) {
    const modelIndex=args.indexOf('--model')
    const agentIndex=args.indexOf('--agent')
    if (!node.model || modelIndex<0 || args[modelIndex+1]!==node.model ||
        (agentIndex>=0 && args[agentIndex+1]!=='codex') ||
        !modelFor(node,models)?.efforts.some(e=>e.value===node.effort)) throw Error('模型不支持该思考强度')
  }
  const promptIndex=args.indexOf('--prompt')+1
  if (promptIndex && args[promptIndex]) {
    args=args.slice()
    args[promptIndex]=withDeliveryRule(args[promptIndex])
  }
  try {
    return await attemptLaunch(run,args,options,node)
  } catch (err) {
    const index=args.indexOf('--worktree')
    if (!/selector_ambiguous/i.test(err.code || '') && !/selector_ambiguous/i.test(err.message)) throw err
    if (index<0 || !args[index+1]?.startsWith('path:')) throw err
    const dir=args[index+1].slice(5)
    const ps=await run(['worktree','ps','--limit','200'],{cwd:dir,timeoutMs:6000})
    const exact=exactWorktreeSelector(ps?.worktrees || [],dir)
    if (!exact) throw err
    const retry=args.slice()
    retry[index+1]=exact
    return attemptLaunch(run,retry,options,node)
  }
}

async function attemptLaunch(run,args,options,node) {
  const index=args.indexOf('--model')
  if (!node.model || index<0 || !node.effort || (node.agent!=='codex' && !legacyEfforts.has(node.effort))) return run(args,options)
  const command=args.slice()
  command.splice(index+2,0,'--effort',node.effort)
  try {
    return {...await run(command,options),launchedEffort:node.effort}
  } catch (err) {
    // Never repeat a launch after a timeout or an unrelated execution failure.
    const rejected=/(unknown|unsupported|unrecognized|invalid|unexpected|not supported).*effort|effort.*(unknown|unsupported|invalid|not supported)/i
    if (node.agent==='codex' && !legacyEfforts.has(node.effort)) {
      if (!rejected.test(err.message) && !rejected.test(err.code) && !/effort.*not found/i.test(err.message)) throw err
      // Do not let CLI diagnostics trigger the caller's workspace retry.
      throw Object.assign(Error(`兼容模式 CLI 拒绝了 Codex 思考强度「${node.effort}」，未改用默认档位重试。请核对该设备的模型支持。`),{
        code:'CODEX_EFFORT_REJECTED',notSent:err.notSent,orchestrationRequestId:err.orchestrationRequestId
      })
    }
    if (!rejected.test(err.message)) throw err
    return {...await run(args,options),launchedEffort:''}
  }
}

export function shortModelDisplay(agent, model, label = '') {
  const raw = String(label || model || agent || '').trim()
  return raw.replace(/^Codex\s*·\s*/i, '').trim()
}

function tokenizeModelQuery(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/([a-z])(\d)/g, '$1 $2')
    .replace(/(\d)([a-z])/g, '$1 $2')
    .split(/[\s_:\/-]+/)
    .map((t) => t.trim())
    .filter(Boolean)
}

export function resolveSubagentModel(query, availableModels = []) {
  requireManaged({modelQuery:query})
  const raw = String(query || '').trim()
  const availSet = new Set()
  const pool = []

  for (const m of availableModels || []) {
    if (!m?.value) continue
    const [a, mod] = String(m.value).split('::')
    const entry = {
      value: m.value,
      agent: m.agent || a || 'codex',
      model: m.model || mod || '',
      label: m.label || mod || m.value
    }
    availSet.add(entry.value)
    pool.push(entry)
  }
  for (const m of DEFAULT_MODELS) {
    if (!pool.some((x) => x.value === m.value)) pool.push(m)
  }

  if (!raw) {
    const def =
      pool.find((m) => availSet.has(m.value) && m.value === 'codex::gpt-6.3-astra') ||
      pool.find((m) => availSet.has(m.value) && m.agent === 'codex') ||
      pool.find((m) => m.value === 'codex::gpt-6.3-astra') ||
      pool[0]
    return { ...def, shortLabel: shortModelDisplay(def.agent, def.model, def.label) }
  }

  const lower = raw.toLowerCase()
  const exact = pool.find(
    (m) =>
      m.value.toLowerCase() === lower ||
      m.model.toLowerCase() === lower ||
      m.label.toLowerCase() === lower ||
      shortModelDisplay(m.agent, m.model, m.label).toLowerCase() === lower
  )
  if (exact) {
    return { ...exact, shortLabel: shortModelDisplay(exact.agent, exact.model, exact.label) }
  }

  if (lower === 'codex' || lower === 'antigravity') {
    const byAgent =
      pool.find((m) => availSet.has(m.value) && m.agent === lower) ||
      pool.find((m) => m.agent === lower)
    if (byAgent) {
      return { ...byAgent, shortLabel: shortModelDisplay(byAgent.agent, byAgent.model, byAgent.label) }
    }
  }

  const tokens = tokenizeModelQuery(raw)
  const compactQuery = lower.replace(/[\s._:-]+/g, '')
  let best = null
  let bestScore = -1

  for (const m of pool) {
    const hay = `${m.value} ${m.model} ${m.label}`.toLowerCase()
    const compactHay = hay.replace(/[\s._:-]+/g, '')
    let score = 0

    if (compactQuery && compactHay.includes(compactQuery)) score += 60
    const matchedTokens = tokens.filter((t) => hay.includes(t) || compactHay.includes(t.replace(/\./g, '')))
    if (tokens.length > 0 && matchedTokens.length === tokens.length) {
      score += 80 + matchedTokens.length * 10
    } else if (matchedTokens.length > 0) {
      score += matchedTokens.length * 18
    }

    if (score <= 0) continue
    if (availSet.has(m.value)) score += 25
    if (m.model.includes('6.3')) score += 6
    else if (m.model.includes('6.2')) score += 4
    if (score > bestScore) {
      bestScore = score
      best = m
    }
  }

  if (best) {
    return { ...best, shortLabel: shortModelDisplay(best.agent, best.model, best.label) }
  }

  if (raw.includes('::')) {
    const [agent, model] = raw.split('::')
    return {
      value: `${agent}::${model}`,
      agent: agent || 'codex',
      model: model || '',
      label: model || raw,
      shortLabel: shortModelDisplay(agent, model, model)
    }
  }

  const inferredAgent = /^(gpt|o\d|codex|astra|sol|luna)/i.test(raw) ? 'codex' : 'antigravity'
  return {
    value: `${inferredAgent}::${raw}`,
    agent: inferredAgent,
    model: raw,
    label: raw,
    shortLabel: shortModelDisplay(inferredAgent, raw, raw)
  }
}

// Called inside the graph write transaction, before publishing a node or
// starting its Worker. A match is a suggestion, never a delivery receipt.
function checkExistingChild(page,node,input) {
  if (!page || !node.parentId || node.handoffFrom || !(node.subagent || node.duty)) return
  const parent=page.nodes.find(n=>n.id===node.parentId)
  if (!parent) return
  const sid=parent.orcaSessionId || ''
  node.subagentFromSid=sid
  const title=String(input.title || '').trim()
  const matches=page.nodes.filter(n=>{
    if (n.parentId!==parent.id || n.subagentFromSid!==sid || n.kind==='resource' ||
        n.planId || n.parentPlanId || n.handoffFrom || n.readOnly || n.archived ||
        n.workDir!==node.workDir || n.host!==node.host || (n.duty || '').trim()!==node.duty) return false
    const sameTitle=title && title===String(n.title || '').trim()
    const samePrompt=node.prompt && node.prompt===n.prompt
    // Generic duties (e.g. review) can belong to distinct tasks. Never use
    // inferred duties or a title alone as evidence for an unlabelled task.
    return node.duty ? sameTitle || samePrompt : samePrompt && (sameTitle || !title && node.title===n.title)
  })
  if (matches.length) {
    const ids=matches.slice(0,5).map(n=>n.id).join('、')
    throw Error('已有同一主控下的子任务候选（'+ids+'）。未新建、未发送，请核对后按节点 ID 委派。')
  }
}

// Validate creation options against the selected worker, including inherited effort.
export function configureNewTask(node,input,models,page) {
  requireManaged(node)
  node.duty = normalizeDuty(input.duty)
  node.note = typeof input.note==='string' ? input.note.trim().slice(0,500) : ''
  const point=input.offset
  if (point && [point.x,point.y].every(v=>Number.isFinite(v) && Math.abs(v)<=100000)) {
    node.offset={x:point.x,y:point.y}
  }
  if (node.runtime!=='direct') updateEffort(node,{model:node.model,effort:input.effort},models)
  checkExistingChild(page,node,input)
  return node
}
