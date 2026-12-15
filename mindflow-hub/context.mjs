// Preserve every original input ID and file; only collapse identical output summaries.
export function contextGroups(inputs = []) {
  const groups = [], summaries = new Map()
  for (const input of inputs) {
    const summary = input.kind === 'output' && input.content?.trim()
    if (summary && summaries.has(summary)) {
      summaries.get(summary).members.push(input)
      continue
    }
    const group = {input,members:[input]}
    groups.push(group)
    if (summary) summaries.set(summary,group)
  }
  return groups
}

export function compactInputs(inputs) {
  return contextGroups(inputs).map(({input,members}) => {
    if (input.kind !== 'output' || !input.content) return input
    const refs = [...new Set(members.map(m => m.filePath || m.url).filter(Boolean))]
    return {...input,title:members.length > 1 ? '上游成果 · '+members.length+' 项' : input.title,
      content:[input.content.trim(),...refs.map(ref=>'参考文件：'+ref)].join('\n')}
  })
}

export function contextHeader(inputs, handoff = '') {
  const lines = []
  if (handoff) lines.push('【上游/前序节点接力背景】',handoff,'')
  if (inputs?.length) {
    lines.push('【本节点挂载的输入上下文】')
    for (const i of compactInputs(inputs)) {
      if (i.kind==='github') {
        lines.push('- GitHub 仓库 '+i.repoSlug+(i.branch?' 分支 '+i.branch:'')+' 链接 '+i.url+' 远端 '+i.remoteUrl)
        continue
      }
      const title = i.title + (i.url ? ' ('+i.url+')' : '')
      if (i.content) lines.push('### '+title,String(i.content).trim(),'')
      else lines.push('- '+title+(i.filePath ? '：'+i.filePath : ''))
    }
    lines.push('')
  }
  return lines.length ? lines.join('\n')+'\n' : ''
}

export function githubRepoLink(value) {
  const raw = String(value || '').trim()
  const ssh = /^git@github\.com:/i.test(raw)
  const ref = raw.replace(/^(?:git@github\.com:|ssh:\/\/git@github\.com\/)/i,'https://github.com/')
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)(\/[^?#\s]*)?(?:[?#].*)?$/i.exec(ref)
  const owner = match?.[1], repo = match?.[2].replace(/\.git$/i,'')
  if (!repo || [owner,repo].some(s=>/^\.+$/.test(s)) ||
      /^(settings|notifications|orgs|users|login|marketplace|topics|search|features|collections|sponsors)$/i.test(owner)) {
    throw Error('请输入有效的 GitHub 仓库地址')
  }
  const repoSlug = owner+'/'+repo, root = 'https://github.com/'+repoSlug
  const tree = match[3]?.match(/^\/tree\/(.+)/)?.[1].replace(/\/+$/,'')
  let branch = ''
  if (tree) {
    try { branch=decodeURIComponent(tree) } catch { throw Error('分支名称编码无效') }
    if (/[\s\\\x00-\x1f]/.test(branch) || branch.split('/').some(s=>!s || /^\.+$/.test(s))) throw Error('分支名称无效')
  }
  const url = root+(branch?'/tree/'+branch.split('/').map(encodeURIComponent).join('/'):'')
  return {url,repoSlug,remoteUrl:ssh ? raw : root+'.git',...(branch && {branch})}
}

export function documentLink(value) {
  let url
  try { url = new URL(value) } catch {}
  const token = url?.pathname.match(/^\/(?:docx|wiki|docs|sheets|base)\/([\w-]+)\/?$/)?.[1]
  if (!token || !/^https?:$/.test(url.protocol) || url.username || url.password ||
      !/(^|\.)(feishu\.cn|larksuite\.com|feishu\.net|doubao\.com)$/i.test(url.hostname)) throw Error('请填写有效的飞书文档或 Wiki 链接')
  return {url:url.origin+url.pathname.replace(/\/$/,''),docToken:token}
}

// Compare portable paths without changing the path used to open a file on its worker.
function outputPathKey(value) {
  const path = String(value || '').trim().replaceAll('\\','/').normalize('NFC')
  const parts = []
  for (const part of path.split('/')) {
    if (!part || part==='.') continue
    if (part==='..' && parts.length && parts.at(-1)!=='..') parts.pop()
    else parts.push(part)
  }
  return (path.startsWith('/')?'/':'')+parts.join('/')
}

function archivedResult(path) {
  return /(?:^|\/)outputs\/[^/]+\/result\.md$/.test(path)
}

// Older workers flattened the archive wrapper into the same list as deliverables.
export function cleanNodeOutputs(rawOutputs) {
  const outputs = Array.isArray(rawOutputs) ? rawOutputs : []
  const hasDeliverables = outputs.some(o=>o.filePath && !archivedResult(outputPathKey(o.filePath)))
  const seen = new Set(), summaries = new Set(), result = []
  for (const out of outputs) {
    const path = outputPathKey(out.filePath)
    const key = path || outputPathKey(out.title)
    if (seen.has(key)) continue
    if (out.title==='result.md' && archivedResult(path)) {
      const summary = String(out.summary || '').replace(/\s+/g,' ').trim()
      if (hasDeliverables || summaries.has(summary || path)) continue
      summaries.add(summary || path)
      result.push({...out,title:summary.slice(0,48) || '任务总结'})
    } else result.push(out)
    seen.add(key)
  }
  return result
}

// Bundled into the canvas as well as imported by the team roster.
export function resolveNodeDuty(node) {
  const duty=String(node.duty || '').trim()
  if (duty || !(node.parentId || node.subagent)) return duty
  const text=[node.title,node.note].join(' ')
  if (/绘图|插图|美工/.test(text)) return '绘图'
  if (/\bui\b|\bux\b|界面设计|视觉设计/i.test(text)) return 'UI设计'
  if (/coding|代码|编码|程序员|开发实装/i.test(text)) return '代码'
  if (/测试|qa|验收|评审|review|审校/i.test(text)) return '测试审校'
  if (/文献|检索|调研|搜索|research/i.test(text)) return '调研检索'
  if (/写作|撰写|统稿|文案/.test(text)) return '写作'
  return ''
}

export function workerPrompt(node, changed) {
  const previous = node.orcaSessionId && changed
    ? '前序阶段 ['+(node.launchedAgent || node.agent)+'/'+(node.launchedModel || '默认')+'] 的结论：'+
      (node.lastAssistantMessage || '请结合当前工作区最新状态继续推进') : ''
  return contextHeader(node.inputs,previous)+(node.teamRoster || '')+'【当前节点任务：'+node.title+'】\n'+node.prompt+
    '\n\n（注：若本地挂载了 context_dock MCP 可调用 get_active_context；完成后可调用 record_task_output 归档结论与产出文件。'+nodeIdentityHint(node,changed)+'）'
}

export function nodeIdentityHint(node,changed=false) {
  const hints = []
  if (node.id) hints.push('派生时可传 parentNodeId='+node.id)
  if (!changed && node.orcaSessionId) hints.push('归档时可传 nodeId=session/structured-agent-session-'+node.orcaSessionId)
  return hints.length ? '节点标识：'+hints.join('，')+'。' : ''
}

// Vault folder names can sort out of order when two runs finish in the same second.
export function collectRunOutputs(runs=[], existing=[]) {
  const outputs=[], titles=new Set()
  for (const run of [...runs].sort((a,b)=>(b.createdAt || 0)-(a.createdAt || 0))) {
    const archive = outputPathKey(run.resultMdPath)
    const files = (run.files || []).filter(f=>{
      const path = outputPathKey(f.filePath)
      return !(archive && path===archive) && !(f.name==='result.md' && archivedResult(path))
    })
    if (files.length) {
      for (const f of files) outputs.push({
        id:f.key,title:f.name,filePath:f.filePath,summary:run.summary || run.title
      })
    } else {
      const title = run.title?.trim() || '任务总结'
      if (titles.has(title)) continue
      titles.add(title)
      outputs.push({id:run.id,title,filePath:run.resultMdPath || '',summary:run.summary || ''})
    }
  }
  return cleanNodeOutputs([...outputs,...existing])
}
