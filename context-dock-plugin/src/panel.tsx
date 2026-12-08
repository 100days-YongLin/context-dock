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
  Separator,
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
import type { VaultNodeDto, VaultSnapshotDto } from './vault-core.mjs'

const snapshotAtom = atom<VaultSnapshotDto | null>(null)
const statusNoticeAtom = atom<string>('')
const composerModeAtom = atom<'none' | 'md' | 'subnode'>('none')
const showTreeAtom = atom('showTreeOverview', false, { persist: 'plugin' })
const expandedTreeKeysAtom = atom<string[]>('expandedTreeKeys', [], { persist: 'plugin' })

const mdTitleAtom = atom('draftMdTitle', '', { persist: 'plugin' })
const mdBodyAtom = atom('draftMdBody', '', { persist: 'plugin' })
const mdAutoPinAtom = atom<boolean>(false)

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

function buildNestedTreeItems(
  nodes: VaultNodeDto[],
  dialogNodeId = ''
): TreeItem[] {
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
    const isFocusedDialogTarget =
      Boolean(dialogNodeId) &&
      (node.id === dialogNodeId || dialogNodeId.startsWith(node.id + '/'))
    const descParts: string[] = []
    if (node.id === dialogNodeId) {
      descParts.push('🎯 当前对话')
    } else if (isFocusedDialogTarget) {
      descParts.push('🎯 含当前对话')
    }
    if (node.runningCount && node.runningCount > 0) {
      descParts.push(
        node.liveState === 'permission' ? `🟠 待确认 ${node.runningCount}` : `🟡 运行中 ${node.runningCount}`
      )
    }
    if (children.length > 0) descParts.push(`${children.length} 子项`)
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
  const showTree = read(showTreeAtom)
  const expandedKeys = read(expandedTreeKeysAtom)
  const mdTitle = read(mdTitleAtom)
  const mdBody = read(mdBodyAtom)
  const mdPin = read(mdAutoPinAtom)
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
          正在读取本地 ContextVault 与 Orca 项目目录树…
        </Text>
      </Stack>
    )
  }

  const activeNode =
    snap.nodes.find((n) => n.id === snap.focusedNodeId) || snap.nodes[0]
  const isGlobal = activeNode.id === '_global'

  // 解析当前路径层级: depth 1 (大分组/顶层) -> depth 2 (组内项目) -> depth 3+ (项目细分模块)
  const pathParts = isGlobal ? [] : activeNode.id.split('/')
  const level1Id = isGlobal ? '_global' : pathParts[0]
  const level2Id = pathParts.length >= 2 ? `${pathParts[0]}/${pathParts[1]}` : ''

  const level1Nodes = snap.nodes.filter((n) => n.id === '_global' || n.depth === 1)
  const level1NodeObj = snap.nodes.find((n) => n.id === level1Id)

  const level1Options = level1Nodes.map((root) => {
    if (root.id === '_global') {
      const suffix = root.checkedCount > 0 ? ` · 已勾 ${root.checkedCount}` : ''
      return { value: '_global', label: `🌐 全局上下文${suffix}` }
    }
    const directChildren = snap.nodes.filter((n) => n.parentId === root.id)
    const descendants = snap.nodes.filter(
      (n) => n.id === root.id || n.id.startsWith(root.id + '/')
    )
    const totalChecked = descendants.reduce((acc, n) => acc + n.checkedCount, 0)
    const metaTags: string[] = []
    if (root.runningCount && root.runningCount > 0) {
      metaTags.push(root.liveState === 'permission' ? '待确认' : `运行中 ${root.runningCount}`)
    }
    if (directChildren.length > 0) {
      metaTags.push(
        root.kind === 'group' ? `${directChildren.length} 项目` : `${directChildren.length} 子级`
      )
    }
    if (totalChecked > 0) metaTags.push(`已勾 ${totalChecked}`)
    const suffix = metaTags.length > 0 ? ` (${metaTags.join(' · ')})` : ''
    const statusIcon =
      root.runningCount && root.runningCount > 0
        ? root.liveState === 'permission'
          ? '🟠 '
          : '🟡 '
        : root.kind === 'group'
          ? '🗂 '
          : '📁 '
    return {
      value: root.id,
      label: `${statusIcon}${root.title}${suffix}`
    }
  })

  // 第 2 级：当前大组下的项目列表
  const level2Nodes = isGlobal
    ? []
    : snap.nodes.filter((n) => n.parentId === level1Id)

  const level2Options =
    !isGlobal && level1NodeObj && level2Nodes.length > 0
      ? [
          {
            value: level1NodeObj.id,
            label: `📌 [本组公共级] ${level1NodeObj.title}${level1NodeObj.checkedCount > 0 ? ` · 已勾 ${level1NodeObj.checkedCount}` : ''}`
          },
          ...level2Nodes.map((proj) => {
            const projDescendants = snap.nodes.filter(
              (n) => n.id === proj.id || n.id.startsWith(proj.id + '/')
            )
            const subCount = projDescendants.length - 1
            const projChecked = projDescendants.reduce((a, b) => a + b.checkedCount, 0)
            const runIcon = proj.runningCount && proj.runningCount > 0 ? '🟡 ' : '📁 '
            const tags: string[] = []
            if (proj.runningCount && proj.runningCount > 0) tags.push('运行中')
            if (subCount > 0) tags.push(`${subCount} 子模块`)
            if (projChecked > 0) tags.push(`已勾 ${projChecked}`)
            return {
              value: proj.id,
              label: `${runIcon}${proj.title}${tags.length ? ` (${tags.join(' · ')})` : ''}`
            }
          })
        ]
      : []

  // 第 3 级：仅当选中的具体项目下面建了自定义子模块（如 插图绘制 / 文章撰写）时才显示！
  const level2NodeObj = level2Id ? snap.nodes.find((n) => n.id === level2Id) : null
  const level3Nodes = level2Id
    ? snap.nodes.filter((n) => n.id.startsWith(level2Id + '/'))
    : []

  const level3Options =
    level2NodeObj && level3Nodes.length > 0
      ? [
          {
            value: level2NodeObj.id,
            label: `📌 [项目公共级] ${level2NodeObj.title}${level2NodeObj.checkedCount > 0 ? ` · 已勾 ${level2NodeObj.checkedCount}` : ''}`
          },
          ...level3Nodes.map((sub) => {
            const relDepth = Math.max(0, sub.depth - 3)
            const prefix = relDepth > 0 ? `${'  '.repeat(relDepth)}↳ ` : '🔹 '
            const checkedTag = sub.checkedCount > 0 ? ` · 已勾 ${sub.checkedCount}` : ''
            return {
              value: sub.id,
              label: `${prefix}${sub.title}${checkedTag}`
            }
          })
        ]
      : []

  const fd = snap.focusedDialog || null
  const treeItems = buildNestedTreeItems(snap.nodes, fd?.nodeId || '')

  const agentBadgeLabel =
    fd?.agent === 'antigravity'
      ? 'Antigravity'
      : fd?.agent === 'codex'
        ? 'Codex'
        : fd?.agent === 'claude'
          ? 'Claude'
          : fd?.tabKind === 'terminal'
            ? '终端'
            : fd?.tabKind === 'file'
              ? '文件'
              : fd?.tabKind === 'browser'
                ? '浏览器'
                : '会话'

  const isAlignedWithDialog =
    Boolean(fd?.nodeId) &&
    fd?.nodeId !== '_global' &&
    (activeNode.id === fd.nodeId || activeNode.id.startsWith(fd.nodeId + '/'))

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
    set(statusNoticeAtom, '已保存并勾选该 Markdown 上下文')
  }

  async function saveNewSubNode(): Promise<void> {
    if (!subTitle.trim()) {
      set(statusNoticeAtom, '请填写子层级或项目名称')
      return
    }
    const parentId = isGlobal ? '' : activeNode.id
    await runAction('node.create', {
      parentNodeId: parentId,
      title: subTitle.trim()
    })
    set(subNodeTitleAtom, '')
    set(composerModeAtom, 'none')
    set(statusNoticeAtom, `已在「${activeNode.title}」下创建「${subTitle.trim()}」`)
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
      set(statusNoticeAtom, res?.message || '已启动客户端会话')
    } catch (err) {
      set(statusNoticeAtom, err instanceof Error ? err.message : String(err))
    } finally {
      set(launchingAtom, false)
    }
  }

  async function triggerAiPopulate(
    scope: 'self' | 'group-children' = 'self',
    focus = false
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
          focus
        }
      })) as { message?: string } | null
      set(
        statusNoticeAtom,
        res?.message || '已启动 AI 自动扫描填充，完成后上下文将实时显示在下方！'
      )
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
          ? '已在 Orca 主区域打开全宽三栏总控台'
          : `全宽总控台已就绪: ${res.url}`
      )
    } catch (err) {
      set(statusNoticeAtom, err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <Stack gap="sm">
      {/* 顶部栏：状态 + 一键展开全宽三栏总控台 */}
      <Row justify="between" align="center" wrap>
        <Row gap="xs" align="center">
          <Heading level={3}>ContextDock</Heading>
          <Badge tone="accent">{`已激活 ${snap.selectedItems.length}`}</Badge>
        </Row>
        <Row gap="xs" align="center">
          <Button size="xs" variant="outline" icon="layers" onPress={openFullView}>
            全宽三栏台
          </Button>
          <IconButton
            icon="refresh"
            label="同步 Orca 项目"
            tooltip="从 Orca 左栏同步项目与工作区树"
            size="xs"
            variant="ghost"
            onPress={() => void runAction('vault.syncOrca')}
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

      {/* 当前焦点对话框实时镜像卡：一眼看清中间正在聊哪个窗口、属于哪个项目 */}
      {fd ? (
        <Box
          direction="column"
          gap="xs"
          padding="xs"
          border={isAlignedWithDialog ? 'accent' : true}
          radius="md"
          background="card"
        >
          <Row justify="between" align="center" wrap gap="xs">
            <Row gap="xs" align="center">
              <Text size="xs" weight="semibold" tone="accent">
                🎯 当前对话框焦点
              </Text>
              <Badge tone="accent">{agentBadgeLabel}</Badge>
              {fd.state === 'working' ? (
                <Badge tone="warning">生成中</Badge>
              ) : fd.state === 'permission' ? (
                <Badge tone="danger">待确认</Badge>
              ) : null}
            </Row>
            {isAlignedWithDialog ? (
              <Badge tone="success">✓ 已对齐</Badge>
            ) : fd.nodeId && fd.nodeId !== '_global' ? (
              <Button
                size="xs"
                variant="outline"
                tone="accent"
                onPress={() => void runAction('node.focus', { nodeId: fd.nodeId })}
              >
                定位回此项目
              </Button>
            ) : null}
          </Row>

          <Text size="sm" weight="semibold" truncate>
            {`💬 ${fd.tabTitle}`}
          </Text>

          <Row justify="between" align="center" wrap gap="xs">
            <Text size="xs" muted truncate>
              {`📂 ${fd.nodeBreadcrumb}${fd.branch ? ` (${fd.branch})` : ''}`}
            </Text>
            {fd.totalTabs > 1 ? (
              <Text size="xs" muted>
                {`共 ${fd.totalTabs} 个标签`}
              </Text>
            ) : null}
          </Row>
        </Box>
      ) : null}

      {/* 全局运行态冒泡概览：折叠时也能一眼看到哪个父项目正在跑任务并一键跳转 */}
      {snap.runningWorkspaces && snap.runningWorkspaces.length > 0 ? (
        <Box
          direction="column"
          gap="xs"
          padding="xs"
          border="warning"
          radius="md"
          background="warning"
        >
          <Row justify="between" align="center">
            <Text size="xs" weight="semibold" tone="warning">
              {`🟡 正在运行 (${snap.runningWorkspaces.length})`}
            </Text>
            <Text size="xs" muted>
              点击直达工作区
            </Text>
          </Row>
          <Row gap="xs" wrap>
            {snap.runningWorkspaces.map((rw) => (
              <Button
                key={rw.workspaceId}
                size="xs"
                variant="outline"
                tone="warning"
                icon="activity"
                onPress={() =>
                  void runAction('orca.openWorkspace', { workspaceId: rw.workspaceId })
                }
              >
                {rw.projectTitle === rw.name
                  ? rw.projectTitle
                  : `${rw.projectTitle} / ${rw.name}`}
              </Button>
            ))}
          </Row>
        </Box>
      ) : null}

      {/* 清晰分级导航器（与 Orca 左栏 5 个顶层大组 1:1 对齐） + 可折叠原生目录树 */}
      <Box direction="column" gap="xs" padding="sm" border radius="md" background="card">
        <Row justify="between" align="center">
          <Text size="xs" weight="semibold" muted>
            {level1NodeObj?.kind === 'group' ? '1. 顶层项目分组 (5 组)' : '1. 顶层分组 / 项目'}
          </Text>
          <Button
            size="xs"
            variant={showTree ? 'solid' : 'ghost'}
            icon="folder"
            onPress={() => set(showTreeAtom, !showTree)}
          >
            {showTree ? '收起树视图' : '折叠树视图'}
          </Button>
        </Row>

        <Select
          label="顶层分组"
          labelHidden
          value={level1Id}
          options={level1Options}
          onChange={(val) => {
            if (val === '_global') {
              void runAction('node.focus', { nodeId: '_global' })
              return
            }
            // 默认自动定位到该分组下的第一个项目（无项目则定位分组本身）
            const firstProj = snap.nodes.find((n) => n.parentId === val)
            void runAction('node.focus', { nodeId: firstProj ? firstProj.id : val })
          }}
        />

        {/* 第 2 级：组内项目（仅当该分组下有项目时显示） */}
        {!isGlobal && level2Options.length > 0 ? (
          <Box
            direction="column"
            gap="xs"
            padding="xs"
            border
            radius="sm"
            background="muted"
          >
            <Text size="xs" weight="semibold" muted>
              {`↳ 2. 组内项目 (${level2Nodes.length})`}
            </Text>
            <Select
              label="组内项目"
              labelHidden
              value={level2Id || level1Id}
              options={level2Options}
              onChange={(val) => void runAction('node.focus', { nodeId: val })}
            />
          </Box>
        ) : null}

        {/* 第 3 级：项目内自定义子模块（仅当你在该项目下建了子切面如“插图绘制/文章撰写”时才出现！） */}
        {!isGlobal && level3Options.length > 0 ? (
          <Box
            direction="column"
            gap="xs"
            padding="xs"
            border="accent"
            radius="sm"
            background="none"
          >
            <Row justify="between" align="center">
              <Text size="xs" weight="semibold" tone="accent">
                {`↳ 3. 项目子切面 (${level3Nodes.length})`}
              </Text>
              {activeNode.depth >= 3 ? (
                <IconButton
                  icon="delete"
                  label="删除当前子切面"
                  tooltip={`删除子切面「${activeNode.title}」`}
                  size="xs"
                  variant="ghost"
                  onPress={() =>
                    void runAction('node.delete', { nodeId: activeNode.id })
                  }
                />
              ) : null}
            </Row>
            <Select
              label="项目子切面"
              labelHidden
              value={activeNode.id}
              options={level3Options}
              onChange={(val) => void runAction('node.focus', { nodeId: val })}
            />
          </Box>
        ) : null}

        {/* 可选展开的 Orca 原生折叠树（默认仅展开当前项目，其余全部收起，清爽不刷屏） */}
        {showTree ? (
          <Box direction="column" gap="xs" padding="xs" border radius="sm" background="none">
            <Row justify="between" align="center">
              <Text size="xs" muted>
                点击三角 ▸ 按需展开子级
              </Text>
              <Button
                size="xs"
                variant="ghost"
                onPress={() => set(expandedTreeKeysAtom, [])}
              >
                全部收起
              </Button>
            </Row>
            <Tree
              label="项目层级折叠树"
              items={treeItems}
              selected={activeNode.id}
              expanded={expandedKeys}
              maxHeight="md"
              onSelect={({ key }) => void runAction('node.focus', { nodeId: key })}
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

        {/* 快捷添加动作栏 */}
        <Row justify="between" align="center" wrap gap="xs">
          <Row gap="xs" wrap>
            {!isGlobal ? (
              <Button
                size="xs"
                tone="accent"
                icon="zap"
                tooltip="无需手打，让 AI 自动扫描项目目录生成 Markdown 规范并挂载关键文件"
                onPress={() => void triggerAiPopulate('self', false)}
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
            <Button
              size="xs"
              variant={composerMode === 'subnode' ? 'solid' : 'ghost'}
              icon="branch"
              onPress={() =>
                set(composerModeAtom, composerMode === 'subnode' ? 'none' : 'subnode')
              }
            >
              {isGlobal ? '新分组' : '新子模块'}
            </Button>
          </Row>
          {!isGlobal && activeNode.items.length > 0 ? (
            <Button
              size="xs"
              variant="ghost"
              onPress={() =>
                void runAction('node.selectWithAncestors', { nodeId: activeNode.id })
              }
            >
              全选本级+父级
            </Button>
          ) : null}
        </Row>
      </Box>

      {/* 轻量内联新建面板 */}
      {composerMode === 'md' ? (
        <Card title={`新建 Markdown 上下文 · ${activeNode.title}`}>
          <Stack gap="xs">
            <Input
              label="标题"
              labelHidden
              value={mdTitle}
              placeholder="输入标题（如：科研绘图配色规范）"
              onChange={(v) => set(mdTitleAtom, v)}
            />
            <Textarea
              label="内容"
              labelHidden
              rows={4}
              value={mdBody}
              placeholder="输入 Markdown 规则或背景说明…"
              onChange={(v) => set(mdBodyAtom, v)}
            />
            {isGlobal ? (
              <Switch
                label="设为全局默认常驻 (所有项目自动预勾选)"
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
          </Stack>
        </Card>
      ) : null}

      {composerMode === 'subnode' ? (
        <Card
          title={
            isGlobal
              ? '新建顶层分组或项目'
              : `在「${activeNode.title}」下新建子层级`
          }
        >
          <Stack gap="xs">
            <Input
              label="节点名称"
              labelHidden
              value={subTitle}
              placeholder="例如：插图绘制 / 文章撰写"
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
          </Stack>
        </Card>
      ) : null}

      {/* 上半区：输入上下文 */}
      <Card
        title={`${activeNode.title} · 输入上下文 (${activeNode.items.length})`}
        description="勾选后通过 MCP 静默生效，无需填充对话框"
      >
        {activeNode.items.length === 0 ? (
          <EmptyState
            icon="lightbulb"
            title="当前层级暂无上下文"
            description={
              activeNode.kind === 'group'
                ? '无需手打！一键让 AI 扫描本组项目自动提炼公共上下文，或批量初始化组内所有项目'
                : '无需手打！一键让 AI 自动扫描项目目录，提炼 Markdown 规范并挂载核心必读文件'
            }
          >
            {!isGlobal ? (
              <Row gap="xs" wrap justify="center">
                <Button
                  size="xs"
                  tone="accent"
                  icon="zap"
                  onPress={() => void triggerAiPopulate('self', false)}
                >
                  {activeNode.kind === 'group' ? 'AI 提炼本组公共上下文' : 'AI 自动扫描填充本项目'}
                </Button>
                {activeNode.kind === 'group' && level2Nodes.length > 0 ? (
                  <Button
                    size="xs"
                    variant="outline"
                    icon="layers"
                    onPress={() => void triggerAiPopulate('group-children', false)}
                  >
                    {`AI 批量初始化组内 ${level2Nodes.length} 个项目`}
                  </Button>
                ) : null}
              </Row>
            ) : null}
          </EmptyState>
        ) : (
          <Stack gap="xs">
            {activeNode.items.map((it) => (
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
                    label={`${it.kind === 'md' ? '📝' : '📄'} ${it.title}${it.autoPin ? ' [常驻]' : ''}`}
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
                        onPress={() => void runAction('context.togglePin', { key: it.key })}
                      />
                    ) : null}
                    <IconButton
                      icon="open-external"
                      label="在 Orca 打开"
                      tooltip="在 Orca 编辑器标签页中打开查看或修改"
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
                    <IconButton
                      icon="delete"
                      label="移除"
                      tooltip="移除此上下文条目"
                      size="xs"
                      variant="ghost"
                      onPress={() => void runAction('context.delete', { key: it.key })}
                    />
                  </Row>
                </Row>
              </Box>
            ))}
          </Stack>
        )}
      </Card>

      {/* 下半区：产出文件与工作结果 */}
      <Card
        title={`${activeNode.title} · 产出文件 (${activeNode.outputs.length})`}
        description="点击打开查看；勾选产出文件即可作为下一轮输入上下文"
      >
        {isGlobal ? (
          <Text muted size="xs">
            全局节点仅存放通用上下文；切换到具体项目或子模块即可查看对应产出文件。
          </Text>
        ) : activeNode.outputs.length === 0 ? (
          <EmptyState
            icon="package"
            title="暂无产出文件"
            description="AI 完成任务调用 record_task_output 后将自动归档于此"
          />
        ) : (
          <Stack gap="xs">
            {activeNode.outputs.slice(0, 8).map((out) => (
              <Box
                key={out.id}
                direction="column"
                gap="xs"
                padding="xs"
                border
                radius="sm"
                background="muted"
              >
                <Row justify="between" align="center" wrap>
                  <Text weight="semibold" size="xs">
                    {`✅ ${out.title}`}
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
                              workDir: activeNode.workDir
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

      <Separator />

      {/* 底部：跨层级已选清单与一键启动新会话 */}
      <Collapsible
        title={`跨级已选清单 (${snap.selectedItems.length}) 与一键启动`}
        defaultOpen
      >
        <Stack gap="xs">
          {snap.selectedItems.length > 0 ? (
            <Row justify="between" align="center" wrap gap="xs">
              <Text size="xs" muted truncate>
                {snap.selectedItems.map((i) => i.title).join(' · ')}
              </Text>
              <Button
                size="xs"
                variant="ghost"
                onPress={() => void runAction('context.clear', { keepGlobalPins: true })}
              >
                重置
              </Button>
            </Row>
          ) : (
            <Text size="xs" muted>
              当前未勾选任何上下文
            </Text>
          )}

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
            placeholder="可选一句话任务（留空直接开新窗口，现有聊天无需重开直接生效）"
            onChange={(v) => set(taskPromptAtom, v)}
          />

          <Button
            tone="accent"
            icon="rocket"
            disabled={launching}
            onPress={handleLaunch}
          >
            {launching ? '正在启动会话…' : '一键带上下文启动新会话'}
          </Button>

          <Text size="xs" muted>
            {`挂载目录: ${snap.displayVaultDir}`}
          </Text>
        </Stack>
      </Collapsible>
    </Stack>
  )
}
