#!/usr/bin/env node
import {nativeOnly,standalone,standaloneInput} from './standalone.mjs'
import {isDirectSid} from './direct-runtime.mjs'
import {once} from 'node:events'
import {callRemoteHubIfEnabled} from './remote-hub-bridge.mjs'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { resolveOrcaBin } from './macos-bridge.mjs'
import path from 'node:path'
import {
  bindFeishuUrlToContext,
  convertAllUnboundMdsToFeishu,
  syncFeishuContextsIfChanged
} from './feishu-sync.mjs'
import { teamTools, callTeamTool, resolveCallerSessionId, rosterMarkdown } from './team-tools.mjs'
import { dispatchHubAction } from './action-router.mjs'
import {
  addFileContext,
  compileActiveContext,
  createNode,
  getFullSnapshot,
  getMountedVaultDir,
  nodeIdToAbsDir,
  recordTaskOutput,
  resolveActiveConversationNode,
  resolveNodeForWorkspace,
  sanitizeSegment,
  saveVaultState,
  toggleContextKey,
  upsertMarkdownContext
} from './vault-core.mjs'

const ORCA_BIN = resolveOrcaBin()

// MCP processes are Hub clients. Only the installed plugin should poll for worker jobs.
async function receiveWorkerHub() {
  if (!process.connected || !isDirectSid(process.env.CONTEXT_DOCK_SESSION_ID)) throw Error('缺少直连 Worker 通道')
  const incoming=once(process,'message')
  process.send('worker-hub-ready')
  const [route]=await incoming
  process.disconnect()
  if (!route?.hubUrl || !route.workerId) throw Error('直连 Worker 未指定 Hub')
  return {...route,enabled:true}
}
const workerHub=process.argv.slice(2).includes('--worker-hub') ? await receiveWorkerHub() : null
const requestMindflow = (name,input)=>workerHub
  ? callRemoteHubIfEnabled(getMountedVaultDir(),name,standaloneInput(name,input),{clientOnly:true,workerHub})
  : dispatchHubAction(name,input,{clientOnly:true})

const SERVER_INFO = {
  name: 'context_dock',
  version: '1.0.0'
}

const TOOLS = [
  ...teamTools,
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
          description: 'Optional explicit ContextDock nodeId (e.g. "示例项目/文章撰写")'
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
          description: 'Unique paths to final deliverables only. Prefer absolute paths inside the authorized working directory. Exclude inputs and intermediate files.'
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
          description: 'Omit for a bound session. Do not copy a project ID from get_active_context.'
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
      'Create, update, or append to a reusable Markdown context card under Global ("_global") or a Project/Sub-module node in ContextDock Vault. Use this when the user asks to save conventions/decisions/notes back into context, or when bootstrapping context cards for a project.',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: {
          type: 'string',
          description:
            '"_global" or project node path such as "示例项目/插图绘制". Omit to target the current workspace’s active node.'
        },
        title: {
          type: 'string',
          description: 'Title of the Markdown context card (becomes <title>.md)'
        },
        content: {
          type: 'string',
          description: 'Markdown content to write or append'
        },
        mode: {
          type: 'string',
          enum: ['overwrite', 'append'],
          description:
            '"overwrite" (default) creates or replaces the card; "append" appends new rules/notes to the end of an existing card.'
        },
        autoPin: {
          type: 'boolean',
          description: 'For "_global" only: whether to pin as always-on default across all projects'
        },
        checked: {
          type: 'boolean',
          description: 'Whether to immediately check/activate this card (default: true)'
        },
        cwd: {
          type: 'string',
          description: 'Current workspace path (used when nodeId is omitted)'
        }
      },
      required: ['title', 'content']
    }
  },
  {
    name: 'add_context_file',
    description:
      'Mount a file or folder path into a ContextDock node’s Input Contexts so future AI sessions automatically know to read it. Supports zero-copy external path reference (default) or copying into the Vault.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: {
          type: 'string',
          description: 'Absolute path (or path relative to cwd) of the file or directory to mount as context'
        },
        nodeId: {
          type: 'string',
          description: 'Target nodeId ("_global" or project/sub-node). Omit to use current workspace’s active node.'
        },
        label: {
          type: 'string',
          description: 'Optional display title for this file card'
        },
        note: {
          type: 'string',
          description: 'Brief note explaining why this file is important context (e.g. "核心数据库 Schema 定义")'
        },
        copyToVault: {
          type: 'boolean',
          description: 'If true, copies a snapshot of the file into ContextVault/<node>/files/; default false keeps a live path link.'
        },
        checked: {
          type: 'boolean',
          description: 'Whether to immediately check/activate this file in ContextDock (default: true)'
        },
        cwd: {
          type: 'string',
          description: 'Current workspace path'
        }
      },
      required: ['filePath']
    }
  },
  {
    name: 'create_context_node',
    description:
      'Create a new top-level Project or nested Sub-module node (e.g. "前端交互", "后端接口", "插图绘制") in ContextDock Vault so the AI can help initialize and structure multi-level project contexts.',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Name of the new project or sub-module folder'
        },
        parentNodeId: {
          type: 'string',
          description: 'Parent project nodeId when creating a 2nd/3rd-level sub-module; omit or empty for top-level project'
        },
        workDir: {
          type: 'string',
          description: 'Optional bound working directory path (sub-modules inherit parent workDir automatically)'
        }
      },
      required: ['title']
    }
  },
  {
    name: 'add_feishu_context',
    description:
      'Bind a Feishu/Lark cloud document URL (/docx/ or /wiki/) as a ContextDock context card: caches a local Markdown copy and automatically checks Feishu for edits on future reads.',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Feishu/Lark document or wiki URL'
        },
        nodeId: {
          type: 'string',
          description: 'Target nodeId ("_global" or project/sub-node). Omit for current workspace node.'
        },
        customTitle: {
          type: 'string',
          description: 'Optional custom card title (defaults to the Feishu document title)'
        },
        autoPin: {
          type: 'boolean',
          description: 'For "_global" only: pin as always-on default'
        },
        cwd: {
          type: 'string',
          description: 'Current workspace path'
        }
      },
      required: ['url']
    }
  },
  {
    name: 'convert_local_mds_to_feishu',
    description:
      'Convert existing local Markdown context cards in ContextDock into live Feishu cloud documents and bind their URLs for future cloud editing and incremental sync.',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: {
          type: 'string',
          description: 'Optional nodeId filter ("_all" to convert all unbound cards across Global and Projects)'
        },
        onlySelected: {
          type: 'boolean',
          description: 'If true, only convert currently checked/active local Markdown cards'
        }
      }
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
  },
  {
    name: 'spawn_subagent_task',
    description:standalone?'Run a child task via the target device CLI. Defaults to Codex.':
      'Spawn an independent sub-agent session (e.g. "astra6.3" / "gpt-6.3-astra", "codex", "gemini-4-neon", "claude-opus-5-5") to execute a planned task or subtask, and automatically draw a child sub-agent branch node connected by a line from the current parent task on the MindFlow canvas. Call this whenever the user asks you to plan first and then let a specific model/sub-agent (like astra6.3) execute.',
    inputSchema: {
      type: 'object',
      properties: {
        runtime: {type:'string',enum:standalone?['direct']:['direct','orca'],description:standalone?'Direct CLI, Codex by default.':'Execution mode. Defaults to the parent mode for direct sessions.'},
        effort: {type:'string',description:'Optional reasoning effort supported by the selected model on the target device.'},
        model: {
          type: 'string',
          description:standalone?'Optional engine::modelId from the target device. Omit to use the Codex CLI default.':
            'Target sub-agent model or shorthand alias (e.g. "astra6.3", "gpt-6.3-astra", "codex", "gemini-4-neon", "claude-sonnet-5-5"). For direct sessions use engine::modelId from the target device, or omit for CLI default.'
        },
        title: {
          type: 'string',
          description: 'Concise title of what the sub-agent is executing (e.g. "按方案实现通知与子代理连线")'
        },
        prompt: {
          type: 'string',
          description: 'Complete execution prompt, approved plan steps, file paths, and acceptance criteria for the sub-agent'
        },
        duty: {type:'string',maxLength:32,description:'Explicit child responsibility. Check existing children before spawning. Use dispatch_to_child_agent for an existing role.'},
        planSummary: {
          type: 'string',
          description: 'Optional concise summary of the plan produced in the parent task to attach as upstream context'
        },
        parentNodeId: {type:'string',description:'Explicit MindFlow parent card ID'},
        parentSessionId: {
          type: 'string',
          description: 'Optional MindFlow parent session ID. Managed direct sessions supply their own ID.'
        },
        cwd: {
          type: 'string',
          description: 'Workspace working directory path'
        },
        host: {
          type: 'string',
          description: 'Optional target compute host ID (e.g. "local" or "worker-1")'
        }
      },
      required: ['title', 'prompt']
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

function extractEnvSessionTabId(agentSessionId = '') {
  if (standalone && !isDirectSid(process.env.CONTEXT_DOCK_SESSION_ID)) return ''
  const raw =
    (isDirectSid(process.env.CONTEXT_DOCK_SESSION_ID) && process.env.CONTEXT_DOCK_SESSION_ID) ||
    agentSessionId || process.env.CONTEXT_DOCK_TAB_ID ||
    process.env.ORCA_SESSION_ID ||
    process.env.ORCA_STRUCTURED_SESSION ||
    ''
  const s = String(raw || '').trim()
  if (!s) return ''
  if (s.startsWith('structured-agent-session-')) return s
  const uuidMatch = s.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)
  if (uuidMatch) return `structured-agent-session-${uuidMatch[0]}`
  return ''
}

async function handleToolCall(name, args = {}) {
  const vaultDir = getMountedVaultDir()
  const fallbackCwd = process.env.CONTEXT_DOCK_WORKDIR || process.cwd()
  const fallbackNodeId = process.env.CONTEXT_DOCK_NODE_ID || ''
  const fallbackWsId = process.env.CONTEXT_DOCK_WORKSPACE_ID || ''
  const callerAgent = (nativeOnly ? process.env.CONTEXT_DOCK_AGENT : process.env.ORCA_SHARED_TOOL_PROCESS_PROVIDER) || ''
  const resolvedSid = await resolveCallerSessionId(name,args)
  if (nativeOnly && (name==='spawn_subagent_task' || teamTools.some(tool=>tool.name===name)) &&
      !isDirectSid(resolvedSid)) throw Error('团队工具需要已绑定的直连会话')
  const envTabId = resolvedSid ? 'structured-agent-session-'+resolvedSid : extractEnvSessionTabId()
  const workDir = args.cwd || fallbackCwd
  const sessionFrom = id => String(id || '').match(/^(?:session\/)?structured-agent-session-(.+)$/)?.[1] || ''

  if (teamTools.some(tool=>tool.name === name)) {
    const nodeId = sessionFrom(args.nodeId) ? '' : args.nodeId || ''
    let parentSessionId = isDirectSid(resolvedSid) ? resolvedSid : args.parentSessionId || ''
    if (!nodeId && !parentSessionId) {
      if (standalone || name==='send_feishu_bot_notification') parentSessionId=resolvedSid
      else parentSessionId = sessionFrom(envTabId) || sessionFrom(resolveActiveConversationNode(vaultDir,{
        workspaceId:fallbackWsId,cwd:workDir,agent:callerAgent
      }))
    }
    if (name==='send_feishu_bot_notification' && !parentSessionId && !nodeId && !args.cwd) {
      throw Error('无法确认当前会话，请提供当前画布 nodeId 或 parentSessionId')
    }
    const result = await callTeamTool(requestMindflow,name,args,{nodeId,parentSessionId,workDir})
    return {content:[{type:'text',text:JSON.stringify(result,null,2)}]}
  }

  if (name === 'get_active_context') {
    await syncFeishuContextsIfChanged(vaultDir, { onlySelected: true }).catch(() => {})
    const compiled = compileActiveContext(vaultDir, {
      nodeId: args.nodeId || '',
      tabId: envTabId,
      workspaceId: fallbackWsId,
      cwd: args.cwd || fallbackCwd,
      agent: callerAgent,
      includeInlineTextFiles: true
    })
    const roster = await rosterMarkdown(requestMindflow,{
      parentSessionId:sessionFrom(envTabId) || sessionFrom(compiled.targetNodeId),workDir
    })
    return {
      content: [
        {
          type: 'text',
          text:
            compiled.compiledMarkdown +
            '\n\n> [MindFlow 子代理派生提示] 若用户要求“先 plan 再让某模型/子代理（如 astra6.3）执行”，请先完成规划，再调用 `spawn_subagent_task` 工具（传入 `model: "astra6.3"`, `title`, `prompt`, `planSummary`），MindFlow 画布会自动从当前任务引出该子代理连线并启动执行。' + roster
        }
      ]
    }
  }

  if (name === 'record_task_output') {
    // A context selection is not an archive target. Only trust process
    // bindings here, never a caller-supplied parent or a guessed active tab.
    const bound = extractEnvSessionTabId(process.env.ORCA_AGENT_SESSION_ID)
    if (bound && String(args.nodeId || '').startsWith('session/') && args.nodeId !== 'session/'+bound) {
      throw Error('当前会话与指定归档会话不匹配')
    }
    const res = recordTaskOutput(vaultDir, {
      nodeId: bound ? '' : args.nodeId || '',
      tabId: bound || envTabId,
      workspaceId: fallbackWsId,
      cwd: args.cwd || fallbackCwd,
      title: args.title || '任务产出归档',
      agent: args.agent || callerAgent || (nativeOnly ? 'MindFlow' : 'Orca Agent'),
      summary: args.summary || '',
      detailsMarkdown: args.detailsMarkdown || '',
      files: Array.isArray(args.files) ? args.files : [],
      status: 'completed'
    })
    // Touch vault state timestamp so file watchers notify open panels immediately
    saveVaultState(vaultDir, {})
    if (!nativeOnly && !isDirectSid(resolvedSid)) tryUpdateOrcaWorkspaceCard(res.workDir, args.title, args.summary)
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
    const targetNodeId =
      resolveActiveConversationNode(vaultDir, {
        nodeId: args.nodeId || '',
        tabId: envTabId,
        workspaceId: fallbackWsId,
        cwd: args.cwd || fallbackCwd,
        agent: callerAgent
      }) ||
      fallbackNodeId ||
      '_global'

    let finalContent = String(args.content || '')
    if (args.mode === 'append') {
      const cleanBase = sanitizeSegment(String(args.title || '').replace(/\.md$/i, ''))
      const existingPath = path.join(
        nodeIdToAbsDir(vaultDir, targetNodeId),
        'context',
        `${cleanBase}.md`
      )
      if (fs.existsSync(existingPath)) {
        const prev = fs.readFileSync(existingPath, 'utf8').trimEnd()
        finalContent = `${prev}\n\n${finalContent.trim()}`
      }
    }

    upsertMarkdownContext(vaultDir, {
      nodeId: targetNodeId,
      title: args.title,
      content: finalContent,
      autoPin: args.autoPin,
      checked: args.checked !== false
    })
    return {
      content: [
        {
          type: 'text',
          text: `已写入 ContextDock 上下文 (${args.mode === 'append' ? '增量追加' : '保存'}): [${targetNodeId}] ${args.title}.md`
        }
      ]
    }
  }

  if (name === 'add_context_file') {
    const baseCwd = args.cwd || fallbackCwd
    const targetNodeId =
      resolveActiveConversationNode(vaultDir, {
        nodeId: args.nodeId || '',
        tabId: envTabId,
        workspaceId: fallbackWsId,
        cwd: baseCwd,
        agent: callerAgent
      }) ||
      fallbackNodeId ||
      '_global'

    const rawFile = String(args.filePath || '')
    const resolvedPath =
      path.isAbsolute(rawFile) || rawFile.startsWith('~/')
        ? rawFile
        : path.resolve(baseCwd, rawFile)

    addFileContext(vaultDir, {
      nodeId: targetNodeId,
      filePath: resolvedPath,
      label: args.label || '',
      note: args.note || '',
      copyToVault: Boolean(args.copyToVault),
      checked: args.checked !== false
    })
    return {
      content: [
        {
          type: 'text',
          text: `已将文件挂载至 ContextDock 节点 [${targetNodeId}] 输入上下文: ${resolvedPath}`
        }
      ]
    }
  }

  if (name === 'create_context_node') {
    const snap = createNode(vaultDir, {
      parentNodeId: args.parentNodeId || '',
      title: args.title,
      workDir: args.workDir || ''
    })
    return {
      content: [
        {
          type: 'text',
          text: `已在 ContextDock 创建节点: ${snap.focusedNodeId}`
        }
      ]
    }
  }

  if (name === 'add_feishu_context') {
    const baseCwd = args.cwd || fallbackCwd
    const targetNodeId =
      resolveActiveConversationNode(vaultDir, {
        nodeId: args.nodeId || '',
        tabId: envTabId,
        workspaceId: fallbackWsId,
        cwd: baseCwd,
        agent: callerAgent
      }) ||
      fallbackNodeId ||
      '_global'

    const res = await bindFeishuUrlToContext(vaultDir, {
      nodeId: targetNodeId,
      url: args.url,
      customTitle: args.customTitle || '',
      autoPin: args.autoPin,
      checked: true
    })
    return {
      content: [
        {
          type: 'text',
          text: `已绑定飞书文档并缓存本地副本: [${targetNodeId}] ${res.title} (${res.url})`
        }
      ]
    }
  }

  if (name === 'convert_local_mds_to_feishu') {
    const res = await convertAllUnboundMdsToFeishu(vaultDir, {
      nodeId: args.nodeId || '_all',
      onlySelected: Boolean(args.onlySelected)
    })
    const lines = res.createdDocs.map(
      (d) => `- [${d.nodeId}] ${d.title}: ${d.url}`
    )
    return {
      content: [
        {
          type: 'text',
          text:
            res.convertedCount === 0
              ? '所有目标 Markdown 卡片均已绑定飞书文档，无需重复转换。'
              : `已成功将 ${res.convertedCount} 张本地 Markdown 卡片转为飞书云文档并绑定：\n${lines.join('\n')}`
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

  if (name === 'spawn_subagent_task') {
    const parentSessionId = args.parentNodeId && !isDirectSid(resolvedSid) ? (args.parentSessionId ? resolvedSid : '') : sessionFrom(envTabId) ||
      (standalone ? '' : sessionFrom(resolveActiveConversationNode(vaultDir,{workspaceId:fallbackWsId,cwd:workDir,agent:callerAgent})))
    const res = await requestMindflow('mindflow.spawnSubagent', {
      ...(args.runtime || isDirectSid(parentSessionId) ? {runtime:args.runtime || 'direct'} : {}),
      modelQuery: args.model || '',
      ...(args.effort!==undefined && {effort:args.effort}),
      title: args.title,
      prompt: args.prompt,
      ...(args.duty && {duty:args.duty}),
      planSummary: args.planSummary || '',
      parentNodeId:args.parentNodeId || '',
      parentSessionId,
      workDir:args.cwd || process.env.CONTEXT_DOCK_WORKDIR || (parentSessionId || args.parentNodeId ? '' : fallbackCwd),
      host: args.host || ''
    })
    return {
      content: [
        {
          type: 'text',
          text: [
            `已在 MindFlow 画布引出子代理分支并启动执行：`,
            `- 子代理模型: ${res.modelLabel} (${res.agent}::${res.model})`,
            `- 子节点标题: ${args.title}`,
            `- 运行设备: ${res.host}`,
            `- MindFlow 会话 ID: ${res.orcaSessionId || '(已派发)'}`,
            `- 画布节点 ID: ${res.childNodeId} (父节点: ${res.parentNodeId || '根节点'})`
          ].join('\n')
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
            'ContextDock manages the user’s active Global and Project contexts, task outputs, and MindFlow sub-agent branches. Before starting work in a workspace, call `get_active_context` once to load the user’s selected Markdown rules and reference files. When the user asks you to plan first and then delegate execution to another model/sub-agent (e.g. `astra6.3`), call `spawn_subagent_task` to automatically branch a child sub-agent node on MindFlow and launch it. When completing deliverables, call `record_task_output` to archive your summary and output file paths.'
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
        tabId: extractEnvSessionTabId(),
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
