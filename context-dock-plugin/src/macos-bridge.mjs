import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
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

export const ORCA_BIN =
  process.env.ORCA_CLI_COMMAND || '/Applications/Orca.app/Contents/Resources/bin/orca'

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
  workDir = ''
}) {
  const abs = path.resolve(expandHome(filePath))
  if (!fs.existsSync(abs)) {
    throw new Error(`路径不存在: ${abs}`)
  }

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

function copyToMacClipboard(text) {
  return new Promise((resolve) => {
    const proc = spawn('/usr/bin/pbcopy')
    proc.on('error', () => resolve(false))
    proc.on('close', () => resolve(true))
    proc.stdin.end(String(text), 'utf8')
  })
}
