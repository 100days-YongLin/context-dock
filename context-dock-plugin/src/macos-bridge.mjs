import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import { resolveTaskPath, referenceMetadata, chatPathAttachment } from './attachments-local.mjs'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  compileActiveContext,
  expandHome,
  getFullSnapshot,
  nodeIdToAbsDir,
  saveVaultState
} from './vault-core.mjs'

const execFileAsync = promisify(execFile)

export function resolveOrcaBin() {
  const configured = process.env.ORCA_CLI_COMMAND
  if (configured && (path.isAbsolute(configured) || configured.includes(path.sep))) return configured
  const bundled = '/Applications/Orca.app/Contents/Resources/bin/orca'
  if (!configured && fs.existsSync(bundled)) return bundled
  const command = configured || 'orca'
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue
    const candidate = path.join(dir, command)
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {}
  }
  return configured || bundled
}

export const ORCA_BIN = resolveOrcaBin()

function resolveCodexBin() {
  const candidates = [
    process.env.CODEX_BIN,
    path.join(process.env.HOME || '', '.npm-global/bin/codex'),
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex'
  ].filter(Boolean)
  for (const c of candidates) {
    if (fs.existsSync(c)) return c
  }
  return 'codex'
}
export const CODEX_BIN = resolveCodexBin()

function cleanOrcaEnv() {
  const env = { ...process.env }
  delete env.ORCA_SHARED_TOOL_PROCESS_PROVIDER
  delete env.ORCA_STRUCTURED_SESSION
  delete env.ORCA_PROVIDER_TREE
  return env
}

function runOrcaCli(args, timeout = 8000) {
  return execFileAsync(ORCA_BIN, args, { timeout, env: cleanOrcaEnv() })
}

export async function pickMacFiles({defaultDir='',chat=false}={}) {
  const base=expandHome(defaultDir)
  const dir=base && fs.existsSync(base) && fs.statSync(base).isDirectory()?base:''
  const script=`on run argv
    if (count of argv) > 0 then
      set picked to choose file with prompt "选择要引用的文件" default location (POSIX file (item 1 of argv)) with multiple selections allowed
    else
      set picked to choose file with prompt "选择要引用的文件" with multiple selections allowed
    end if
    set paths to {}
    repeat with f in picked
      set end of paths to POSIX path of f
    end repeat
    set AppleScript's text item delimiters to ASCII character 0
    return paths as text
  end run`
  let stdout
  try {
    const result=await execFileAsync('/usr/bin/osascript',['-e',script,'--',...(dir?[dir]:[])],{timeout:120000})
    stdout=result.stdout
  } catch (err) {
    if (String(err.stderr).includes('-128')) return {cancelled:true,files:[]}
    throw Error('无法打开本机文件选择器')
  }
  const paths=stdout.replace(/\n$/,'').split('\0').filter(Boolean)
  if (paths.length>(chat?8:5)) throw Error('一次最多选择 '+(chat?8:5)+' 个文件')
  return {cancelled:false,files:paths.map(chat?chatPathAttachment:referenceMetadata)}
}

export async function pickMacPath({
  mode = 'file',
  prompt = '选择文件或目录',
  defaultDir = ''
} = {}) {
  const startDir = defaultDir && fs.existsSync(expandHome(defaultDir))
    ? path.resolve(expandHome(defaultDir))
    : ''
  const escapedPrompt = prompt.replace(/"/g, '\\"')
  const defaultLocClause = startDir
    ? ` default location (POSIX file "${startDir.replace(/"/g, '\\"')}")`
    : ''

  const appleScript =
    mode === 'folder'
      ? `POSIX path of (choose folder with prompt "${escapedPrompt}"${defaultLocClause})`
      : `POSIX path of (choose file with prompt "${escapedPrompt}"${defaultLocClause})`

  try {
    const { stdout } = await execFileAsync('/usr/bin/osascript', ['-e', appleScript], {
      timeout: 120000
    })
    const picked = stdout.trim().replace(/\/+$/, '')
    return { cancelled: false, path: picked || '/' }
  } catch {
    return { cancelled: true, path: '' }
  }
}

export async function openPathTarget({
  filePath,
  mode = 'orca',
  fromChat = false,
  workDir = ''
}) {
  const abs = resolveTaskPath(filePath,workDir)

  // A Markdown label can disguise an app or script. Never execute it via Launch Services.
  if (fromChat && (fs.statSync(abs).mode & 0o111 || /\.(?:app|command|workflow|webloc|url|pkg|dmg|scpt)$/i.test(abs))) mode='finder'
  if (mode === 'finder') {
    await execFileAsync('/usr/bin/open', ['-R', abs])
    return { ok: true, mode: 'finder' }
  }

  if (mode === 'system') {
    await execFileAsync('/usr/bin/open', [abs])
    return { ok: true, mode: 'system' }
  }

  if (fs.existsSync(ORCA_BIN)) {
    const subCmd = mode === 'diff' ? 'diff' : 'open'
    const args = ['file', subCmd, abs, '--environment', 'local', '--focus', '--json']
    if (workDir && fs.existsSync(expandHome(workDir))) {
      args.splice(3, 0, '--worktree', `path:${path.resolve(expandHome(workDir))}`)
    }
    try {
      await runOrcaCli(args, 6000)
      return { ok: true, mode: `orca-${subCmd}` }
    } catch {
      // Fallback to macOS default app (e.g. for PDF/DOCX or files outside managed worktrees)
      await execFileAsync('/usr/bin/open', [abs])
      return { ok: true, mode: 'system-fallback' }
    }
  }

  await execFileAsync('/usr/bin/open', [abs])
  return { ok: true, mode: 'system' }
}

export async function queryOrcaProjectsAndWorkspaces() {
  if (!fs.existsSync(ORCA_BIN)) {
    return { projects: [], workspaces: [] }
  }
  const projects = []
  const workspaces = []
  try {
    const { stdout: repoOut } = await runOrcaCli(
      ['repo', 'list', '--environment', 'local', '--json'],
      6000
    )
    const parsedRepo = JSON.parse(repoOut)
    const repos = parsedRepo?.result?.repos || []
    for (const r of repos) {
      projects.push({
        id: r.projectId || `repo:${r.id}`,
        name: r.displayName || r.name || path.basename(r.path || ''),
        kind: r.kind || 'git',
        hostId: r.hostId || 'local',
        path: r.path || '',
        hidden: Boolean(r.isHidden)
      })
    }
  } catch {
    // ignore
  }

  try {
    const { stdout: wsOut } = await runOrcaCli(
      ['worktree', 'ps', '--environment', 'local', '--limit', '100', '--json'],
      6000
    )
    const parsedWs = JSON.parse(wsOut)
    const rows = parsedWs?.result?.worktrees || []
    for (const w of rows) {
      workspaces.push({
        id: w.id,
        name: w.displayName || path.basename(w.path || ''),
        projectId: w.projectId || (w.repoId ? `repo:${w.repoId}` : ''),
        path: w.path || '',
        hostId: w.hostId || 'local'
      })
    }
  } catch {
    // ignore
  }

  return { projects, workspaces }
}

export async function launchWithContext({
  vaultDir,
  nodeId,
  target = 'orca-antigravity',
  prompt = '',
  focus = true
}) {
  const snap = getFullSnapshot(vaultDir)
  const targetNode =
    snap.nodes.find((n) => n.id === (nodeId || snap.focusedNodeId)) ||
    snap.nodes.find((n) => n.id !== '_global') ||
    snap.nodes[0]

  const workDir =
    targetNode.workDir && fs.existsSync(expandHome(targetNode.workDir))
      ? path.resolve(expandHome(targetNode.workDir))
      : vaultDir

  // Save workspace -> node mapping so MCP server resolves this exact sub-node automatically
  const nextMap = {
    ...snap.workspaceNodeMap,
    [`path:${workDir}`]: targetNode.id
  }
  if (targetNode.orcaWorkspaceId) {
    nextMap[targetNode.orcaWorkspaceId] = targetNode.id
  }
  saveVaultState(vaultDir, {
    focusedNodeId: targetNode.id,
    workspaceNodeMap: nextMap
  })

  // Compile & persist a clean brief snapshot under the node's outputs/_latest_brief.md for audit & Codex App fallback
  const compiled = compileActiveContext(vaultDir, {
    nodeId: targetNode.id,
    cwd: workDir,
    includeInlineTextFiles: false
  })
  const nodeDir = nodeIdToAbsDir(vaultDir, targetNode.id)
  const outputsDir = path.join(nodeDir, 'outputs')
  fs.mkdirSync(outputsDir, { recursive: true })
  const latestBriefPath = path.join(outputsDir, '_latest_brief.md')
  fs.writeFileSync(latestBriefPath, compiled.compiledMarkdown + '\n', 'utf8')

  const cleanUserTask = String(prompt || '').trim()

  if (target === 'codex-app') {
    const conciseDirective = cleanUserTask
      ? `${cleanUserTask}\n（请先阅读上下文简报 ${latestBriefPath} 及其中挂载文件，完成后将总结与产出归档至 ${outputsDir}）`
      : `请先阅读上下文简报 ${latestBriefPath} 及其中挂载的参考文件，准备开始工作。`

    // Copy concise directive to clipboard so Cmd+V works immediately in Codex Desktop App
    await copyToMacClipboard(conciseDirective)

    const codexCmd = fs.existsSync(CODEX_BIN) ? CODEX_BIN : 'codex'
    const child = spawn(codexCmd, ['app', workDir], {
      detached: true,
      stdio: 'ignore'
    })
    child.unref()

    return {
      ok: true,
      target,
      workDir,
      nodeId: targetNode.id,
      briefPath: latestBriefPath,
      message: `已唤醒 Codex App 打开 ${path.basename(workDir)}，精简启动指引已复制至剪贴板（Cmd+V 即可发送）。`
    }
  }

  // Orca native launch (orca-antigravity | orca-codex | orca-codex-bg)
  const agentId = target.includes('codex') ? 'codex' : 'antigravity'
  const shouldFocus = target === 'orca-bg-codex' || target === 'orca-bg-agy' ? false : focus

  // Notice: Zero wall-of-text stuffing! Just the user's natural instruction + 1 short MCP/brief pointer if task given
  const conciseOrcaPrompt = cleanUserTask
    ? `${cleanUserTask} (上下文已通过 context_dock MCP 激活，工作完成后请调用 record_task_output 归档产出)`
    : ''

  if (!fs.existsSync(ORCA_BIN)) {
    throw new Error(`未找到 Orca CLI: ${ORCA_BIN}`)
  }

  // Ensure folder/repo is known to Orca before launching in path:<workDir>
  const args = [
    'agent',
    'launch',
    '--environment',
    'local',
    '--agent',
    agentId,
    '--worktree',
    `path:${workDir}`,
    '--json'
  ]
  if (conciseOrcaPrompt) {
    args.push('--prompt', conciseOrcaPrompt)
  }
  if (shouldFocus) {
    args.push('--focus')
  }

  try {
    const { stdout } = await runOrcaCli(args, 15000)
    const res = JSON.parse(stdout)
    return {
      ok: true,
      target,
      agentId,
      workDir,
      nodeId: targetNode.id,
      briefPath: latestBriefPath,
      orcaResult: res?.result || null,
      message: `已在 Orca 拉起 ${agentId === 'codex' ? 'Codex' : 'Antigravity'}（已挂载 ${compiled.mdCount + compiled.fileCount} 项激活上下文）。`
    }
  } catch (err) {
    // If path:<workDir> is not registered as an Orca folder workspace yet, register it once with `orca repo add --kind folder` and launch
    await runOrcaCli(
      ['repo', 'add', '--environment', 'local', '--path', workDir, '--kind', 'folder', '--json'],
      8000
    ).catch(() => {})
    const { stdout } = await runOrcaCli(args, 15000)
    const res = JSON.parse(stdout)
    return {
      ok: true,
      target,
      agentId,
      workDir,
      nodeId: targetNode.id,
      briefPath: latestBriefPath,
      orcaResult: res?.result || null,
      message: `已在 Orca 自动挂载目录并拉起 ${agentId === 'codex' ? 'Codex' : 'Antigravity'}。`
    }
  }
}

export async function openOrcaBrowserTab(url) {
  if (!fs.existsSync(ORCA_BIN)) return false
  try {
    await runOrcaCli(
      ['tab', 'create', '--environment', 'local', '--url', url, '--json'],
      8000
    )
    return true
  } catch {
    return false
  }
}

export async function launchAiContextBootstrap({
  vaultDir,
  nodeId,
  scope = 'self',
  agent = 'antigravity',
  focus = false
}) {
  const snap = getFullSnapshot(vaultDir)
  const targetNode =
    snap.nodes.find((n) => n.id === (nodeId || snap.focusedNodeId)) ||
    snap.nodes.find((n) => n.id !== '_global')

  if (!targetNode || targetNode.id === '_global') {
    throw new Error('请先在树中选择一个具体的项目分组或项目节点，再点击 AI 自动填充')
  }

  const agentId = agent === 'codex' ? 'codex' : 'antigravity'
  const isGroup = targetNode.kind === 'group'
  const childProjects = isGroup
    ? snap.nodes.filter((n) => n.parentId === targetNode.id && n.workDir)
    : []

  let launchWorkDir = ''
  let prompt = ''

  if (isGroup) {
    if (childProjects.length === 0) {
      throw new Error(`分组「${targetNode.title}」下暂无绑定本地路径的子项目`)
    }
    // Launch in user home workspace so all ~/Work and ~/ResearchWork child project folders are readable without cross-root blocks
    launchWorkDir = expandHome('~')
    const projListing = childProjects
      .map((p) => `- nodeId: "${p.id}" | 项目名: ${p.title} | 目录: ${p.workDir}`)
      .join('\n')

    if (scope === 'group-children') {
      prompt = [
        `请帮我自动扫描并初始化 ContextDock 分组「${targetNode.title}」及其下属全部子项目的上下文库（全程只读扫描原项目，严禁修改原项目任何业务文件）：`,
        '',
        '目标子项目列表：',
        projListing,
        '',
        '请依次执行：',
        `1. 快速浏览上述各项目的 README、大纲、配置与目录结构，提炼跨项目通用的领域背景/规范，调用 context_dock MCP 的 save_context_markdown 写入分组节点 nodeId="${targetNode.id}"（1~2 张高价值精炼卡片）。`,
        '2. 针对列表中的每一个子项目：',
        '   - 调用 save_context_markdown（传入对应子项目的 nodeId，checked=false 避免一次性勾选过多）创建 1~2 张高信息密度的项目核心脉络与规范说明卡片；',
        '   - 调用 add_context_file（传入对应子项目的 nodeId，checked=false）挂载该项目最关键的 2~4 个核心入口/规范/大纲文件，并写明简短 note 用途说明；',
        '   - 如某个项目明显包含多个独立子工作流（例如论文项目的“文章撰写/实验图表”或全栈项目的“前端/后端”），可按需调用 create_context_node 建立清晰子切面。',
        `3. 全部填充完成后，调用 record_task_output（nodeId="${targetNode.id}"）简要汇报本次自动生成的上下文概况。`
      ].join('\n')
    } else {
      prompt = [
        `请帮我自动提炼 ContextDock 顶层分组「${targetNode.title}」的组级公共上下文（只读扫描，不修改原项目文件）：`,
        '',
        '本组包含以下关联项目目录：',
        projListing,
        '',
        '请执行：',
        '1. 快速扫描上述项目的 README、文档或目录特征，归纳出适用于整个分组的通用业务/科研背景、统一术语或工程规范；',
        `2. 直接调用 context_dock MCP 的 save_context_markdown 工具（传入 nodeId="${targetNode.id}"）创建 1~2 张精炼、可直接复用的组级公共 Markdown 上下文卡片；`,
        `3. 完成后调用 record_task_output（nodeId="${targetNode.id}"）汇报提炼结果。`
      ].join('\n')
    }
  } else {
    if (!targetNode.workDir || !fs.existsSync(expandHome(targetNode.workDir))) {
      throw new Error(`节点「${targetNode.title}」尚未绑定有效的本地工作目录`)
    }
    launchWorkDir = path.resolve(expandHome(targetNode.workDir))
    prompt = [
      `请帮我只读扫描当前项目目录（${launchWorkDir}），并自动为 ContextDock 节点「${targetNode.id}」初始化填充高质量上下文（严禁修改项目内任何原有文件）：`,
      '',
      '请执行以下步骤：',
      `1. 浏览当前目录结构、README/说明文档/配置文件/核心代码或论文大纲，提炼最关键的项目背景、目录职责与工作规范，调用 context_dock MCP 的 save_context_markdown（传入 nodeId="${targetNode.id}"）写入 1~3 张精炼实用的 Markdown 上下文卡片（拒绝冗长废话，只留后续 AI 干活真正需要知道的核心信息）。`,
      `2. 挑选当前项目中最核心的 2~5 个必读文件（如核心配置、总大纲、Schema、关键入口文件等），调用 add_context_file（传入 nodeId="${targetNode.id}"）挂载为文件上下文，并在 note 字段用一句话写清该文件的参考价值。`,
      `3. 如果该项目规模较大且天然分成 2~3 个不同工作切面（例如“前端界面/后端接口”或“文章撰写/插图绘制”），你也可以调用 create_context_node（parentNodeId="${targetNode.id}"）自动建好子切面并分别挂载对应上下文。`,
      `4. 完成后调用 record_task_output（nodeId="${targetNode.id}"）记录本次上下文初始化清单。`
    ].join('\n')
  }

  const args = [
    'agent',
    'launch',
    '--environment',
    'local',
    '--agent',
    agentId,
    '--worktree',
    `path:${launchWorkDir}`,
    '--prompt',
    prompt,
    '--json'
  ]
  if (focus) args.push('--focus')

  try {
    await runOrcaCli(args, 15000)
  } catch {
    await runOrcaCli(
      ['repo', 'add', '--environment', 'local', '--path', launchWorkDir, '--kind', 'folder', '--json'],
      8000
    ).catch(() => {})
    await runOrcaCli(args, 15000)
  }

  return {
    ok: true,
    nodeId: targetNode.id,
    agentId,
    scope,
    message:
      scope === 'group-children'
        ? `✨ 已派发 ${agentId === 'codex' ? 'Codex' : 'Antigravity'} 后台批量扫描「${targetNode.title}」组内 ${childProjects.length} 个项目，上下文卡片将陆续自动弹出！`
        : `✨ 已派发 ${agentId === 'codex' ? 'Codex' : 'Antigravity'} 后台扫描提炼「${targetNode.title}」，上下文卡片将自动写入面板！`
  }
}

function copyToMacClipboard(text) {
  return new Promise((resolve) => {
    const proc = spawn('/usr/bin/pbcopy')
    proc.on('error', () => resolve(false))
    proc.on('close', () => resolve(true))
    proc.stdin.end(String(text), 'utf8')
  })
}
