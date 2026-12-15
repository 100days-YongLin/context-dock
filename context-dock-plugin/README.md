# ContextDock 的 Orca 插件

本目录提供 `context_dock` MCP 服务。安装整个项目请从[仓库首页](../README.md)或 [Agent 安装说明](../INSTALL.md)开始，保留仓库目录结构。单独复制这个子目录不会安装 MindFlow 的用户级后台服务。

- `src/mcp-server.mjs` 处理 MCP 请求。
- `src/vault-core.mjs` 管理资料库、挂载配置和产出。
- `src/dashboard-server.mjs` 提供本机页面与接口。
- `src/editor.html` 从 [mindflow-ui](../mindflow-ui/) 生成。修改方式见[开发指南](../CONTRIBUTING.md)。
