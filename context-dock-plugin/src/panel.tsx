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
  Separator,
  set,
  Stack,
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

// 当前项目添加栏 & 按需展开的新建正文框
const projOmniboxAtom = atom<string>('')
const globalOmniboxAtom = atom<string>('')
const globalAddOpenAtom = atom<boolean>(false)
const draftMdTargetNodeAtom = atom<string>('')
const mdTitleAtom = atom<string>('')
const mdBodyAtom = atom<string>('')

// 低频「⋯」与临时跨项目查看（切左栏对话时自动复位跟随当前对话）
const projMoreOpenAtom = atom<boolean>(false)
const showProjectPickerAtom = atom<boolean>(false)
const manualProjectIdAtom = atom<string>('')
const expandedTreeKeysAtom = atom<string[]>('expandedTreeKeysV4', [], {
  persist: 'plugin'
})
const feishuBusyAtom = atom<boolean>(false)

let lastTrackedDialogNodeId = ''
let noticeTimer: ReturnType<typeof setTimeout> | null = null

function notify(msg: string, autoClearMs = 2800): void {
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

/** 精简双语长标题（如 "博士开题 - PhD Proposal" -> "博士开题"） */
function shortName(raw: string): string {
  const text = String(raw || '').trim()
  if (!text) return ''
  const idx = text.indexOf(' - ')
  if (idx > 0 && /[\u4e00-\u9fa5]/.test(text.slice(0, idx))) {
    return text.slice(0, idx).trim()
  }
  return text
}

function isWebUrl(raw: string): boolean {
  return /^https?:\/\/\S+/i.test(raw.trim())
}

/** 向上归并到具体项目根节点（停在顶层分组 group 之下），把项目与子分类合并到一张清单里 */
function findProjectRoot(
  nodes: VaultNodeDto[],
  startId: string
): VaultNodeDto | null {
  if (!startId || startId === '_global') return null
  const byId = new Map(nodes.map((n) => [n.id, n]))
  let curr = byId.get(startId) || null
  if (!curr || curr.kind === 'group') return curr
  while (curr && curr.parentId) {
    const parent = byId.get(curr.parentId)
    if (!parent || parent.id === '_global' || parent.kind === 'group') break
    curr = parent
  }
  return curr
}

function applySnap(next: unknown): void {
  if (!next || typeof next !== 'object' || !('nodes' in next)) return
  const typed = next as VaultSnapshotDto
  const nextDialogNodeId = typed.focusedDialog?.nodeId || ''
  if (nextDialogNodeId && nextDialogNodeId !== lastTrackedDialogNodeId) {
    lastTrackedDialogNodeId = nextDialogNodeId
    // 用户在 Orca 左栏切换了对话窗口 -> 右侧自动复位跟随新对话所属项目
    set(manualProjectIdAtom, '')
    set(showProjectPickerAtom, false)
    set(projMoreOpenAtom, false)
  }
  set(snapshotAtom, typed)
}

async function runAction(
  name: string,
  input: Record<string, unknown> = {}
): Promise<unknown> {
  try {
    const out = await plugin.request('hub.action', { name, input })
    applySnap(out)
    return out
  } catch (err) {
    notify(err instanceof Error ? err.message : String(err), 4500)
    return null
  }
}

function buildProjectPickerTree(nodes: VaultNodeDto[]): TreeItem[] {
  const projectNodes = nodes.filter((n) => n.id !== '_global')
  const byParent = new Map<string | null, VaultNodeDto[]>()
  for (const n of projectNodes) {
    // 只展示到项目层级（不展开琐碎第三级，保持一目了然）
    if (n.depth >= 3) continue
    const p = n.parentId
    const list = byParent.get(p) || []
    list.push(n)
    byParent.set(p, list)
  }

  function toItem(node: VaultNodeDto): TreeItem {
    const kids = (byParent.get(node.id) || []).map(toItem)
    return {
      key: node.id,
      label: shortName(node.title),
      icon: kids.length > 0 || node.kind === 'group' ? 'folder' : 'branch',
      children: kids.length > 0 ? kids : undefined
    }
  }

  return (byParent.get(null) || []).map(toItem)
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
    .catch((err) => notify(String(err), 4500))
}

export default function ContextDockPanel() {
  const snap = read(snapshotAtom)
  const notice = read(statusNoticeAtom)
  const projOmnibox = read(projOmniboxAtom)
  const globalOmnibox = read(globalOmniboxAtom)
  const globalAddOpen = read(globalAddOpenAtom)
  const draftTargetNode = read(draftMdTargetNodeAtom)
  const mdTitle = read(mdTitleAtom)
  const mdBody = read(mdBodyAtom)
  const projMoreOpen = read(projMoreOpenAtom)
  const showProjectPicker = read(showProjectPickerAtom)
  const manualProjectId = read(manualProjectIdAtom)
  const expandedKeys = read(expandedTreeKeysAtom)
  const feishuBusy = read(feishuBusyAtom)

  if (!snap) {
    return (
      <Stack gap="xs">
        <Text size="xs" muted>
          正在加载…
        </Text>
      </Stack>
    )
  }

  const globalNode = snap.nodes.find((n) => n.id === '_global')!
  const fd = snap.focusedDialog || null

  // 自动锁定当前对话所属项目（除非用户在 ⋯ 中临时切换查看其他项目）
  const dialogProjRoot =
    fd?.nodeId && fd.nodeId !== '_global'
      ? findProjectRoot(snap.nodes, fd.nodeId)
      : null
  const fallbackProjRoot =
    snap.focusedNodeId && snap.focusedNodeId !== '_global'
      ? findProjectRoot(snap.nodes, snap.focusedNodeId)
      : snap.nodes.find((n) => n.id !== '_global' && n.kind !== 'group') || null

  const manualProjRoot = manualProjectId
    ? findProjectRoot(snap.nodes, manualProjectId)
    : null

  const currentProject = manualProjRoot || dialogProjRoot || fallbackProjRoot
  const isPeekingOtherProject =
    Boolean(manualProjRoot) &&
    Boolean(dialogProjRoot) &&
    manualProjRoot!.id !== dialogProjRoot!.id

  // 汇总当前项目（及其子分类）的所有上下文与产出
  const projectItems: Array<{ item: ContextItemDto; subLabel: string; workDir: string }> = []
  const projectOutputs: Array<{ out: OutputRunDto; subLabel: string; workDir: string }> = []

  if (currentProject) {
    const subtree = snap.nodes.filter(
      (n) =>
        n.id === currentProject.id || n.id.startsWith(currentProject.id + '/')
    )
    for (const n of subtree) {
      const sub =
        n.id === currentProject.id ? '' : n.id.slice(currentProject.id.length + 1)
      for (const it of n.items) {
        projectItems.push({
          item: it,
          subLabel: sub,
          workDir: n.workDir || currentProject.workDir
        })
      }
      for (const out of n.outputs) {
        projectOutputs.push({
          out,
          subLabel: sub,
          workDir: n.workDir || currentProject.workDir
        })
      }
    }
    projectOutputs.sort((a, b) => b.out.createdAt - a.out.createdAt)
  }

  const projCheckedCount = projectItems.filter((x) => x.item.checked).length
  const projUnboundCount = projectItems.filter(
    (x) => x.item.kind === 'md' && !x.item.feishu?.url
  ).length
  const globalCheckedCount = globalNode.items.filter((i) => i.checked).length
  const globalUnboundCount = globalNode.items.filter(
    (i) => i.kind === 'md' && !i.feishu?.url
  ).length
  const anyBoundFeishu = snap.nodes.some((n) =>
    n.items.some((i) => Boolean(i.feishu?.url))
  )

  async function bindFeishuToNode(targetNodeId: string, rawUrl: string): Promise<void> {
    const trimmed = rawUrl.trim()
    if (!trimmed) return
    set(feishuBusyAtom, true)
    notify('正在同步飞书文档…', 0)
    try {
      const res = (await plugin.request('hub.action', {
        name: 'feishu.addUrl',
        input: {
          nodeId: targetNodeId,
          url: trimmed,
          checked: true
        }
      })) as { title: string; snapshot: VaultSnapshotDto }
      applySnap(res.snapshot)
      if (targetNodeId === '_global') {
        set(globalOmniboxAtom, '')
        set(globalAddOpenAtom, false)
      } else {
        set(projOmniboxAtom, '')
      }
      notify(`已绑定：${res.title}`)
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 4500)
    } finally {
      set(feishuBusyAtom, false)
    }
  }

  async function submitOmnibox(targetNodeId: string, rawText: string): Promise<void> {
    const val = String(rawText || '').trim()
    if (!val) return

    if (isWebUrl(val)) {
      await bindFeishuToNode(targetNodeId, val)
      return
    }

    if (val.startsWith('/') || val.startsWith('~/')) {
      await runAction('context.addFile', {
        nodeId: targetNodeId,
        filePath: val,
        checked: true
      })
      if (targetNodeId === '_global') {
        set(globalOmniboxAtom, '')
        set(globalAddOpenAtom, false)
      } else {
        set(projOmniboxAtom, '')
      }
      notify('已挂载文件')
      return
    }

    set(mdTitleAtom, val)
    set(mdBodyAtom, '')
    set(draftMdTargetNodeAtom, targetNodeId)
    if (targetNodeId === '_global') set(globalOmniboxAtom, '')
    else set(projOmniboxAtom, '')
  }

  async function convertOneToFeishu(key: string): Promise<void> {
    set(feishuBusyAtom, true)
    notify('正在转为飞书文档…', 0)
    try {
      const res = (await plugin.request('hub.action', {
        name: 'feishu.convertOne',
        input: { key }
      })) as { title: string; snapshot: VaultSnapshotDto }
      applySnap(res.snapshot)
      notify(`已转为飞书：${res.title}`)
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 4500)
    } finally {
      set(feishuBusyAtom, false)
    }
  }

  async function convertNodeToFeishu(nodeId: string): Promise<void> {
    set(feishuBusyAtom, true)
    set(projMoreOpenAtom, false)
    notify('正在批量转为飞书文档…', 0)
    try {
      const res = (await plugin.request('hub.action', {
        name: 'feishu.convertAll',
        input: { nodeId }
      })) as { convertedCount: number; snapshot: VaultSnapshotDto }
      applySnap(res.snapshot)
      notify(`已将 ${res.convertedCount} 项转为飞书文档`)
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 4500)
    } finally {
      set(feishuBusyAtom, false)
    }
  }

  async function saveDraftMarkdown(asFeishu: boolean): Promise<void> {
    const targetId = draftTargetNode || currentProject?.id || '_global'
    const cleanTitle = mdTitle.trim()
    if (!cleanTitle) return

    const snapAfter = (await runAction('context.upsertMd', {
      nodeId: targetId,
      title: cleanTitle,
      content: mdBody,
      checked: true
    })) as VaultSnapshotDto | null

    set(draftMdTargetNodeAtom, '')
    set(mdTitleAtom, '')
    set(mdBodyAtom, '')
    if (targetId === '_global') set(globalAddOpenAtom, false)

    if (asFeishu && snapAfter) {
      const targetN = snapAfter.nodes.find((n) => n.id === targetId)
      const created = targetN?.items.find(
        (i) => i.title === cleanTitle && i.kind === 'md'
      )
      if (created) {
        await convertOneToFeishu(created.key)
        return
      }
    }
    notify('已添加并启用')
  }

  async function triggerAiPopulate(): Promise<void> {
    if (!currentProject) return
    set(projMoreOpenAtom, false)
    notify('正在后台扫描目录提炼上下文…')
    try {
      await plugin.request('hub.action', {
        name: 'context.aiPopulate',
        input: {
          nodeId: currentProject.id,
          scope: currentProject.kind === 'group' ? 'group-children' : 'self',
          agent: 'antigravity',
          focus: false
        }
      })
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 4500)
    }
  }

  async function refreshAll(): Promise<void> {
    void runAction('vault.syncOrca')
    if (anyBoundFeishu) {
      try {
        const res = (await plugin.request('hub.action', {
          name: 'feishu.syncChanged',
          input: { force: false }
        })) as { updatedCount: number; updatedTitles: string[]; snapshot: VaultSnapshotDto }
        applySnap(res.snapshot)
        if (res.updatedCount > 0) {
          notify(`已同步飞书更新：${res.updatedTitles.join('、')}`)
        }
      } catch {
        // ignore silent check errors
      }
    }
  }

  function renderContextRow(
    it: ContextItemDto,
    subLabel: string,
    workDir: string,
    isLast: boolean
  ) {
    const hasFeishu = Boolean(it.feishu?.url)
    const rowTitle = subLabel
      ? `${shortName(subLabel)} · ${it.title}`
      : it.title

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
              label={rowTitle}
              checked={it.checked}
              onChange={(checked) =>
                void runAction('context.toggle', { key: it.key, checked })
              }
            />
          </Box>

          <Box direction="row" align="center" gap="xs" shrink={false}>
            {hasFeishu ? (
              <Badge tone="accent">飞书</Badge>
            ) : it.kind === 'md' ? (
              <Button
                size="xs"
                variant="ghost"
                icon="cloud"
                disabled={feishuBusy}
                tooltip="一键转为飞书云文档"
                onPress={() => void convertOneToFeishu(it.key)}
              >
                转飞书
              </Button>
            ) : (
              <Badge tone="neutral">文件</Badge>
            )}

            <IconButton
              icon="open-external"
              label={hasFeishu ? '在飞书打开' : '打开'}
              tooltip={hasFeishu ? '在飞书中打开编辑' : '在 Orca 中打开'}
              size="xs"
              variant="ghost"
              onPress={() => {
                if (hasFeishu) {
                  void runAction('feishu.openUrl', { url: it.feishu!.url })
                } else {
                  void runAction('file.open', {
                    filePath: it.filePath,
                    mode: 'orca',
                    workDir
                  })
                }
              }}
            />
            <IconButton
              icon="close"
              label="移除"
              tooltip="移除此上下文"
              size="xs"
              variant="ghost"
              onPress={() => void runAction('context.delete', { key: it.key })}
            />
          </Box>
        </Box>
        {!isLast ? <Separator /> : null}
      </Box>
    )
  }

  function renderInlineDraftComposer() {
    return (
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
          placeholder="标题"
          onChange={(v) => set(mdTitleAtom, v)}
        />
        <Textarea
          label="内容"
          labelHidden
          rows={3}
          value={mdBody}
          placeholder="输入内容…"
          onChange={(v) => set(mdBodyAtom, v)}
        />
        <Row justify="end" gap="xs">
          <Button
            size="xs"
            variant="ghost"
            onPress={() => set(draftMdTargetNodeAtom, '')}
          >
            取消
          </Button>
          <Button
            size="xs"
            variant="outline"
            onPress={() => void saveDraftMarkdown(false)}
          >
            存本地
          </Button>
          <Button
            size="xs"
            tone="accent"
            icon="cloud"
            disabled={feishuBusy}
            onPress={() => void saveDraftMarkdown(true)}
          >
            存为飞书
          </Button>
        </Row>
      </Box>
    )
  }

  return (
    <Stack gap="sm">
      {/* 极简顶栏 */}
      <Box direction="row" justify="between" align="center" gap="xs">
        <Text size="sm" weight="semibold">
          ContextDock
        </Text>
        <Box direction="row" align="center" gap="xs" shrink={false}>
          <IconButton
            icon="layers"
            label="全宽总控台"
            tooltip="打开全宽三栏总控台 (Cmd+Shift+K)"
            size="xs"
            variant="ghost"
            onPress={() => void plugin.request('hub.openFullDashboard')}
          />
          <IconButton
            icon="refresh"
            label="同步"
            tooltip="同步项目与检查飞书更新"
            size="xs"
            variant="ghost"
            onPress={() => void refreshAll()}
          />
        </Box>
      </Box>

      {/* 2.8 秒自动消失的单行静默反馈 */}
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

      {/* ================= 区块 1：当前项目上下文（自动跟随左侧对话，打勾即生效） ================= */}
      {currentProject ? (
        <Box
          direction="column"
          gap="sm"
          padding="sm"
          border
          radius="md"
          background="card"
        >
          <Box direction="row" align="center" justify="between" gap="xs">
            <Box direction="row" align="center" gap="xs" grow minWidth={0}>
              <Text size="sm" weight="semibold" truncate>
                {shortName(currentProject.title)}
              </Text>
              <Text size="xs" muted>
                {`已启用 ${projCheckedCount}`}
              </Text>
            </Box>
            <Box direction="row" align="center" gap="xs" shrink={false}>
              {isPeekingOtherProject ? (
                <Button
                  size="xs"
                  variant="ghost"
                  tone="accent"
                  onPress={() => set(manualProjectIdAtom, '')}
                >
                  回当前对话
                </Button>
              ) : null}
              <IconButton
                icon="more"
                label="项目操作"
                tooltip="AI 提炼 / 批量转飞书 / 查看其他项目"
                size="xs"
                variant={projMoreOpen ? 'solid' : 'ghost'}
                onPress={() => set(projMoreOpenAtom, !projMoreOpen)}
              />
            </Box>
          </Box>

          {/* 点右上「⋯」才出现的低频菜单 */}
          {projMoreOpen ? (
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
              <Button
                size="xs"
                variant="ghost"
                icon="zap"
                onPress={() => void triggerAiPopulate()}
              >
                AI 自动提炼
              </Button>
              {projUnboundCount > 0 ? (
                <Button
                  size="xs"
                  variant="ghost"
                  icon="cloud"
                  disabled={feishuBusy}
                  onPress={() => void convertNodeToFeishu(currentProject.id)}
                >
                  {`全部转飞书 (${projUnboundCount})`}
                </Button>
              ) : null}
              <Button
                size="xs"
                variant={showProjectPicker ? 'solid' : 'ghost'}
                icon="folder"
                onPress={() => set(showProjectPickerAtom, !showProjectPicker)}
              >
                切换其他项目
              </Button>
            </Box>
          ) : null}

          {showProjectPicker ? (
            <Box
              direction="column"
              gap="xs"
              padding="xs"
              border
              radius="sm"
              background="muted"
            >
              <Tree
                label="选择项目"
                items={buildProjectPickerTree(snap.nodes)}
                selected={currentProject.id}
                expanded={expandedKeys}
                maxHeight="sm"
                onSelect={({ key }) => {
                  const picked = snap.nodes.find((n) => n.id === key)
                  if (picked && picked.kind === 'group') return
                  set(manualProjectIdAtom, key)
                  set(showProjectPickerAtom, false)
                  set(projMoreOpenAtom, false)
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

          {/* 万能单行添加栏 */}
          <Box direction="row" align="center" gap="xs">
            <Box grow minWidth={0}>
              <Input
                label="添加项目上下文"
                labelHidden
                value={projOmnibox}
                placeholder="粘贴飞书链接，或输入标题回车…"
                disabled={feishuBusy}
                onChange={(v) => set(projOmniboxAtom, v)}
                onSubmit={(v) => void submitOmnibox(currentProject.id, v)}
              />
            </Box>
            {isWebUrl(projOmnibox) ? (
              <Button
                size="xs"
                tone="accent"
                disabled={feishuBusy}
                onPress={() => void submitOmnibox(currentProject.id, projOmnibox)}
              >
                {feishuBusy ? '同步中' : '绑定'}
              </Button>
            ) : null}
            <IconButton
              icon="folder"
              label="选择本地文件"
              tooltip="选择本地文件挂载到当前项目"
              size="sm"
              variant="outline"
              onPress={() =>
                void runAction('context.addFile', {
                  nodeId: currentProject.id,
                  pickNative: true
                })
              }
            />
          </Box>

          {draftTargetNode && draftTargetNode !== '_global'
            ? renderInlineDraftComposer()
            : null}

          {projectItems.length === 0 ? (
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
                暂无项目专属上下文
              </Text>
              <Button
                size="xs"
                variant="ghost"
                icon="zap"
                onPress={() => void triggerAiPopulate()}
              >
                AI 提炼
              </Button>
            </Box>
          ) : (
            <Box direction="column" gap="none" border radius="sm" background="none">
              {projectItems.map(({ item, subLabel, workDir }, idx) =>
                renderContextRow(
                  item,
                  subLabel,
                  workDir,
                  idx === projectItems.length - 1
                )
              )}
            </Box>
          )}
        </Box>
      ) : null}

      {/* ================= 区块 2：全局默认（所有对话通用，打勾即全局生效） ================= */}
      <Box
        direction="column"
        gap="sm"
        padding="sm"
        border
        radius="md"
        background="card"
      >
        <Box direction="row" align="center" justify="between" gap="xs">
          <Box direction="row" align="center" gap="xs" grow minWidth={0}>
            <Text size="sm" weight="semibold">
              全局默认
            </Text>
            <Text size="xs" muted>
              {`所有对话通用 · 已启用 ${globalCheckedCount}`}
            </Text>
          </Box>
          <Box direction="row" align="center" gap="xs" shrink={false}>
            {globalUnboundCount > 1 ? (
              <Button
                size="xs"
                variant="ghost"
                icon="cloud"
                disabled={feishuBusy}
                onPress={() => void convertNodeToFeishu('_global')}
              >
                全转飞书
              </Button>
            ) : null}
            <IconButton
              icon="add"
              label="添加全局上下文"
              tooltip="添加全局飞书链接或规则"
              size="xs"
              variant={globalAddOpen ? 'solid' : 'ghost'}
              onPress={() => set(globalAddOpenAtom, !globalAddOpen)}
            />
          </Box>
        </Box>

        {globalAddOpen ? (
          <Box direction="row" align="center" gap="xs">
            <Box grow minWidth={0}>
              <Input
                label="添加全局上下文"
                labelHidden
                value={globalOmnibox}
                placeholder="粘贴全局飞书链接，或输入标题回车…"
                disabled={feishuBusy}
                onChange={(v) => set(globalOmniboxAtom, v)}
                onSubmit={(v) => void submitOmnibox('_global', v)}
              />
            </Box>
            {isWebUrl(globalOmnibox) ? (
              <Button
                size="xs"
                tone="accent"
                disabled={feishuBusy}
                onPress={() => void submitOmnibox('_global', globalOmnibox)}
              >
                绑定
              </Button>
            ) : null}
            <IconButton
              icon="folder"
              label="选择全局参考文件"
              tooltip="选择全局参考文件"
              size="sm"
              variant="outline"
              onPress={() =>
                void runAction('context.addFile', {
                  nodeId: '_global',
                  pickNative: true
                })
              }
            />
          </Box>
        ) : null}

        {draftTargetNode === '_global' ? renderInlineDraftComposer() : null}

        {globalNode.items.length === 0 ? (
          <Text size="xs" muted>
            暂无全局默认上下文，点右上「+」可添加
          </Text>
        ) : (
          <Box direction="column" gap="none" border radius="sm" background="none">
            {globalNode.items.map((it, idx) =>
              renderContextRow(
                it,
                '',
                '',
                idx === globalNode.items.length - 1
              )
            )}
          </Box>
        )}
      </Box>

      {/* ================= 区块 3：项目产出归档（仅在有产出时才出现，默认收起为 1 行） ================= */}
      {projectOutputs.length > 0 ? (
        <Collapsible
          title={`产出归档 (${projectOutputs.length})`}
          defaultOpen={false}
        >
          <Stack gap="xs">
            {projectOutputs.slice(0, 10).map(({ out, subLabel, workDir }) => (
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
        </Collapsible>
      ) : null}
    </Stack>
  )
}
