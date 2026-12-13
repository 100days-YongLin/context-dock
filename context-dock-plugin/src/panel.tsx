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
  type PanelContext
} from 'orca'
import './protocol'
import type {
  ContextItemDto,
  FeishuFolderDto,
  OutputRunDto,
  VaultSnapshotDto
} from './vault-core.mjs'

const snapshotAtom = atom<VaultSnapshotDto | null>(null)
const statusNoticeAtom = atom<string>('')

const sessionOmniboxAtom = atom<string>('')
const globalOmniboxAtom = atom<string>('')
const globalAddOpenAtom = atom<boolean>(false)
const draftMdTargetNodeAtom = atom<string>('')
const mdTitleAtom = atom<string>('')
const mdBodyAtom = atom<string>('')
const feishuBusyAtom = atom<boolean>(false)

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

function cleanSingleLine(raw: string): string {
  return String(raw || '')
    .replace(/\s+/g, ' ')
    .trim()
}

function isWebUrl(raw: string): boolean {
  return /^https?:\/\/\S+/i.test(raw.trim())
}

function applySnap(next: unknown): void {
  if (next && typeof next === 'object' && 'nodes' in next) {
    set(snapshotAtom, next as VaultSnapshotDto)
  }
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
  const sessionOmnibox = read(sessionOmniboxAtom)
  const globalOmnibox = read(globalOmniboxAtom)
  const globalAddOpen = read(globalAddOpenAtom)
  const draftTargetNode = read(draftMdTargetNodeAtom)
  const mdTitle = read(mdTitleAtom)
  const mdBody = read(mdBodyAtom)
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
  const feishuRoot = snap.feishuRootFolder || null

  // 锁定当前对话节点（优先用实时会话 tabId，测试环境回退到 focusedNodeId；无活跃会话时绝不误绑任意历史会话）
  const activeSessionNodeId =
    (fd?.nodeId && fd.nodeId !== '_global' ? fd.nodeId : '') ||
    (snap.focusedNodeId && snap.focusedNodeId !== '_global'
      ? snap.focusedNodeId
      : '') ||
    ''

  const matchedSessionNode = activeSessionNodeId
    ? snap.nodes.find((n) => n.id === activeSessionNodeId) || null
    : null

  const sessionTitle =
    cleanSingleLine(fd?.tabTitle || matchedSessionNode?.title || '') ||
    '当前对话'
  const sessionWorkDir = matchedSessionNode?.workDir || ''
  const sessionFeishuFolder: FeishuFolderDto | null =
    matchedSessionNode?.feishuFolder || null

  // 若节点下含旧版子层级也一并平铺取出（对纯 session/<tabId> 即为其自身列表）
  const sessionItems: ContextItemDto[] = []
  const sessionOutputs: Array<{ out: OutputRunDto; workDir: string }> = []
  if (activeSessionNodeId) {
    for (const n of snap.nodes) {
      if (
        n.id === activeSessionNodeId ||
        n.id.startsWith(activeSessionNodeId + '/')
      ) {
        for (const it of n.items) sessionItems.push(it)
        for (const out of n.outputs) {
          sessionOutputs.push({ out, workDir: n.workDir || sessionWorkDir })
        }
      }
    }
    sessionOutputs.sort((a, b) => b.out.createdAt - a.out.createdAt)
  }

  const sessionCheckedCount = sessionItems.filter((i) => i.checked).length
  const globalCheckedCount = globalNode.items.filter((i) => i.checked).length
  const clip = snap.contextClipboard || null
  const clipCount = clip?.items?.length || 0
  const anyBoundFeishu = snap.nodes.some((n) =>
    n.items.some((i) => Boolean(i.feishu?.url))
  )

  async function copyCurrentSession(): Promise<void> {
    if (!activeSessionNodeId) return
    try {
      const res = (await plugin.request('hub.action', {
        name: 'session.copy',
        input: { nodeId: activeSessionNodeId }
      })) as { copiedCount: number; snapshot: VaultSnapshotDto }
      applySnap(res.snapshot)
      notify(`已复制 ${res.copiedCount} 项上下文，切到其他对话点「粘贴」即可`)
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 4500)
    }
  }

  async function pasteIntoCurrentSession(): Promise<void> {
    if (!activeSessionNodeId && !fd?.tabId) return
    try {
      const res = (await plugin.request('hub.action', {
        name: 'session.paste',
        input: {
          targetNodeId: activeSessionNodeId,
          tabId: fd?.tabId || '',
          title: sessionTitle,
          workDir: sessionWorkDir,
          workspaceId: fd?.workspaceId || ''
        }
      })) as { pastedCount: number; fromTitle: string; snapshot: VaultSnapshotDto }
      applySnap(res.snapshot)
      notify(`已粘贴 ${res.pastedCount} 项上下文并启用`)
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 4500)
    }
  }

  async function bindFeishuToNode(
    targetNodeId: string,
    rawUrl: string
  ): Promise<void> {
    const trimmed = rawUrl.trim()
    if (!trimmed) return
    set(feishuBusyAtom, true)
    notify('正在同步飞书文档…', 0)
    try {
      const res = (await plugin.request('hub.action', {
        name: 'feishu.addUrl',
        input: {
          nodeId: targetNodeId,
          sessionTitle: targetNodeId === '_global' ? '' : sessionTitle,
          workDir: targetNodeId === '_global' ? '' : sessionWorkDir,
          url: trimmed,
          autoPin: targetNodeId === '_global' ? true : undefined,
          checked: true
        }
      })) as { title: string; snapshot: VaultSnapshotDto }
      applySnap(res.snapshot)
      if (targetNodeId === '_global') {
        set(globalOmniboxAtom, '')
        set(globalAddOpenAtom, false)
      } else {
        set(sessionOmniboxAtom, '')
      }
      notify(`已绑定：${res.title}`)
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 4500)
    } finally {
      set(feishuBusyAtom, false)
    }
  }

  async function submitOmnibox(
    targetNodeId: string,
    rawText: string
  ): Promise<void> {
    const val = String(rawText || '').trim()
    if (!val || !targetNodeId) return

    if (isWebUrl(val)) {
      await bindFeishuToNode(targetNodeId, val)
      return
    }

    if (val.startsWith('/') || val.startsWith('~/')) {
      const added = await runAction('context.addFile', {
        nodeId: targetNodeId,
        sessionTitle: targetNodeId === '_global' ? '' : sessionTitle,
        workDir: targetNodeId === '_global' ? '' : sessionWorkDir,
        filePath: val,
        checked: true
      })
      if (!added) return
      if (targetNodeId === '_global') {
        set(globalOmniboxAtom, '')
        set(globalAddOpenAtom, false)
      } else {
        set(sessionOmniboxAtom, '')
      }
      notify('已挂载文件')
      return
    }

    set(mdTitleAtom, val)
    set(mdBodyAtom, '')
    set(draftMdTargetNodeAtom, targetNodeId)
    if (targetNodeId === '_global') set(globalOmniboxAtom, '')
    else set(sessionOmniboxAtom, '')
  }

  async function convertOneToFeishu(key: string): Promise<void> {
    set(feishuBusyAtom, true)
    notify('正在归档到飞书 PromptRules 对应文件夹…', 0)
    try {
      const res = (await plugin.request('hub.action', {
        name: 'feishu.convertOne',
        input: { key }
      })) as { title: string; snapshot: VaultSnapshotDto }
      applySnap(res.snapshot)
      notify(`已归档至飞书：${res.title}`)
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 4500)
    } finally {
      set(feishuBusyAtom, false)
    }
  }

  async function saveDraftMarkdown(asFeishu: boolean): Promise<void> {
    const targetId = draftTargetNode || activeSessionNodeId || '_global'
    const cleanTitle = mdTitle.trim()
    if (!cleanTitle) return

    const snapAfter = (await runAction('context.upsertMd', {
      nodeId: targetId,
      sessionTitle: targetId === '_global' ? '' : sessionTitle,
      workDir: targetId === '_global' ? '' : sessionWorkDir,
      title: cleanTitle,
      content: mdBody,
      autoPin: targetId === '_global' ? true : undefined,
      checked: true
    })) as VaultSnapshotDto | null
    if (!snapAfter) return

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

  async function refreshAll(): Promise<void> {
    const latest = await plugin.request('hub.getSnapshot')
    applySnap(latest)
    if (anyBoundFeishu) {
      try {
        const res = (await plugin.request('hub.action', {
          name: 'feishu.syncChanged',
          input: { force: false }
        })) as {
          updatedCount: number
          updatedTitles: string[]
          offlineFallback?: boolean
          snapshot: VaultSnapshotDto
        }
        applySnap(res.snapshot)
        if (res.offlineFallback) {
          notify('飞书离线回退：当前暂用本地缓存')
        } else if (res.updatedCount > 0) {
          notify(`已拉取飞书最新修改：${res.updatedTitles.join('、')}`)
        } else {
          notify('飞书文档无变更，本地缓存已是最新')
        }
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), 4500)
      }
    }
  }

  function renderContextRow(
    it: ContextItemDto,
    workDir: string,
    isLast: boolean
  ) {
    const hasFeishu = Boolean(it.feishu?.url)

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
              label={it.title}
              checked={it.checked}
              onChange={(checked) =>
                void runAction('context.toggle', { key: it.key, checked })
              }
            />
          </Box>

          <Box direction="row" align="center" gap="xs" shrink={false}>
            {it.nodeId === '_global' ? (
              <Button
                size="xs"
                variant={it.autoPin ? 'outline' : 'ghost'}
                tone={it.autoPin ? 'accent' : 'neutral'}
                tooltip={
                  it.autoPin
                    ? '当前默认常驻（清空勾选时保留）；点击改为非常驻'
                    : '点击设为全局默认常驻'
                }
                onPress={() =>
                  void runAction('context.togglePin', { key: it.key })
                }
              >
                {it.autoPin ? '常驻' : '设常驻'}
              </Button>
            ) : null}
            {hasFeishu ? (
              <Badge tone="accent">飞书</Badge>
            ) : it.kind === 'md' ? (
              <Button
                size="xs"
                variant="ghost"
                icon="cloud"
                disabled={feishuBusy}
                tooltip="一键创建到飞书 PromptRules 对应文件夹"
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
              tooltip="从当前列表移除"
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
          placeholder="文档标题"
          onChange={(v) => set(mdTitleAtom, v)}
        />
        <Textarea
          label="内容"
          labelHidden
          rows={3}
          value={mdBody}
          placeholder="输入规范内容（创建后自动归入飞书 PromptRules 对应文件夹）…"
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
            仅存本地
          </Button>
          <Button
            size="xs"
            tone="accent"
            icon="cloud"
            disabled={feishuBusy}
            onPress={() => void saveDraftMarkdown(true)}
          >
            创建飞书文档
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
          <Button
            size="xs"
            variant="outline"
            tone="accent"
            icon="layers"
            tooltip="打开 MindFlow 多线程思维导图任务画布 (Cmd+Shift+K)"
            onPress={() => void plugin.request('hub.openFullDashboard')}
          >
            多线程画布
          </Button>
          {feishuRoot?.url ? (
            <Button
              size="xs"
              variant="ghost"
              icon="folder"
              tooltip="在飞书中打开 PromptRules 知识库"
              onPress={() =>
                void runAction('feishu.openUrl', { url: feishuRoot.url })
              }
            >
              飞书库
            </Button>
          ) : null}
          <IconButton
            icon="refresh"
            label="同步"
            tooltip="检查飞书文档是否有更新"
            size="xs"
            variant="ghost"
            onPress={() => void refreshAll()}
          />
        </Box>
      </Box>

      {/* 2.8 秒自动消失的单行静默提示 */}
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

      {/* ================= 区块 1：本对话生效（支持一键复制 / 跨对话粘贴） ================= */}
      {activeSessionNodeId ? (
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
              <Badge tone="accent">本对话</Badge>
              <Box grow minWidth={0}>
                <Text size="xs" weight="semibold" truncate>
                  {sessionTitle}
                </Text>
              </Box>
            </Box>

            <Box direction="row" align="center" gap="xs" shrink={false}>
              {sessionFeishuFolder?.url ? (
                <IconButton
                  icon="folder"
                  label="打开本对话飞书目录"
                  tooltip={`打开飞书文件夹：${sessionFeishuFolder.name || sessionTitle}`}
                  size="xs"
                  variant="ghost"
                  onPress={() =>
                    void runAction('feishu.openUrl', {
                      url: sessionFeishuFolder.url
                    })
                  }
                />
              ) : null}
              {sessionItems.length > 0 ? (
                <Button
                  size="xs"
                  variant="ghost"
                  icon="copy"
                  tooltip="复制本对话勾选的上下文，切到其他对话点「粘贴」即可复用"
                  onPress={() => void copyCurrentSession()}
                >
                  {sessionCheckedCount > 0 &&
                  sessionCheckedCount < sessionItems.length
                    ? `复制 (${sessionCheckedCount})`
                    : '复制'}
                </Button>
              ) : null}
              {clipCount > 0 ? (
                <Button
                  size="xs"
                  variant="outline"
                  tone="accent"
                  tooltip={`粘贴来自「${clip?.fromTitle || '其他对话'}」的 ${clipCount} 项上下文`}
                  onPress={() => void pasteIntoCurrentSession()}
                >
                  {`粘贴 (${clipCount})`}
                </Button>
              ) : null}
            </Box>
          </Box>

          {/* 单行万能输入栏 */}
          <Box direction="row" align="center" gap="xs">
            <Box grow minWidth={0}>
              <Input
                label="添加本对话上下文"
                labelHidden
                value={sessionOmnibox}
                placeholder="粘贴飞书链接，或输入标题回车…"
                disabled={feishuBusy}
                onChange={(v) => set(sessionOmniboxAtom, v)}
                onSubmit={(v) => void submitOmnibox(activeSessionNodeId, v)}
              />
            </Box>
            {isWebUrl(sessionOmnibox) ? (
              <Button
                size="xs"
                tone="accent"
                disabled={feishuBusy}
                onPress={() =>
                  void submitOmnibox(activeSessionNodeId, sessionOmnibox)
                }
              >
                {feishuBusy ? '同步中' : '绑定'}
              </Button>
            ) : null}
            <IconButton
              icon="folder"
              label="选择本地文件"
              tooltip="选择本地文件挂载到本对话"
              size="sm"
              variant="outline"
              onPress={() =>
                void runAction('context.addFile', {
                  nodeId: activeSessionNodeId,
                  sessionTitle,
                  workDir: sessionWorkDir,
                  pickNative: true
                })
              }
            />
          </Box>

          {draftTargetNode && draftTargetNode !== '_global'
            ? renderInlineDraftComposer()
            : null}

          {sessionItems.length === 0 ? (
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
                本对话暂无专属上下文
              </Text>
              {clipCount > 0 ? (
                <Button
                  size="xs"
                  variant="ghost"
                  tone="accent"
                  onPress={() => void pasteIntoCurrentSession()}
                >
                  {`粘贴刚复制的 ${clipCount} 项`}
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
              {sessionItems.map((it, idx) =>
                renderContextRow(
                  it,
                  sessionWorkDir,
                  idx === sessionItems.length - 1
                )
              )}
            </Box>
          )}
        </Box>
      ) : null}

      {/* ================= 区块 2：全局生效（所有对话默认带上） ================= */}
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
              全局生效
            </Text>
            <Text size="xs" muted>
              {`所有对话共享 · ${globalCheckedCount}`}
            </Text>
          </Box>
          <Box direction="row" align="center" gap="xs" shrink={false}>
            {globalNode.feishuFolder?.url ? (
              <IconButton
                icon="folder"
                label="打开全局飞书目录"
                tooltip="打开飞书文件夹：PromptRules / 全局"
                size="xs"
                variant="ghost"
                onPress={() =>
                  void runAction('feishu.openUrl', {
                    url: globalNode.feishuFolder!.url
                  })
                }
              />
            ) : null}
            <IconButton
              icon="add"
              label="添加全局上下文"
              tooltip="添加全局飞书文档或规则"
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
            暂无全局上下文，点右上「+」添加
          </Text>
        ) : (
          <Box
            direction="column"
            gap="none"
            border
            radius="sm"
            background="none"
          >
            {globalNode.items.map((it, idx) =>
              renderContextRow(it, '', idx === globalNode.items.length - 1)
            )}
          </Box>
        )}
      </Box>

      {/* ================= 区块 3：本对话产出归档（仅在有产出时出现，默认收起 1 行） ================= */}
      {sessionOutputs.length > 0 ? (
        <Collapsible
          title={`产出归档 (${sessionOutputs.length})`}
          defaultOpen={false}
        >
          <Stack gap="xs">
            {sessionOutputs.slice(0, 10).map(({ out, workDir }) => (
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
                      {out.title}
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
