import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  ensureVault,
  getFullSnapshot,
  getMountedVaultDir,
  nodeIdToAbsDir,
  sanitizeSegment,
  saveVaultState,
  setNodeFeishuBinding,
  setNodeFeishuFolder,
  upsertMarkdownContext
} from './vault-core.mjs'

const execFileAsync = promisify(execFile)

function resolveLarkCli() {
  const candidates = [
    process.env.LARK_CLI,
    path.join(os.homedir(), '.npm-global/bin/lark-cli'),
    '/opt/homebrew/bin/lark-cli',
    '/usr/local/bin/lark-cli'
  ].filter(Boolean)
  for (const c of candidates) {
    if (fs.existsSync(c)) return c
  }
  return 'lark-cli'
}

export const LARK_CLI_BIN = resolveLarkCli()

function parseLarkError(stderr, fallbackMsg) {
  const text = String(stderr || '').trim()
  if (!text) return fallbackMsg
  try {
    const obj = JSON.parse(text)
    if (obj?.error?.message) {
      return obj.error.hint
        ? `${obj.error.message} (${obj.error.hint})`
        : obj.error.message
    }
  } catch {
    // plain stderr
  }
  return text.slice(0, 300)
}

async function runLarkJson(args, timeoutMs = 15000) {
  try {
    const { stdout } = await execFileAsync(LARK_CLI_BIN, args, {
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024
    })
    const parsed = JSON.parse(stdout)
    if (!parsed || parsed.ok !== true) {
      throw new Error(parsed?.error?.message || '飞书接口返回非 ok 状态')
    }
    return parsed.data ?? parsed
  } catch (err) {
    const msg = parseLarkError(err?.stderr, err?.message || String(err))
    throw new Error(msg)
  }
}

function runLarkWithStdin(args, stdinText, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(LARK_CLI_BIN, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    const outChunks = []
    const errChunks = []
    const timer = setTimeout(() => {
      proc.kill()
      reject(new Error('飞书文档创建请求超时'))
    }, timeoutMs)

    proc.stdout.on('data', (c) => outChunks.push(c))
    proc.stderr.on('data', (c) => errChunks.push(c))
    proc.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    proc.on('close', (code) => {
      clearTimeout(timer)
      const stdout = Buffer.concat(outChunks).toString('utf8')
      const stderr = Buffer.concat(errChunks).toString('utf8')
      if (code !== 0) {
        return reject(new Error(parseLarkError(stderr, `lark-cli exited with ${code}`)))
      }
      try {
        const parsed = JSON.parse(stdout)
        if (!parsed || parsed.ok !== true) {
          return reject(new Error(parsed?.error?.message || '飞书创建返回失败'))
        }
        resolve(parsed.data ?? parsed)
      } catch (e) {
        reject(new Error(`解析飞书返回结果失败: ${e.message}`))
      }
    })
    proc.stdin.end(String(stdinText || ''), 'utf8')
  })
}

function normalizeFetchedMarkdown(rawContent, fallbackTitle = '') {
  let text = String(rawContent || '')
  const titleMatch = text.match(/^\s*<title>([\s\S]*?)<\/title>\s*/i)
  if (titleMatch) {
    const extractedTitle = titleMatch[1].trim() || fallbackTitle
    text = text.slice(titleMatch[0].length).trimStart()
    if (extractedTitle && !text.startsWith('# ')) {
      text = `# ${extractedTitle}\n\n${text}`
    }
  }
  return text.trimEnd() + '\n'
}

function prepareMarkdownForFeishuCreate(rawMd, docTitle) {
  const lines = String(rawMd || '').split('\n')
  // Strip redundant leading H1 if identical to docTitle (since --title adds <title> automatically)
  if (lines.length > 0) {
    const first = lines[0].trim()
    if (first.startsWith('# ')) {
      const h1Text = first.slice(2).trim()
      if (h1Text === docTitle.trim()) {
        lines.shift()
        while (lines.length > 0 && !lines[0].trim()) lines.shift()
      }
    }
  }

  // Escape literal `<tag` outside fenced code blocks & inline code so Feishu doesn't parse arbitrary `<...>` as DocxXML tags
  let inFence = false
  const safeLines = lines.map((line) => {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      return line
    }
    if (inFence) return line
    // Split by inline backtick spans
    const segments = line.split(/(`+[^`]*`+)/g)
    return segments
      .map((seg, idx) =>
        idx % 2 === 1 ? seg : seg.replace(/<(?=[A-Za-z/!])/g, '\\<')
      )
      .join('')
  })

  const body = safeLines.join('\n').trim()
  return body || `（${docTitle}）`
}

export async function inspectFeishuUrl(rawUrl) {
  const cleanUrl = String(rawUrl || '').trim()
  if (!cleanUrl) throw new Error('请输入飞书文档链接')

  const data = await runLarkJson(['drive', '+inspect', '--as', 'user', '--url', cleanUrl])
  const token = data.token || data.wiki_node?.obj_token || ''
  const docType = data.type || data.wiki_node?.obj_type || 'docx'
  const title = data.title || '飞书上下文文档'
  const canonicalUrl = data.url || cleanUrl

  if (!token) {
    throw new Error('未能从链接解析出有效的飞书文档 Token')
  }
  if (docType !== 'docx' && docType !== 'doc') {
    throw new Error(`当前链接类型为「${docType}」，上下文同步目前支持飞书云文档 (docx/wiki)`)
  }
  return {
    inputUrl: cleanUrl,
    url: canonicalUrl,
    docToken: token,
    docType,
    title
  }
}

export async function queryFeishuDocMetas(docs) {
  const map = new Map()
  if (!Array.isArray(docs) || docs.length === 0) return map
  const payload = JSON.stringify({
    request_docs: docs.map((d) => ({
      doc_token: d.docToken,
      doc_type: d.docType || 'docx'
    })),
    with_url: true
  })
  const data = await runLarkJson([
    'drive',
    'metas',
    'batch_query',
    '--as',
    'user',
    '--data',
    payload
  ])
  for (const m of data.metas || []) {
    if (m && m.doc_token) {
      map.set(m.doc_token, {
        docToken: m.doc_token,
        latestModifyTime: String(m.latest_modify_time || ''),
        title: m.title || '',
        url: m.url || ''
      })
    }
  }
  return map
}

export async function fetchFeishuDocContent(docTokenOrUrl, fallbackTitle = '') {
  const data = await runLarkJson([
    'docs',
    '+fetch',
    '--as',
    'user',
    '--doc',
    docTokenOrUrl,
    '--doc-format',
    'markdown'
  ])
  const doc = data.document || data
  return {
    documentId: doc.document_id || '',
    revisionId: Number(doc.revision_id || 0),
    markdown: normalizeFetchedMarkdown(doc.content || '', fallbackTitle)
  }
}

export async function bindFeishuUrlToContext(
  vaultDir = getMountedVaultDir(),
  { nodeId = '_global', url, customTitle = '', autoPin, checked = true }
) {
  const root = ensureVault(vaultDir)
  const info = await inspectFeishuUrl(url)
  const [fetched, metaMap] = await Promise.all([
    fetchFeishuDocContent(info.docToken, info.title),
    queryFeishuDocMetas([{ docToken: info.docToken, docType: info.docType }]).catch(
      () => new Map()
    )
  ])

  const remoteMeta = metaMap.get(info.docToken)
  const finalTitle = sanitizeSegment(
    (customTitle || remoteMeta?.title || info.title).replace(/\.md$/i, '')
  )
  const fileName = `${finalTitle}.md`

  upsertMarkdownContext(root, {
    nodeId,
    title: finalTitle,
    content: fetched.markdown,
    autoPin,
    checked
  })

  const now = Date.now()
  const snap = setNodeFeishuBinding(root, {
    nodeId,
    fileName,
    binding: {
      url: info.inputUrl.includes('/wiki/') ? info.inputUrl : remoteMeta?.url || info.url,
      docToken: info.docToken,
      docType: info.docType,
      title: remoteMeta?.title || info.title,
      latestModifyTime: remoteMeta?.latestModifyTime || '',
      revisionId: fetched.revisionId,
      lastCheckedAt: now,
      lastSyncedAt: now
    }
  })

  return {
    title: finalTitle,
    url: info.inputUrl.includes('/wiki/') ? info.inputUrl : remoteMeta?.url || info.url,
    docToken: info.docToken,
    snapshot: snap
  }
}

function cleanFeishuFolderName(raw, fallback = '任务对话') {
  const s = String(raw || '')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!s) return fallback
  return s.length > 36 ? s.slice(0, 36).trim() : s
}

export async function ensureNodeFeishuFolder(
  vaultDir = getMountedVaultDir(),
  nodeId = '_global'
) {
  const root = ensureVault(vaultDir)
  const snap = getFullSnapshot(root)
  const rootFolder = snap.feishuRootFolder
  if (!rootFolder || (!rootFolder.token && !rootFolder.spaceId)) return null

  const node = snap.nodes.find((n) => n.id === nodeId)
  const folderName =
    nodeId === '_global'
      ? '全局'
      : cleanFeishuFolderName(node?.title || nodeId.split('/').pop(), '任务对话')
  const baseOrigin =
    rootFolder.url?.match(/^https?:\/\/[^/]+/)?.[0] || 'https://www.feishu.cn'

  // 模式 A：飞书知识库 Wiki Space（推荐：左侧目录树秒切）
  if (rootFolder.type === 'wiki' || rootFolder.spaceId) {
    const spaceId = String(rootFolder.spaceId || rootFolder.token)
    if (
      node?.feishuFolder?.token &&
      node.feishuFolder.type === 'wiki' &&
      node.feishuFolder.spaceId === spaceId
    ) {
      return node.feishuFolder
    }

    const listData = await runLarkJson([
      'wiki',
      '+node-list',
      '--space-id',
      spaceId,
      '--as',
      'user',
      '--format',
      'json'
    ])

    const existing = (listData.nodes || []).find(
      (n) => n && n.title === folderName
    )

    let nodeToken = ''
    if (existing && existing.node_token) {
      nodeToken = existing.node_token
    } else {
      const created = await runLarkJson([
        'wiki',
        '+node-create',
        '--space-id',
        spaceId,
        '--title',
        folderName,
        '--as',
        'user',
        '--format',
        'json'
      ])
      nodeToken = created.node_token
      if (!nodeToken) {
        throw new Error(`创建知识库目录节点「${folderName}」失败：未返回 node_token`)
      }
    }

    const folderInfo = {
      type: 'wiki',
      spaceId,
      token: nodeToken,
      name: folderName,
      url: `${baseOrigin}/wiki/${nodeToken}`,
      parentToken: spaceId
    }

    setNodeFeishuFolder(root, { nodeId, folder: folderInfo })
    // 若全局入口链接还是泛 space 链接，自动更新为可直接打开带左侧树的全局首节点链接
    if (
      nodeId === '_global' &&
      (!rootFolder.url ||
        rootFolder.url.includes('/wiki/space/') ||
        rootFolder.url.includes('/drive/folder/'))
    ) {
      saveVaultState(root, {
        feishuRootFolder: {
          ...rootFolder,
          type: 'wiki',
          spaceId,
          token: spaceId,
          url: folderInfo.url
        }
      })
    }
    return folderInfo
  }

  // 模式 B：普通云空间 Drive 文件夹
  if (
    node?.feishuFolder?.token &&
    node.feishuFolder.parentToken === rootFolder.token
  ) {
    return node.feishuFolder
  }

  const listData = await runLarkJson([
    'drive',
    'files',
    'list',
    '--as',
    'user',
    '--params',
    JSON.stringify({ folder_token: rootFolder.token, page_size: 200 }),
    '--format',
    'json'
  ])

  const existing = (listData.files || []).find(
    (f) => f && f.type === 'folder' && f.name === folderName
  )

  let folderInfo = null
  if (existing && existing.token) {
    folderInfo = {
      type: 'drive',
      token: existing.token,
      name: folderName,
      url: existing.url || `${baseOrigin}/drive/folder/${existing.token}`,
      parentToken: rootFolder.token
    }
  } else {
    const created = await runLarkJson([
      'drive',
      '+create-folder',
      '--as',
      'user',
      '--folder-token',
      rootFolder.token,
      '--name',
      folderName,
      '--format',
      'json'
    ])
    const fToken = created.folder_token || created.token
    if (!fToken) {
      throw new Error(`创建飞书文件夹「${folderName}」失败：未返回 folder_token`)
    }
    folderInfo = {
      type: 'drive',
      token: fToken,
      name: folderName,
      url: created.url || `${baseOrigin}/drive/folder/${fToken}`,
      parentToken: rootFolder.token
    }
  }

  setNodeFeishuFolder(root, { nodeId, folder: folderInfo })
  return folderInfo
}

export async function moveFeishuDocToNodeFolder(
  vaultDir = getMountedVaultDir(),
  { docToken, docType = 'docx', nodeId = '_global' }
) {
  const root = ensureVault(vaultDir)
  const folder = await ensureNodeFeishuFolder(root, nodeId)
  if (!folder?.token) {
    throw new Error('未配置飞书知识库或总目录，无法归档文档')
  }

  if (folder.type === 'wiki' && folder.spaceId) {
    const moved = await runLarkJson(
      [
        'wiki',
        '+move',
        '--as',
        'user',
        '--obj-type',
        docType,
        '--obj-token',
        docToken,
        '--target-space-id',
        folder.spaceId,
        '--target-parent-token',
        folder.token,
        '--format',
        'json'
      ],
      30000
    )
    const wikiToken = moved.wiki_token || moved.node_token || ''
    const baseOrigin =
      folder.url?.match(/^https?:\/\/[^/]+/)?.[0] || 'https://www.feishu.cn'
    const wikiUrl = wikiToken ? `${baseOrigin}/wiki/${wikiToken}` : ''
    return {
      folder,
      wikiToken,
      wikiUrl,
      moved
    }
  }

  const moved = await runLarkJson(
    [
      'drive',
      '+move',
      '--as',
      'user',
      '--file-token',
      docToken,
      '--type',
      docType,
      '--folder-token',
      folder.token,
      '--format',
      'json'
    ],
    25000
  )
  return {
    folder,
    moved
  }
}

export async function convertLocalMdToFeishuDoc(
  vaultDir = getMountedVaultDir(),
  { key, parentToken = '' }
) {
  const root = ensureVault(vaultDir)
  const snap = getFullSnapshot(root)
  let foundItem = null
  for (const n of snap.nodes) {
    const hit = n.items.find((i) => i.key === key && i.kind === 'md')
    if (hit) {
      foundItem = hit
      break
    }
  }
  if (!foundItem) {
    throw new Error('未找到对应的本地 Markdown 上下文卡片')
  }
  if (foundItem.feishu?.url) {
    return {
      alreadyBound: true,
      title: foundItem.title,
      url: foundItem.feishu.url,
      snapshot: snap
    }
  }

  let effectiveParentToken = parentToken
  let autoFolder = null
  if (!effectiveParentToken) {
    autoFolder = await ensureNodeFeishuFolder(root, foundItem.nodeId)
    effectiveParentToken = autoFolder?.token || ''
  }

  const body = prepareMarkdownForFeishuCreate(foundItem.content || '', foundItem.title)
  const args = [
    'docs',
    '+create',
    '--as',
    'user',
    '--doc-format',
    'markdown',
    '--title',
    foundItem.title,
    '--content',
    '-'
  ]
  if (effectiveParentToken) {
    args.push('--parent-token', effectiveParentToken)
  }

  let created = null
  try {
    created = await runLarkWithStdin(args, body)
  } catch (err) {
    // 若 docs_ai 对 wiki parent_token 不兼容，回退为先建 docx 再 wiki +move 挂入节点下
    if (autoFolder?.type === 'wiki' && effectiveParentToken) {
      created = await runLarkWithStdin(
        [
          'docs',
          '+create',
          '--as',
          'user',
          '--doc-format',
          'markdown',
          '--title',
          foundItem.title,
          '--content',
          '-'
        ],
        body
      )
    } else {
      throw err
    }
  }
  const doc = created.document || created
  const docToken = doc.document_id
  let docUrl = doc.url

  if (!docToken || !docUrl) {
    throw new Error('飞书文档创建成功但未返回有效链接')
  }

  // 若归属在知识库 Wiki 下，确保实际已挂入 Wiki 树且拿到带左侧目录树的 /wiki/<node_token> 链接
  if (autoFolder?.type === 'wiki' && autoFolder.spaceId) {
    const baseOrigin =
      autoFolder.url?.match(/^https?:\/\/[^/]+/)?.[0] ||
      docUrl.match(/^https?:\/\/[^/]+/)?.[0] || 'https://www.feishu.cn'
    try {
      const wNode = await runLarkJson([
        'wiki',
        '+node-get',
        '--node-token',
        docUrl,
        '--as',
        'user',
        '--format',
        'json'
      ])
      if (wNode?.node_token) {
        docUrl = `${baseOrigin}/wiki/${wNode.node_token}`
      }
    } catch {
      const movedRes = await moveFeishuDocToNodeFolder(root, {
        docToken,
        docType: 'docx',
        nodeId: foundItem.nodeId
      })
      if (movedRes.wikiUrl) {
        docUrl = movedRes.wikiUrl
      }
    }
  }

  const metaMap = await queryFeishuDocMetas([{ docToken, docType: 'docx' }]).catch(
    () => new Map()
  )
  const remoteMeta = metaMap.get(docToken)
  const now = Date.now()

  const nextSnap = setNodeFeishuBinding(root, {
    nodeId: foundItem.nodeId,
    fileName: foundItem.fileName,
    binding: {
      url: docUrl,
      docToken,
      docType: 'docx',
      title: foundItem.title,
      latestModifyTime: remoteMeta?.latestModifyTime || '',
      revisionId: Number(doc.revision_id || 1),
      lastCheckedAt: now,
      lastSyncedAt: now
    }
  })

  return {
    alreadyBound: false,
    title: foundItem.title,
    url: docUrl,
    docToken,
    snapshot: nextSnap
  }
}

export async function convertAllUnboundMdsToFeishu(
  vaultDir = getMountedVaultDir(),
  { nodeId = '', onlySelected = false, parentToken = '' } = {}
) {
  const root = ensureVault(vaultDir)
  const snap = getFullSnapshot(root)
  const targets = []

  for (const n of snap.nodes) {
    if (
      nodeId &&
      nodeId !== '_all' &&
      n.id !== nodeId &&
      !n.id.startsWith(nodeId + '/')
    ) {
      continue
    }
    for (const it of n.items) {
      if (it.kind !== 'md' || it.feishu?.url) continue
      if (onlySelected && !it.checked) continue
      targets.push(it)
    }
  }

  const createdDocs = []
  // Execute serially to follow Feishu same-folder concurrency safety guidelines
  for (const item of targets) {
    const res = await convertLocalMdToFeishuDoc(root, {
      key: item.key,
      parentToken
    })
    createdDocs.push({
      nodeId: item.nodeId,
      title: res.title,
      url: res.url
    })
  }

  return {
    convertedCount: createdDocs.length,
    createdDocs,
    snapshot: getFullSnapshot(root)
  }
}

export async function syncFeishuContextsIfChanged(
  vaultDir = getMountedVaultDir(),
  {
    onlySelected = false,
    nodeId = '',
    force = false,
    minCheckIntervalMs = 15000
  } = {}
) {
  const root = ensureVault(vaultDir)
  const snap = getFullSnapshot(root)
  const now = Date.now()

  const candidates = []
  for (const n of snap.nodes) {
    if (
      nodeId &&
      n.id !== nodeId &&
      !n.id.startsWith(nodeId + '/')
    ) {
      continue
    }
    for (const it of n.items) {
      if (it.kind !== 'md' || !it.feishu?.docToken) continue
      if (onlySelected && !it.checked) continue
      if (
        !force &&
        it.feishu.lastCheckedAt &&
        now - it.feishu.lastCheckedAt < minCheckIntervalMs
      ) {
        continue
      }
      candidates.push(it)
    }
  }

  if (candidates.length === 0) {
    return {
      checkedCount: 0,
      updatedCount: 0,
      updatedTitles: [],
      snapshot: snap
    }
  }

  let metaMap
  try {
    metaMap = await queryFeishuDocMetas(
      candidates.map((c) => ({
        docToken: c.feishu.docToken,
        docType: c.feishu.docType || 'docx'
      }))
    )
  } catch (err) {
    // Graceful offline / token expiry fallback: keep using local .md cache without breaking MCP
    return {
      checkedCount: candidates.length,
      updatedCount: 0,
      updatedTitles: [],
      offlineFallback: true,
      error: err instanceof Error ? err.message : String(err),
      snapshot: snap
    }
  }

  const updatedTitles = []
  for (const item of candidates) {
    const remoteMeta = metaMap.get(item.feishu.docToken)
    const changed =
      force ||
      !item.feishu.latestModifyTime ||
      (remoteMeta &&
        remoteMeta.latestModifyTime &&
        remoteMeta.latestModifyTime !== item.feishu.latestModifyTime)

    if (!changed) {
      // Metadata unchanged: 0 body download, only bump lastCheckedAt
      setNodeFeishuBinding(root, {
        nodeId: item.nodeId,
        fileName: item.fileName,
        binding: {
          ...item.feishu,
          lastCheckedAt: Date.now()
        }
      })
      continue
    }

    try {
      const fetched = await fetchFeishuDocContent(
        item.feishu.docToken,
        remoteMeta?.title || item.title
      )
      const cacheFile = path.join(
        nodeIdToAbsDir(root, item.nodeId),
        'context',
        item.fileName
      )
      fs.writeFileSync(cacheFile, fetched.markdown, 'utf8')

      setNodeFeishuBinding(root, {
        nodeId: item.nodeId,
        fileName: item.fileName,
        binding: {
          ...item.feishu,
          title: remoteMeta?.title || item.feishu.title || item.title,
          latestModifyTime:
            remoteMeta?.latestModifyTime || item.feishu.latestModifyTime || '',
          revisionId: fetched.revisionId || item.feishu.revisionId,
          lastCheckedAt: Date.now(),
          lastSyncedAt: Date.now()
        }
      })
      updatedTitles.push(item.title)
    } catch {
      // Keep previous local .md cache intact if individual fetch fails
    }
  }

  return {
    checkedCount: candidates.length,
    updatedCount: updatedTitles.length,
    updatedTitles,
    snapshot: getFullSnapshot(root)
  }
}
