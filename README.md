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
- **后台服务**。运行 `./open-console.sh` 打开 MindFlow，或直接访问已启动的 http://127.0.0.1:18960/ 。


---

## MindFlow 派活

在项目或任务点 **派活**。未启动的空白任务或子任务原地变为派活；已有对话或已是派活的任务会自动在其下创建派活子任务并继承上级产出；顶栏点 **派活** 则创建顶层派活任务。派活节点直接显示在列表、导图与工作台中，点击即可在右侧面板查看步骤进度、Markdown 结果、单步对话，并执行派发、审批、驳回、重试或暂停，完成后的结论也可继续被下游子任务继承。默认从一件事开始，选模型、写要求，用 **添加一步** 继续。箭头调整顺序，× 移除一步。也可从 **开发需求** 或 **论文写作** 开始，两者只预填可编辑的模型和指令。共同目标可选。点派发后按当前顺序执行，每步收到之前各步的结果，失败时停止。点 **记录** 可查看之前的任务。

1. 需要自定义时点 **高级编辑**，选择手动、半自动或全自动。半自动会在通用任务和实施步骤开始前等待确认。手动要求逐步启动。显式人工节点和单步确认在全自动下仍会停等。
2. **AI 规划** 可用一次模型调用生成另一份草稿。查看自动生成的依赖、项目目录、模型与指令后，再点 **执行计划**。普通保存和模板操作不调用模型。
3. 点击步骤设置交付物、验收标准、设备、目录与模型。点击卡片右侧箭头后再点击目标步骤可以添加或移除依赖。移动卡片不会改依赖。支持多上游、条件、审批、汇总与自动排列。验收或审批节点可指定上游返工目标，优先于失败分支。普通连线不允许形成循环。
4. 启动后由 Ubuntu Hub 调度。可关掉网页，在手机上打开同一 Hub 的 **派活** 进行审批。审批和异常数量显示在入口。原设备要保持联网。跨机器传递目标、所选文本和上游结论，文件路径不会自动复制，执行和验收应使用同一份项目文件。
5. 返工默认最多三轮，沿用原实施会话，重新运行下游验收。达到上限、回执不明或超时会停等人工处理。检查原会话再重试，避免重复执行。暂停和取消只阻止后续派发，已经提交给 Orca 的轮次需在 Orca 内处理。
6. **记录** 可查执行事件和复制旧草稿，**模板** 可复用步骤和目标。调用预算按派发次数计，包含手动重试、返工和补充指令，不代表实际费用或供应商余额。AI 验收结论取自该轮模型报告，重要交付可额外串联人工审批。

Hub（或本地直连模式的 `ContextVault`）在数据目录的 `plans.json` 持久化计划、输入资料、结果、模板和最近 20 版草稿。它与原有 `hub-state.json` 一起备份。重启会读取正在执行步骤的原会话，派发状态不明时不自动重复启动。部署 Hub 时同时更新 `server.mjs`、`stop.mjs`、`queue.mjs`、`workflows.mjs`、`plan-graph.mjs`、`images.mjs`、`attachments-local.mjs`、`history.mjs` 和 `public/index.html`，保留其他依赖模块。

在 Mac 上拖入、粘贴或选择文件时，MindFlow 优先引用原路径。画布文件卡会标注「路径引用」。引用没有文件大小限制，原件需保留在执行设备上。聊天中的小图片仍沿用图片预览。找不到原路径时才上传副本，每个文件最多 15 MB，聊天文件上传合计最多 24 MB。

待发消息的路径记录、图片和上传副本保存在 Hub 数据目录的 `queue-payloads/` 或本地挂载库的 `.queue-payloads/`。容器重建和备份时请保留整个数据目录，限制附件目录的访问权限。发送成功、撤回或移除后会只清理对应的排队记录，保留路径引用的原件。队首发送失败会暂停自动出队，核对会话后可点击「插队」重试或撤回编辑。

## 目录结构

```text
context-dock/
├── context-dock-plugin/                # Orca 原生插件 + MCP 服务 + 全宽总控台
│   ├── orca-plugin.json                # Orca Plugin Manifest v2 (>= 1.4.291)
│   └── src/
│       ├── vault-core.mjs              # ContextVault 本地文件系统存储引擎
│       ├── feishu-sync.mjs             # 飞书 URL 挂载、MD 一键转飞书文档与增量同步引擎
│       ├── mcp-server.mjs              # 标准 MCP (stdio) 上下文供血与产出归档服务
│       ├── editor.html                 # 本机 HTTP 页面
│       ├── dashboard-server.mjs        # 本地 127.0.0.1 实时 SSE 总控台服务
│       ├── macos-bridge.mjs            # macOS 原生选文件弹窗 & 多端启动桥接
│       └── remote-hub-bridge.mjs       # 算力桥接
├── mindflow-hub/                       # 24/7 Ubuntu 独立常驻总控后端 + 多算力机器反向接入代理
│   ├── server.mjs                      # 零第三方依赖常驻 HTTP/SSE/Long-Poll 总控服务 (Ubuntu)
│   ├── worker-agent.mjs                # 算力机反向心跳与领任务代理 (Mac Mini / MacBook Pro)
│   ├── public/index.html               # 曜石毛玻璃深色 × 苹果纸感浅色双主题画布 (含手机通勤端)
│   └── deploy/
│       ├── install-ubuntu-hub.sh       # Ubuntu systemd 一键常驻部署脚本
│       └── install-mac-worker.sh       # Mac Mini launchd + orca serve 24h 无头算力接入脚本
├── scripts/
│   └── configure-mcp-path.mjs          # 按当前克隆路径自动配置 MCP 启动路径
├── open-console.sh                     # 一键在 Orca 标签页打开全宽总控画布
└── ContextVault/                       # 默认本地挂载数据目录 (已默认加入 .gitignore)
```

---

## MindFlow 2.0：24/7 Ubuntu 独立后端 + 多算力机器接入（支持手机通勤操控）

MindFlow 支持 **纯本地直连模式**（默认零配置开箱即用）与 **24/7 Ubuntu 独立后端模式**（笔记本合盖通勤时，仍可在手机浏览器上把任务派发给家里/实验室常驻的 Mac Mini 执行；笔记本打开 Orca 后自动上线加入算力池）：

```bash
# 1. 在 24 小时在线的 Ubuntu 服务器上一键安装常驻总控 Hub (systemd)
git clone https://github.com/100days-YongLin/context-dock.git && cd context-dock
bash mindflow-hub/deploy/install-ubuntu-hub.sh --port 18960
# 脚本会自动生成并打印 MINDFLOW_TOKEN，将 18960 端口通过反向代理暴露即可在手机端随时访问

# 2. 在 24 小时开机的 Mac Mini 上一键配置无头算力守护 (launchd + orca serve)
bash mindflow-hub/deploy/install-mac-worker.sh \
  --hub https://<你的Ubuntu域名或IP:18960> \
  --token <MINDFLOW_TOKEN> \
  --id mac-mini --name "Mac Mini"

# 3. 在随身 MacBook Pro 的 Orca 画布右上角点击「配置 Hub」，填入同一 URL 与 Token：
#    - 打开电脑登录 Orca：MacBook Pro 自动显示在线，随时作为算力节点且可直接查看代码 Diff
#    - 合盖出门通勤：MacBook Pro 自动显示离线，手机端直接切到在线的 Mac Mini 继续多线程派发任务
```

---

### 画布操作

- 顶部第一行按 Orca 分组顺序显示项目，第二行显示该组子项目。切换分组会优先回到本次打开过的子项目。首次选择子项目时创建 MindFlow 页面，原工作区按机器和目录复用。点击第二行的「＋」可跨组搜索、自定义或移除工作区。移除会删除该页 MindFlow 任务，Orca 目录和会话仍保留。

- 左栏「Orca 会话」按当前工作区目录和机器展示在线会话，包括已关联的任务。点击未关联会话会将它添加到本页，再次点击回到同一个任务。仅浏览列表不会创建任务。Mac 插件通过只读的 Orca 本地标签页元数据补全空会话，元数据不可用时使用 CLI 列表。

- 点击顶部放大镜或按 `⌘K` / `Ctrl+K`，按工作区、任务、机器或模型搜索。可筛选运行中、待处理和有产出的节点，按回车定位首条结果。
- 默认列表左侧选任务，右侧查看详情和对话。手机上点任务打开详情，点右上角关闭按钮返回。拖动左侧手柄调整同级顺序。切换到导图可拖动节点，点击「自动排列」清除当前工作区的位置偏移。两种拖动都保留父子关系。
- 点任务名称旁的「编辑」修改标题和指令。未启动任务的指令随任务保存，已有会话的下一条消息保留为当前标签页草稿。保存不会自动发送。
- 输入框上方的「添加资料」用于搜索素材、接入飞书文档。聊天框支持直接粘贴剪贴板图片、拖入图片文件或点击图片按钮选图（最多 4 张，单张 ≤ 5MB、总计 ≤ 8MB），图片由目标执行机器写入本地附件目录并支持缩略图与大图预览。新建子任务会继承创建时父任务已有的产出。
- 子卡片名称就是角色名。连线后，父节点在下一条消息中获得直属角色名册，点抽屉中的「下属角色」可查看对应对话。父节点可通过 ContextDock 的 `list_child_agents` 查询进展，用 `dispatch_to_child_agent` 按角色委派，用 `read_child_agent` 读取对话与产出。重名时请指定子节点 ID。
- 首次委派按卡片上的模型和设备启动会话。跨机需要选择项目时，传入目标机已登记的 `targetWorkDir`。忙碌中的角色默认排队，需要立即插队时使用 `steer: true`。
- 桌面端回车发送，Shift + 回车换行。手机端回车换行，点击按钮发送。卡片与对话抽屉分别保存草稿，按工作区和节点隔离。浏览器允许 sessionStorage 时，同一标签页刷新可恢复草稿。
- 机器离线时点击节点上的提示切换在线机器，确认目标后再发送。跨机接力会创建新会话并携带上轮摘要，工作目录和文件需在目标机器上可用。已领取但超时的任务请先核实执行情况。

### 修改画布与回归检查

编辑 `mindflow-ui/` 下的页面模板、样式和脚本。Orca 和 Ubuntu 分别加载独立 HTML，两个入口均从同一套源码生成，无需安装打包依赖。构建时也会将共享模块（`layout.mjs`、`stop.mjs`、`queue.mjs`、`feishu-bot.mjs`、`team.mjs`、`labels.mjs`、`context.mjs`、`history.mjs`、`images.mjs`、`attachments-local.mjs`、`workflows.mjs`、`plan-graph.mjs`）从 `mindflow-hub/` 同步到插件，独立部署 Hub 时请连同这些模块一起发布。

从任务右端拉线可绑定飞书机器人。Hub 将密钥单独保存在数据目录的 `bot-secrets.json`，本地插件使用 Vault 下的 `.mindflow-bot-secrets.json`。文件权限为 `0600`，迁移时应与普通画布数据分开保护。首次绑定不会补发历史消息。发送超时后请先核对群消息，系统不会自动重发。

```bash
node scripts/build-mindflow.mjs
node scripts/build-mindflow.mjs --check
node --test tests/*.test.mjs
orca plugin check ./context-dock-plugin
orca plugin test ./context-dock-plugin
```

## 快速安装与启用 (macOS + Orca `>= 1.4.291`)

```bash
# 1. 根据当前机器路径写入 MCP 脚本绝对路径
node scripts/configure-mcp-path.mjs

# 2. 运行插件校验与测试
orca plugin validate ./context-dock-plugin
orca plugin test ./context-dock-plugin

# 3. 加载进 Orca 开发插件目录（首次加载按提示附加 --approve <fingerprint> 或在 Orca Settings → Plugins 中启用）
orca plugin dev load ./context-dock-plugin

# 4. macOS 安装或更新用户级后台服务，然后打开画布
./scripts/install-dashboard.sh
./open-console.sh
```

## License

[MIT](./LICENSE)

### Codex 桌面端任务（可选，macOS）

在已安装官方 Codex 桌面应用的 Mac 上运行 `node scripts/install-codex-hooks.mjs`，再运行 `./scripts/install-dashboard.sh`。安装器备份原有 hooks.json，只追加或更新自己的六项命令，不修改信任设置。若 Codex 提示审阅新 Hook，请在桌面端核对脚本。未启用 Hook 时仍可通过只读 SQLite 和 Worker 心跳对账。

在本机 http://127.0.0.1:18960 新建任务，选择「Codex 原生（CLI）」。执行设备需已安装并登录 Codex CLI。首次发送通过 `codex exec` 绑定线程，续聊通过 `codex exec resume` 沿用原线程，模型与思考强度在下一轮生效。运行时可排队或停止由此服务启动的进程。可导入本机已有桌面会话，也可用「打开 Codex 窗口」查看对应线程。CLI 沿用用户权限配置，共享会话不保证获得桌面专属浏览器授权。

本机读取 Codex Desktop 的 state_5.sqlite 与 thread_history_1.sqlite，不读取推理内容或工具参数。已绑定会话的状态、最新回复摘要和按需读取的历史可通过配置的 Hub 访问。独立 Hub 网页可查看已绑定任务，不能控制本机剪贴板。真实浏览器能力取决于桌面端插件与用户授权。
