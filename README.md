# ContextDock

**Multi-level AI Context Manager, Silent MCP Context Injector & Deliverable Tracker for Orca, Codex & Antigravity.**

ContextDock 解决在多项目、多层级子任务、多 AI 客户端（Orca / Codex / Antigravity）之间切换时**反复喂上下文、上下文散乱、聊天输出与产出文件难以追踪**的痛点：

- **单一挂载目录 (`ContextVault/`)，零污染原工程**：所有全局规范、项目层级配置、Markdown 上下文与历次产出归档统一保存在你指定的一个本地目录中，不在业务代码仓或论文目录里散落任何隐藏文件。
- **全局常驻 + 多级树 + 跨层级混搭勾选**：
  - 顶部置顶 `🌐 全局上下文`（支持一键设为 `📌 默认常驻` 或按需点选）；
  - 自动双向同步 Orca 左栏项目与工作区树，并支持为任意项目划分多级子方向（如 `博士开题 ➔ 插图绘制 / 文章撰写`）；
  - 支持跨任意层级勾选 **Markdown 文字上下文**、**飞书云文档 URL** 与 **本地文件引用**。
- **☁️ 飞书云文档托管 + 本地缓存按需增量拉取**：
  - **直接粘贴飞书链接**：支持将飞书 `/docx/`、`/wiki/` 链接一键挂载为上下文卡片，自动拉取一份本地 `.md` 缓存留存；
  - **本地 `.md` 一键上云**：支持把现有本地 `.md` 卡片单张或批量转为飞书云文档（日常直接在飞书里排版、协同管理）；
  - **元数据秒查，有变更才重拉**：每次读取上下文前先通过 `drive metas batch_query` 比对远端 `latest_modify_time`，未改动时零等待直接读取本地 `.md` 缓存，仅在飞书端发生修改时才重新拉取最新正文更新缓存（断网时自动回退本地缓存）。
- **告别“往对话框硬塞大段文本” (`context_dock` MCP 底层直供)**：
  - 通过 Orca `contributes.mcpServers` 自动向所有 Codex / Antigravity 会话挂载 `context_dock` MCP 服务；
  - 对话框保持 100% 干净，直接说正常人话即可自动拉取当前激活上下文；对话中途随时修改勾选，下一轮立即生效。
- **「上输入 · 下产出」迭代闭环**：
  - AI 完成任务调用 `record_task_output` 后，总结报告 (`result.md`) 与产出文件自动归档至该节点的 `outputs/`，并同步更新 Orca 左栏工作区卡片摘要与未读提醒；
  - 产出文件既可一键在 Orca 标签页或 Finder 打开，**也可直接打勾 `☑` 作为下一轮迭代任务的输入上下文**。
- **双视图 + 多通道启动**：
  - **Orca 右侧栏原生面板**：紧凑跟随左栏项目切换，随手勾选与查看产出；
  - **全宽三栏总控台**：支持 `Cmd+Shift+K`、点击底部状态栏、运行 `./open-console.sh` 或在 Orca 内双击 `ContextVault/ContextDock.contextdock` 展开；
  - 支持一键拉起 `🐋 Orca · Antigravity`、`🐋 Orca · Codex`、`⚡ Orca 后台会话` 及桌面原生屏幕操控最佳的 `🖥 Codex App`。

---

## 目录结构

```text
context-dock/
├── context-dock-plugin/                # Orca 原生插件 + MCP 服务 + 全宽总控台
│   ├── orca-plugin.json                # Orca Plugin Manifest v2 (>= 1.4.291)
│   └── src/
│       ├── vault-core.mjs              # ContextVault 本地文件系统存储引擎
│       ├── feishu-sync.mjs             # 飞书 URL 挂载、MD 一键转飞书文档与增量同步引擎
│       ├── mcp-server.mjs              # 标准 MCP (stdio) 上下文供血与产出归档服务
│       ├── panel.tsx                   # Orca 右侧栏原生组件面板
│       ├── editor.html                 # 全宽三栏总控台界面 (Custom Editor & Web Tab)
│       ├── dashboard-server.mjs        # 本地 127.0.0.1 实时 SSE 总控台服务
│       ├── macos-bridge.mjs            # macOS 原生选文件弹窗 & 多端启动桥接
│       └── worker.ts                   # Orca Worker (项目同步 / 状态栏 / Hooks)
├── scripts/
│   └── configure-mcp-path.mjs          # 按当前克隆路径自动配置 MCP 启动路径
├── open-console.sh                     # 一键在 Orca 标签页打开全宽三栏总控台
└── ContextVault/                       # 默认本地挂载数据目录 (已默认加入 .gitignore)
```

---

## 快速安装与启用 (macOS + Orca `>= 1.4.291`)

```bash
# 1. 根据当前机器路径写入 MCP 脚本绝对路径
node scripts/configure-mcp-path.mjs

# 2. 运行插件校验与测试
orca plugin validate ./context-dock-plugin
orca plugin test ./context-dock-plugin

# 3. 加载进 Orca 开发插件目录（首次加载按提示附加 --approve <fingerprint> 或在 Orca Settings → Plugins 中启用）
orca plugin dev load ./context-dock-plugin

# 4. 随时打开全宽三栏总控台
./open-console.sh
```

## License

[MIT](./LICENSE)
