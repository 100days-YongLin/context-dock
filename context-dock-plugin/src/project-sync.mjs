import {createHash} from 'node:crypto'
import {lstat,realpath,readFile} from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import {unpackPrompt} from './prompt-decoder.mjs'
import {createProjectSnapshot} from './project-snapshot.mjs'

const identifier=s=>typeof s==='string' && /^[\p{L}\p{N}_.:@-]{1,256}$/u.test(s) && s!=='.' && s!=='..'
function rootOf(value) {
  if (typeof value!=='string' || !path.isAbsolute(value) || value.split('/').includes('..')) return
  const root=path.resolve(value)
  if (root===os.homedir() || root==='/') return
  return process.platform==='darwin'?root.replace(/^\/(var|tmp|etc)(?=\/|$)/,'/private/$1'):root
}

// Match the machine's local grant, never a directory supplied by a phone.
// A missing projectId is allowed only for an unambiguous exact root.
function grant(projects,workDir,requested) {
  if (!workDir || (requested!=null && !identifier(requested))) return
  const pairs=projects instanceof Map ? projects : Object.entries(projects || {})
  let match
  for (const [id,value] of pairs) {
    if (!identifier(id) || (requested!=null && id!==requested)) continue
    const root=rootOf(value)
    if (!root || (root!==workDir && !/^\.mindflow-[a-f0-9]{64}\/project$/.test(path.relative(root,workDir)))) continue
    if (match) return
    match=id
  }
  return match
}

async function localRepository(root,authorizedRoot) {
  if ((await realpath(root)).normalize('NFC')!==root.normalize('NFC')) return false
  // Worker restoreCheckout atomically publishes this exact layout with a
  // digest marker. An arbitrary nested Git repository is never a grant.
  if (root!==authorizedRoot) {
    const marker=path.join(root,'..','ready')
    const stat=await lstat(marker)
    if (!stat.isFile() || stat.nlink!==1 || stat.size!==64 ||
        !/^[a-f0-9]{64}$/.test(await readFile(marker,'utf8'))) return false
  }
  return (await lstat(path.join(root,'.git'))).isDirectory() &&
    (await lstat(path.join(root,'.git','HEAD'))).isFile()
}

// Match the Hub's closed vocabulary before any data leaves the Worker.
const tools=new Set([
  'ask_question','request_user_input','request_user_input_async','exec_command','write_stdin',
  'apply_patch','imageGeneration','collabAgentToolCall','dynamicToolCall','dispatch_to_child_agent',
  'read_child_agent','browser_navigate','browser_snapshot','browser_click','browser_type',
  'browser_close','browser_take_screenshot','shell','commandExecution','execute','read','read_file',
  'edit','write','fileChange','webSearch','search','mcpToolCall'
])
const states=new Map([
  ['running',['running','in_progress','inProgress','started']],
  ['completed',['done','completed','success','succeeded']],
  ['failed',['error','failed','failure']],
  ['ended',['cancelled','interrupted','ended']],
  ['waiting',['waiting','pending','blocked']]
].flatMap(([state,aliases])=>aliases.map(alias=>[alias,state])))

function toolStep(e,ordinal){
  if ((e.role && !['assistant','tool','system'].includes(e.role)) ||
      (e.type && !['tool','tool-call'].includes(e.type)) ||
      (!e.name && !e.state)) return
  const name=typeof e.name==='string'?e.name.replace(/^mcp__(?:mindflow_browser|context_dock)__/, ''):''
  return {ordinal,kind:'tool',name:tools.has(name)?name:'tool',state:states.get(e.state) || 'unknown'}
}

function message(row) {
  const omitted=Number.isSafeInteger(row?.ordinal)?{ordinal:row.ordinal}:{}
  if (!row || row.hidden || row.private || row.reasoning || row.subagentRow || row.subagent_row ||
      row.imageOperation || row.answerQuestion || row.questionId!=null ||
      (row.channel && !['final','commentary'].includes(row.channel))) return omitted
  if (['tool','tool-call'].includes(row.kind || row.type)) return toolStep(row,omitted.ordinal) || omitted
  if (!['user','assistant'].includes(row.role) || row.toolCallId || row.tool_call_id || row.tool_calls ||
      row.toolResult || row.toolInput || row.arguments || row.args || row.toolOutput || row.tool_result ||
      row.tool_input || (row.kind && row.kind!=='message') ||
      (row.type && !['message','text','input_text','output_text'].includes(row.type))) return omitted
  const raw=row.text ?? row.content
  if (typeof raw!=='string' || raw.length>1024*1024) return omitted
  const text=row.role==='user'?unpackPrompt(raw):raw
  const scan=text.normalize('NFKC').replace(/[\p{Cf}\u0000]/gu,'').trim()
  if (!scan || /^【(?:上游\/前序节点接力背景|本节点挂载的输入上下文|当前节点团队拓扑|当前节点任务：|MindFlow 直属子代理待确认|MindFlow 对话接力)|<\/?(?:think|thinking|reasoning|analysis|tool_call|tool_result)\b/i.test(scan) ||
      /\b(?:bearer|basic)\s+\S|-----BEGIN [^-\n]*PRIVATE KEY|(?:authorization|cookie|token|api[ _-]?key|passw(?:or)?d|secret|credentials?|密钥|密码|口令|令牌)["']?(?:\s*[:=：]|\s+\S)/i.test(scan) ||
      /\b[a-f0-9]{32,}\b|\b(?=[\w-]{0,63}\d)(?=[\w-]{0,63}[a-z])[\w-]{32}/i.test(scan) ||
      /(?:sk-|github_pat_|gh[pousr]_|xox[baprs]-|AKIA)[\w-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|:\/\/[^\s/]+@|[?&](?:sig|signature|key|auth|code)=/i.test(scan)) return omitted
  return {...omitted,role:row.role,text}
}

function transcript(chat,binding,workDir) {
  if (!Array.isArray(chat?.entries) || chat.entries.length>10000 || chat.state==='offline' ||
      chat.archived || chat.offline || chat.hidden || chat.private || chat.ok===false) return
  for (const key of Object.keys(binding))
    if (chat[key]!=null && chat[key]!==binding[key]) return
  if ([chat.host,chat.sessionHost].some(id=>id && id!==binding.workerId)) return
  if ([chat.cwd,chat.workDir,chat.folderPath].some(dir=>dir!=null && rootOf(dir)!==workDir)) return
  const page={orcaSessionId:binding.orcaSessionId,entries:chat.entries.map(message)}
  const epoch=chat.epoch ?? chat.cursor?.epoch
  if (identifier(epoch) || Number.isSafeInteger(epoch)) page.epoch=epoch
  if (identifier(chat.state)) page.state=chat.state
  if (chat.cursor && Number.isSafeInteger(chat.cursor.before)) page.cursor={epoch:page.epoch,before:chat.cursor.before}
  const serialized=JSON.stringify(page)
  if (Buffer.byteLength(serialized)>32*1024*1024) return
  // Poll timestamps alone do not represent a new transcript.
  const hash=createHash('sha256').update(serialized).digest('hex')
  const updated=Math.max(0,...[chat.updatedAt,chat.lastActivityAt,chat.journal?.lastActivityAt].filter(Number.isSafeInteger))
  if (updated) page.updatedAt=updated
  return {page,hash}
}

export function createProjectSync({workerId,projects,post,readChat}) {
  const rootFor=id=>rootOf(projects instanceof Map?projects.get(id):projects[id])
  let closed=false,dirty=false,running
  let active=new Map()
  const live=job=>!closed && active.get(job.key)===job &&
    grant(projects,job.workDir,job.requested)===job.binding.projectId && rootFor(job.binding.projectId)===job.root

  async function upload(job,body) {
    try {
      if (!await localRepository(job.workDir,job.root) || !live(job)) return
      const result=await post('/api/worker/projectSync',{...job.binding,...body})
      if (result?.ok===true && live(job)) return result
    } catch { /* Retry just this component on the next heartbeat. */ }
  }

  async function syncRoot(workDir,jobs) {
    // One scan per active root. Cache only acknowledged hashes across heartbeats.
    const ready=[]
    for (const job of jobs) {
      if (!live(job)) continue
      try {
        if (!await localRepository(workDir,job.root) || !live(job)) continue
        const chat=await readChat({...job.binding,workDir})
        const result=transcript(chat,job.binding,workDir)
        if (result && live(job)) ready.push({job,result})
      } catch { /* A missing or mismatched session cannot authorize an export. */ }
    }
    // Scan after reading every transcript so a later session on this root
    // cannot be paired with a checkout captured before its turn.
    const authorized=ready.find(item=>live(item.job))?.job
    if (!authorized || !await localRepository(workDir,authorized.root)) return
    const snapshot=await createProjectSnapshot({workDir,authorizedRoot:workDir}).catch(()=>null)
    const id=snapshot?.id ?? null
    const pending=[]
    for (const {job,result} of ready) {
      if (!live(job)) continue
      // Announce file-only changes before the large body, so a dropped POST
      // cannot leave the previous checkout eligible on a supporting Hub.
      if (job.chat!==result.hash || job.versioned && job.announced!==id) {
        const ack=await upload(job,{chat:{...result.page,snapshotId:id}})
        if (!ack) {
          delete job.chat
          continue
        }
        job.chat=result.hash
        job.versioned=typeof ack.snapshotReady==='boolean'
        job.announced=id
        if (job.versioned) job.snapshot=ack.snapshotReady ? id : undefined
      }
      if (snapshot && job.snapshot!==id) pending.push(job)
    }
    for (const job of pending) {
      if (live(job) && await upload(job,{snapshot})) job.snapshot=id
    }
  }

  async function drain() {
    try {
      while (dirty && !closed) {
        dirty=false
        const roots=new Map()
        for (const job of active.values()) {
          if (!roots.has(job.workDir)) roots.set(job.workDir,[])
          roots.get(job.workDir).push(job)
        }
        for (const [dir,jobs] of roots) {
          if (closed) break
          if (jobs.some(live)) await syncRoot(dir,jobs).catch(()=>{})
        }
      }
    } finally { running=undefined }
  }

  function observe(projectSync) {
    if (closed) return
    const next=new Map()
    if (identifier(workerId) && Array.isArray(projectSync)) for (const row of projectSync) {
      const {pageId,nodeId,orcaSessionId,projectId:requested}=row || {}
      if (![pageId,nodeId,orcaSessionId].every(identifier)) continue
      const workDir=rootOf(row.workDir)
      const projectId=grant(projects,workDir,requested)
      if (!projectId) continue
      const binding={workerId,projectId,pageId,nodeId,orcaSessionId}
      const root=rootFor(projectId)
      const key=JSON.stringify([binding,workDir,root])
      const job=active.get(key) || {key,binding,workDir,root}
      job.requested=requested
      next.set(key,job)
    }
    active=next
    dirty=active.size>0
    if (dirty) running ??= Promise.resolve().then(drain)
    return running
  }

  function close() {
    closed=true
    active.clear()
  }
  return {observe,close}
}
