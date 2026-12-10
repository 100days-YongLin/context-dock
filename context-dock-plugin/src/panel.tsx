import {
  atom,
  Badge,
  Box,
  Button,
  Checkbox,
  Collapsible,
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
import type {
  ContextItemDto,
  OutputRunDto,
  VaultNodeDto,
  VaultSnapshotDto
} from './vault-core.mjs'

const snapshotAtom = atom<VaultSnapshotDto | null>(null)
const statusNoticeAtom = atom<string>('')
const omniboxAtom = atom<string>('')
const composerModeAtom = atom<'none' | 'md' | 'subnode'>('none')
const headerMoreOpenAtom = atom<boolean>(false)
const openRowMenuKeyAtom = atom<string>('')
const showRunningDrawerAtom = atom<boolean>(false)
const showTreePickerAtom = atom('showTreePickerV3', false, { persist: 'plugin' })
const expandedTreeKeysAtom = atom<string[]>('expandedTreeKeys', [], { persist: 'plugin' })

const mdTitleAtom = atom('draftMdTitle', '', { persist: 'plugin' })
const mdBodyAtom = atom('draftMdBody', '', { persist: 'plugin' })
const mdAutoPinAtom = atom<boolean>(false)
const feishuBusyAtom = atom<boolean>(false)

const subNodeTitleAtom = atom<string>('')
const launchTargetAtom = atom('launchTarget', 'orca-antigravity', { persist: 'plugin' })
const taskPromptAtom = atom('draftTaskPrompt', '', { persist: 'plugin' })
const launchingAtom = atom<boolean>(false)

let noticeTimer: ReturnType<typeof setTimeout> | null = null

function notify(msg: string, autoClearMs = 3200): void {
  if (noticeTimer) {
    clearTimeout(noticeTimer)
    noticeTimer = null
  }
  set(statusNoticeAtom, msg)
  if (msg && autoClearMs > 0) {
    noticeTimer = setTimeout(() => {
      set(statusNoticeAtom, '')
      noticeTimer = null
    }, autoClearMs)
    ;(noticeTimer as unknown as { unref?: () => void })?.unref?.()
  }
}

/** 紧凑侧栏内精简双语长组名（如 "科研与博士课题 - Research & PhD" -> "科研与博士课题"） */
function shortName(raw: string): string {
  const text = String(raw || '').trim()
  if (!text) return ''
  const idx = text.indexOf(' - ')
  if (idx > 0 && /[\u4e00-\u9fa5]/.test(text.slice(0, idx))) {
    return text.slice(0, idx).trim()
  }
  return text
}

function singleLineText(raw: string): string {
  return String(raw || '')
    .replace(/\s+/g, ' ')
    .trim()
}

function isLikelyFeishuOrWebUrl(raw: string): boolean {
  const s = raw.trim()
  return /^https?:\/\/\S+/i.test(s)
}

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
    notify(err instanceof Error ? err.message : String(err), 5000)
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
    if (isExactDialog || containsDialog) descParts.push('当前')
    if (node.runningCount && node.runningCount > 0) {
      descParts.push(
        node.liveState === 'permission' ? '待确认' : `运行 ${node.runningCount}`
      )
    }
    if (subtreeChecked > 0) descParts.push(`${subtreeChecked}`)

    return {
      key: node.id,
      label: shortName(node.title),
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
    .catch((err) => notify(String(err), 5000))
}

export default function ContextDockPanel() {
  const snap = read(snapshotAtom)
  const notice = read(statusNoticeAtom)
  const omniboxVal = read(omniboxAtom)
  const composerMode = read(composerModeAtom)
  const headerMoreOpen = read(headerMoreOpenAtom)
  const openRowMenuKey = read(openRowMenuKeyAtom)
  const showRunningDrawer = read(showRunningDrawerAtom)
  const showTreePicker = read(showTreePickerAtom)
  const expandedKeys = read(expandedTreeKeysAtom)
  const mdTitle = read(mdTitleAtom)
  const mdBody = read(mdBodyAtom)
  const mdPin = read(mdAutoPinAtom)
  const feishuBusy = read(feishuBusyAtom)
  const subTitle = read(subNodeTitleAtom)
  const launchTarget = read(launchTargetAtom)
  const taskPrompt = read(taskPromptAtom)
  const launching = read(launchingAtom)

  if (!snap) {
    return (
      <Stack gap="xs">
        <Text size="xs" muted>
          正在加载 ContextDock…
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
            : '当前'

  const isViewingDialogProject =
    Boolean(fd?.nodeId) &&
    fd?.nodeId !== '_global' &&
    (activeNode.id === fd.nodeId ||
      activeNode.id.startsWith(fd.nodeId + '/') ||
      fd.nodeId.startsWith(activeNode.id + '/'))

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

  // 严格过滤掉当前正聚焦的对话所在工作区，杜绝自己出现在「后台运行」里
  const backgroundRunning = (snap.runningWorkspaces || []).filter((rw) => {
    if (!fd) return true
    if (fd.workspaceId && (rw.workspaceId === fd.workspaceId || rw.workspaceId.endsWith(':' + fd.workspaceId))) {
      return false
    }
    if (fd.nodeId && fd.nodeId !== '_global' && rw.nodeId === fd.nodeId) {
      return false
    }
    return true
  })

  // 当前对话顶栏标题：精简为「项目名 · 对话短标题」，由单行 truncate 兜底绝不折行
  const focusProjectName =
    fd?.nodeId && fd.nodeId !== '_global'
      ? shortName(fd.nodeId.split('/').pop() || '')
      : shortName(fd?.workspaceName || '')
  const focusTabClean = singleLineText(fd?.tabTitle || '')
  const focusHeadline = !fd
    ? '已生效上下文'
    : focusProjectName && focusTabClean && focusTabClean !== focusProjectName
      ? `${focusProjectName} · ${focusTabClean}`
      : focusProjectName || focusTabClean || '当前对话'

  async function bindFeishuUrl(rawUrl: string): Promise<void> {
    const trimmed = rawUrl.trim()
    if (!trimmed) return
    set(feishuBusyAtom, true)
    notify('正在解析飞书文档并同步本地缓存…', 0)
    try {
      const res = (await plugin.request('hub.action', {
        name: 'feishu.addUrl',
        input: {
          nodeId: activeNode.id,
          url: trimmed,
          autoPin: isGlobal ? mdPin : undefined,
          checked: true
        }
      })) as { title: string; url: string; snapshot: VaultSnapshotDto }
      applySnap(res.snapshot)
      set(omniboxAtom, '')
      notify(`已绑定飞书文档：${res.title}`)
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 5000)
    } finally {
      set(feishuBusyAtom, false)
    }
  }

  async function handleOmniboxSubmit(submittedValue?: string): Promise<void> {
    const val = String(submittedValue ?? omniboxVal ?? '').trim()
    if (!val) return

    if (isLikelyFeishuOrWebUrl(val)) {
      await bindFeishuUrl(val)
      return
    }

    if (val.startsWith('/') || val.startsWith('~/')) {
      await runAction('context.addFile', {
        nodeId: activeNode.id,
        filePath: val,
        checked: true
      })
      set(omniboxAtom, '')
      notify('已挂载本地文件')
      return
    }

    // 输入普通文字标题回车 -> 展开轻量正文框完成新建
    set(mdTitleAtom, val)
    set(omniboxAtom, '')
    set(composerModeAtom, 'md')
  }

  async function convertOneToFeishu(key: string): Promise<void> {
    set(feishuBusyAtom, true)
    notify('正在创建飞书云文档…', 0)
    try {
      const res = (await plugin.request('hub.action', {
        name: 'feishu.convertOne',
        input: { key }
      })) as { title: string; url: string; snapshot: VaultSnapshotDto }
      applySnap(res.snapshot)
      notify(`已转为飞书文档：${res.title}`)
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 5000)
    } finally {
      set(feishuBusyAtom, false)
    }
  }

  async function convertCurrentToFeishu(): Promise<void> {
    set(feishuBusyAtom, true)
    set(headerMoreOpenAtom, false)
    notify('正在批量转为飞书云文档…', 0)
    try {
      const res = (await plugin.request('hub.action', {
        name: 'feishu.convertAll',
        input: { nodeId: activeNode.id }
      })) as { convertedCount: number; snapshot: VaultSnapshotDto }
      applySnap(res.snapshot)
      notify(`已将 ${res.convertedCount} 项转为飞书文档`)
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 5000)
    } finally {
      set(feishuBusyAtom, false)
    }
  }

  async function checkFeishuUpdates(silentIfUnchanged = false): Promise<void> {
    set(feishuBusyAtom, true)
    set(headerMoreOpenAtom, false)
    if (!silentIfUnchanged) notify('正在检查飞书变更…', 0)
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
        notify(`已从飞书更新：${res.updatedTitles.join('、')}`)
      } else if (!silentIfUnchanged) {
        notify('飞书无变更，本地缓存已是最新')
      }
    } catch (err) {
      if (!silentIfUnchanged) {
        notify(err instanceof Error ? err.message : String(err), 5000)
      }
    } finally {
      set(feishuBusyAtom, false)
    }
  }

  async function saveNewMarkdown(andConvertToFeishu = false): Promise<void> {
    const cleanTitle = mdTitle.trim()
    if (!cleanTitle) {
      notify('请输入标题')
      return
    }
    const snapAfter = (await runAction('context.upsertMd', {
      nodeId: activeNode.id,
      title: cleanTitle,
      content: mdBody,
      autoPin: isGlobal ? mdPin : undefined,
      checked: true
    })) as VaultSnapshotDto | null
    set(mdTitleAtom, '')
    set(mdBodyAtom, '')
    set(composerModeAtom, 'none')

    if (andConvertToFeishu && snapAfter) {
      const targetNode = snapAfter.nodes.find((n) => n.id === activeNode.id)
      const created = targetNode?.items.find((i) => i.title === cleanTitle && i.kind === 'md')
      if (created) {
        await convertOneToFeishu(created.key)
        return
      }
    }
    notify('已保存并勾选生效')
  }

  async function saveNewSubNode(): Promise<void> {
    if (!subTitle.trim()) {
      notify('请输入子模块名称')
      return
    }
    const parentId = isGlobal ? '' : activeNode.id
    await runAction('node.create', {
      parentNodeId: parentId,
      title: subTitle.trim()
    })
    set(subNodeTitleAtom, '')
    set(composerModeAtom, 'none')
    notify(`已新建子模块：${subTitle.trim()}`)
  }

  async function handleLaunch(): Promise<void> {
    set(launchingAtom, true)
    try {
      const res = (await plugin.request('hub.action', {
        name: 'agent.launch',
        input: {
          nodeId: activeNode.id,
          target: launchTarget,
          prompt: taskPrompt
        }
      })) as { message?: string } | null
      notify(res?.message || '已启动新会话')
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 5000)
    } finally {
      set(launchingAtom, false)
    }
  }

  async function triggerAiPopulate(
    scope: 'self' | 'group-children' = 'self'
  ): Promise<void> {
    set(headerMoreOpenAtom, false)
    const preferredAgent = launchTarget.includes('codex') ? 'codex' : 'antigravity'
    notify('已派发 AI 后台扫描提炼上下文…')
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
      if (res?.message) notify(res.message)
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 5000)
    }
  }

  async function openFullView(): Promise<void> {
    try {
      await plugin.request('hub.openFullDashboard')
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 5000)
    }
  }

  const urlDetected = isLikelyFeishuOrWebUrl(omniboxVal)

  return (
    <Stack gap="sm">
      {/* ================= 极简顶栏 ================= */}
      <Box direction="row" justify="between" align="center" gap="xs">
        <Box direction="row" align="center" gap="xs">
          <Text size="sm" weight="semibold">
            ContextDock
          </Text>
          {backgroundRunning.length > 0 ? (
            <Button
              size="xs"
              variant={showRunningDrawer ? 'solid' : 'ghost'}
              tone="warning"
              tooltip="查看其他后台运行中的工作区"
              onPress={() => set(showRunningDrawerAtom, !showRunningDrawer)}
            >
              {`后台 ${backgroundRunning.length}`}
            </Button>
          ) : null}
        </Box>
        <Box direction="row" align="center" gap="xs" shrink={false}>
          <Button
            size="xs"
            variant="ghost"
            icon="layers"
            tooltip="打开全宽三栏总控台 (Cmd+Shift+K)"
            onPress={openFullView}
          >
            三栏台
          </Button>
          <IconButton
            icon="refresh"
            label="同步"
            tooltip="同步项目结构并检查飞书文档更新"
            size="xs"
            variant="ghost"
            onPress={() => {
              void runAction('vault.syncOrca')
              if (boundFeishuCount > 0) void checkFeishuUpdates(true)
            }}
          />
        </Box>
      </Box>

      {/* 点「后台 N」才展开的轻量跳转条（彻底干掉刺眼的黄色大警告框） */}
      {showRunningDrawer && backgroundRunning.length > 0 ? (
        <Box
          direction="row"
          wrap
          align="center"
          gap="xs"
          paddingX="xs"
          paddingY="xs"
          border
          radius="sm"
          background="muted"
        >
          <Text size="xs" muted>
            后台运行：
          </Text>
          {backgroundRunning.map((rw) => (
            <Button
              key={rw.workspaceId}
              size="xs"
              variant="outline"
              onPress={() => {
                set(showRunningDrawerAtom, false)
                void runAction('orca.openWorkspace', { workspaceId: rw.workspaceId })
              }}
            >
              {shortName(rw.projectTitle)}
            </Button>
          ))}
        </Box>
      ) : null}

      {/* 3 秒自动消失的单行静默提示条（彻底取代带紫色「ⓘ 重要」的大号 Callout） */}
      {notice ? (
        <Box
          direction="row"
          align="center"
          justify="between"
          gap="xs"
          paddingX="xs"
          paddingY="xs"
          radius="sm"
          background="muted"
        >
          <Box grow minWidth={0}>
            <Text size="xs" muted truncate>
              {notice}
            </Text>
          </Box>
          <IconButton
            icon="close"
            label="关闭"
            size="xs"
            variant="ghost"
            onPress={() => notify('', 0)}
          />
        </Box>
      ) : null}

      {/* ================= 卡片 1：当前对话焦点 & 已生效上下文（扁平单层、单行截断） ================= */}
      <Box
        direction="column"
        gap="xs"
        padding="sm"
        border
        radius="md"
        background="card"
      >
        <Box direction="row" align="center" justify="between" gap="xs">
          <Box direction="row" align="center" gap="xs" grow minWidth={0}>
            <Badge tone="accent">{agentBadgeLabel}</Badge>
            <Box grow minWidth={0}>
              <Text size="xs" weight="semibold" truncate>
                {focusHeadline}
              </Text>
            </Box>
            {fd?.state === 'working' ? <Badge tone="warning">运行中</Badge> : null}
          </Box>
          <Box direction="row" align="center" gap="xs" shrink={false}>
            <Text size="xs" muted>
              {`生效 ${snap.selectedItems.length}`}
            </Text>
            {!isViewingDialogProject && fd?.nodeId && fd.nodeId !== '_global' ? (
              <Button
                size="xs"
                variant="ghost"
                tone="accent"
                tooltip="将下方列表切回当前对话所属项目"
                onPress={() => void runAction('node.focus', { nodeId: fd.nodeId })}
              >
                定位
              </Button>
            ) : snap.selectedItems.length > 0 ? (
              <Button
                size="xs"
                variant="ghost"
                tooltip="清空临时勾选（保留全局常驻）"
                onPress={() =>
                  void runAction('context.clear', { keepGlobalPins: true })
                }
              >
                重置
              </Button>
            ) : null}
          </Box>
        </Box>

        <Separator />

        {snap.selectedItems.length === 0 ? (
          <Text size="xs" muted>
            暂未勾选上下文，在下方打勾即自动生效
          </Text>
        ) : (
          <Stack gap="none">
            {snap.selectedItems.map((sel) => (
              <Box
                key={sel.key}
                direction="row"
                align="center"
                justify="between"
                gap="xs"
              >
                <Box grow minWidth={0}>
                  <Text size="xs" truncate>
                    {sel.title}
                  </Text>
                </Box>
                <Box direction="row" align="center" gap="xs" shrink={false}>
                  <Text size="xs" muted>
                    {sel.nodeId === '_global' ? '全局' : shortName(sel.nodeTitle)}
                  </Text>
                  <IconButton
                    icon="close"
                    label="取消勾选"
                    tooltip="从生效清单移除"
                    size="xs"
                    variant="ghost"
                    onPress={() =>
                      void runAction('context.toggle', {
                        key: sel.key,
                        checked: false
                      })
                    }
                  />
                </Box>
              </Box>
            ))}
          </Stack>
        )}
      </Box>

      {/* ================= 卡片 2：方案 A · 输入上下文（范围切换 + 万能单行栏 + 单行紧致清单） ================= */}
      <Box
        direction="column"
        gap="sm"
        padding="sm"
        border
        radius="md"
        background="card"
      >
        {/* 顶行：标题 + 计数 + 项目切换 + 单个「⋯」菜单 */}
        <Box direction="row" align="center" justify="between" gap="xs">
          <Box direction="row" align="center" gap="xs" grow minWidth={0}>
            <Text size="sm" weight="semibold" truncate>
              {isGlobal ? '输入上下文 · 全局' : shortName(activeNode.title)}
            </Text>
            <Badge tone="neutral">{aggregatedItems.length}</Badge>
          </Box>
          <Box direction="row" align="center" gap="xs" shrink={false}>
            <Button
              size="xs"
              variant={isGlobal ? 'solid' : 'ghost'}
              onPress={() => void runAction('node.focus', { nodeId: '_global' })}
            >
              全局
            </Button>
            <Button
              size="xs"
              variant={showTreePicker ? 'solid' : 'outline'}
              onPress={() => set(showTreePickerAtom, !showTreePicker)}
            >
              {showTreePicker ? '收起' : '项目 ▾'}
            </Button>
            <IconButton
              icon="more"
              label="更多操作"
              tooltip="批量转飞书 / AI 自动提炼 / 新建子模块"
              size="xs"
              variant={headerMoreOpen ? 'solid' : 'ghost'}
              onPress={() => set(headerMoreOpenAtom, !headerMoreOpen)}
            />
          </Box>
        </Box>

        {/* 子模块快捷切面（仅在存在子模块时显示极简胶囊） */}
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
                返回全部
              </Button>
            ) : null}
            {directChildren.slice(0, 6).map((ch) => (
              <Button
                key={ch.id}
                size="xs"
                variant="ghost"
                onPress={() => void runAction('node.focus', { nodeId: ch.id })}
              >
                {shortName(ch.title)}
              </Button>
            ))}
          </Row>
        ) : null}

        {/* 按需展开的项目目录树 */}
        {showTreePicker ? (
          <Box
            direction="column"
            gap="xs"
            padding="xs"
            border
            radius="sm"
            background="muted"
          >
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

        {/* 顶栏「⋯」展开的低频工具条 */}
        {headerMoreOpen ? (
          <Box
            direction="row"
            wrap
            align="center"
            gap="xs"
            padding="xs"
            border
            radius="sm"
            background="muted"
          >
            {unboundMdCount > 0 ? (
              <Button
                size="xs"
                variant="ghost"
                icon="cloud"
                disabled={feishuBusy}
                onPress={() => void convertCurrentToFeishu()}
              >
                {`批量转飞书 (${unboundMdCount})`}
              </Button>
            ) : null}
            {boundFeishuCount > 0 ? (
              <Button
                size="xs"
                variant="ghost"
                icon="refresh"
                disabled={feishuBusy}
                onPress={() => void checkFeishuUpdates(false)}
              >
                查飞书更新
              </Button>
            ) : null}
            {!isGlobal ? (
              <Button
                size="xs"
                variant="ghost"
                icon="zap"
                onPress={() => void triggerAiPopulate('self')}
              >
                AI 扫描提炼
              </Button>
            ) : null}
            {!isGlobal ? (
              <Button
                size="xs"
                variant="ghost"
                icon="branch"
                onPress={() => {
                  set(headerMoreOpenAtom, false)
                  set(composerModeAtom, composerMode === 'subnode' ? 'none' : 'subnode')
                }}
              >
                新建子模块
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="ghost"
              icon="add"
              onPress={() => {
                set(headerMoreOpenAtom, false)
                set(composerModeAtom, composerMode === 'md' ? 'none' : 'md')
              }}
            >
              新建文档
            </Button>
          </Box>
        ) : null}

        {/* 万能单行输入栏（粘贴飞书 URL 回车=绑定；输标题回车=新建；右侧文件夹=选本地文件） */}
        <Box direction="row" align="center" gap="xs">
          <Box grow minWidth={0}>
            <Input
              label="万能输入栏"
              labelHidden
              value={omniboxVal}
              placeholder="粘贴飞书链接，或输入标题回车…"
              disabled={feishuBusy}
              onChange={(v) => set(omniboxAtom, v)}
              onSubmit={(v) => void handleOmniboxSubmit(v)}
            />
          </Box>
          {urlDetected ? (
            <Button
              size="xs"
              tone="accent"
              disabled={feishuBusy}
              onPress={() => void handleOmniboxSubmit(omniboxVal)}
            >
              {feishuBusy ? '同步中' : '绑定'}
            </Button>
          ) : null}
          <IconButton
            icon="folder"
            label="选择本地文件"
            tooltip="选择本地文件挂载为上下文"
            size="sm"
            variant="outline"
            onPress={() =>
              void runAction('context.addFile', {
                nodeId: activeNode.id,
                pickNative: true
              })
            }
          />
        </Box>

        {/* 按需展开的新建文档编辑框 */}
        {composerMode === 'md' ? (
          <Box
            direction="column"
            gap="xs"
            padding="xs"
            border
            radius="sm"
            background="muted"
          >
            <Input
              label="标题"
              labelHidden
              value={mdTitle}
              placeholder="上下文标题"
              onChange={(v) => set(mdTitleAtom, v)}
            />
            <Textarea
              label="内容"
              labelHidden
              rows={3}
              value={mdBody}
              placeholder="输入规范或背景内容…"
              onChange={(v) => set(mdBodyAtom, v)}
            />
            {isGlobal ? (
              <Switch
                label="设为全局常驻"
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
              <Button
                size="xs"
                variant="outline"
                onPress={() => void saveNewMarkdown(false)}
              >
                存本地
              </Button>
              <Button
                size="xs"
                tone="accent"
                icon="cloud"
                disabled={feishuBusy}
                onPress={() => void saveNewMarkdown(true)}
              >
                存为飞书
              </Button>
            </Row>
          </Box>
        ) : null}

        {/* 按需展开的新建子模块框 */}
        {composerMode === 'subnode' ? (
          <Box
            direction="row"
            align="center"
            gap="xs"
            padding="xs"
            border
            radius="sm"
            background="muted"
          >
            <Box grow minWidth={0}>
              <Input
                label="子模块名称"
                labelHidden
                value={subTitle}
                placeholder={`在「${shortName(activeNode.title)}」下新建子模块…`}
                onChange={(v) => set(subNodeTitleAtom, v)}
                onSubmit={() => void saveNewSubNode()}
              />
            </Box>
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
          </Box>
        ) : null}

        {/* 单行紧致上下文清单（无 3 行预览摘要、无 Emoji、无图标破框） */}
        {aggregatedItems.length === 0 ? (
          <Box
            direction="row"
            align="center"
            justify="between"
            gap="xs"
            paddingX="xs"
            paddingY="xs"
            border
            radius="sm"
            background="muted"
          >
            <Text size="xs" muted>
              当前项目暂无上下文
            </Text>
            {!isGlobal ? (
              <Button
                size="xs"
                variant="ghost"
                icon="zap"
                onPress={() =>
                  void triggerAiPopulate(
                    activeNode.kind === 'group' && directChildren.length > 0
                      ? 'group-children'
                      : 'self'
                  )
                }
              >
                AI 提炼
              </Button>
            ) : null}
          </Box>
        ) : (
          <Box
            direction="column"
            gap="none"
            border
            radius="sm"
            background="none"
          >
            {aggregatedItems.map(({ item: it, subLabel }, idx) => {
              const hasFeishu = Boolean(it.feishu?.url)
              const isRowMenuOpen = openRowMenuKey === it.key
              const rowLabel = subLabel
                ? `${shortName(subLabel)} · ${it.title}`
                : it.title

              const badgeTone = it.autoPin
                ? 'warning'
                : hasFeishu
                  ? 'accent'
                  : 'neutral'
              const badgeLabel = it.autoPin
                ? '常驻'
                : hasFeishu
                  ? '飞书'
                  : it.kind === 'md'
                    ? '本地'
                    : '文件'

              return (
                <Box key={it.key} direction="column" gap="none">
                  <Box
                    direction="row"
                    align="center"
                    justify="between"
                    gap="xs"
                    paddingX="xs"
                    paddingY="xs"
                  >
                    <Box grow minWidth={0}>
                      <Checkbox
                        label={rowLabel}
                        checked={it.checked}
                        onChange={(checked) =>
                          void runAction('context.toggle', { key: it.key, checked })
                        }
                      />
                    </Box>

                    <Box direction="row" align="center" gap="xs" shrink={false}>
                      <Badge tone={badgeTone}>{badgeLabel}</Badge>
                      <IconButton
                        icon="open-external"
                        label={hasFeishu ? '在飞书打开' : '打开'}
                        tooltip={
                          hasFeishu
                            ? '在飞书中打开编辑'
                            : '在 Orca 标签页中打开'
                        }
                        size="xs"
                        variant="ghost"
                        onPress={() => {
                          if (hasFeishu) {
                            void runAction('feishu.openUrl', {
                              url: it.feishu!.url
                            })
                          } else {
                            void runAction('file.open', {
                              filePath: it.filePath,
                              mode: 'orca',
                              workDir: activeNode.workDir
                            })
                          }
                        }}
                      />
                      <IconButton
                        icon="more"
                        label="更多"
                        tooltip="更多操作"
                        size="xs"
                        variant={isRowMenuOpen ? 'solid' : 'ghost'}
                        onPress={() =>
                          set(openRowMenuKeyAtom, isRowMenuOpen ? '' : it.key)
                        }
                      />
                    </Box>
                  </Box>

                  {/* 点击行尾「⋯」展开的内联操作条 */}
                  {isRowMenuOpen ? (
                    <Box
                      direction="row"
                      justify="end"
                      align="center"
                      wrap
                      gap="xs"
                      paddingX="xs"
                      paddingY="xs"
                      background="muted"
                    >
                      {it.kind === 'md' && !hasFeishu ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          icon="cloud"
                          disabled={feishuBusy}
                          onPress={() => {
                            set(openRowMenuKeyAtom, '')
                            void convertOneToFeishu(it.key)
                          }}
                        >
                          转为飞书文档
                        </Button>
                      ) : null}
                      {hasFeishu ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          icon="file-text"
                          onPress={() => {
                            set(openRowMenuKeyAtom, '')
                            void runAction('file.open', {
                              filePath: it.filePath,
                              mode: 'orca',
                              workDir: activeNode.workDir
                            })
                          }}
                        >
                          本地缓存
                        </Button>
                      ) : null}
                      {isGlobal ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          icon="star"
                          onPress={() => {
                            set(openRowMenuKeyAtom, '')
                            void runAction('context.togglePin', { key: it.key })
                          }}
                        >
                          {it.autoPin ? '取消常驻' : '设为常驻'}
                        </Button>
                      ) : null}
                      <Button
                        size="xs"
                        variant="ghost"
                        tone="danger"
                        icon="delete"
                        onPress={() => {
                          set(openRowMenuKeyAtom, '')
                          void runAction('context.delete', { key: it.key })
                        }}
                      >
                        移除
                      </Button>
                    </Box>
                  ) : null}

                  {idx < aggregatedItems.length - 1 ? <Separator /> : null}
                </Box>
              )
            })}
          </Box>
        )}
      </Box>

      {/* ================= 抽屉 3：产出归档（无产出时自动收起成单行，不占屏幕） ================= */}
      {!isGlobal ? (
        <Collapsible
          title={`产出归档 (${aggregatedOutputs.length})`}
          defaultOpen={aggregatedOutputs.length > 0}
        >
          {aggregatedOutputs.length === 0 ? (
            <Text size="xs" muted>
              暂无产出记录，AI 完成任务调用归档工具后会自动收纳于此
            </Text>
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
                  background="card"
                >
                  <Box direction="row" justify="between" align="center" gap="xs">
                    <Box grow minWidth={0}>
                      <Text weight="semibold" size="xs" truncate>
                        {`${subLabel ? `${shortName(subLabel)} · ` : ''}${out.title}`}
                      </Text>
                    </Box>
                    <Box direction="row" gap="xs" align="center" shrink={false}>
                      <Text size="xs" muted>
                        {out.agent}
                      </Text>
                      <RelativeTime at={out.createdAt} muted />
                    </Box>
                  </Box>
                  <Text size="xs" muted>
                    {out.summary}
                  </Text>
                  {out.files.length > 0 ? (
                    <Stack gap="none">
                      {out.files.map((f) => (
                        <Box
                          key={f.key}
                          direction="row"
                          justify="between"
                          align="center"
                          gap="xs"
                        >
                          <Box grow minWidth={0}>
                            <Checkbox
                              label={f.name}
                              checked={f.checked}
                              onChange={(checked) =>
                                void runAction('context.toggle', {
                                  key: f.key,
                                  checked
                                })
                              }
                            />
                          </Box>
                          <Box shrink={false}>
                            <IconButton
                              icon="open-external"
                              label="打开产出文件"
                              tooltip="在 Orca 中打开查看"
                              size="xs"
                              variant="ghost"
                              onPress={() =>
                                void runAction('file.open', {
                                  filePath: f.filePath,
                                  mode: 'orca',
                                  workDir
                                })
                              }
                            />
                          </Box>
                        </Box>
                      ))}
                    </Stack>
                  ) : null}
                </Box>
              ))}
            </Stack>
          )}
        </Collapsible>
      ) : null}

      {/* ================= 抽屉 4：用已选上下文新开会话（默认收起） ================= */}
      <Collapsible title="用已选上下文新开会话" defaultOpen={false}>
        <Stack gap="xs">
          <Select
            label="启动客户端"
            labelHidden
            value={launchTarget}
            options={[
              { value: 'orca-antigravity', label: 'Orca · Antigravity (文档/调研)' },
              { value: 'orca-codex', label: 'Orca · Codex (代码/测试)' },
              { value: 'codex-app', label: 'Codex 桌面 App (屏幕操控)' },
              { value: 'orca-bg-codex', label: 'Orca 后台会话 (不切焦点)' }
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
            {launching ? '正在启动…' : '启动新会话'}
          </Button>
        </Stack>
      </Collapsible>
    </Stack>
  )
}
