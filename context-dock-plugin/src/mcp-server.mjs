#!/usr/bin/env node
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import {
  compileActiveContext,
  getFullSnapshot,
  getMountedVaultDir,
  recordTaskOutput,
  saveVaultState,
  toggleContextKey,
  upsertMarkdownContext
} from './vault-core.mjs'

const ORCA_BIN =
  process.env.ORCA_CLI_COMMAND || '/Applications/Orca.app/Contents/Resources/bin/orca'

const SERVER_INFO = {
  name: 'context_dock',
  version: '1.0.0'
}

const TOOLS = [
  {
    name: 'get_active_context',
    description:
      'IMPORTANT: Load the active pinned Global Context, Project/Sub-module Markdown rules, and mounted reference/output files selected by the user in ContextDock. Call this at the start of a task (passing your current working directory `cwd`) so the user never has to paste background context into the chat box.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Current workspace directory path (e.g. process cwd)'
        },
        nodeId: {
          type: 'string',
          description: 'Optional explicit ContextDock nodeId (e.g. "博士开题 - PhD Proposal/文章撰写")'
        }
      }
    }
  },
  {
    name: 'record_task_output',
    description:
      'Archive a structured work summary and list of created/modified output files into the current node’s "产出文件" (Outputs) panel in ContextDock, and sync completion status to the Orca workspace card. Call this whenever you finish producing deliverables or conclusions.',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Concise task deliverable title (e.g. "完成第二章符号统一与推导修订")'
        },
        summary: {
          type: 'string',
          description: 'Clear 1-3 sentence summary of conclusions, key changes, and verification'
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Absolute or workspace-relative file paths created or modified in this task'
        },
        detailsMarkdown: {
          type: 'string',
          description: 'Optional detailed Markdown notes, tables, or follow-up items'
        },
        agent: {
          type: 'string',
          description: 'Agent name (e.g. "Codex" or "Antigravity")'
        },
        nodeId: {
          type: 'string',
          description: 'Optional explicit ContextDock nodeId'
        },
        cwd: {
          type: 'string',
          description: 'Workspace working directory'
        }
      },
      required: ['title', 'summary']
    }
  },
  {
    name: 'list_context_tree',
    description:
      'List all Global and multi-level Project nodes, active selections, and recent outputs in ContextDock Vault.',
    inputSchema: {
      type: 'object',
      properties: {
        nodePrefix: {
          type: 'string',
          description: 'Optional nodeId prefix filter'
        }
      }
    }
  },
  {
    name: 'save_context_markdown',
    description:
      'Create or update a reusable Markdown context card under Global ("_global") or a specific Project/Sub-module node in ContextDock Vault.',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: {
          type: 'string',
          description: '"_global" or project node path such as "博士开题 - PhD Proposal/插图绘制"'
        },
        title: {
          type: 'string',
          description: 'Title of the Markdown context card'
        },
        content: {
          type: 'string',
          description: 'Markdown content'
        },
        autoPin: {
          type: 'boolean',
          description: 'For "_global" only: whether to pin as always-on default across all projects'
        }
      },
      required: ['nodeId', 'title', 'content']
    }
  },
  {
    name: 'toggle_context_selection',
    description: 'Check or uncheck a ContextDock context item or output file key.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Item key from list_context_tree' },
        checked: { type: 'boolean', description: 'True to check, false to uncheck' }
      },
      required: ['key']
    }
  }
]

function cleanOrcaEnv() {
  const env = { ...process.env }
  delete env.ORCA_SHARED_TOOL_PROCESS_PROVIDER
  delete env.ORCA_STRUCTURED_SESSION
  delete env.ORCA_PROVIDER_TREE
  return env
}

function tryUpdateOrcaWorkspaceCard(workDir, title, summary) {
  if (!workDir || !fs.existsSync(ORCA_BIN)) return
  const shortComment = `✅ ${title}: ${String(summary).replace(/\s+/g, ' ').slice(0, 72)}`
  execFile(
    ORCA_BIN,
    [
      'worktree',
      'set',
      '--environment',
      'local',
      '--worktree',
      `path:${workDir}`,
      '--comment',
      shortComment,
      '--workspace-status',
      'in-review',
      '--unread',
      '--json'
    ],
    { timeout: 4000, env: cleanOrcaEnv() },
    () => {
      // Best-effort UI sync; ignore errors for non-managed paths
    }
  )
}

async function handleToolCall(name, args = {}) {
  const vaultDir = getMountedVaultDir()
  const fallbackCwd = process.env.CONTEXT_DOCK_WORKDIR || process.cwd()
  const fallbackNodeId = process.env.CONTEXT_DOCK_NODE_ID || ''
  const fallbackWsId = process.env.CONTEXT_DOCK_WORKSPACE_ID || ''

  if (name === 'get_active_context') {
    const compiled = compileActiveContext(vaultDir, {
      nodeId: args.nodeId || fallbackNodeId,
      workspaceId: fallbackWsId,
      cwd: args.cwd || fallbackCwd,
      includeInlineTextFiles: true
    })
    return {
      content: [{ type: 'text', text: compiled.compiledMarkdown }]
    }
  }

  if (name === 'record_task_output') {
    const res = recordTaskOutput(vaultDir, {
      nodeId: args.nodeId || fallbackNodeId,
      workspaceId: fallbackWsId,
      cwd: args.cwd || fallbackCwd,
      title: args.title || '任务产出归档',
      agent:
        args.agent ||
        process.env.ORCA_SHARED_TOOL_PROCESS_PROVIDER ||
        'Orca Agent',
      summary: args.summary || '',
      detailsMarkdown: args.detailsMarkdown || '',
      files: Array.isArray(args.files) ? args.files : [],
      status: 'completed'
    })
    // Touch vault state timestamp so file watchers notify open panels immediately
    saveVaultState(vaultDir, {})
    tryUpdateOrcaWorkspaceCard(res.workDir, args.title, args.summary)
    return {
      content: [
        {
          type: 'text',
          text: [
            `已归档至 ContextDock 节点「${res.nodeId}」产出文件栏：`,
            `- 结果报告: ${res.resultPath}`,
            `- 上下文快照: ${res.briefPath}`
          ].join('\n')
        }
      ]
    }
  }

  if (name === 'list_context_tree') {
    const snap = getFullSnapshot(vaultDir)
    const prefix = args.nodePrefix ? String(args.nodePrefix) : ''
    const filtered = snap.nodes
      .filter((n) => !prefix || n.id === prefix || n.id.startsWith(prefix + '/'))
      .map((n) => ({
        nodeId: n.id,
        title: n.title,
        workDir: n.displayWorkDir,
        checkedCount: n.checkedCount,
        items: n.items.map((i) => ({
          key: i.key,
          kind: i.kind,
          title: i.title,
          checked: i.checked,
          autoPin: i.autoPin,
          path: i.displayPath
        })),
        recentOutputs: n.outputs.slice(0, 5).map((o) => ({
          title: o.title,
          agent: o.agent,
          summary: o.summary,
          files: o.files.map((f) => ({ key: f.key, name: f.name, path: f.displayPath, checked: f.checked }))
        }))
      }))
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              vaultDir: snap.displayVaultDir,
              focusedNodeId: snap.focusedNodeId,
              selectedCount: snap.selectedItems.length,
              nodes: filtered
            },
            null,
            2
          )
        }
      ]
    }
  }

  if (name === 'save_context_markdown') {
    upsertMarkdownContext(vaultDir, {
      nodeId: args.nodeId,
      title: args.title,
      content: args.content,
      autoPin: args.autoPin,
      checked: true
    })
    return {
      content: [
        {
          type: 'text',
          text: `已保存并激活 Markdown 上下文: [${args.nodeId}] ${args.title}.md`
        }
      ]
    }
  }

  if (name === 'toggle_context_selection') {
    const snap = toggleContextKey(vaultDir, {
      key: args.key,
      checked: args.checked
    })
    return {
      content: [
        {
          type: 'text',
          text: `已更新上下文勾选，当前共激活 ${snap.selectedItems.length} 项。`
        }
      ]
    }
  }

  throw new Error(`Unknown tool: ${name}`)
}

async function dispatchRpc(msg) {
  if (!msg || typeof msg !== 'object') return null
  const { id, method, params } = msg

  // Notifications have no id and expect no response
  if (id === undefined || id === null) {
    return null
  }

  try {
    if (method === 'initialize') {
      const clientVersion = params?.protocolVersion || '2024-11-05'
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: clientVersion,
          capabilities: {
            tools: {},
            resources: {}
          },
          serverInfo: SERVER_INFO,
          instructions:
            'ContextDock manages the user’s active Global and Project contexts & task outputs. Before starting work in a workspace, call `get_active_context` once to load the user’s selected Markdown rules and reference files without asking them to repeat background info. When completing deliverables, call `record_task_output` to archive your summary and output file paths.'
        }
      }
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} }
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
    }

    if (method === 'tools/call') {
      const toolResult = await handleToolCall(params?.name, params?.arguments || {})
      return { jsonrpc: '2.0', id, result: toolResult }
    }

    if (method === 'resources/list') {
      const vaultDir = getMountedVaultDir()
      return {
        jsonrpc: '2.0',
        id,
        result: {
          resources: [
            {
              uri: 'contextdock://active-context',
              name: 'ContextDock 当前激活上下文简报',
              description: '当前勾选的全局常驻 + 跨层级 Markdown 与参考文件清单',
              mimeType: 'text/markdown'
            },
            {
              uri: `file://${vaultDir}/vault.json`,
              name: 'ContextVault 状态索引',
              mimeType: 'application/json'
            }
          ]
        }
      }
    }

    if (method === 'resources/read') {
      const compiled = compileActiveContext(getMountedVaultDir(), {
        cwd: process.env.CONTEXT_DOCK_WORKDIR || process.cwd()
      })
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri: params?.uri || 'contextdock://active-context',
              mimeType: 'text/markdown',
              text: compiled.compiledMarkdown
            }
          ]
        }
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    }
  } catch (err) {
    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32000,
        message: err instanceof Error ? err.message : String(err)
      }
    }
  }
}

// Dual-framing stdio parser: auto-detects Content-Length headers vs newline-delimited JSON
let buffer = Buffer.alloc(0)
let useContentLength = false

function sendResponse(obj) {
  if (!obj) return
  const payload = JSON.stringify(obj)
  if (useContentLength) {
    const byteLen = Buffer.byteLength(payload, 'utf8')
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${payload}`)
  } else {
    process.stdout.write(payload + '\n')
  }
}

async function drainBuffer() {
  while (buffer.length > 0) {
    const preview = buffer.subarray(0, Math.min(buffer.length, 64)).toString('utf8')
    if (preview.startsWith('Content-Length:') || preview.startsWith('content-length:')) {
      useContentLength = true
      const sepIdx = buffer.indexOf('\r\n\r\n')
      if (sepIdx === -1) return
      const header = buffer.subarray(0, sepIdx).toString('utf8')
      const m = header.match(/Content-Length:\s*(\d+)/i)
      if (!m) {
        buffer = buffer.subarray(sepIdx + 4)
        continue
      }
      const len = Number(m[1])
      const totalNeeded = sepIdx + 4 + len
      if (buffer.length < totalNeeded) return
      const bodyStr = buffer.subarray(sepIdx + 4, totalNeeded).toString('utf8')
      buffer = buffer.subarray(totalNeeded)
      try {
        const msg = JSON.parse(bodyStr)
        const resp = await dispatchRpc(msg)
        sendResponse(resp)
      } catch {
        // ignore malformed packet
      }
    } else {
      const nlIdx = buffer.indexOf(0x0a) // \n
      if (nlIdx === -1) return
      const line = buffer.subarray(0, nlIdx).toString('utf8').trim()
      buffer = buffer.subarray(nlIdx + 1)
      if (!line) continue
      try {
        const msg = JSON.parse(line)
        const resp = await dispatchRpc(msg)
        sendResponse(resp)
      } catch {
        // ignore non-json line
      }
    }
  }
}

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk])
  void drainBuffer()
})
