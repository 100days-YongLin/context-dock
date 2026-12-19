import {taskInputs} from './team.mjs'
import {webReference} from './context.mjs'
import {isDirectSid} from './direct-store.mjs'

export function checkSpawnParent(input,page,parent,sid) {
  if ((input.pageId && page.id!==input.pageId) || (input.parentNodeId && parent?.id!==input.parentNodeId) ||
      (sid && (parent || isDirectSid(sid)) && parent?.orcaSessionId!==sid))
    throw Error('主控会话已变更，请核对画布和主控节点')
}

// Materialize only explicitly attached references. Do not clone connector
// configuration, deployment targets, selected outputs or global vault entries.
const shareable=new Set(['md','file','feishu','web','github','hzpj','output','text'])
const credentialFile=/(?:^|\/)(?:\.env(?:\..*)?|(?:\.mindflow-)?bot-secrets\.json|remote-hub\.json|credentials(?:\.json)?|auth\.json|id_(?:rsa|ed25519)|[^/]+\.(?:pem|key|p12))$/i
const sensitive=/(?:Bearer\s+\S+|-----BEGIN [^\n]*PRIVATE KEY-----|(?:token|api[_-]?key|secret|password|authorization|cookie)["']?\s*[:=]\s*\S+|sk-[\w-]{10,}|https?:\/\/[^/\s]*@)/i
function reference(item,uid) {
  if (!shareable.has(item.kind) || item.private || item.shareable===false || credentialFile.test(item.filePath)) return
  const row={id:uid('in'),kind:item.kind}
  for (const key of ['title','filePath','content','projectId','repoSlug','branch']) {
    const value=item[key]
    if (typeof value!=='string' || !value) continue
    if (sensitive.test(value)) return
    row[key]=value
  }
  if (item.url) {
    try { row.url=webReference(item).url } catch { return }
  }
  return row
}

export function spawnInputs({page,parent,input,outputs,live,uid}) {
  const plan=String(input.planSummary || '').trim() ||
    (parent?.orcaSessionId && live.get(parent.orcaSessionId)?.lastAssistantMessage) || parent?.lastAssistantMessage
  const rows=outputs.map(o=>({kind:'output',title:o.title,filePath:o.filePath,content:o.summary}))
  if (plan && !rows.some(i=>i.content && plan.includes(i.content.slice(0,80))))
    rows.unshift({kind:'output',title:(parent?.title || '上级任务')+' · 规划上下文',content:plan.slice(0,4000)})
  if (parent && (input.parentNodeId || input.parentSessionId)) rows.push(...taskInputs(page,parent))
  return rows.map(item=>reference(item,uid)).filter(Boolean)
}
