// Pull only from connectors explicitly offering a local project root. The
// Worker independently checks the root before reading the Git working tree.
export function projectPull({dispatch,sync,fresh}) {
  const pending=new Set(),seen=new Map()
  return function schedule(worker,items) {
    if (!items?.length || pending.has(worker.id) || worker.pushProjects || !fresh(worker)) return
    const now=Date.now()
    const rows=[]
    for (const item of items) {
      const {workDir,orcaSessionId}=item
      const roots=worker.projects.filter(p=>worker.snapshotProjects.includes(p.id) &&
        (p.workDir===workDir || (typeof p.workDir==='string' && workDir.startsWith(p.workDir+'/') &&
          /^\.mindflow-[a-f0-9]{64}\/project$/.test(workDir.slice(p.workDir.length+1)))))
      if (roots.length!==1 || item.projectId && roots[0].id!==item.projectId) continue
      const projectId=roots[0].id
      const agent=worker.agents.find(a=>a.orcaSessionId===orcaSessionId)
      if (!agent || agent.dispatchAt || agent.hidden || agent.repoHidden || agent.private || agent.archived) continue
      const key=JSON.stringify([worker.id,item.pageId,item.nodeId,orcaSessionId,projectId,workDir])
      const stamp=JSON.stringify([agent.state,agent.updatedAt,agent.lastActivityAt,agent.pendingQuestionKey])
      const old=seen.get(key)
      const running=agent.state==='working'
      if (old && (now<old.retry || (old.stamp===stamp && (!running || now-old.at<10000)))) continue
      rows.push({key,stamp,item,projectId,at:old?.at || 0,running})
    }
    const row=rows.sort((a,b)=>a.at-b.at || Number(b.running)-Number(a.running))[0]
    if (!row) return
    pending.add(worker.id)
    const {key,stamp,item,projectId}=row
    const input={...item,workerId:worker.id,projectId}
    const send=(type,payload)=>dispatch(worker.id,type,payload,30000,true)
    async function pull() {
      const chat=await send('readChat',{orcaSessionId:item.orcaSessionId})
      await sync({...input,chat})
      if (!fresh(worker) || !worker.snapshotProjects.includes(projectId)) throw Error()
      const {snapshot}=await send('projectSnapshot',{projectId,workDir:item.workDir})
      if (!snapshot) throw Error()
      await sync({...input,snapshot})
      seen.set(key,{stamp,at:now,retry:now+1000})
    }
    void pull().catch(()=>seen.set(key,{at:now,retry:now+15000})).finally(()=>{
      pending.delete(worker.id)
      while (seen.size>4096) seen.delete(seen.keys().next().value)
    })
  }
}
