# ContextDock (Orca Native Plugin + MCP Hub)

ContextDock 1.0 为 Orca 提供一体化的**多层级项目上下文点选、底层 MCP 静默供血（零对话框污染）与产出文件归档闭环**。

## 核心组件

- `src/vault-core.mjs`：本地单一挂载目录（默认 `../ContextVault`）读写引擎，支持 `_global/` 常驻全局上下文、多级项目树、外部文件零拷贝路径引用与各节点独立 `outputs/` 产出归档。
- `src/mcp-server.mjs`：通过 `contributes.mcpServers` 自动向 Orca 启动的所有 Codex / Antigravity 会话注入的 `context_dock` MCP 服务（提供 `get_active_context`、`record_task_output` 等工具）。
- `src/editor.html` 是本机 HTTP 服务的静态页面，由 `scripts/build-mindflow.mjs` 与 Hub 页面同步构建。浏览器访问 http://127.0.0.1:18960/ 。
- 在仓库根目录运行 `./scripts/install-dashboard.sh` 安装或更新用户级 LaunchAgent，登录后自动启动本机服务和算力桥接。MCP 使用挂载目录、调用会话和当前工作目录解析上下文。
