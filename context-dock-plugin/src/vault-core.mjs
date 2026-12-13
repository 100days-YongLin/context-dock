import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..')

export const DEFAULT_VAULT_DIR =
  process.env.CONTEXT_DOCK_VAULT || path.join(REPO_ROOT, 'ContextVault')

const MOUNT_CONFIG_FILE = path.join(REPO_ROOT, '.contextdock-mount.json')

export function expandHome(p) {
  if (!p || typeof p !== 'string') return ''
  if (p === '~') return os.homedir()
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2))
  return p
}

export function compactHome(p) {
  if (!p || typeof p !== 'string') return ''
  const home = os.homedir()
  return p.startsWith(home) ? '~' + p.slice(home.length) : p
}

export function getMountedVaultDir() {
  if (process.env.CONTEXT_DOCK_VAULT) {
    return path.resolve(expandHome(process.env.CONTEXT_DOCK_VAULT))
  }
  try {
    if (fs.existsSync(MOUNT_CONFIG_FILE)) {
      const cfg = JSON.parse(fs.readFileSync(MOUNT_CONFIG_FILE, 'utf8'))
      if (cfg && typeof cfg.vaultDir === 'string' && cfg.vaultDir.trim()) {
        return path.resolve(expandHome(cfg.vaultDir.trim()))
      }
    }
  } catch {
    // Fallback to default
  }
  return path.resolve(DEFAULT_VAULT_DIR)
}

export function setMountedVaultDir(nextVaultDir) {
  const resolved = path.resolve(expandHome(nextVaultDir))
  ensureVault(resolved)
  writeJsonAtomic(MOUNT_CONFIG_FILE, {
    vaultDir: resolved,
    updatedAt: Date.now()
  })
  return resolved
}

export function sanitizeSegment(name) {
  const normalized = String(name || '')
    .normalize('NFC')
    .trim()
    .replace(/[\\/:*?"<>|\x00-\x1F]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '')
  return normalized || '未命名节点'
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, filePath)
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return fallback
  }
}

export function ensureVault(vaultDir = getMountedVaultDir()) {
  const root = path.resolve(expandHome(vaultDir))
  const globalDir = path.join(root, '_global')
  const sessionsDir = path.join(root, 'sessions')
  const projectsDir = path.join(root, 'projects')

  fs.mkdirSync(path.join(globalDir, 'context'), { recursive: true })
  fs.mkdirSync(path.join(globalDir, 'files'), { recursive: true })
  fs.mkdirSync(sessionsDir, { recursive: true })
  fs.mkdirSync(projectsDir, { recursive: true })

  const globalMetaFile = path.join(globalDir, 'node.json')
  if (!fs.existsSync(globalMetaFile)) {
    writeJsonAtomic(globalMetaFile, {
      id: '_global',
      title: '全局上下文',
      kind: 'global',
      autoPins: ['01-中文精炼沟通偏好.md'],
      fileRefs: [],
      updatedAt: Date.now()
    })

    // Seed starter global contexts only on initial creation
    fs.writeFileSync(
      path.join(globalDir, 'context', '01-中文精炼沟通偏好.md'),
      [
        '# 中文精炼沟通偏好',
        '',
        '- 始终使用简体中文沟通，表达直接、克制、结构清晰。',
        '- 先给出核心结论或执行结果，再按需补充关键依据，避免客套铺垫。',
        '- 涉及文件产出或修改时，在结尾通过 ContextDock 记录清晰的结果摘要与产出文件路径。'
      ].join('\n') + '\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(globalDir, 'context', '02-工程与文档通用严谨规范.md'),
      [
        '# 工程与文档通用严谨规范',
        '',
        '- 修改代码或文档前先读取上下文挂载的关联文件，保持既有目录整洁，不随意散落临时文件。',
        '- 图表、公式符号、接口字段命名保持前后一致；存在不确定假设时明确列出待确认项。'
      ].join('\n') + '\n',
      'utf8'
    )
  }

  const vaultFile = path.join(root, 'vault.json')
  if (!fs.existsSync(vaultFile)) {
    writeJsonAtomic(vaultFile, {
      version: 1,
      focusedNodeId: '_global',
      selectedKeys: ['md::_global::01-中文精炼沟通偏好.md'],
      unpinnedGlobals: [],
      workspaceNodeMap: {},
      dashboardPort: null,
      updatedAt: Date.now()
    })
  }

  const entryFile = path.join(root, 'ContextDock.contextdock')
  if (!fs.existsSync(entryFile)) {
    writeJsonAtomic(entryFile, {
      app: 'ContextDock',
      version: '1.0.0',
      description: '在 Orca 中双击此文件即可在主编辑区打开全宽三栏 ContextDock 总控台。',
      vaultDir: root
    })
  }

  return root
}

export function sessionTabIdToNodeId(tabId) {
  const clean = sanitizeSegment(String(tabId || '').trim())
  return clean ? `session/${clean}` : '_global'
}

export function nodeIdToAbsDir(vaultDir, nodeId) {
  const root = path.resolve(expandHome(vaultDir))
  if (!nodeId || nodeId === '_global') {
    return path.join(root, '_global')
  }
  if (String(nodeId).startsWith('session/')) {
    const seg = sanitizeSegment(String(nodeId).slice('session/'.length))
    const sessionsRoot = path.resolve(root, 'sessions')
    const target = path.resolve(sessionsRoot, seg)
    if (!target.startsWith(sessionsRoot + path.sep)) {
      throw new Error(`Invalid session nodeId: ${nodeId}`)
    }
    return target
  }
  const cleanRel = String(nodeId)
    .normalize('NFC')
    .split('/')
    .map((seg) => sanitizeSegment(seg))
    .filter(Boolean)
    .join(path.sep)
  const target = path.resolve(root, 'projects', cleanRel)
  const projectsRoot = path.resolve(root, 'projects')
  if (!target.startsWith(projectsRoot + path.sep) && target !== projectsRoot) {
    throw new Error(`Invalid nodeId: ${nodeId}`)
  }
  return target
}

const DEFAULT_FEISHU_ROOT_FOLDER = {
  type: 'wiki',
  spaceId: '7717925595329547265',
  token: '7717925595329547265',
  title: 'PromptRules',
  url: 'https://fcnupfi7uk2l.feishu.cn/wiki/MnmGwB2TCi71ylkjXU3cYvbgnRh'
}

export function readVaultState(vaultDir = getMountedVaultDir()) {
  const root = ensureVault(vaultDir)
  const state = readJsonSafe(path.join(root, 'vault.json'), {})
  return {
    version: 1,
    focusedNodeId: state.focusedNodeId || '_global',
    selectedKeys: Array.isArray(state.selectedKeys) ? state.selectedKeys : [],
    unpinnedGlobals: Array.isArray(state.unpinnedGlobals) ? state.unpinnedGlobals : [],
    workspaceNodeMap:
      state.workspaceNodeMap && typeof state.workspaceNodeMap === 'object'
        ? state.workspaceNodeMap
        : {},
    contextClipboard:
      state.contextClipboard &&
      typeof state.contextClipboard === 'object' &&
      Array.isArray(state.contextClipboard.items)
        ? state.contextClipboard
        : null,
    feishuRootFolder:
      state.feishuRootFolder &&
      typeof state.feishuRootFolder === 'object' &&
      state.feishuRootFolder.token
        ? state.feishuRootFolder
        : DEFAULT_FEISHU_ROOT_FOLDER,
    dashboardPort: typeof state.dashboardPort === 'number' ? state.dashboardPort : null,
    updatedAt: state.updatedAt || Date.now()
  }
}

function acquireLockSync(lockPath, maxWaitMs = 1500) {
  const start = Date.now()
  while (Date.now() - start < maxWaitMs) {
    try {
      const fd = fs.openSync(lockPath, 'wx')
      fs.closeSync(fd)
      return true
    } catch {
      // Spin wait briefly (Node single-process cross-process lock for concurrent MCP stdio calls)
      const waitUntil = Date.now() + 12
      while (Date.now() < waitUntil) {
        // busy wait 12ms
      }
    }
  }
  return false
}

function releaseLockSync(lockPath) {
  try {
    if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath)
  } catch {}
}

export function saveVaultState(vaultDir, patchOrUpdater) {
  const root = ensureVault(vaultDir)
  const lockFile = path.join(root, '.vault.lock')
  const locked = acquireLockSync(lockFile)
  try {
    const cur = readVaultState(root)
    const patch =
      typeof patchOrUpdater === 'function' ? patchOrUpdater(cur) : patchOrUpdater
    const next = {
      ...cur,
      ...patch,
      updatedAt: Date.now()
    }
    writeJsonAtomic(path.join(root, 'vault.json'), next)
    return next
  } finally {
    if (locked) releaseLockSync(lockFile)
  }
}

function readNodeMeta(nodeDir, fallbackId, fallbackTitle) {
  const meta = readJsonSafe(path.join(nodeDir, 'node.json'), {})
  return {
    id: fallbackId,
    title: meta.title || fallbackTitle,
    kind: fallbackId === '_global' ? 'global' : meta.kind || 'project',
    sortOrder: typeof meta.sortOrder === 'number' ? meta.sortOrder : 999,
    workDir: meta.workDir || '',
    orcaGroupId: meta.orcaGroupId || '',
    orcaProjectId: meta.orcaProjectId || '',
    orcaWorkspaceId: meta.orcaWorkspaceId || '',
    defaultTarget: meta.defaultTarget || 'orca-antigravity',
    autoPins: Array.isArray(meta.autoPins) ? meta.autoPins : [],
    fileRefs: Array.isArray(meta.fileRefs) ? meta.fileRefs : [],
    feishuFolder:
      meta.feishuFolder &&
      typeof meta.feishuFolder === 'object' &&
      meta.feishuFolder.token
        ? meta.feishuFolder
        : null,
    feishuBindings:
      meta.feishuBindings && typeof meta.feishuBindings === 'object'
        ? meta.feishuBindings
        : {},
    updatedAt: meta.updatedAt || 0
  }
}

function writeNodeMeta(nodeDir, meta) {
  writeJsonAtomic(path.join(nodeDir, 'node.json'), {
    ...meta,
    updatedAt: Date.now()
  })
}

export function makeMdKey(nodeId, fileName) {
  return `md::${nodeId}::${fileName}`
}

export function makeVaultFileKey(nodeId, fileName) {
  return `vfile::${nodeId}::${fileName}`
}

export function makeRefFileKey(nodeId, refId) {
  return `ref::${nodeId}::${refId}`
}

export function makeOutFileKey(nodeId, runFolder, filePathOrName) {
  return `out::${nodeId}::${runFolder}::${filePathOrName}`
}

function readNodeDetails(vaultDir, nodeId, selectedSet) {
  const nodeDir = nodeIdToAbsDir(vaultDir, nodeId)
  const segs = nodeId === '_global' ? ['全局上下文'] : nodeId.split('/')
  const meta = readNodeMeta(nodeDir, nodeId, segs[segs.length - 1])

  const contextDir = path.join(nodeDir, 'context')
  const filesDir = path.join(nodeDir, 'files')
  const outputsDir = path.join(nodeDir, 'outputs')

  const items = []

  // 1. Markdown context files in context/*.md
  if (fs.existsSync(contextDir)) {
    const mdFiles = fs
      .readdirSync(contextDir)
      .filter((f) => f.endsWith('.md') && !f.startsWith('.'))
      .sort((a, b) => a.localeCompare(b, 'zh-CN'))
    for (const fileName of mdFiles) {
      const fullPath = path.join(contextDir, fileName)
      let content = ''
      let mtimeMs = 0
      try {
        content = fs.readFileSync(fullPath, 'utf8')
        mtimeMs = fs.statSync(fullPath).mtimeMs
      } catch {
        content = ''
      }
      const key = makeMdKey(nodeId, fileName)
      const title = fileName.replace(/\.md$/i, '')
      const preview = content
        .split('\n')
        .map((l) => l.replace(/^#+\s*/, '').trim())
        .filter(Boolean)
        .slice(0, 2)
        .join(' · ')
        .slice(0, 110)
      const autoPin = nodeId === '_global' && meta.autoPins.includes(fileName)
      const feishu = meta.feishuBindings[fileName] || null
      items.push({
        key,
        nodeId,
        nodeTitle: meta.title,
        kind: 'md',
        title,
        fileName,
        filePath: fullPath,
        displayPath: compactHome(fullPath),
        preview: preview || '（空 Markdown 上下文）',
        content,
        feishu,
        autoPin,
        checked: selectedSet.has(key),
        updatedAt: mtimeMs
      })
    }
  }

  // 2. Archived files stored directly inside files/*
  if (fs.existsSync(filesDir)) {
    const vFiles = fs
      .readdirSync(filesDir)
      .filter((f) => !f.startsWith('.'))
      .sort((a, b) => a.localeCompare(b, 'zh-CN'))
    for (const fileName of vFiles) {
      const fullPath = path.join(filesDir, fileName)
      let stat = null
      try {
        stat = fs.statSync(fullPath)
      } catch {
        continue
      }
      if (!stat.isFile()) continue
      const key = makeVaultFileKey(nodeId, fileName)
      const autoPin = nodeId === '_global' && meta.autoPins.includes(`vfile:${fileName}`)
      items.push({
        key,
        nodeId,
        nodeTitle: meta.title,
        kind: 'file',
        source: 'vault',
        title: fileName,
        fileName,
        filePath: fullPath,
        displayPath: compactHome(fullPath),
        preview: `归档附件 · ${formatBytes(stat.size)}`,
        exists: true,
        autoPin,
        checked: selectedSet.has(key),
        updatedAt: stat.mtimeMs
      })
    }
  }

  // 3. External referenced files/folders in node.json -> fileRefs
  for (const ref of meta.fileRefs) {
    if (!ref || !ref.id || !ref.path) continue
    const absPath = path.resolve(expandHome(ref.path))
    const exists = fs.existsSync(absPath)
    let sizeInfo = exists ? '已就绪' : '路径不存在'
    let isDir = false
    try {
      if (exists) {
        const st = fs.statSync(absPath)
        isDir = st.isDirectory()
        sizeInfo = isDir ? '目录引用' : formatBytes(st.size)
      }
    } catch {
      // ignore
    }
    const key = makeRefFileKey(nodeId, ref.id)
    const autoPin = nodeId === '_global' && meta.autoPins.includes(`ref:${ref.id}`)
    items.push({
      key,
      nodeId,
      nodeTitle: meta.title,
      kind: isDir ? 'folder' : 'file',
      source: 'external',
      refId: ref.id,
      title: ref.label || path.basename(absPath),
      fileName: path.basename(absPath),
      filePath: absPath,
      displayPath: compactHome(absPath),
      preview: ref.note ? `${ref.note} (${sizeInfo})` : `${compactHome(absPath)} (${sizeInfo})`,
      note: ref.note || '',
      exists,
      autoPin,
      checked: selectedSet.has(key),
      updatedAt: ref.addedAt || 0
    })
  }

  // 4. Outputs & Run Results in outputs/*
  const outputs = []
  if (nodeId !== '_global' && fs.existsSync(outputsDir)) {
    const entries = fs
      .readdirSync(outputsDir)
      .filter((f) => !f.startsWith('.'))
      .sort((a, b) => b.localeCompare(a, 'zh-CN'))

    for (const entry of entries) {
      const fullEntry = path.join(outputsDir, entry)
      let st = null
      try {
        st = fs.statSync(fullEntry)
      } catch {
        continue
      }

      if (st.isDirectory()) {
        const runMeta = readJsonSafe(path.join(fullEntry, 'run.json'), null)
        const resultMdPath = path.join(fullEntry, 'result.md')
        const briefMdPath = path.join(fullEntry, 'brief.md')
        let summaryText = runMeta?.summary || ''
        if (!summaryText && fs.existsSync(resultMdPath)) {
          summaryText = fs
            .readFileSync(resultMdPath, 'utf8')
            .split('\n')
            .filter((l) => l.trim() && !l.startsWith('#'))
            .slice(0, 2)
            .join(' ')
            .slice(0, 160)
        }

        const rawFiles = Array.isArray(runMeta?.files) ? runMeta.files : []
        const seenPaths = new Set()
        const fileChips = []

        for (const f of rawFiles) {
          const p = typeof f === 'string' ? f : f?.path
          if (!p) continue
          const resolved = path.isAbsolute(expandHome(p))
            ? path.resolve(expandHome(p))
            : meta.workDir
              ? path.resolve(expandHome(meta.workDir), p)
              : path.resolve(fullEntry, p)
          if (seenPaths.has(resolved)) continue
          seenPaths.add(resolved)
          const label = (typeof f === 'object' && f?.label) || path.basename(resolved)
          const key = makeOutFileKey(nodeId, entry, resolved)
          fileChips.push({
            key,
            name: label,
            filePath: resolved,
            displayPath: compactHome(resolved),
            exists: fs.existsSync(resolved),
            checked: selectedSet.has(key)
          })
        }

        // Also include any deliverable files placed directly inside this run folder (plus result.md)
        const localDeliverables = fs
          .readdirSync(fullEntry)
          .filter((fn) => !fn.startsWith('.') && fn !== 'run.json' && fn !== 'brief.md')
          .sort()
        for (const fn of localDeliverables) {
          const resolved = path.join(fullEntry, fn)
          if (seenPaths.has(resolved)) continue
          seenPaths.add(resolved)
          const key = makeOutFileKey(nodeId, entry, resolved)
          fileChips.push({
            key,
            name: fn,
            filePath: resolved,
            displayPath: compactHome(resolved),
            exists: true,
            checked: selectedSet.has(key)
          })
        }

        outputs.push({
          id: entry,
          nodeId,
          title: runMeta?.title || entry,
          agent: runMeta?.agent || 'Agent',
          status: runMeta?.status || 'completed',
          summary: summaryText || '已归档任务结果',
          createdAt: runMeta?.createdAt || st.mtimeMs,
          runDir: fullEntry,
          resultMdPath: fs.existsSync(resultMdPath) ? resultMdPath : null,
          briefMdPath: fs.existsSync(briefMdPath) ? briefMdPath : null,
          files: fileChips
        })
      } else if (st.isFile()) {
        // Loose output file dropped directly in outputs/
        const key = makeOutFileKey(nodeId, '_loose', fullEntry)
        outputs.push({
          id: `loose-${entry}`,
          nodeId,
          title: entry,
          agent: '本地产出文件',
          status: 'completed',
          summary: `直接归档于 outputs/ · ${formatBytes(st.size)}`,
          createdAt: st.mtimeMs,
          runDir: outputsDir,
          resultMdPath: fullEntry.endsWith('.md') ? fullEntry : null,
          briefMdPath: null,
          files: [
            {
              key,
              name: entry,
              filePath: fullEntry,
              displayPath: compactHome(fullEntry),
              exists: true,
              checked: selectedSet.has(key)
            }
          ]
        })
      }
    }
  }

  const checkedCount =
    items.filter((i) => i.checked).length +
    outputs.reduce((acc, o) => acc + o.files.filter((f) => f.checked).length, 0)

  return {
    ...meta,
    nodeDir,
    displayWorkDir: meta.workDir ? compactHome(meta.workDir) : '',
    depth: nodeId === '_global' ? 0 : nodeId.split('/').length,
    parentId:
      nodeId === '_global' || !nodeId.includes('/')
        ? null
        : nodeId.split('/').slice(0, -1).join('/'),
    items,
    outputs,
    checkedCount
  }
}

function scanProjectNodeIds(projectsRoot, relPrefix = '') {
  const result = []
  const dir = relPrefix ? path.join(projectsRoot, relPrefix) : projectsRoot
  if (!fs.existsSync(dir)) return result

  const reserved = new Set(['context', 'files', 'outputs'])
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.') && !reserved.has(d.name))
    .map((d) => {
      const childDir = path.join(dir, d.name)
      const meta = readJsonSafe(path.join(childDir, 'node.json'), {})
      const sortOrder = typeof meta.sortOrder === 'number' ? meta.sortOrder : 999
      return { name: d.name, sortOrder }
    })
    .sort(
      (a, b) =>
        a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, 'zh-CN')
    )

  for (const entry of entries) {
    const nodeId = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
    result.push(nodeId)
    result.push(...scanProjectNodeIds(projectsRoot, nodeId))
  }
  return result
}

function scanSessionNodeIds(sessionsRoot) {
  if (!fs.existsSync(sessionsRoot)) return []
  return fs
    .readdirSync(sessionsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => `session/${d.name}`)
}

export function ensureSessionNode(
  vaultDir,
  { tabId = '', nodeId = '', title = '', workDir = '', workspaceId = '', agent = '' } = {}
) {
  const root = ensureVault(vaultDir)
  const effectiveNodeId =
    nodeId && String(nodeId).startsWith('session/')
      ? String(nodeId)
      : sessionTabIdToNodeId(tabId)
  if (!effectiveNodeId || effectiveNodeId === '_global') return '_global'

  const nodeDir = nodeIdToAbsDir(root, effectiveNodeId)
  const metaPath = path.join(nodeDir, 'node.json')
  const exists = fs.existsSync(metaPath)
  if (!exists) {
    fs.mkdirSync(path.join(nodeDir, 'context'), { recursive: true })
    fs.mkdirSync(path.join(nodeDir, 'files'), { recursive: true })
    fs.mkdirSync(path.join(nodeDir, 'outputs'), { recursive: true })
  }
  const cur = readNodeMeta(nodeDir, effectiveNodeId, title || '当前对话')
  const nextTitle = title || cur.title || '当前对话'
  const nextWorkDir = workDir || cur.workDir || ''
  const nextWsId = workspaceId || cur.orcaWorkspaceId || ''
  if (
    !exists ||
    cur.kind !== 'session' ||
    cur.title !== nextTitle ||
    cur.workDir !== nextWorkDir ||
    cur.orcaWorkspaceId !== nextWsId
  ) {
    writeNodeMeta(nodeDir, {
      ...cur,
      title: nextTitle,
      kind: 'session',
      workDir: nextWorkDir,
      orcaWorkspaceId: nextWsId,
      defaultTarget: agent ? `orca-${agent}` : cur.defaultTarget
    })
  }
  return effectiveNodeId
}

export function copyNodeContexts(vaultDir, { nodeId, keys = [] } = {}) {
  const root = ensureVault(vaultDir)
  const snap = getFullSnapshot(root)
  const node = snap.nodes.find((n) => n.id === nodeId)
  if (!node || node.items.length === 0) {
    throw new Error('当前对话暂无可复制的上下文')
  }

  let chosen = []
  if (Array.isArray(keys) && keys.length > 0) {
    const kset = new Set(keys)
    chosen = node.items.filter((i) => kset.has(i.key))
  } else {
    chosen = node.items.filter((i) => i.checked)
  }

  if (chosen.length === 0) {
    throw new Error('当前对话未勾选任何可复制的上下文')
  }

  const clipItems = chosen.map((it) => {
    if (it.kind === 'md') {
      return {
        kind: 'md',
        title: it.title,
        content: it.content || '',
        feishu: it.feishu || null
      }
    }
    return {
      kind: it.kind,
      title: it.title,
      filePath: it.filePath,
      note: it.note || ''
    }
  })

  saveVaultState(root, {
    contextClipboard: {
      fromNodeId: node.id,
      fromTitle: node.title,
      copiedAt: Date.now(),
      items: clipItems
    }
  })

  return {
    copiedCount: clipItems.length,
    snapshot: getFullSnapshot(root)
  }
}

export function pasteNodeContexts(
  vaultDir,
  { targetNodeId, tabId = '', title = '', workDir = '', workspaceId = '' } = {}
) {
  const root = ensureVault(vaultDir)
  const state = readVaultState(root)
  const clip = state.contextClipboard
  if (!clip || !Array.isArray(clip.items) || clip.items.length === 0) {
    throw new Error('剪贴板为空，请先在源对话点「复制」')
  }

  let destId = targetNodeId || (tabId ? sessionTabIdToNodeId(tabId) : '')
  if (!destId) {
    throw new Error('未识别到目标对话')
  }
  if (destId.startsWith('session/')) {
    destId = ensureSessionNode(root, {
      nodeId: destId,
      tabId,
      title,
      workDir,
      workspaceId
    })
  }

  const existingDestNode = getFullSnapshot(root).nodes.find((n) => n.id === destId)
  let pastedCount = 0
  for (const item of clip.items) {
    if (item.kind === 'md') {
      let targetTitle = item.title
      const conflict = existingDestNode?.items?.find(
        (x) => x.kind === 'md' && x.title === targetTitle && (x.content || '').trim() !== (item.content || '').trim()
      )
      if (conflict) {
        targetTitle = `${item.title} (${clip.fromTitle || '副本'})`
      }
      upsertMarkdownContext(root, {
        nodeId: destId,
        title: targetTitle,
        content: item.content || '',
        checked: true
      })
      if (item.feishu && item.feishu.url) {
        const fileName = `${sanitizeSegment(targetTitle)}.md`
        setNodeFeishuBinding(root, {
          nodeId: destId,
          fileName,
          binding: item.feishu
        })
      }
      pastedCount++
    } else if (item.filePath) {
      addFileContext(root, {
        nodeId: destId,
        filePath: item.filePath,
        label: item.title || '',
        note: item.note || '',
        checked: true
      })
      pastedCount++
    }
  }

  return {
    pastedCount,
    fromTitle: clip.fromTitle || '',
    snapshot: getFullSnapshot(root)
  }
}

export function getEffectiveSelectedSet(vaultDir, rawState) {
  const globalDir = nodeIdToAbsDir(vaultDir, '_global')
  const globalMeta = readNodeMeta(globalDir, '_global', '全局上下文')
  const unpinned = new Set(rawState.unpinnedGlobals || [])
  const set = new Set(rawState.selectedKeys || [])

  for (const pin of globalMeta.autoPins) {
    let key = ''
    if (pin.startsWith('ref:')) key = makeRefFileKey('_global', pin.slice(4))
    else if (pin.startsWith('vfile:')) key = makeVaultFileKey('_global', pin.slice(6))
    else key = makeMdKey('_global', pin)
    if (!unpinned.has(key)) {
      set.add(key)
    }
  }
  return set
}

export function getFullSnapshot(vaultDir = getMountedVaultDir()) {
  const root = ensureVault(vaultDir)
  const state = readVaultState(root)
  const selectedSet = getEffectiveSelectedSet(root, state)

  const nodeIds = [
    '_global',
    ...scanSessionNodeIds(path.join(root, 'sessions')),
    ...scanProjectNodeIds(path.join(root, 'projects'))
  ]
  const nodes = nodeIds.map((id) => readNodeDetails(root, id, selectedSet))

  // Build selected basket summary in clean hierarchy order
  const selectedItems = []
  for (const node of nodes) {
    for (const item of node.items) {
      if (item.checked) {
        selectedItems.push({
          key: item.key,
          nodeId: node.id,
          nodeTitle: node.title,
          kind: item.kind,
          title: item.title,
          filePath: item.filePath,
          displayPath: item.displayPath,
          autoPin: Boolean(item.autoPin)
        })
      }
    }
    for (const out of node.outputs) {
      for (const f of out.files) {
        if (f.checked) {
          selectedItems.push({
            key: f.key,
            nodeId: node.id,
            nodeTitle: node.title,
            kind: 'output-file',
            title: f.name,
            filePath: f.filePath,
            displayPath: f.displayPath,
            autoPin: false
          })
        }
      }
    }
  }

  const focusedExists = nodes.some((n) => n.id === state.focusedNodeId)
  const focusedNodeId = focusedExists ? state.focusedNodeId : '_global'

  return {
    vaultDir: root,
    displayVaultDir: compactHome(root),
    entryFilePath: path.join(root, 'ContextDock.contextdock'),
    focusedNodeId,
    dashboardPort: state.dashboardPort,
    workspaceNodeMap: state.workspaceNodeMap,
    contextClipboard: state.contextClipboard,
    feishuRootFolder: state.feishuRootFolder,
    nodes,
    selectedItems
  }
}

function isConversationTab(t) {
  if (!t || typeof t !== 'object') return false
  if (t.contentType === 'agent-session' || t.contentType === 'terminal') return true
  if (typeof t.id === 'string' && t.id.startsWith('structured-agent-session-')) return true
  if (t.agentSessionAgent) return true
  return false
}

export function readOrcaActiveTabForPath({ workDir = '', workspaceId = '', agent = '' } = {}) {
  if (process.env.CONTEXT_DOCK_DISABLE_ORCA_DB === '1') return null
  if (process.env.CONTEXT_DOCK_VAULT) {
    const customVault = path.resolve(expandHome(process.env.CONTEXT_DOCK_VAULT))
    const tmpBase = path.resolve(os.tmpdir())
    if (
      customVault.startsWith(tmpBase + path.sep) ||
      customVault.startsWith('/private/tmp/') ||
      customVault.startsWith('/tmp/')
    ) {
      return null
    }
  }
  const sqliteBin = '/usr/bin/sqlite3'
  const userDataDir =
    process.env.ORCA_USER_DATA_PATH ||
    path.join(os.homedir(), 'Library', 'Application Support', 'orca')
  const dbPath = path.join(userDataDir, 'profiles', 'local-default', 'profile-state.db')
  if (!fs.existsSync(sqliteBin) || !fs.existsSync(dbPath)) return null

  try {
    const sql =
      "SELECT part_key, payload FROM profile_state_document_parts WHERE domain='workspaceSession' AND (part_key LIKE '[\"unifiedTabs\",%' OR part_key LIKE '[\"tabGroups\",%' OR part_key LIKE '[\"activeGroupIdByWorktree\",%' OR part_key LIKE '[\"lastVisitedAtByWorktreeId\",%');"
    const out = execFileSync(sqliteBin, ['-readonly', '-json', dbPath, sql], {
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
    if (!out) return null

    const rows = JSON.parse(out)
    const unifiedByWt = new Map()
    const groupsByWt = new Map()
    const activeGroupByWt = new Map()
    const visitedByWt = new Map()

    for (const r of rows) {
      const keyArr = JSON.parse(r.part_key)
      const kind = keyArr[0]
      const wtKey = String(keyArr[1] || '').replace(/^local\|/, '')
      if (!wtKey) continue
      const val = JSON.parse(r.payload)
      if (kind === 'unifiedTabs') unifiedByWt.set(wtKey, val)
      else if (kind === 'tabGroups') groupsByWt.set(wtKey, val)
      else if (kind === 'activeGroupIdByWorktree') activeGroupByWt.set(wtKey, val)
      else if (kind === 'lastVisitedAtByWorktreeId') visitedByWt.set(wtKey, Number(val) || 0)
    }

    const parsedFromWs = extractPathFromOrcaWorkspaceId(workspaceId)
    const effectiveDir = workDir || parsedFromWs.path || ''
    const cleanDir = effectiveDir ? path.resolve(expandHome(effectiveDir)) : ''
    const cleanAgent = String(agent || '').trim().toLowerCase()

    let candidateWts = [...unifiedByWt.keys()]
    const hasFilter = Boolean(workspaceId || cleanDir)
    if (hasFilter) {
      const filtered = candidateWts.filter((wtKey) => {
        if (workspaceId && (wtKey === workspaceId || wtKey.endsWith(':' + workspaceId))) {
          return true
        }
        if (cleanDir) {
          return (
            wtKey.endsWith(`::${cleanDir}`) ||
            wtKey.includes(`::${cleanDir}::workspace:`)
          )
        }
        return false
      })
      candidateWts = filtered
    }

    if (candidateWts.length === 0) return null

    // 收集所有候选工作区中的真实对话标签页，按最近聚焦时间 lastFocusedAt 精确锁定当前会话
    const convCandidates = []
    for (const wtKey of candidateWts) {
      const tabs = Array.isArray(unifiedByWt.get(wtKey)) ? unifiedByWt.get(wtKey) : []
      if (tabs.length === 0) continue
      const convOnly = tabs.filter(isConversationTab)
      const pool = convOnly.length > 0 ? convOnly : tabs
      const activeGroupId = activeGroupByWt.get(wtKey)
      const groups = Array.isArray(groupsByWt.get(wtKey)) ? groupsByWt.get(wtKey) : []
      const activeGroup =
        groups.find((g) => g && g.id === activeGroupId) || groups[0] || null

      for (const t of pool) {
        const isGroupActive = Boolean(activeGroup?.activeTabId && t.id === activeGroup.activeTabId)
        const focusTs = Number(t.lastFocusedAt) || Number(visitedByWt.get(wtKey)) || 0
        convCandidates.push({
          wtKey,
          tab: t,
          totalTabs: pool.length,
          isGroupActive,
          focusTs
        })
      }
    }

    if (convCandidates.length === 0) return null

    let finalPool = convCandidates
    if (cleanAgent) {
      const agentMatched = convCandidates.filter(
        (c) => String(c.tab.agentSessionAgent || '').toLowerCase() === cleanAgent
      )
      if (agentMatched.length > 0) finalPool = agentMatched
    }

    finalPool.sort((a, b) => {
      if (b.focusTs !== a.focusTs) return b.focusTs - a.focusTs
      if (a.isGroupActive !== b.isGroupActive) return a.isGroupActive ? -1 : 1
      return 0
    })

    const picked = finalPool[0]
    const bestWt = picked.wtKey
    const activeTab = picked.tab
    const bestParsed = extractPathFromOrcaWorkspaceId(bestWt)
    const tabId = activeTab.id || ''

    return {
      worktreeId: bestWt,
      workDir: bestParsed.path || cleanDir,
      tabId,
      sessionNodeId: tabId ? sessionTabIdToNodeId(tabId) : '_global',
      tabTitle: activeTab.customLabel || activeTab.label || '当前对话',
      tabKind: activeTab.contentType || 'workspace',
      agent: activeTab.agentSessionAgent || null,
      totalTabs: picked.totalTabs
    }
  } catch {
    return null
  }
}

function tryReadOrcaProfileGroups() {
  if (process.env.CONTEXT_DOCK_VAULT) return null
  const sqliteBin = '/usr/bin/sqlite3'
  const userDataDir =
    process.env.ORCA_USER_DATA_PATH ||
    path.join(os.homedir(), 'Library', 'Application Support', 'orca')
  const dbPath = path.join(userDataDir, 'profiles', 'local-default', 'profile-state.db')
  if (!fs.existsSync(sqliteBin) || !fs.existsSync(dbPath)) return null

  try {
    const out = execFileSync(
      sqliteBin,
      ['-readonly', '-json', dbPath, 'SELECT * FROM profile_state_documents;'],
      { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim()
    if (!out) return null
    const rows = JSON.parse(out)
    const map = {}
    for (const r of rows) {
      const vals = Object.values(r)
      if (vals.length >= 2) {
        const k = String(vals[0])
        if (k === 'projectGroups' || k === 'repos') {
          map[k] = String(vals[1])
        }
      }
    }
    if (map.projectGroups && map.repos) {
      return {
        groups: JSON.parse(map.projectGroups),
        repos: JSON.parse(map.repos)
      }
    }
  } catch {
    return null
  }
  return null
}

export function syncOrcaProjects(vaultDir, orcaProjects = [], _orcaWorkspaces = []) {
  const root = ensureVault(vaultDir)
  const profileTree =
    vaultDir === getMountedVaultDir() ? tryReadOrcaProfileGroups() : null

  if (profileTree && Array.isArray(profileTree.groups) && profileTree.groups.length > 0) {
    const sortedGroups = [...profileTree.groups].sort(
      (a, b) => (a.tabOrder ?? 999) - (b.tabOrder ?? 999)
    )

    for (let gIdx = 0; gIdx < sortedGroups.length; gIdx++) {
      const g = sortedGroups[gIdx]
      if (!g || !g.name) continue
      const groupSeg = sanitizeSegment(g.name)
      const groupDir = nodeIdToAbsDir(root, groupSeg)
      fs.mkdirSync(path.join(groupDir, 'context'), { recursive: true })
      fs.mkdirSync(path.join(groupDir, 'files'), { recursive: true })
      fs.mkdirSync(path.join(groupDir, 'outputs'), { recursive: true })

      const gMeta = readNodeMeta(groupDir, groupSeg, g.name)
      writeNodeMeta(groupDir, {
        ...gMeta,
        title: g.name,
        kind: 'group',
        sortOrder: typeof g.tabOrder === 'number' ? g.tabOrder : gIdx,
        orcaGroupId: g.id || ''
      })

      const groupRepos = (profileTree.repos || [])
        .filter((r) => r && !r.isHidden && r.projectGroupId === g.id)
        .filter((r) => path.resolve(r.path || '') !== root)
        .sort((a, b) => (a.projectGroupOrder ?? 999) - (b.projectGroupOrder ?? 999))

      for (let rIdx = 0; rIdx < groupRepos.length; rIdx++) {
        const r = groupRepos[rIdx]
        const rawName = r.displayName || r.name || path.basename(r.path || '')
        if (!rawName) continue
        const projSeg = sanitizeSegment(rawName)
        const projNodeId = `${groupSeg}/${projSeg}`
        const projDir = nodeIdToAbsDir(root, projNodeId)
        fs.mkdirSync(path.join(projDir, 'context'), { recursive: true })
        fs.mkdirSync(path.join(projDir, 'files'), { recursive: true })
        fs.mkdirSync(path.join(projDir, 'outputs'), { recursive: true })

        const pMeta = readNodeMeta(projDir, projNodeId, rawName)
        writeNodeMeta(projDir, {
          ...pMeta,
          title: rawName,
          kind: r.kind || 'project',
          sortOrder: typeof r.projectGroupOrder === 'number' ? r.projectGroupOrder : rIdx,
          workDir: r.path || pMeta.workDir || '',
          orcaGroupId: g.id || '',
          orcaProjectId: r.projectId || r.id || pMeta.orcaProjectId
        })
      }
    }

    return getFullSnapshot(root)
  }

  // Fallback when no Orca profile projectGroups exist (e.g. unit tests or ungrouped hosts):
  // Only sync top-level projects; NEVER import ephemeral chat/worktree tabs as permanent sub-nodes!
  const existingIds = new Set(scanProjectNodeIds(path.join(root, 'projects')))
  const projIdMap = new Map()
  for (const id of existingIds) {
    if (id.includes('/')) continue
    const meta = readNodeMeta(nodeIdToAbsDir(root, id), id, id)
    if (meta.orcaProjectId) projIdMap.set(meta.orcaProjectId, id)
  }

  for (let idx = 0; idx < orcaProjects.length; idx++) {
    const proj = orcaProjects[idx]
    if (!proj || proj.hidden) continue
    if (proj.hostId && proj.hostId !== 'local') continue
    if (proj.path && path.resolve(proj.path) === root) continue
    const rawName = proj.name || proj.displayName || path.basename(proj.path || '')
    if (!rawName || rawName.includes('Home (~)')) continue

    const nodeId = projIdMap.get(proj.id) || sanitizeSegment(rawName)
    const nodeDir = nodeIdToAbsDir(root, nodeId)
    fs.mkdirSync(path.join(nodeDir, 'context'), { recursive: true })
    fs.mkdirSync(path.join(nodeDir, 'files'), { recursive: true })
    fs.mkdirSync(path.join(nodeDir, 'outputs'), { recursive: true })

    const curMeta = readNodeMeta(nodeDir, nodeId, rawName)
    writeNodeMeta(nodeDir, {
      ...curMeta,
      title: curMeta.title || rawName,
      kind: proj.kind || 'project',
      sortOrder: curMeta.sortOrder !== 999 ? curMeta.sortOrder : idx,
      workDir: proj.path || curMeta.workDir || '',
      orcaProjectId: proj.id || curMeta.orcaProjectId
    })
    projIdMap.set(proj.id, nodeId)
  }

  return getFullSnapshot(root)
}

export function extractPathFromOrcaWorkspaceId(workspaceId) {
  if (!workspaceId || typeof workspaceId !== 'string') return { repoId: '', path: '' }
  if (!workspaceId.includes('::')) return { repoId: '', path: '' }
  const parts = workspaceId.split('::')
  const repoId = parts[0].replace(/^id:/, '').replace(/^worktree:/, '')
  const candidatePath = parts[1] || ''
  return {
    repoId,
    path: candidatePath.startsWith('/') ? candidatePath : ''
  }
}

export function resolveNodeForWorkspace(vaultDir, { workspaceId, workspaceName, cwd } = {}) {
  const snap = getFullSnapshot(vaultDir)
  const validNonGroup = (id) => {
    const n = snap.nodes.find((x) => x.id === id)
    return n && n.id !== '_global' && n.kind !== 'group' ? n.id : ''
  }

  const parsedWs = extractPathFromOrcaWorkspaceId(workspaceId)
  const effectiveCwd = cwd
    ? path.resolve(expandHome(cwd))
    : parsedWs.path
      ? path.resolve(parsedWs.path)
      : ''

  if (workspaceId && snap.workspaceNodeMap[workspaceId]) {
    const mapped = validNonGroup(snap.workspaceNodeMap[workspaceId])
    if (mapped) return mapped
  }

  if (workspaceId) {
    const exactWs = snap.nodes.find(
      (n) => n.kind !== 'group' && n.orcaWorkspaceId === workspaceId
    )
    if (exactWs) return exactWs.id
  }

  if (parsedWs.repoId) {
    const byRepo = snap.nodes.find(
      (n) =>
        n.kind !== 'group' &&
        (n.orcaProjectId === parsedWs.repoId ||
          n.orcaProjectId === `repo:${parsedWs.repoId}`)
    )
    if (byRepo) return byRepo.id
  }

  if (effectiveCwd) {
    if (snap.workspaceNodeMap[`path:${effectiveCwd}`]) {
      const mapped = validNonGroup(snap.workspaceNodeMap[`path:${effectiveCwd}`])
      if (mapped) return mapped
    }
    const candidates = snap.nodes
      .filter((n) => n.id !== '_global' && n.kind !== 'group' && n.workDir)
      .filter((n) => {
        const wd = path.resolve(expandHome(n.workDir))
        return effectiveCwd === wd || effectiveCwd.startsWith(wd + path.sep)
      })
      .sort((a, b) => a.depth - b.depth || b.workDir.length - a.workDir.length)

    if (candidates.length > 0) {
      // Prefer the project root (depth 2 under group, or depth 1 ungrouped) unless focusedNodeId is a child of it
      const projNode = candidates[0]
      if (
        snap.focusedNodeId === projNode.id ||
        snap.focusedNodeId.startsWith(projNode.id + '/')
      ) {
        return snap.focusedNodeId
      }
      return projNode.id
    }
  }

  if (workspaceName) {
    const seg = sanitizeSegment(workspaceName)
    const found = snap.nodes.find(
      (n) => n.kind !== 'group' && (n.id === seg || n.id.endsWith('/' + seg))
    )
    if (found) return found.id
  }

  return snap.focusedNodeId
}

export function setFocusedNode(vaultDir, nodeId, workspaceId = '', workDir = '') {
  const root = ensureVault(vaultDir)
  const state = readVaultState(root)
  const snap = getFullSnapshot(root)
  const targetNode = snap.nodes.find((n) => n.id === nodeId)
  const nextMap = { ...state.workspaceNodeMap }

  // Purge any accidental group mappings from older versions
  for (const [k, v] of Object.entries(nextMap)) {
    const mappedNode = snap.nodes.find((n) => n.id === v)
    if (!mappedNode || mappedNode.kind === 'group' || mappedNode.id === '_global') {
      delete nextMap[k]
    }
  }

  // Only record workspace -> node mapping when targetNode actually owns that workDir
  if (targetNode && targetNode.id !== '_global' && targetNode.kind !== 'group') {
    const targetWd = targetNode.workDir ? path.resolve(expandHome(targetNode.workDir)) : ''
    const cleanWd = workDir ? path.resolve(expandHome(workDir)) : ''
    if (targetWd && cleanWd && (cleanWd === targetWd || cleanWd.startsWith(targetWd + path.sep))) {
      if (workspaceId) nextMap[workspaceId] = targetNode.id
      nextMap[`path:${cleanWd}`] = targetNode.id
    }
  }

  saveVaultState(root, {
    focusedNodeId: nodeId || '_global',
    workspaceNodeMap: nextMap
  })
  return getFullSnapshot(root)
}

export function createNode(vaultDir, { parentNodeId = '', title, workDir = '' }) {
  const root = ensureVault(vaultDir)
  const seg = sanitizeSegment(title)
  const nodeId =
    parentNodeId && parentNodeId !== '_global' ? `${parentNodeId}/${seg}` : seg
  const nodeDir = nodeIdToAbsDir(root, nodeId)

  fs.mkdirSync(path.join(nodeDir, 'context'), { recursive: true })
  fs.mkdirSync(path.join(nodeDir, 'files'), { recursive: true })
  fs.mkdirSync(path.join(nodeDir, 'outputs'), { recursive: true })

  let inheritedWorkDir = workDir ? expandHome(workDir) : ''
  if (!inheritedWorkDir && parentNodeId && parentNodeId !== '_global') {
    const parentMeta = readNodeMeta(
      nodeIdToAbsDir(root, parentNodeId),
      parentNodeId,
      parentNodeId
    )
    inheritedWorkDir = parentMeta.workDir || ''
  }

  const cur = readNodeMeta(nodeDir, nodeId, title.trim() || seg)
  writeNodeMeta(nodeDir, {
    ...cur,
    title: title.trim() || seg,
    kind: parentNodeId && parentNodeId !== '_global' ? 'subnode' : 'project',
    workDir: inheritedWorkDir || cur.workDir
  })

  saveVaultState(root, { focusedNodeId: nodeId })
  return getFullSnapshot(root)
}

export function updateNodeWorkDir(vaultDir, { nodeId, workDir, title }) {
  const root = ensureVault(vaultDir)
  const nodeDir = nodeIdToAbsDir(root, nodeId)
  const cur = readNodeMeta(nodeDir, nodeId, nodeId.split('/').pop())
  writeNodeMeta(nodeDir, {
    ...cur,
    title: title ? title.trim() : cur.title,
    workDir: typeof workDir === 'string' ? expandHome(workDir.trim()) : cur.workDir
  })
  return getFullSnapshot(root)
}

export function deleteNode(vaultDir, { nodeId }) {
  if (!nodeId || nodeId === '_global') {
    throw new Error('全局上下文节点不可删除')
  }
  const root = ensureVault(vaultDir)
  const nodeDir = nodeIdToAbsDir(root, nodeId)
  if (fs.existsSync(nodeDir)) {
    fs.rmSync(nodeDir, { recursive: true, force: true })
  }
  const state = readVaultState(root)
  const nextSelected = state.selectedKeys.filter((k) => !k.includes(`::${nodeId}::`) && !k.includes(`::${nodeId}/`))
  saveVaultState(root, {
    focusedNodeId: state.focusedNodeId.startsWith(nodeId) ? '_global' : state.focusedNodeId,
    selectedKeys: nextSelected
  })
  return getFullSnapshot(root)
}

export function upsertMarkdownContext(
  vaultDir,
  { nodeId, title, oldFileName = '', content = '', autoPin, checked = true }
) {
  const root = ensureVault(vaultDir)
  const nodeDir = nodeIdToAbsDir(root, nodeId)
  const contextDir = path.join(nodeDir, 'context')
  fs.mkdirSync(contextDir, { recursive: true })

  const cleanBase = sanitizeSegment(title.replace(/\.md$/i, ''))
  const fileName = `${cleanBase}.md`
  const targetPath = path.join(contextDir, fileName)

  if (oldFileName && oldFileName !== fileName) {
    const oldPath = path.join(contextDir, oldFileName)
    if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath)
    const nMeta = readNodeMeta(nodeDir, nodeId, nodeId.split('/').pop())
    if (nMeta.feishuBindings && nMeta.feishuBindings[oldFileName]) {
      const nextBindings = { ...nMeta.feishuBindings }
      nextBindings[fileName] = nextBindings[oldFileName]
      delete nextBindings[oldFileName]
      writeNodeMeta(nodeDir, { ...nMeta, feishuBindings: nextBindings })
    }
  }

  fs.writeFileSync(targetPath, String(content || '').trimEnd() + '\n', 'utf8')

  if (nodeId === '_global' && typeof autoPin === 'boolean') {
    const meta = readNodeMeta(nodeDir, '_global', '全局上下文')
    const pins = new Set(meta.autoPins.filter((p) => p !== oldFileName))
    if (autoPin) pins.add(fileName)
    else pins.delete(fileName)
    writeNodeMeta(nodeDir, { ...meta, autoPins: [...pins] })
  }

  saveVaultState(root, (state) => {
    const oldKey = oldFileName ? makeMdKey(nodeId, oldFileName) : ''
    const newKey = makeMdKey(nodeId, fileName)
    const keys = new Set(state.selectedKeys.filter((k) => k !== oldKey))
    if (checked) keys.add(newKey)
    const unpinned = new Set(state.unpinnedGlobals.filter((k) => k !== oldKey))
    if (checked) unpinned.delete(newKey)
    return {
      selectedKeys: [...keys],
      unpinnedGlobals: [...unpinned]
    }
  })
  return getFullSnapshot(root)
}

export function addFileContext(
  vaultDir,
  { nodeId, filePath, label = '', note = '', copyToVault = false, checked = true }
) {
  const root = ensureVault(vaultDir)
  const nodeDir = nodeIdToAbsDir(root, nodeId)
  const absSource = path.resolve(expandHome(filePath))
  if (!fs.existsSync(absSource)) {
    throw new Error(`文件或目录不存在: ${filePath}`)
  }

  let newKey = ''
  if (copyToVault && fs.statSync(absSource).isFile()) {
    const filesDir = path.join(nodeDir, 'files')
    fs.mkdirSync(filesDir, { recursive: true })
    const fileName = sanitizeSegment(label || path.basename(absSource))
    const dest = path.join(filesDir, fileName)
    fs.copyFileSync(absSource, dest)
    newKey = makeVaultFileKey(nodeId, fileName)
  } else {
    const meta = readNodeMeta(nodeDir, nodeId, nodeId.split('/').pop())
    const existing = meta.fileRefs.find(
      (r) => path.resolve(expandHome(r.path)) === absSource
    )
    const refId = existing?.id || `f_${Date.now().toString(36)}`
    const nextRefs = meta.fileRefs.filter((r) => r.id !== refId)
    nextRefs.push({
      id: refId,
      path: absSource,
      label: label.trim() || path.basename(absSource),
      note: note.trim(),
      addedAt: Date.now()
    })
    writeNodeMeta(nodeDir, { ...meta, fileRefs: nextRefs })
    newKey = makeRefFileKey(nodeId, refId)
  }

  if (checked && newKey) {
    saveVaultState(root, (state) => {
      const keys = new Set(state.selectedKeys)
      keys.add(newKey)
      return { selectedKeys: [...keys] }
    })
  }
  return getFullSnapshot(root)
}

export function deleteContextItem(vaultDir, { key }) {
  const root = ensureVault(vaultDir)
  const parts = String(key || '').split('::')
  const [kind, nodeId, idOrFile] = parts
  const nodeDir = nodeIdToAbsDir(root, nodeId)

  if (kind === 'md') {
    const p = path.join(nodeDir, 'context', idOrFile)
    if (fs.existsSync(p)) fs.unlinkSync(p)
    const meta = readNodeMeta(nodeDir, nodeId, nodeId === '_global' ? '全局上下文' : nodeId.split('/').pop())
    const nextBindings = { ...(meta.feishuBindings || {}) }
    delete nextBindings[idOrFile]
    writeNodeMeta(nodeDir, {
      ...meta,
      autoPins: nodeId === '_global' ? meta.autoPins.filter((x) => x !== idOrFile) : meta.autoPins,
      feishuBindings: nextBindings
    })
  } else if (kind === 'vfile') {
    const p = path.join(nodeDir, 'files', idOrFile)
    if (fs.existsSync(p)) fs.unlinkSync(p)
  } else if (kind === 'ref') {
    const meta = readNodeMeta(nodeDir, nodeId, nodeId.split('/').pop())
    writeNodeMeta(nodeDir, {
      ...meta,
      fileRefs: meta.fileRefs.filter((r) => r.id !== idOrFile)
    })
  }

  const state = readVaultState(root)
  saveVaultState(root, {
    selectedKeys: state.selectedKeys.filter((k) => k !== key),
    unpinnedGlobals: state.unpinnedGlobals.filter((k) => k !== key)
  })
  return getFullSnapshot(root)
}

export function toggleContextKey(vaultDir, { key, checked }) {
  const root = ensureVault(vaultDir)
  const state = readVaultState(root)
  const effective = getEffectiveSelectedSet(root, state)
  const willCheck = typeof checked === 'boolean' ? checked : !effective.has(key)

  const keys = new Set(state.selectedKeys)
  const unpinned = new Set(state.unpinnedGlobals)

  if (willCheck) {
    keys.add(key)
    unpinned.delete(key)
  } else {
    keys.delete(key)
    if (key.includes('::_global::')) {
      unpinned.add(key)
    }
  }

  saveVaultState(root, {
    selectedKeys: [...keys],
    unpinnedGlobals: [...unpinned]
  })
  return getFullSnapshot(root)
}

export function toggleGlobalPin(vaultDir, { key }) {
  const root = ensureVault(vaultDir)
  const parts = String(key || '').split('::')
  const [kind, nodeId, idOrFile] = parts
  if (nodeId !== '_global') return getFullSnapshot(root)

  const pinToken =
    kind === 'ref' ? `ref:${idOrFile}` : kind === 'vfile' ? `vfile:${idOrFile}` : idOrFile
  const nodeDir = nodeIdToAbsDir(root, '_global')
  const meta = readNodeMeta(nodeDir, '_global', '全局上下文')
  const pins = new Set(meta.autoPins)
  const turningOn = !pins.has(pinToken)
  if (turningOn) pins.add(pinToken)
  else pins.delete(pinToken)
  writeNodeMeta(nodeDir, { ...meta, autoPins: [...pins] })

  if (turningOn) {
    const state = readVaultState(root)
    saveVaultState(root, {
      unpinnedGlobals: state.unpinnedGlobals.filter((k) => k !== key)
    })
  }
  return getFullSnapshot(root)
}

export function setNodeFeishuFolder(vaultDir, { nodeId, folder }) {
  const root = ensureVault(vaultDir)
  const nodeDir = nodeIdToAbsDir(root, nodeId)
  fs.mkdirSync(nodeDir, { recursive: true })
  const meta = readNodeMeta(
    nodeDir,
    nodeId,
    nodeId === '_global' ? '全局上下文' : nodeId.split('/').pop()
  )
  writeNodeMeta(nodeDir, {
    ...meta,
    feishuFolder: folder || null
  })
  return getFullSnapshot(root)
}

export function clearSelections(vaultDir, { keepGlobalPins = true } = {}) {
  const root = ensureVault(vaultDir)
  if (keepGlobalPins) {
    saveVaultState(root, { selectedKeys: [], unpinnedGlobals: [] })
  } else {
    const snap = getFullSnapshot(root)
    const globalKeys = snap.nodes
      .find((n) => n.id === '_global')
      ?.items.filter((i) => i.autoPin)
      .map((i) => i.key) || []
    saveVaultState(root, { selectedKeys: [], unpinnedGlobals: globalKeys })
  }
  return getFullSnapshot(root)
}

export function selectNodeWithAncestors(vaultDir, { nodeId }) {
  const root = ensureVault(vaultDir)
  const snap = getFullSnapshot(root)
  const keys = new Set()

  // Build ancestor chain: e.g. "A/B" -> ["A", "A/B"]
  const chain = new Set()
  if (nodeId && nodeId !== '_global') {
    const parts = nodeId.split('/')
    for (let i = 1; i <= parts.length; i++) {
      chain.add(parts.slice(0, i).join('/'))
    }
  }

  for (const node of snap.nodes) {
    if (chain.has(node.id)) {
      for (const it of node.items) keys.add(it.key)
    }
  }

  saveVaultState(root, {
    focusedNodeId: nodeId || snap.focusedNodeId,
    selectedKeys: [...keys],
    unpinnedGlobals: []
  })
  return getFullSnapshot(root)
}

export function listDirectoryEntries(targetDir, subRel = '') {
  const base = path.resolve(expandHome(targetDir))
  const full = subRel ? path.resolve(base, subRel) : base
  if (!full.startsWith(base) || !fs.existsSync(full)) {
    return { baseDir: base, currentRel: '', entries: [] }
  }
  const ignored = new Set(['.git', 'node_modules', '.DS_Store', '.orca', 'dist', 'build'])
  const entries = fs
    .readdirSync(full, { withFileTypes: true })
    .filter((d) => !ignored.has(d.name) && !d.name.startsWith('.'))
    .map((d) => {
      const abs = path.join(full, d.name)
      const rel = path.relative(base, abs)
      return {
        name: d.name,
        relPath: rel,
        absPath: abs,
        displayPath: compactHome(abs),
        isDir: d.isDirectory()
      }
    })
    .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name, 'zh-CN'))
    .slice(0, 120)

  return {
    baseDir: base,
    displayBaseDir: compactHome(base),
    currentRel: path.relative(base, full),
    entries
  }
}

export function resolveProjectRootNode(nodes, targetNode) {
  if (!targetNode || targetNode.id === '_global') return targetNode
  let curr = targetNode
  const byId = new Map(nodes.map((n) => [n.id, n]))
  while (curr && curr.parentId) {
    const parent = byId.get(curr.parentId)
    if (!parent || parent.id === '_global' || parent.kind === 'group') break
    curr = parent
  }
  return curr
}

export function resolveActiveConversationNode(
  vaultDir = getMountedVaultDir(),
  { nodeId = '', tabId = '', title = '', workspaceId = '', cwd = '', agent = '' } = {}
) {
  const root = ensureVault(vaultDir)
  if (nodeId) {
    if (String(nodeId).startsWith('session/')) {
      return ensureSessionNode(root, {
        nodeId,
        tabId,
        title,
        workDir: cwd,
        workspaceId,
        agent
      })
    }
    return String(nodeId)
  }
  if (tabId) {
    return ensureSessionNode(root, {
      tabId,
      title,
      workDir: cwd,
      workspaceId,
      agent
    })
  }
  const activeTab = readOrcaActiveTabForPath({
    workDir: cwd,
    workspaceId,
    agent
  })
  if (activeTab && activeTab.tabId) {
    return ensureSessionNode(root, {
      tabId: activeTab.tabId,
      title: title || activeTab.tabTitle,
      workDir: activeTab.workDir || cwd,
      workspaceId: activeTab.worktreeId || workspaceId,
      agent: activeTab.agent || agent
    })
  }
  // Headless / isolated Vault fallback: match most recently updated session node for this cwd/workspaceId
  const normalizedCwd = cwd ? path.resolve(expandHome(cwd)) : ''
  const sessionIds = scanSessionNodeIds(path.join(root, 'sessions'))
  if (sessionIds.length > 0 && (normalizedCwd || workspaceId)) {
    let bestSessionId = ''
    let bestUpdatedAt = -1
    for (const sid of sessionIds) {
      try {
        const sDir = nodeIdToAbsDir(root, sid)
        const meta = readNodeMeta(sDir, sid, sid)
        const metaCwd = meta.workDir ? path.resolve(expandHome(meta.workDir)) : ''
        const wsMatch = workspaceId && meta.orcaWorkspaceId && meta.orcaWorkspaceId === workspaceId
        const cwdMatch = normalizedCwd && metaCwd && metaCwd === normalizedCwd
        if (wsMatch || cwdMatch) {
          const ts = Number(meta.updatedAt || 0)
          if (ts > bestUpdatedAt) {
            bestUpdatedAt = ts
            bestSessionId = sid
          }
        }
      } catch {}
    }
    if (bestSessionId) return bestSessionId
  }
  return resolveNodeForWorkspace(root, { workspaceId, cwd })
}

export function isNodeInActiveScope(node, targetNode, allNodes) {
  if (!node) return false
  if (node.id === '_global') return true
  if (!targetNode || targetNode.id === '_global') return false
  // 对话级隔离模型：仅「全局生效 (_global)」+「本对话生效 (session/<tabId>)」两层，零多余层级
  if (targetNode.id.startsWith('session/') || targetNode.kind === 'session') {
    return node.id === targetNode.id
  }
  const projRoot = resolveProjectRootNode(allNodes, targetNode)
  if (!projRoot || projRoot.id === '_global') return false
  if (node.id === projRoot.id) return true
  if (node.id.startsWith(projRoot.id + '/')) return true
  if (projRoot.id.startsWith(node.id + '/')) return true
  return false
}

export function compileActiveContext(
  vaultDir = getMountedVaultDir(),
  { nodeId = '', tabId = '', workspaceId = '', cwd = '', agent = '', includeInlineTextFiles = true } = {}
) {
  const root = ensureVault(vaultDir)
  const targetNodeId =
    resolveActiveConversationNode(root, {
      nodeId,
      tabId,
      workspaceId,
      cwd,
      agent
    }) || '_global'
  const snap = getFullSnapshot(root)
  const targetNode =
    snap.nodes.find((n) => n.id === targetNodeId) || snap.nodes[0]

  const mdSections = []
  const fileEntries = []

  for (const node of snap.nodes) {
    if (!isNodeInActiveScope(node, targetNode, snap.nodes)) continue
    for (const it of node.items) {
      if (!it.checked) continue
      if (it.kind === 'md') {
        mdSections.push({
          nodeId: node.id,
          nodeTitle: node.title,
          title: it.title,
          filePath: it.filePath,
          content: it.content
        })
      } else {
        let inlineSnippet = ''
        if (includeInlineTextFiles && it.exists && it.kind === 'file') {
          inlineSnippet = readSmallTextPreview(it.filePath)
        }
        fileEntries.push({
          nodeId: node.id,
          nodeTitle: node.title,
          kind: it.kind,
          title: it.title,
          filePath: it.filePath,
          note: it.note || '',
          exists: it.exists,
          inlineSnippet
        })
      }
    }

    for (const out of node.outputs) {
      for (const f of out.files) {
        if (!f.checked) continue
        let inlineSnippet = ''
        if (includeInlineTextFiles && f.exists) {
          inlineSnippet = readSmallTextPreview(f.filePath)
        }
        fileEntries.push({
          nodeId: node.id,
          nodeTitle: `${node.title} (历史产出复用)`,
          kind: 'output-file',
          title: f.name,
          filePath: f.filePath,
          note: `来自任务「${out.title}」的产出文件`,
          exists: f.exists,
          inlineSnippet
        })
      }
    }
  }

  const lines = [
    `# ContextDock 激活上下文简报`,
    `- 当前焦点项目节点: **${targetNode.id === '_global' ? '全局上下文' : targetNode.id}**`,
    targetNode.workDir ? `- 关联本地工作目录: \`${targetNode.workDir}\`` : `- 上下文主库目录: \`${root}\``,
    `- 已激活条目数: **${mdSections.length} 项 Markdown 规范 + ${fileEntries.length} 项文件/产出上下文**`,
    ''
  ]

  if (mdSections.length > 0) {
    lines.push('## 一、 激活的 Markdown 规范与背景上下文', '')
    for (const sec of mdSections) {
      const scopeTag = sec.nodeId === '_global' ? '🌐 全局上下文' : `📁 ${sec.nodeId}`
      lines.push(`### [${scopeTag}] ${sec.title}`, '', sec.content.trim(), '')
    }
  }

  if (fileEntries.length > 0) {
    lines.push('## 二、 挂载的必读参考文件与历史产出文件', '')
    lines.push(
      '> 请根据任务需要直接使用你的文件读取工具读取下列绝对路径文件的完整最新内容：',
      ''
    )
    for (const f of fileEntries) {
      lines.push(
        `- **[${f.nodeTitle}] ${f.title}** (${f.kind}) — 路径: \`${f.filePath}\`${f.note ? ` | 说明: ${f.note}` : ''}${f.exists ? '' : ' ⚠️ 路径当前不存在'}`
      )
      if (f.inlineSnippet) {
        lines.push('  ```text', ...f.inlineSnippet.split('\n').map((l) => `  ${l}`), '  ```')
      }
    }
    lines.push('')
  }

  lines.push(
    '## 三、 产出归档约定',
    '',
    `- 完成任务交付物或得出核心结论后，请调用 \`context_dock\` MCP 的 \`record_task_output\` 工具（传入 \`nodeId: "${targetNode.id}"\`、简明 \`title\`、核心结论 \`summary\` 以及新增/修改的 \`files\` 路径数组），以便自动归档至该节点的「产出文件」栏。`
  )

  return {
    vaultDir: root,
    targetNodeId: targetNode.id,
    targetNodeTitle: targetNode.title,
    workDir: targetNode.workDir || '',
    mdCount: mdSections.length,
    fileCount: fileEntries.length,
    mdSections,
    fileEntries,
    compiledMarkdown: lines.join('\n')
  }
}

export function recordTaskOutput(
  vaultDir = getMountedVaultDir(),
  {
    nodeId = '',
    tabId = '',
    workspaceId = '',
    cwd = '',
    title = '工作任务产出',
    agent = 'Orca Agent',
    summary = '',
    detailsMarkdown = '',
    files = [],
    status = 'completed'
  } = {}
) {
  const root = ensureVault(vaultDir)
  let resolvedNodeId = resolveActiveConversationNode(root, {
    nodeId,
    tabId,
    workspaceId,
    cwd,
    agent
  })

  const snap = getFullSnapshot(root)
  if (!resolvedNodeId || resolvedNodeId === '_global') {
    const firstProj = snap.nodes.find((n) => n.id !== '_global')
    if (firstProj) {
      resolvedNodeId = firstProj.id
    } else {
      createNode(root, { title: '默认工作项目', workDir: cwd || '' })
      resolvedNodeId = '默认工作项目'
    }
  }

  const nodeDir = nodeIdToAbsDir(root, resolvedNodeId)
  const nodeMeta = readNodeMeta(nodeDir, resolvedNodeId, resolvedNodeId.split('/').pop())
  const outputsDir = path.join(nodeDir, 'outputs')
  fs.mkdirSync(outputsDir, { recursive: true })

  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const slug = sanitizeSegment(title).slice(0, 28)
  let folderName = `${stamp}_${slug}`
  let runDir = path.join(outputsDir, folderName)
  if (fs.existsSync(runDir)) {
    folderName = `${stamp}-${Math.random().toString(36).slice(2, 6)}_${slug}`
    runDir = path.join(outputsDir, folderName)
  }
  fs.mkdirSync(runDir, { recursive: true })

  const compiled = compileActiveContext(root, {
    nodeId: resolvedNodeId,
    workspaceId,
    cwd,
    includeInlineTextFiles: false
  })

  const normalizedFiles = (Array.isArray(files) ? files : [])
    .map((f) => {
      const rawP = typeof f === 'string' ? f : f?.path
      if (!rawP) return null
      const abs = path.isAbsolute(expandHome(rawP))
        ? path.resolve(expandHome(rawP))
        : nodeMeta.workDir
          ? path.resolve(expandHome(nodeMeta.workDir), rawP)
          : cwd
            ? path.resolve(expandHome(cwd), rawP)
            : path.resolve(runDir, rawP)
      return {
        path: abs,
        label: (typeof f === 'object' && f?.label) || path.basename(abs)
      }
    })
    .filter(Boolean)

  const briefPath = path.join(runDir, 'brief.md')
  fs.writeFileSync(briefPath, compiled.compiledMarkdown + '\n', 'utf8')

  const resultLines = [
    `# ${title}`,
    '',
    `- **所属节点**: \`${resolvedNodeId}\``,
    `- **执行客户端**: ${agent}`,
    `- **归档时间**: ${now.toLocaleString('zh-CN', { hour12: false })}`,
    `- **状态**: ${status}`,
    '',
    '## 核心结果摘要',
    '',
    summary || '（无摘要）',
    ''
  ]

  if (normalizedFiles.length > 0) {
    resultLines.push('## 产出与修改文件清单', '')
    for (const nf of normalizedFiles) {
      resultLines.push(`- **${nf.label}**: \`${nf.path}\``)
    }
    resultLines.push('')
  }

  if (detailsMarkdown && detailsMarkdown.trim()) {
    resultLines.push('## 详细说明', '', detailsMarkdown.trim(), '')
  }

  const resultPath = path.join(runDir, 'result.md')
  fs.writeFileSync(resultPath, resultLines.join('\n') + '\n', 'utf8')

  const runData = {
    id: folderName,
    nodeId: resolvedNodeId,
    title,
    agent,
    status,
    summary,
    files: normalizedFiles,
    createdAt: Date.now()
  }
  writeJsonAtomic(path.join(runDir, 'run.json'), runData)

  return {
    runId: folderName,
    nodeId: resolvedNodeId,
    workDir: nodeMeta.workDir || cwd || '',
    runDir,
    resultPath,
    briefPath,
    snapshot: getFullSnapshot(root)
  }
}

function readSmallTextPreview(filePath) {
  const ext = path.extname(filePath).toLowerCase()
  const textExts = new Set(['.md', '.txt', '.json', '.yaml', '.yml', '.toml', '.csv'])
  if (!textExts.has(ext)) return ''
  try {
    const st = fs.statSync(filePath)
    if (!st.isFile() || st.size > 6000) return ''
    return fs.readFileSync(filePath, 'utf8').trim()
  } catch {
    return ''
  }
}

export function setNodeFeishuBinding(vaultDir, { nodeId, fileName, binding }) {
  const root = ensureVault(vaultDir)
  const nodeDir = nodeIdToAbsDir(root, nodeId)
  const meta = readNodeMeta(
    nodeDir,
    nodeId,
    nodeId === '_global' ? '全局上下文' : nodeId.split('/').pop()
  )
  const nextBindings = { ...(meta.feishuBindings || {}) }
  if (binding) {
    nextBindings[fileName] = binding
  } else {
    delete nextBindings[fileName]
  }
  writeNodeMeta(nodeDir, { ...meta, feishuBindings: nextBindings })
  saveVaultState(root, {})
  return getFullSnapshot(root)
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
