import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Checkbox,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  on,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Stack,
  Switch,
  Text,
  Textarea,
  Tree,
  update,
  type PanelContext,
  type TreeItem
} from 'orca'
import './protocol'
import type {
  ContextItemDto,
  OutputRunDto,
  VaultNodeDto,
  VaultSnapshotDto
} from './vault-core.mjs'

const snapshotAtom = atom<VaultSnapshotDto | null>(null)
const statusNoticeAtom = atom<string>('')
const composerModeAtom = atom<'none' | 'md' | 'feishu' | 'subnode'>('none')
const showTreePickerAtom = atom('showTreePickerV2', false, { persist: 'plugin' })
const expandedTreeKeysAtom = atom<string[]>('expandedTreeKeys', [], { persist: 'plugin' })

const mdTitleAtom = atom('draftMdTitle', '', { persist: 'plugin' })
const mdBodyAtom = atom('draftMdBody', '', { persist: 'plugin' })
const mdAutoPinAtom = atom<boolean>(false)
const feishuUrlAtom = atom<string>('')
const feishuBusyAtom = atom<boolean>(false)

const subNodeTitleAtom = atom<string>('')
const launchTargetAtom = atom('launchTarget', 'orca-antigravity', { persist: 'plugin' })
const taskPromptAtom = atom('draftTaskPrompt', '', { persist: 'plugin' })
const launchingAtom = atom<boolean>(false)

function ensureActiveParentExpanded(focusedId: string): void {
  if (!focusedId || focusedId === '_global') return
  const parts = focusedId.split('/')
  if (parts.length > 1) {
    const ancestors: string[] = []
    for (let i = 1; i < parts.length; i++) {
      ancestors.push(parts.slice(0, i).join('/'))
    }
    update(expandedTreeKeysAtom, (prev) => {
      const next = new Set(prev)
      for (const a of ancestors) next.add(a)
      return [...next]
    })
  }
}

function applySnap(next: unknown): void {
  if (next && typeof next === 'object' && 'nodes' in next) {
    const typed = next as VaultSnapshotDto
    set(snapshotAtom, typed)
    ensureActiveParentExpanded(typed.focusedNodeId)
  }
}

async function runAction(name: string, input: Record<string, unknown> = {}): Promise<unknown> {
  try {
    const out = await plugin.request('hub.action', { name, input })
    applySnap(out)
    return out
  } catch (err) {
    set(statusNoticeAtom, err instanceof Error ? err.message : String(err))
    return null
  }
}

function buildNestedTreeItems(nodes: VaultNodeDto[], dialogNodeId = ''): TreeItem[] {
  const byParent = new Map<string | null, VaultNodeDto[]>()
  const totalCheckedInSubtree = new Map<string, number>()

  for (const n of nodes) {
    const p = n.id === '_global' ? null : n.parentId
    const list = byParent.get(p) || []
    list.push(n)
    byParent.set(p, list)
  }

  function computeSubtreeChecked(node: VaultNodeDto): number {
    let sum = node.checkedCount
    for (const child of byParent.get(node.id) || []) {
      sum += computeSubtreeChecked(child)
    }
    totalCheckedInSubtree.set(node.id, sum)
    return sum
  }

  for (const root of byParent.get(null) || []) {
    computeSubtreeChecked(root)
  }

  function toTreeItem(node: VaultNodeDto): TreeItem {
    const childrenNodes = byParent.get(node.id) || []
    const children = childrenNodes.map(toTreeItem)
    const subtreeChecked = totalCheckedInSubtree.get(node.id) || 0
    const isExactDialog = Boolean(dialogNodeId) && node.id === dialogNodeId
    const containsDialog =
      Boolean(dialogNodeId) && !isExactDialog && dialogNodeId.startsWith(node.id + '/')

    const descParts: string[] = []
    if (isExactDialog) descParts.push('🎯 当前对话')
    else if (containsDialog) descParts.push('🎯')
    if (node.runningCount && node.runningCount > 0) {
      descParts.push(
        node.liveState === 'permission' ? '🟠 待确认' : `🟡 运行中 ${node.runningCount}`
      )
    }
    if (subtreeChecked > 0) descParts.push(`已勾 ${subtreeChecked}`)

    return {
      key: node.id,
      label: node.title,
      description: descParts.length > 0 ? descParts.join(' · ') : undefined,
      icon: node.id === '_global' ? 'globe' : children.length > 0 ? 'folder' : 'branch',
      children: children.length > 0 ? children : undefined
    }
  }

  return (byParent.get(null) || []).map(toTreeItem)
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('vault.changed', (snap) => {
      applySnap(snap)
    })
  )

  ctx.subscriptions.push(
    on('workspace.changed', ({ context }) => {
      if (!context) return
      void plugin.request('hub.getSnapshot').then((snap) => applySnap(snap))
    })
  )

  void plugin
    .request('hub.getSnapshot', { syncHost: true })
    .then((snap) => applySnap(snap))
    .catch((err) => set(statusNoticeAtom, String(err)))
}

export default function ContextDockPanel() {
  const snap = read(snapshotAtom)
  const notice = read(statusNoticeAtom)
  const composerMode = read(composerModeAtom)
  const showTreePicker = read(showTreePickerAtom)
  const expandedKeys = read(expandedTreeKeysAtom)
  const mdTitle = read(mdTitleAtom)
  const mdBody = read(mdBodyAtom)
  const mdPin = read(mdAutoPinAtom)
  const feishuUrl = read(feishuUrlAtom)
  const feishuBusy = read(feishuBusyAtom)
  const subTitle = read(subNodeTitleAtom)
  const launchTarget = read(launchTargetAtom)
  const taskPrompt = read(taskPromptAtom)
  const launching = read(launchingAtom)

  if (!snap) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading level={2}>ContextDock</Heading>
          <Badge tone="neutral">加载中</Badge>
        </Row>
        <Text muted size="xs">
          正在读取本地 ContextVault…
        </Text>
      </Stack>
    )
  }

  const activeNode =
    snap.nodes.find((n) => n.id === snap.focusedNodeId) || snap.nodes[0]
  const isGlobal = activeNode.id === '_global'
  const fd = snap.focusedDialog || null

  const agentBadgeLabel =
    fd?.agent === 'antigravity'
      ? 'Antigravity'
      : fd?.agent === 'codex'
        ? 'Codex'
        : fd?.agent === 'claude'
          ? 'Claude'
          : fd?.tabKind === 'terminal'
            ? '终端'
            : '会话'

  // 判断当前右侧浏览的节点是否就是中间聊天所在的项目（或其子模块）
  const isViewingDialogProject =
    Boolean(fd?.nodeId) &&
    fd?.nodeId !== '_global' &&
    (activeNode.id === fd.nodeId ||
      activeNode.id.startsWith(fd.nodeId + '/') ||
      fd.nodeId.startsWith(activeNode.id + '/'))

  // 聚合当前节点 + 所有下属子模块的上下文与产出文件（点击父项目时不再出现“0 项空白”的困惑！）
  const subtreeNodes = isGlobal
    ? [activeNode]
    : snap.nodes.filter(
        (n) => n.id === activeNode.id || n.id.startsWith(activeNode.id + '/')
      )

  const directChildren = isGlobal
    ? []
    : snap.nodes.filter((n) => n.parentId === activeNode.id)

  const aggregatedItems: Array<{ item: ContextItemDto; subLabel: string }> = []
  const aggregatedOutputs: Array<{ out: OutputRunDto; subLabel: string; workDir: string }> = []

  for (const n of subtreeNodes) {
    const relSub =
      n.id === activeNode.id ? '' : n.id.slice(activeNode.id.length + 1)
    for (const it of n.items) {
      aggregatedItems.push({ item: it, subLabel: relSub })
    }
    for (const out of n.outputs) {
      aggregatedOutputs.push({ out, subLabel: relSub, workDir: n.workDir })
    }
  }
  aggregatedOutputs.sort((a, b) => b.out.createdAt - a.out.createdAt)

  const unboundMdCount = aggregatedItems.filter(
    ({ item }) => item.kind === 'md' && !item.feishu?.url
  ).length
  const boundFeishuCount = snap.nodes.reduce(
    (acc, n) => acc + n.items.filter((i) => Boolean(i.feishu?.url)).length,
    0
  )

  const treeItems = buildNestedTreeItems(snap.nodes, fd?.nodeId || '')

  async function saveFeishuUrl(): Promise<void> {
    if (!feishuUrl.trim()) {
      set(statusNoticeAtom, '请粘贴飞书文档或知识库 (Wiki) 链接')
      return
    }
    set(feishuBusyAtom, true)
    set(statusNoticeAtom, '正在从飞书解析文档并缓存本地副本…')
    try {
      const res = (await plugin.request('hub.action', {
        name: 'feishu.addUrl',
        input: {
          nodeId: activeNode.id,
          url: feishuUrl.trim(),
          autoPin: isGlobal ? mdPin : undefined,
          checked: true
        }
      })) as { title: string; url: string; snapshot: VaultSnapshotDto }
      applySnap(res.snapshot)
      set(feishuUrlAtom, '')
      set(composerModeAtom, 'none')
      set(statusNoticeAtom, `☁️ 已绑定飞书文档「${res.title}」并缓存至本地`)
    } catch (err) {
      set(statusNoticeAtom, err instanceof Error ? err.message : String(err))
    } finally {
      set(feishuBusyAtom, false)
    }
  }

  async function convertOneToFeishu(key: string): Promise<void> {
    set(feishuBusyAtom, true)
    set(statusNoticeAtom, '正在将该本地 Markdown 上传创建为飞书云文档…')
    try {
      const res = (await plugin.request('hub.action', {
        name: 'feishu.convertOne',
        input: { key }
      })) as { title: string; url: string; snapshot: VaultSnapshotDto }
      applySnap(res.snapshot)
      set(statusNoticeAtom, `☁️ 已转为飞书云文档：${res.title}`)
    } catch (err) {
      set(statusNoticeAtom, err instanceof Error ? err.message : String(err))
    } finally {
      set(feishuBusyAtom, false)
    }
  }

  async function convertCurrentToFeishu(): Promise<void> {
    set(feishuBusyAtom, true)
    set(statusNoticeAtom, '正在批量将本地 Markdown 转为飞书云文档并建立绑定…')
    try {
      const res = (await plugin.request('hub.action', {
        name: 'feishu.convertAll',
        input: { nodeId: activeNode.id }
      })) as { convertedCount: number; snapshot: VaultSnapshotDto }
      applySnap(res.snapshot)
      set(
        statusNoticeAtom,
        `☁️ 已成功将 ${res.convertedCount} 张卡片转为飞书云文档（点卡片右侧链接图标即可在飞书编辑）`
      )
    } catch (err) {
      set(statusNoticeAtom, err instanceof Error ? err.message : String(err))
    } finally {
      set(feishuBusyAtom, false)
    }
  }

  async function checkFeishuUpdates(): Promise<void> {
    set(feishuBusyAtom, true)
    set(statusNoticeAtom, '正在检查飞书云文档版本变更…')
    try {
      const res = (await plugin.request('hub.action', {
        name: 'feishu.syncChanged',
        input: { force: false }
      })) as {
        checkedCount: number
        updatedCount: number
        updatedTitles: string[]
        snapshot: VaultSnapshotDto
      }
      applySnap(res.snapshot)
      if (res.updatedCount > 0) {
        set(
          statusNoticeAtom,
          `☁️ 检测到飞书变更，已拉取最新内容更新本地缓存：${res.updatedTitles.join('、')}`
        )
      } else {
        set(
          statusNoticeAtom,
          `☁️ 已检查飞书文档：内容无变更，直接使用本地最新缓存`
        )
      }
    } catch (err) {
      set(statusNoticeAtom, err instanceof Error ? err.message : String(err))
    } finally {
      set(feishuBusyAtom, false)
    }
  }

  async function saveNewMarkdown(): Promise<void> {
    if (!mdTitle.trim()) {
      set(statusNoticeAtom, '请填写 Markdown 上下文标题')
      return
    }
    await runAction('context.upsertMd', {
      nodeId: activeNode.id,
      title: mdTitle.trim(),
      content: mdBody,
      autoPin: isGlobal ? mdPin : undefined,
      checked: true
    })
    set(mdTitleAtom, '')
    set(mdBodyAtom, '')
    set(composerModeAtom, 'none')
    set(statusNoticeAtom, '已保存并自动勾选生效')
  }

  async function saveNewSubNode(): Promise<void> {
    if (!subTitle.trim()) {
      set(statusNoticeAtom, '请填写子模块名称')
      return
    }
    const parentId = isGlobal ? '' : activeNode.id
    await runAction('node.create', {
      parentNodeId: parentId,
      title: subTitle.trim()
    })
    set(subNodeTitleAtom, '')
    set(composerModeAtom, 'none')
    set(statusNoticeAtom, `已在「${activeNode.title}」下新建「${subTitle.trim()}」`)
  }

  async function handleLaunch(): Promise<void> {
    set(launchingAtom, true)
    set(statusNoticeAtom, '')
    try {
      const res = (await plugin.request('hub.action', {
        name: 'agent.launch',
        input: {
          nodeId: activeNode.id,
          target: launchTarget,
          prompt: taskPrompt
        }
      })) as { message?: string } | null
      set(statusNoticeAtom, res?.message || '已启动新会话')
    } catch (err) {
      set(statusNoticeAtom, err instanceof Error ? err.message : String(err))
    } finally {
      set(launchingAtom, false)
    }
  }

  async function triggerAiPopulate(
    scope: 'self' | 'group-children' = 'self'
  ): Promise<void> {
    const preferredAgent = launchTarget.includes('codex') ? 'codex' : 'antigravity'
    set(statusNoticeAtom, '正在派发 AI 扫描目录并自动提炼上下文…')
    try {
      const res = (await plugin.request('hub.action', {
        name: 'context.aiPopulate',
        input: {
          nodeId: activeNode.id,
          scope,
          agent: preferredAgent,
          focus: false
        }
      })) as { message?: string } | null
      set(statusNoticeAtom, res?.message || '已启动 AI 自动扫描填充')
    } catch (err) {
      set(statusNoticeAtom, err instanceof Error ? err.message : String(err))
    }
  }

  async function openFullView(): Promise<void> {
    try {
      const res = await plugin.request('hub.openFullDashboard')
      set(
        statusNoticeAtom,
        res.openedInOrcaTab
          ? '已在主区域打开全宽三栏总控台'
          : `全宽总控台已就绪: ${res.url}`
      )
    } catch (err) {
      set(statusNoticeAtom, err instanceof Error ? err.message : String(err))
    }
  }

  // 其他后台正在跑的工作区（排除当前正盯着看的窗口，避免重复啰嗦）
  const backgroundRunning = (snap.runningWorkspaces || []).filter(
    (rw) => rw.workspaceId !== fd?.workspaceId
  )

  return (
    <Stack gap="sm">
      {/* 顶栏 */}
      <Row justify="between" align="center">
        <Heading level={3}>ContextDock</Heading>
        <Row gap="xs" align="center">
          <Button size="xs" variant="outline" icon="layers" onPress={openFullView}>
            全宽三栏台
          </Button>
          <IconButton
            icon="refresh"
            label="同步项目与飞书变更"
            tooltip="同步 Orca 项目结构并检查飞书文档是否有更新"
            size="xs"
            variant="ghost"
            onPress={() => {
              void runAction('vault.syncOrca')
              if (boundFeishuCount > 0) void checkFeishuUpdates()
            }}
          />
        </Row>
      </Row>

      {notice ? (
        <Callout tone="accent" icon="info">
          <Row justify="between" align="center">
            <Text size="xs">{notice}</Text>
            <IconButton
              icon="close"
              label="关闭提示"
              size="xs"
              variant="ghost"
              onPress={() => set(statusNoticeAtom, '')}
            />
          </Row>
        </Callout>
      ) : null}

      {/* ================= 区域 1：当前中间对话框 & 它正在使用的上下文 ================= */}
      <Card
        title={fd ? `🎯 当前对话：${fd.tabTitle}` : '🎯 当前已生效上下文'}
        description={
          fd
            ? `所属项目：${fd.nodeBreadcrumb}`
            : '以下勾选的上下文对 Orca 内所有对话实时生效'
        }
      >
        <Stack gap="xs">
          {fd ? (
            <Row justify="between" align="center" wrap gap="xs">
              <Row gap="xs" align="center">
                <Badge tone="accent">{agentBadgeLabel}</Badge>
                {fd.state === 'working' ? (
                  <Badge tone="warning">生成中</Badge>
                ) : null}
              </Row>
              {!isViewingDialogProject && fd.nodeId && fd.nodeId !== '_global' ? (
                <Button
                  size="xs"
                  tone="accent"
                  variant="outline"
                  onPress={() => void runAction('node.focus', { nodeId: fd.nodeId })}
                >
                  切回此对话的项目
                </Button>
              ) : null}
            </Row>
          ) : null}

          <Box
            direction="column"
            gap="xs"
            padding="xs"
            border
            radius="sm"
            background="muted"
          >
            <Row justify="between" align="center">
              <Text size="xs" weight="semibold">
                {`✅ 已对此对话生效的上下文 (${snap.selectedItems.length} 项)`}
              </Text>
              {snap.selectedItems.length > 0 ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onPress={() =>
                    void runAction('context.clear', { keepGlobalPins: true })
                  }
                >
                  重置
                </Button>
              ) : null}
            </Row>

            {snap.selectedItems.length === 0 ? (
              <Text size="xs" muted>
                暂未勾选任何上下文，请在下方列表中打勾即可生效
              </Text>
            ) : (
              <Stack gap="none">
                {snap.selectedItems.map((sel) => {
                  const fullNode = snap.nodes.find((n) => n.id === sel.nodeId)
                  const fullIt = fullNode?.items.find((i) => i.key === sel.key)
                  const iconTag = fullIt?.feishu?.url
                    ? '☁️'
                    : sel.nodeId === '_global'
                      ? '🌐'
                      : '📁'
                  return (
                    <Row key={sel.key} justify="between" align="center" gap="xs">
                      <Text size="xs" truncate>
                        {`${iconTag} [${sel.nodeId === '_global' ? '全局' : sel.nodeTitle}] ${sel.title}`}
                      </Text>
                      <IconButton
                        icon="close"
                        label="取消勾选"
                        tooltip="从生效清单中移除"
                        size="xs"
                        variant="ghost"
                        onPress={() =>
                          void runAction('context.toggle', {
                            key: sel.key,
                            checked: false
                          })
                        }
                      />
                    </Row>
                  )
                })}
              </Stack>
            )}
          </Box>
        </Stack>
      </Card>

      {/* 后台其它正在跑的任务提醒（只有当别的项目在后台跑时才显示） */}
      {backgroundRunning.length > 0 ? (
        <Box
          direction="row"
          justify="between"
          align="center"
          wrap
          gap="xs"
          padding="xs"
          border="warning"
          radius="sm"
          background="warning"
        >
          <Text size="xs" weight="semibold" tone="warning">
            {`🟡 后台运行中 (${backgroundRunning.length}):`}
          </Text>
          <Row gap="xs" wrap>
            {backgroundRunning.map((rw) => (
              <Button
                key={rw.workspaceId}
                size="xs"
                variant="outline"
                tone="warning"
                onPress={() =>
                  void runAction('orca.openWorkspace', { workspaceId: rw.workspaceId })
                }
              >
                {rw.projectTitle}
              </Button>
            ))}
          </Row>
        </Box>
      ) : null}

      {/* ================= 区域 2：唯一一套项目切换器（默认收起成 1 行，彻底告别多层重复框！） ================= */}
      <Box direction="column" gap="xs" padding="xs" border radius="md" background="card">
        <Row justify="between" align="center" gap="xs">
          <Text size="xs" weight="semibold" truncate>
            {`📂 正在查看：${isGlobal ? '🌐 全局上下文' : activeNode.title}`}
          </Text>
          <Row gap="xs">
            {!isGlobal ? (
              <Button
                size="xs"
                variant="ghost"
                onPress={() => void runAction('node.focus', { nodeId: '_global' })}
              >
                🌐 全局
              </Button>
            ) : null}
            <Button
              size="xs"
              variant={showTreePicker ? 'solid' : 'outline'}
              icon="folder"
              onPress={() => set(showTreePickerAtom, !showTreePicker)}
            >
              {showTreePicker ? '收起目录 ▴' : '切换项目 ▾'}
            </Button>
          </Row>
        </Row>

        {/* 如果当前项目下有子切面（如 插图绘制 / 文章撰写），用一排直观的小按钮快速过滤，不用下拉框！ */}
        {!isGlobal && (directChildren.length > 0 || activeNode.depth >= 3) ? (
          <Row gap="xs" wrap align="center">
            {activeNode.depth >= 3 && activeNode.parentId ? (
              <Button
                size="xs"
                variant="outline"
                onPress={() =>
                  void runAction('node.focus', { nodeId: activeNode.parentId! })
                }
              >
                ⬅ 返回全部
              </Button>
            ) : null}
            {directChildren.slice(0, 6).map((ch) => (
              <Button
                key={ch.id}
                size="xs"
                variant="ghost"
                onPress={() => void runAction('node.focus', { nodeId: ch.id })}
              >
                {`🔹 ${ch.title}`}
              </Button>
            ))}
          </Row>
        ) : null}

        {/* 点「切换项目 ▾」才展开唯一的折叠树，选完自动收起！ */}
        {showTreePicker ? (
          <Box direction="column" gap="xs" padding="xs" border radius="sm" background="none">
            <Tree
              label="项目目录树"
              items={treeItems}
              selected={activeNode.id}
              expanded={expandedKeys}
              maxHeight="md"
              onSelect={({ key }) => {
                void runAction('node.focus', { nodeId: key })
                set(showTreePickerAtom, false)
              }}
              onToggle={({ key, expanded }) => {
                update(expandedTreeKeysAtom, (prev) => {
                  const s = new Set(prev)
                  if (expanded) s.add(key)
                  else s.delete(key)
                  return [...s]
                })
              }}
            />
          </Box>
        ) : null}
      </Box>

      {/* ================= 区域 3A：输入上下文卡片（自动汇总本级 + 下属所有子模块！） ================= */}
      <Card
        title={`输入上下文 (${aggregatedItems.length})`}
        description={
          directChildren.length > 0
            ? `已自动汇总「${activeNode.title}」及下属子模块的全部上下文，打勾即加入顶部生效清单`
            : '打勾即加入顶部生效清单，AI 对话自动读取'
        }
      >
        <Stack gap="xs">
          {/* 操作按钮直接放在上下文卡片内部顶栏，所见即所得 */}
          <Row justify="between" align="center" wrap gap="xs">
            <Row gap="xs" wrap>
              <Button
                size="xs"
                tone="accent"
                variant={composerMode === 'feishu' ? 'solid' : 'outline'}
                icon="link"
                onPress={() =>
                  set(composerModeAtom, composerMode === 'feishu' ? 'none' : 'feishu')
                }
              >
                飞书链接
              </Button>
              {!isGlobal ? (
                <Button
                  size="xs"
                  variant="outline"
                  icon="zap"
                  onPress={() => void triggerAiPopulate('self')}
                >
                  AI 填充
                </Button>
              ) : null}
              <Button
                size="xs"
                variant={composerMode === 'md' ? 'solid' : 'outline'}
                icon="add"
                onPress={() =>
                  set(composerModeAtom, composerMode === 'md' ? 'none' : 'md')
                }
              >
                文字
              </Button>
              <Button
                size="xs"
                variant="outline"
                icon="file"
                onPress={() =>
                  void runAction('context.addFile', {
                    nodeId: activeNode.id,
                    pickNative: true
                  })
                }
              >
                选文件
              </Button>
              {unboundMdCount > 0 ? (
                <Button
                  size="xs"
                  variant="ghost"
                  icon="cloud"
                  disabled={feishuBusy}
                  tooltip="将当前展示的本地 Markdown 卡片一键创建为飞书云文档并建立自动同步"
                  onPress={() => void convertCurrentToFeishu()}
                >
                  {`转飞书 (${unboundMdCount})`}
                </Button>
              ) : null}
              {boundFeishuCount > 0 ? (
                <Button
                  size="xs"
                  variant="ghost"
                  icon="refresh"
                  disabled={feishuBusy}
                  tooltip="检查飞书云端是否有修改，有修改则拉取最新内容覆盖本地缓存"
                  onPress={() => void checkFeishuUpdates()}
                >
                  查飞书更新
                </Button>
              ) : null}
              {!isGlobal ? (
                <Button
                  size="xs"
                  variant={composerMode === 'subnode' ? 'solid' : 'ghost'}
                  icon="branch"
                  onPress={() =>
                    set(composerModeAtom, composerMode === 'subnode' ? 'none' : 'subnode')
                  }
                >
                  新子模块
                </Button>
              ) : null}
            </Row>
          </Row>

          {/* 内联粘贴飞书 URL */}
          {composerMode === 'feishu' ? (
            <Box direction="column" gap="xs" padding="xs" border="accent" radius="sm" background="muted">
              <Input
                label="飞书链接"
                labelHidden
                value={feishuUrl}
                placeholder="粘贴飞书文档或 Wiki 链接 (https://...feishu.cn/docx/... 或 /wiki/...)"
                onChange={(v) => set(feishuUrlAtom, v)}
                onSubmit={() => void saveFeishuUrl()}
              />
              {isGlobal ? (
                <Switch
                  label="设为全局默认常驻"
                  checked={mdPin}
                  onChange={(c) => set(mdAutoPinAtom, c)}
                />
              ) : null}
              <Row justify="between" align="center">
                <Text size="xs" muted>
                  本地自动留存 Markdown 缓存，每次调用前自动检查飞书变更
                </Text>
                <Row gap="xs">
                  <Button
                    size="xs"
                    variant="ghost"
                    onPress={() => set(composerModeAtom, 'none')}
                  >
                    取消
                  </Button>
                  <Button
                    size="xs"
                    tone="accent"
                    disabled={feishuBusy}
                    onPress={saveFeishuUrl}
                  >
                    {feishuBusy ? '同步中…' : '绑定并拉取'}
                  </Button>
                </Row>
              </Row>
            </Box>
          ) : null}

          {/* 内联新建文字 */}
          {composerMode === 'md' ? (
            <Box direction="column" gap="xs" padding="xs" border radius="sm" background="muted">
              <Input
                label="标题"
                labelHidden
                value={mdTitle}
                placeholder={`新建到「${activeNode.title}」：输入标题`}
                onChange={(v) => set(mdTitleAtom, v)}
              />
              <Textarea
                label="内容"
                labelHidden
                rows={4}
                value={mdBody}
                placeholder="输入 Markdown 规范内容…"
                onChange={(v) => set(mdBodyAtom, v)}
              />
              {isGlobal ? (
                <Switch
                  label="设为全局默认常驻"
                  checked={mdPin}
                  onChange={(c) => set(mdAutoPinAtom, c)}
                />
              ) : null}
              <Row justify="end" gap="xs">
                <Button
                  size="xs"
                  variant="ghost"
                  onPress={() => set(composerModeAtom, 'none')}
                >
                  取消
                </Button>
                <Button size="xs" tone="accent" onPress={saveNewMarkdown}>
                  保存并勾选
                </Button>
              </Row>
            </Box>
          ) : null}

          {/* 内联新建子模块 */}
          {composerMode === 'subnode' ? (
            <Box direction="column" gap="xs" padding="xs" border radius="sm" background="muted">
              <Input
                label="子模块名称"
                labelHidden
                value={subTitle}
                placeholder={`在「${activeNode.title}」下新建子分类（如：实验分析）`}
                onChange={(v) => set(subNodeTitleAtom, v)}
                onSubmit={() => void saveNewSubNode()}
              />
              <Row justify="end" gap="xs">
                <Button
                  size="xs"
                  variant="ghost"
                  onPress={() => set(composerModeAtom, 'none')}
                >
                  取消
                </Button>
                <Button size="xs" tone="accent" onPress={saveNewSubNode}>
                  创建
                </Button>
              </Row>
            </Box>
          ) : null}

          {aggregatedItems.length === 0 ? (
            <EmptyState
              icon="lightbulb"
              title="该项目下还没有上下文卡片"
              description="点上方「AI 自动填充」让 AI 扫描目录自动生成，或在聊天框让 AI 帮你存入"
            >
              {!isGlobal && activeNode.kind === 'group' && directChildren.length > 0 ? (
                <Button
                  size="xs"
                  variant="outline"
                  icon="layers"
                  onPress={() => void triggerAiPopulate('group-children')}
                >
                  {`AI 批量扫描填充本组 ${directChildren.length} 个项目`}
                </Button>
              ) : null}
            </EmptyState>
          ) : (
            <Stack gap="xs">
              {aggregatedItems.map(({ item: it, subLabel }) => {
                const prefixTag = subLabel ? `[${subLabel}] ` : ''
                const hasFeishu = Boolean(it.feishu?.url)
                const itemIcon = hasFeishu ? '☁️' : it.kind === 'md' ? '📝' : '📄'
                const feishuBadge = hasFeishu ? ' [飞书]' : ''
                return (
                  <Box
                    key={it.key}
                    direction="column"
                    gap="none"
                    padding="xs"
                    border={it.checked ? 'accent' : true}
                    radius="sm"
                    background={it.checked ? 'card' : 'none'}
                  >
                    <Row justify="between" align="start" gap="xs">
                      <Checkbox
                        label={`${itemIcon} ${prefixTag}${it.title}${feishuBadge}${it.autoPin ? ' [常驻]' : ''}`}
                        description={it.preview}
                        checked={it.checked}
                        onChange={(checked) =>
                          void runAction('context.toggle', { key: it.key, checked })
                        }
                      />
                      <Row gap="none" align="center">
                        {isGlobal ? (
                          <IconButton
                            icon="star"
                            label="切换常驻"
                            tooltip={it.autoPin ? '取消全局默认常驻' : '设为全局默认常驻'}
                            size="xs"
                            tone={it.autoPin ? 'accent' : 'neutral'}
                            variant="ghost"
                            onPress={() =>
                              void runAction('context.togglePin', { key: it.key })
                            }
                          />
                        ) : null}
                        {it.kind === 'md' && !hasFeishu ? (
                          <IconButton
                            icon="cloud"
                            label="转为飞书文档"
                            tooltip="将此本地 Markdown 一键创建为飞书云文档并绑定自动同步"
                            size="xs"
                            variant="ghost"
                            disabled={feishuBusy}
                            onPress={() => void convertOneToFeishu(it.key)}
                          />
                        ) : null}
                        {hasFeishu ? (
                          <IconButton
                            icon="link"
                            label="在飞书中打开编辑"
                            tooltip={`在飞书中管理此文档 (${it.feishu!.url})`}
                            size="xs"
                            tone="accent"
                            variant="ghost"
                            onPress={() =>
                              void runAction('feishu.openUrl', { url: it.feishu!.url })
                            }
                          />
                        ) : (
                          <IconButton
                            icon="open-external"
                            label="在 Orca 打开"
                            tooltip="在 Orca 标签页中打开查看或编辑原文"
                            size="xs"
                            variant="ghost"
                            onPress={() =>
                              void runAction('file.open', {
                                filePath: it.filePath,
                                mode: 'orca',
                                workDir: activeNode.workDir
                              })
                            }
                          />
                        )}
                        <IconButton
                          icon="delete"
                          label="移除"
                          tooltip="删除此上下文"
                          size="xs"
                          variant="ghost"
                          onPress={() =>
                            void runAction('context.delete', { key: it.key })
                          }
                        />
                      </Row>
                    </Row>
                  </Box>
                )
              })}
            </Stack>
          )}
        </Stack>
      </Card>

      {/* ================= 区域 3B：产出文件与工作结果（同样自动汇总子模块产出！） ================= */}
      {!isGlobal ? (
        <Card
          title={`产出文件与结果 (${aggregatedOutputs.length})`}
          description="点「打开」查看文件或报告；打勾即可作为下一轮输入上下文"
        >
          {aggregatedOutputs.length === 0 ? (
            <EmptyState
              icon="package"
              title="暂无产出归档"
              description="AI 完成任务后会自动把结果摘要与产出文件归档到这里"
            />
          ) : (
            <Stack gap="xs">
              {aggregatedOutputs.slice(0, 10).map(({ out, subLabel, workDir }) => (
                <Box
                  key={`${out.nodeId}::${out.id}`}
                  direction="column"
                  gap="xs"
                  padding="xs"
                  border
                  radius="sm"
                  background="muted"
                >
                  <Row justify="between" align="center" wrap>
                    <Text weight="semibold" size="xs">
                      {`✅ ${subLabel ? `[${subLabel}] ` : ''}${out.title}`}
                    </Text>
                    <Row gap="xs" align="center">
                      <Badge tone="neutral">{out.agent}</Badge>
                      <RelativeTime at={out.createdAt} muted />
                    </Row>
                  </Row>
                  <Text size="xs" muted>
                    {out.summary}
                  </Text>
                  {out.files.length > 0 ? (
                    <Stack gap="none">
                      {out.files.map((f) => (
                        <Row key={f.key} justify="between" align="center" gap="xs">
                          <Checkbox
                            label={`📄 ${f.name}`}
                            checked={f.checked}
                            onChange={(checked) =>
                              void runAction('context.toggle', { key: f.key, checked })
                            }
                          />
                          <Button
                            size="xs"
                            variant="ghost"
                            onPress={() =>
                              void runAction('file.open', {
                                filePath: f.filePath,
                                mode: 'orca',
                                workDir
                              })
                            }
                          >
                            打开
                          </Button>
                        </Row>
                      ))}
                    </Stack>
                  ) : null}
                </Box>
              ))}
            </Stack>
          )}
        </Card>
      ) : null}

      {/* 底部：默认收起的新开会话发射抽屉（平时直接在现有窗口聊，不占屏幕！） */}
      <Collapsible title="🚀 用已选上下文新开会话 (可选)" defaultOpen={false}>
        <Stack gap="xs">
          <Select
            label="启动客户端"
            labelHidden
            value={launchTarget}
            options={[
              { value: 'orca-antigravity', label: '🐋 Orca · Antigravity (文档/调研)' },
              { value: 'orca-codex', label: '🐋 Orca · Codex (代码/测试)' },
              { value: 'codex-app', label: '🖥 Codex 桌面 App (屏幕操控)' },
              { value: 'orca-bg-codex', label: '⚡ Orca 后台会话 (不切焦点)' }
            ]}
            onChange={(v) => set(launchTargetAtom, v)}
          />
          <Textarea
            label="任务指令"
            labelHidden
            rows={2}
            value={taskPrompt}
            placeholder="可选一句话任务…"
            onChange={(v) => set(taskPromptAtom, v)}
          />
          <Button
            tone="accent"
            icon="rocket"
            disabled={launching}
            onPress={handleLaunch}
          >
            {launching ? '正在启动…' : '一键启动新会话'}
          </Button>
        </Stack>
      </Collapsible>
    </Stack>
  )
}
