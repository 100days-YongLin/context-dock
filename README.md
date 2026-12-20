# ContextDock · MindFlow

**macOS 内测版**　[Android 连接指南](#在-android-手机上连接画布) · [内测路线](docs/beta.md) · [定制自己的客户端](docs/client.md) · [提交内测反馈](https://github.com/100days-YongLin/context-dock/issues/new?template=beta-feedback.md)

**在一台 Mac 上，让多个 Agent 并行工作。** 把飞书需求文档和 GitHub 仓库连到主控任务，主控按职责分派工作。你可以在同一张 **MindFlow** 画布上切换各条对话，查看进度、回答问题、收取交付文件。**ContextDock** 负责把所选资料交给 Agent，并归档结果。

**新任务优先直连，旧任务按原方式继续。** 在运行设备上登录 Codex 或 Antigravity CLI 后，可直接使用 MindFlow。已有 Orca 节点可以继续用原会话，也可点「Orca 会话 · 直连接力」另建下游。需要在原节点保留历史并切换执行方式时，先看[迁移与回退指南](docs/direct-migration.md)。

## 安装 MindFlow.app

### 独立安装，无需 Orca

准备 macOS 13 或更新版本、Git、Node.js 22+、Python 3 和带 Swift 的 Xcode 命令行工具。在本机安装并登录至少一种引擎，确认终端能找到 `codex` 或 `agy`。无需 npm 安装依赖。已有安装请先看[原地升级与回退](docs/setup.md#独立安装与原地升级)，保留原仓库和资料库。

首次安装在终端粘贴下面整行。它会完整克隆源码，自动预检、安装、自检并打开 App。任一步失败都会停止，保留原目录。

```bash
git clone --branch main https://github.com/100days-YongLin/context-dock.git "$HOME/Applications/context-dock" && "$HOME/Applications/context-dock/Install.command"
```

已完整克隆的用户可在原仓库双击 **Install.command**。如果 Finder 找不到 Node，请在能运行 `node` 的终端进入该仓库执行 `./Install.command`。**安装后请保留源码目录。** 全新、干净的官方克隆会建立本机 `personal` 分支，可从「入门」→「客户端与版本」升级，也可用[直连引擎定制](docs/client.md)。

新建任务时选择本机、直连和已登录的 Codex 或 Antigravity，核对工作目录。可以先发「只回复已连接，不读写文件」验证模型，这一步会使用模型额度。原 Orca 会话保留原执行方式。

### 通过 Orca 安装（兼容模式）

首次安装由 Orca 拉取源码，在本机编译并安装到 `~/Applications/MindFlow.app`。以后在 Spotlight 搜索 **MindFlow** 就能打开，也可以把图标留在程序坞。

准备一台运行 macOS 13 或更新系统的 Mac，打开 Orca 1.4.291 或更新版本，确认至少一个模型能正常对话。安装需要 Git、Node.js 22 或更新版本、Python 3 和带 Swift 的 Xcode 命令行工具。无需另配服务器、飞书或第三方密钥。

**复制下面整句话**，发给能在这台 Mac 上执行命令的 Orca Agent。

> 请帮我安装 https://github.com/100days-YongLin/context-dock ，按 INSTALL.md 在本机安装并验证 MindFlow.app，完成后打开应用，保留网页入口。遇到首次插件授权时停下来让我确认。

1. **核对授权。** 如果安装停在插件审批，打开 Orca → Settings → Plugins，核对 ContextDock 的目录与 Agent 报告的路径一致。批准后回到原对话，发送「已批准，请继续安装并验收」。无需重新克隆。
2. **确认连接。** 看到 MindFlow 独立窗口后，在 Orca **新开一个对话**，发送「请实际调用 context_dock 的 get_active_context，只告诉我调用是否成功，不输出资料」。返回空资料也算成功。
3. **遇到问题。** 如果 App 或网页打不开，或能打开但新对话找不到工具，查看[对应的排障步骤](docs/setup.md#常见问题)。如果你已明确要求安装，下一条可以只发仓库链接。单独分享链接不会触发安装。

**已有网页版？** 在原仓库加装 App，独立版运行 `./Install.command`，Orca 版运行 `node scripts/setup-macos.mjs`。请保留源码目录，画布和后台服务仍从这里运行。关窗或退出 App 后，已交给后台的任务可以继续。可随时打开[本机网页版](http://127.0.0.1:18960/)，它和 App 使用同一份项目数据。

[Agent 安装说明](INSTALL.md) · [手动安装与排障](docs/setup.md) · [画布与派活](docs/workflows.md) · [多机部署](docs/hub.md) · [开发指南](CONTRIBUTING.md)

![主控根据飞书需求和 GitHub 仓库分派任务，三个 Agent 并行推进版本发布](docs/images/mindflow.png)

## 在 Android 手机上连接画布

在 Android 8.0 或更新版本上安装独立的 MindFlow App。仓库提供[安卓工程](android/README.md)，可用 Android Studio 打开 `android/`，选择已连接的测试手机并运行 `app`，也可以[自行构建 APK](docs/setup.md#安装-android-app)。

在 Mac 上运行本机 **Dashboard**，打开要共享的画布，选择「账号和设备」。只运行 Worker 的电脑没有手机入口。

**[账号跨网连接](docs/setup.md#账号跨网连接)** 使用 HTTPS，**中继服务能读取转发的消息、回复和文件内容**。请先确认允许资料经过中继，再按以下步骤连接。

1. 在 Mac 展开「MindFlow 账号」，未登录时预选「全部画布」，**同一账号可访问当前工作区已有和以后新增的画布**。若只想分享这一张，先选「当前画布」。核对范围后点「注册并连接」或「登录并连接」。
2. 在 Android 1.3.0 登录同一账号。只有一台电脑在线分享时会自动进入，多台时在「我的电脑」中选择。分享全部画布时，手机先打开 Mac 选定的画布，之后可在任务列表中[切换画布](docs/setup.md#在手机上切换画布)。
3. 登录有效且账号和工作区未变时，Dashboard 重启后按原授权范围恢复。旧版单画布授权不会自动扩大。用完在 Mac 点「暂停连接」，取消自动恢复。

**在同一受信任的 Wi-Fi 下**，可以通过 HTTPS [局域网配对](docs/setup.md#局域网发现与配对)，无需账号。在 Mac 开启局域网发现，手机选择「局域网连接」后点电脑，或从 Mac 邀请手机。自动发现受限时可[定向查找电脑](docs/setup.md#定向查找电脑)。本人核对两端的**六位码和证书指纹前 12 位**，一致后在手机点「一致，确认连接」，在 Mac 点「一致，允许连接」。单张画布授权 15 分钟，期间可自动重连。

也可用[网页扫码](docs/setup.md#手机浏览器扫码)，无需安装手机 App，默认 HTTP 未加密。[断线排查与撤销授权](docs/setup.md#断线与撤销)

## 先试用，再开始自己的项目

点「开始使用」→「示例画布 · 零 Token」。关掉引导后，可以从顶部「入门」（窄屏显示「?」）重新进入。

在「StarNote v2.4」示例里，主控读取飞书需求和 GitHub 仓库，把离线编辑功能拆成三路工作。研发实现本地保存，测试验证断网重连，文档 Agent 同步编写发布说明。点卡片查看各自的指令、进度和结果，点「查看结果」看主控如何汇总。演示使用虚构数据，不调用模型，也不需要登录飞书或 GitHub。

想在自己的项目里试一次？看[如何让主控并行分派任务](docs/workflows.md#让主控并行分派任务)。

## 跑通第一条任务

1. 选一个可用于练习的项目目录。使用 Orca 时先在 Orca 打开它。在示例底部点「选择我的工作区」，或从「入门」点「打开工作区」。如果「入门」推荐的路径正是你的项目，直接点「使用此工作区」。注意别选到 ContextDock 安装目录。
2. 点「新建任务」或左下角「＋ 新建」，选本机和已登录的模型。点「填入示例指令」预览内容。已有任务的工作区可以手动粘贴下文。核对后点「创建并运行」，这一步会使用模型额度。

   > 调用 context_dock 的 get_active_context。只读查看项目 README，写三条上手建议。没有 README 时，只列出一级文件夹。用 record_task_output 将结果归档到当前节点，标题为「首次体验」。不要修改项目文件。如果工具不可用，请告诉我缺少哪个工具。

3. 点任务卡右上角带数字的文件图标，打开结果报告 `result.md`。如果只有聊天回复，先让 Agent 核对 `record_task_output` 的回执。确认归档后，可点「新建子任务」继承这份结果，交给另一个 Agent 核对。

## 接下来可以做什么

想改 MindFlow 本身？从任务右侧拉线，选择「连接 MindFlow 客户端」。查看改动、运行验证，确认后再应用。个人版本留在本机。[了解源码定制](docs/client.md)

| 想做的事 | 在 MindFlow 里怎么做 |
| --- | --- |
| 让 Agent 记住不同项目的规范 | 将通用规则放到全局，在项目下勾选专属 Markdown、文件或飞书文档。每次调用 MCP 读取当前选择。 |
| 让开发和验收分开做 | 给父任务连接两个子任务，分别填写职责。父 Agent 可以分派工作、读取回复，再把结论交给你。 |
| 让任务按顺序执行 | 用「派活」安排步骤，在发布前加一个人工审批。失败时查看记录，再决定重试或返工。 |
| 让 Agent 参考网页 | 从任务左侧拉线，粘贴网页链接，给它起个容易辨认的标题。Agent 会收到标题和链接，按需查阅。[查看用法](docs/workflows.md#把网页作为上游资料) |
| 让 Agent 在后台处理网页 | 在本机 Orca 托管的 Codex 对话里点[「后台浏览器」](docs/workflows.md#后台浏览器)。首次使用自动安装、注册并自检，登录状态与日常 Chrome 分开。 |
| 关联 HZPJ 事项 | 把项目连到任务上游做查询，连到下游并明确要求交付才会写入。需要另行配置个人 MCP。 |
| 在手机上处理任务 | 在 Mac 打开「账号和设备」，选择[账号跨网](docs/setup.md#账号跨网连接)、[局域网配对](docs/setup.md#局域网发现与配对)或[网页扫码](docs/setup.md#手机浏览器扫码)。 |
| 查看直连引擎的能力 | 在直连任务中单独发送 `/help`，按当前引擎实际支持的[原生指令](docs/workflows.md#直连原生指令)操作。 |
| 从另一台机器继续 | 可选部署 Hub 和 Worker。先准备好目标机上的目录和账号，文件不会随路径自动迁移。 |

## 本机安装会改变什么

- 推荐 **macOS 13+ 和已登录的直连 CLI**。准备 Git 2.38 或更高版本、Node.js 22 或更高版本、Python 3。使用 Orca 插件时另需 Orca ≥ 1.4.291 及其 CLI。前端已构建，无需运行 `npm install`。
- 两种安装方式都会用用户级 LaunchAgent 启动只监听本机的画布服务。仅 Orca 安装会将本机插件目录加载到 Orca 并注册插件 MCP。**安装后请保留仓库目录。**
- 默认资料库在仓库内的 `ContextVault/`，已被 Git 忽略。删除仓库或执行 `git clean -fdx` 前务必备份。已挂载外部资料库的用户应备份实际目录和挂载配置。
- 本地存储不等于离线推理。发给 Agent 的内容会交给选定的模型处理。飞书、HZPJ、后台浏览器和远程 Hub 均为可选项。

[MIT 许可证](LICENSE) · [反馈问题](https://github.com/100days-YongLin/context-dock/issues)
