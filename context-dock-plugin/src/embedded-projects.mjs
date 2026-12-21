import fs from 'node:fs'
import path from 'node:path'
import {directAgents,directHistory,isDirectSid} from './direct-runtime.mjs'
import {readOrcaHistory} from './history.mjs'
import {withWorkerHub} from './direct-worker-mcp.mjs'
import {runDirect} from './direct-worker.mjs'

// Use the installed shared modules, or their source in a development checkout.
// Neither route imports worker-agent or starts a second poll loop.
async function sharedProjects() {
  const base=new URL(fs.existsSync(new URL('./worker-projects.mjs',import.meta.url))
    ? './' : '../../mindflow-hub/',import.meta.url)
  const [worker,sync]=await Promise.all(['worker-projects.mjs','project-sync.mjs'].map(name=>import(new URL(name,base))))
  return {...worker,createProjectSync:sync.createProjectSync}
}

const denied=()=>Object.assign(Error('本机未授权此项目或项目目录已变化'),{notSent:true})

export async function embeddedProjects({cfg,headers,runOrcaJson,config}) {
  const shared=config ? await sharedProjects() : null
  const roots=shared ? shared.workerProjects(config) : new Map()
  const access=shared?.nativeProjects(roots)
  const stop=new AbortController()
  let advertised=new Map()

  async function readChat({orcaSessionId:sid,workDir}) {
    const agent=advertised.get(sid)
    if (!agent || agent.repoHidden || agent.hidden || agent.private || agent.archived) return
    const direct=isDirectSid(sid)
    const local=direct ? agent.cwd : String(agent.worktreeId || '').split('::')[1] || agent.folderPath || agent.cwd || agent.workDir
    if (!local || !path.isAbsolute(local) || await fs.promises.realpath(local)!==workDir) return
    if (!direct && process.env.MINDFLOW_NATIVE_ONLY==='1') return
    const chat=direct ? await directHistory(sid) : await readOrcaHistory(runOrcaJson,sid)
    if (chat.orcaSessionId===sid && (!direct || chat.cwd)) return chat
  }

  async function post(route,body) {
    const response=await fetch(cfg.hubUrl+route,{
      method:'POST',redirect:'error',headers:headers(),body:JSON.stringify(body),
      signal:AbortSignal.any([stop.signal,AbortSignal.timeout(37000)])
    })
    if (response.ok) return response.json()
    await response.body?.cancel()
  }
  const sync=roots.size && cfg.token ? shared.createProjectSync({workerId:cfg.workerId,projects:roots,post,readChat}) : null

  function observe(rows,agents) {
    if (!sync || stop.signal.aborted) return
    advertised=new Map()
    for (const agent of agents) {
      const sid=agent.orcaSessionId
      advertised.set(sid,advertised.has(sid)?null:agent)
    }
    void sync.observe(rows)
  }

  function run(payload,options) {
    const sid=payload.node.orcaSessionId
    const session=isDirectSid(sid) && directAgents().find(a=>a.orcaSessionId===sid)
    // A missing grant after restart must not turn a restored thread into an
    // ordinary Dashboard task with access to the local ContextDock MCP.
    const restored=session && /\/\.mindflow-[a-f0-9]{64}\/project$/.test(session.cwd)
    if (!payload.projectSnapshot && !restored) return runDirect(payload,options)
    if (!roots.size || stop.signal.aborted) throw denied()
    if (payload.projectSnapshot) {
      const root=roots.get(payload.projectSnapshot.projectId)
      if (!root || !access.owns({agent:'codex',cwd:root})) throw denied()
    }
    if (restored) access.prepare('runNode',payload,()=>[session])
    const restoreProject=({projectId,snapshot},requestId,signal)=>shared.restoreCheckout({
      root:roots.get(projectId),projectId,snapshot,requestId,signal
    })
    return withWorkerHub({nativeCodex:true},()=>runDirect(payload,{...options,sync:async()=>{},restoreProject}))
  }

  return {
    capabilities:roots.size?{snapshotProjects:[...roots.keys()],projectSync:!!sync}:{},
    catalog:items=>[...roots].map(([id,workDir])=>({
      id,workDir,title:/^mf-[0-9a-f]{24}$/i.test(id) ? path.basename(workDir).normalize('NFC').replace(/^mf-[0-9a-f]{24}$/i,'') : id
    })).concat(items.filter(p=>!roots.has(p.id))),
    observe,run,
    capture(payload) {
      if (!roots.size || stop.signal.aborted) throw denied()
      return shared.captureProject(roots,payload)
    },
    close() { stop.abort();sync?.close();advertised.clear() }
  }
}
