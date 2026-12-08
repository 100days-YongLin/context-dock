import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import * as workerMain from './worker'

let tempVaultDir = ''

afterEach(() => {
  if (tempVaultDir && fs.existsSync(tempVaultDir)) {
    fs.rmSync(tempVaultDir, { recursive: true, force: true })
  }
  delete process.env.CONTEXT_DOCK_VAULT
})

test('syncs Orca projects, injects launch hook env, and handles context actions', async () => {
  tempVaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'contextdock-test-'))
  process.env.CONTEXT_DOCK_VAULT = tempVaultDir

  const host = mockHost({
    capabilities: [
      'storage:own',
      'workspace:read',
      'workspace:write',
      'agent:launch',
      'notifications:show'
    ],
    results: {
      'project.list': {
        projects: [
          {
            id: 'repo:phd',
            name: '博士开题 - PhD Proposal',
            kind: 'folder',
            hostId: 'local',
            path: '/Users/chenyonglin/ResearchWork/260911 PhD开题'
          }
        ],
        truncated: false
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws:phd',
            kind: 'folder',
            name: '科研 · PhD 开题',
            projectId: 'repo:phd',
            path: '/Users/chenyonglin/ResearchWork/260911 PhD开题',
            branch: null,
            hostId: 'local'
          }
        ],
        truncated: false
      }
    }
  })

  const worker = await mountWorker(workerMain, { host })
  const snap = await worker.request('hub.getSnapshot', { syncHost: true })
  assert.ok(snap.nodes.some((n) => n.id === '_global'))
  assert.ok(snap.nodes.some((n) => n.id === '博士开题 - PhD Proposal'))

  // Create a 2nd-level sub-node "插图绘制" and add a Markdown rule
  await worker.request('hub.action', {
    name: 'node.create',
    input: { parentNodeId: '博士开题 - PhD Proposal', title: '插图绘制' }
  })
  const afterMd = (await worker.request('hub.action', {
    name: 'context.upsertMd',
    input: {
      nodeId: '博士开题 - PhD Proposal/插图绘制',
      title: '双栏科研配色规范',
      content: '# 配色要求\n- 蓝灰主色调，9pt 无衬线字'
    }
  })) as { selectedItems: { title: string }[] }
  assert.ok(afterMd.selectedItems.some((i) => i.title === '双栏科研配色规范'))

  // Verify agent.launch.before hook silently injects ContextDock env vars for local workspaces
  const hookRes = await worker.hooks.fire('agent.launch.before', {
    agent: 'codex',
    workspaceId: 'ws:phd',
    workspaceKind: 'folder',
    command: 'codex',
    env: { EXISTING: '1' }
  })
  assert.equal(hookRes.kind, 'continue')
  if (hookRes.kind === 'continue') {
    assert.equal(hookRes.event.env.CONTEXT_DOCK_VAULT, tempVaultDir)
    assert.equal(hookRes.event.env.CONTEXT_DOCK_WORKSPACE_ID, 'ws:phd')
  }

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
