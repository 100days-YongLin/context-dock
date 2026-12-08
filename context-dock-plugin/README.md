# ContextDock (Orca Native Plugin + MCP Hub)

ContextDock 1.0 为 Orca 提供一体化的**多层级项目上下文点选、底层 MCP 静默供血（零对话框污染）与产出文件归档闭环**。

## 核心组件

- `src/vault-core.mjs`：本地单一挂载目录（默认 `../ContextVault`）读写引擎，支持 `_global/` 常驻全局上下文、多级项目树、外部文件零拷贝路径引用与各节点独立 `outputs/` 产出归档。
- `src/mcp-server.mjs`：通过 `contributes.mcpServers` 自动向 Orca 启动的所有 Codex / Antigravity 会话注入的 `context_dock` MCP 服务（提供 `get_active_context`、`record_task_output` 等工具）。
- `src/panel.tsx`：Orca 右侧栏原生组件面板（上：输入上下文勾选；下：产出文件打开与勾选复用；底：跨级清单与一键拉起会话）。
- `src/editor.html` + `src/dashboard-server.mjs`：全宽三栏总控台（支持通过双击 `ContextDock.contextdock` 作为 Orca 自定义编辑器打开，或通过 `Cmd+Shift+K` / 状态栏在 Orca 内置标签页展开）。
- `src/worker.ts`：Orca 插件主 Worker，实时监听 `workspace.changed` 跟随左栏切换节点、更新底部状态栏，并通过 `agent.launch.before` 钩子为本地终端会话静默注入上下文环境变量。
