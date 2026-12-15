import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from './panel'
import type { VaultSnapshotDto } from './vault-core.mjs'

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

const sampleSnapshot: VaultSnapshotDto = {
  vaultDir: '/tmp/ContextVault',
  displayVaultDir: '/tmp/ContextVault',
  entryFilePath: '/tmp/ContextVault/ContextDock.contextdock',
  focusedNodeId: '博士开题/文章撰写',
  dashboardPort: null,
  feishuRootFolder: { token: 'fixture', url: 'https://example.invalid/wiki/demo' },
  workspaceNodeMap: {},
  nodes: [
    {
      id: '_global',
      title: '全局上下文',
      kind: 'global',
      workDir: '',
      displayWorkDir: '',
      orcaProjectId: '',
      orcaWorkspaceId: '',
      defaultTarget: 'orca-antigravity',
      autoPins: ['01-中文精炼沟通偏好.md'],
      nodeDir: '/tmp/ContextVault/_global',
      depth: 0,
      parentId: null,
      checkedCount: 1,
      items: [
        {
          key: 'md::_global::01-中文精炼沟通偏好.md',
          nodeId: '_global',
          nodeTitle: '全局上下文',
          kind: 'md',
          title: '01-中文精炼沟通偏好',
          fileName: '01-中文精炼沟通偏好.md',
          filePath: '/tmp/ContextVault/_global/context/01-中文精炼沟通偏好.md',
          displayPath: '/tmp/ContextVault/_global/context/01-中文精炼沟通偏好.md',
          preview: '始终使用简体中文回答',
          autoPin: true,
          checked: true,
          updatedAt: 1
        }
      ],
      outputs: []
    },
    {
      id: '博士开题',
      title: '博士开题',
      kind: 'project',
      workDir: '/Users/chenyonglin/ResearchWork/260911 PhD开题',
      displayWorkDir: '~/ResearchWork/260911 PhD开题',
      orcaProjectId: 'repo:phd',
      orcaWorkspaceId: '',
      defaultTarget: 'orca-antigravity',
      autoPins: [],
      nodeDir: '/tmp/ContextVault/projects/博士开题',
      depth: 1,
      parentId: null,
      checkedCount: 0,
      items: [],
      outputs: []
    },
    {
      id: '博士开题/文章撰写',
      title: '文章撰写',
      kind: 'subnode',
      workDir: '/Users/chenyonglin/ResearchWork/260911 PhD开题',
      displayWorkDir: '~/ResearchWork/260911 PhD开题',
      orcaProjectId: 'repo:phd',
      orcaWorkspaceId: 'ws:phd',
      defaultTarget: 'orca-antigravity',
      autoPins: [],
      nodeDir: '/tmp/ContextVault/projects/博士开题/文章撰写',
      depth: 2,
      parentId: '博士开题',
      checkedCount: 2,
      items: [
        {
          key: 'md::博士开题/文章撰写::章节论证规范.md',
          nodeId: '博士开题/文章撰写',
          nodeTitle: '文章撰写',
          kind: 'md',
          title: '章节论证规范',
          fileName: '章节论证规范.md',
          filePath: '/tmp/ContextVault/projects/博士开题/文章撰写/context/章节论证规范.md',
          displayPath: '/tmp/ContextVault/projects/博士开题/文章撰写/context/章节论证规范.md',
          preview: '先给形式化定义再给直观解释',
          autoPin: false,
          checked: true,
          updatedAt: 1
        }
      ],
      outputs: [
        {
          id: '20261208_符号统一',
          nodeId: '博士开题/文章撰写',
          title: '梳理第二章符号一致性',
          agent: 'Antigravity',
          status: 'completed',
          summary: '已修正 4 处下标冲突并产出对照表',
          createdAt: 1796700000000,
          runDir: '/tmp/ContextVault/projects/博士开题/文章撰写/outputs/20261208_符号统一',
          resultMdPath: '/tmp/ContextVault/projects/博士开题/文章撰写/outputs/20261208_符号统一/result.md',
          briefMdPath: null,
          files: [
            {
              key: 'out::博士开题/文章撰写::20261208_符号统一::符号对照表.md',
              name: '符号对照表.md',
              filePath: '/tmp/符号对照表.md',
              displayPath: '/tmp/符号对照表.md',
              exists: true,
              checked: true
            }
          ]
        }
      ]
    }
  ],
  selectedItems: [
    {
      key: 'md::_global::01-中文精炼沟通偏好.md',
      nodeId: '_global',
      nodeTitle: '全局上下文',
      kind: 'md',
      title: '01-中文精炼沟通偏好',
      filePath: '/tmp/01.md',
      displayPath: '/tmp/01.md',
      autoPin: true
    },
    {
      key: 'md::博士开题/文章撰写::章节论证规范.md',
      nodeId: '博士开题/文章撰写',
      nodeTitle: '文章撰写',
      kind: 'md',
      title: '章节论证规范',
      filePath: '/tmp/02.md',
      displayPath: '/tmp/02.md',
      autoPin: false
    }
  ]
}

test('renders upper input contexts and lower output files cleanly', async () => {
  let toggledKey = ''
  const host = mockHost({
    capabilities: ['storage:own', 'workspace:read'],
    requests: {
      'hub.getSnapshot': () => sampleSnapshot,
      'hub.action': (req: unknown) => {
        const typed = req as { name: string; input?: { key?: string } }
        if (typed.name === 'context.toggle' && typed.input?.key) {
          toggledKey = typed.input.key
        }
        return sampleSnapshot
      }
    }
  })

  panel = await mount(panelModule, { host })
  assert.ok(!panel.find({ text: /^ContextDock$/ }))
  assert.ok(panel.find({ text: /多线程画布/ }))
  assert.ok(panel.find({ text: /飞书库/ }))
  assert.ok(panel.find({ label: /^同步$/ }))
  assert.ok(panel.find({ text: /本对话/ }))
  assert.ok(panel.find({ text: /全局生效/ }))

  // 产出归档默认收起为 1 行，点击展开后即可查看并勾选产出文件
  await panel.toggle({ label: /产出归档/ })
  assert.ok(panel.find({ text: /梳理第二章符号一致性/ }))

  await panel.toggle({ label: /符号对照表\.md/ })
  assert.equal(toggledKey, 'out::博士开题/文章撰写::20261208_符号统一::符号对照表.md')
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})
