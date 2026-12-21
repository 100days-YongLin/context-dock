// Mirror mindflow-ui/overview.js on an already authorized, page-local forest.
// Browser-only optimistic sends, dismissed questions and seen times stay local.
const overviewHost=(node,page)=>node.sessionHost || (node.host && node.host!=='auto'?node.host:page.projectHost)

// A timestamp is scoped to a single host and SID. This index is never used
// for routing, and a lone session on another host is not a fallback.
function activityIndex(sessions) {
  const hosts=new Map()
  for (const session of sessions) {
    const host=session?.host,sid=session?.orcaSessionId
    if (typeof host!=='string' || !host.trim() || host==='auto' || !sid) continue
    if (!hosts.has(host)) hosts.set(host,new Map())
    const index=hosts.get(host)
    index.set(sid,index.has(sid)?null:session)
  }
  return (node,page)=>hosts.get(overviewHost(node,page))?.get(node.orcaSessionId)
}

const hour=60*60*1000
const stamp=value=>{
  const ms=typeof value==='number'?value:typeof value==='string'?Number(value)||Date.parse(value):0
  return Number.isFinite(ms) && ms>0 && ms<=8640000000000000?Math.trunc(ms):0
}
const running=s=>s==='running' || s==='sending'
function live(n,plan,host) {
  if (n.hasPendingQuestion && !['failed','interrupted','stopped','cancelled','offline'].includes(n.liveState)) return true
  if (!n.orcaSessionId && plan) return running(plan.state)
  return host?.online!==false && (['working','waiting','blocked'].includes(n.liveState) ||
    !n.orcaSessionId && !n.liveState && running(n.planStepState))
}

export function activeOverview(snap,pages,project,now=Date.now()) {
  const hosts=new Map((snap.catalog?.hosts || []).map(h=>[h.id,h]))
  const plans=new Map((snap.plans || []).map(p=>[p.id,p]))
  const activity=activityIndex(snap.orcaSessions || [])
  const parts=[]
  let count=0
  for (const page of pages) {
    const nodes=project(page,activity)
    const children=new Map(),owners=new Map(),included=new Set()
    for (const n of nodes) {
      if (!children.has(n.parentId)) children.set(n.parentId,[])
      children.get(n.parentId).push(n)
    }
    function visit(root) {
      if (owners.has(root.id)) return
      const tree={root,related:new Set()}, stack=[root]
      while (stack.length) {
        const n=stack.pop()
        if (owners.has(n.id)) continue
        owners.set(n.id,tree)
        for (const child of children.get(n.id) || []) stack.push(child)
        const {source,session}=n
        const host=overviewHost(source,page)
        const plan=source.planId && plans.get(source.planId)
        const localPlan=plan && (!plan.pageId || plan.pageId===page.id)?plan:null
        n.lastActivityAt=Math.max(stamp(session?.updatedAt),stamp(session?.lastActivityAt),
          stamp(localPlan?.updated),stamp(source.updatedAt),stamp(source.createdAt))
        if (n.queueCount || live(source,localPlan,hosts.get(host)) ||
            n.lastActivityAt && now-n.lastActivityAt<=hour) included.add(tree)
      }
    }
    for (const n of nodes) if (!n.parentId) visit(n)
    for (const n of nodes) visit(n) // Break primary cycles only in the output.
    if (!included.size) continue
    for (const n of nodes) for (const id of n.extraParentIds) {
      const a=owners.get(n.id),b=owners.get(id)
      if (a!==b) { a.related.add(b); b.related.add(a) }
    }
    for (const tree of included) for (const other of tree.related) included.add(other)
    const roots=[],rest=[]
    for (const n of nodes) {
      const tree=owners.get(n.id)
      if (!included.has(tree)) continue
      const root=tree.root===n
      const {id,title,liveState,queueCount,hasPendingQuestion,lastActivityAt,orcaSessionId,extraParentIds}=n
      const row={id,title,liveState,queueCount,queuePaused:n.queuePaused,queueFailed:n.queueFailed,
        blocked:n.blocked,hasPendingQuestion,lastActivityAt,orcaSessionId,
        parentId:root?null:n.parentId,extraParentIds}
      if (root) roots.push(row)
      else rest.push(row)
    }
    count+=roots.length
    parts.push({pageId:page.id,nodes:roots.concat(rest)})
  }
  return {count,parts}
}
