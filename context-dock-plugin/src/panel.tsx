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
  type PanelContext
} from 'orca'
import './protocol'
import type { VaultSnapshotDto } from './vault-core.mjs'

const snapshotAtom = atom<VaultSnapshotDto | null>(null)
const statusNoticeAtom = atom<string>('')
const composerModeAtom = atom<'none' | 'md' | 'subnode'>('none')

const mdTitleAtom = atom('draftMdTitle', '', { persist: 'plugin' })
const mdBodyAtom = atom('draftMdBody', '', { persist: 'plugin' })
const mdAutoPinAtom = atom<boolean>(false)

const subNodeTitleAtom = atom<string>('')
const launchTargetAtom = atom('launchTarget', 'orca-antigravity', { persist: 'plugin' })
const taskPromptAtom = atom('draftTaskPrompt', '', { persist: 'plugin' })
const launchingAtom = atom<boolean>(false)

function applySnap(next: unknown): void {
  if (next && typeof next === 'object' && 'nodes' in next) {
    set(snapshotAtom, next as VaultSnapshotDto)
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

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('vault.changed', (snap) => {
      set(snapshotAtom, snap)
    })
  )

  ctx.subscriptions.push(
    on('workspace.changed', ({ context }) => {
      if (!context) return
      void plugin.request('hub.getSnapshot').then((snap) => set(snapshotAtom, snap))
    })
  )

  void plugin
    .request('hub.getSnapshot', { syncHost: true })
    .then((snap) => set(snapshotAtom, snap))
    .catch((err) => set(statusNoticeAtom, String(err)))
}

export default function ContextDockPanel() {
  const snap = read(snapshotAtom)
  const notice = read(statusNoticeAtom)
  const composerMode = read(composerModeAtom)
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

  const nodeOptions = snap.nodes.map((n) => {
    const indent = n.id === '_global' ? '' : '　'.repeat(Math.max(0, n.depth - 1))
    const prefix = n.id === '_global' ? '🌐 ' : n.depth > 1 ? `${indent}↳ ` : '📁 '
    const suffix = n.checkedCount > 0 ? ` (已勾 ${n.checkedCount})` : ''
    return {
      value: n.id,
      label: `${prefix}${n.title}${suffix}`
    }
  })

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
    await runAction('node.create', {
      parentNodeId: isGlobal ? '' : activeNode.id,
      title: subTitle.trim()
    })
    set(subNodeTitleAtom, '')
    set(composerModeAtom, 'none')
    set(statusNoticeAtom, `已创建节点「${subTitle.trim()}」`)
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

      {/* 节点切换器（自动跟随 Orca 左栏工作区，也支持跨层级切过去借用上下文） */}
      <Box direction="column" gap="xs" padding="xs" border radius="md" background="card">
        <Select
          label="当前项目或子层级"
          labelHidden
          value={activeNode.id}
          options={nodeOptions}
          onChange={(val) => void runAction('node.focus', { nodeId: val })}
        />
        <Row justify="between" align="center" wrap gap="xs">
          <Row gap="xs" wrap>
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
              icon="folder"
              onPress={() =>
                set(composerModeAtom, composerMode === 'subnode' ? 'none' : 'subnode')
              }
            >
              {isGlobal ? '新项目' : '新子级'}
            </Button>
          </Row>
          {!isGlobal ? (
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
        <Card title={isGlobal ? '新建一级项目' : `在「${activeNode.title}」下新建子层级`}>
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
        title={`输入上下文 (${activeNode.items.length})`}
        description="勾选后通过 MCP 静默生效，无需填充对话框"
      >
        {activeNode.items.length === 0 ? (
          <EmptyState
            icon="file-text"
            title="当前节点暂无上下文"
            description="点击上方「+ 文字」或「+ 选文件」添加"
          />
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
        title={`产出文件与工作结果 (${activeNode.outputs.length})`}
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
