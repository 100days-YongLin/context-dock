# ContextDock · MindFlow

**macOS 内测版**　[内测路线](docs/beta.md) · [定制自己的客户端](docs/client.md) · [提交内测反馈](https://github.com/100days-YongLin/context-dock/issues/new?template=beta-feedback.md)

把 Orca 里的项目、资料和 Agent 放在同一张画布上。**ContextDock** 让 Agent 读取你选中的资料、归档结果，**MindFlow** 让你看见谁在做什么、哪一步需要你决定，以及下一步可以复用哪些产出。

## 发给 Orca Agent 安装

在 Mac 上打开 Orca，给能执行本机命令的 Agent 发下面这句话。用已有的 Orca 账号和模型即可，无需配置服务器。

> 请帮我安装 https://github.com/100days-YongLin/context-dock ，按仓库根目录 INSTALL.md 完成本机预检、安装和验收，打开 MindFlow。遇到首次插件授权时停下来让我确认。

已经告诉 Agent「帮我安装这个项目」？下一条只粘贴仓库链接即可。单独分享链接不会自动执行代码。首次授权请在 Orca 核对插件来源和本机路径。

[Agent 安装说明](INSTALL.md) · [手动安装与排障](docs/setup.md) · [画布与派活](docs/workflows.md) · [多机部署](docs/hub.md) · [开发指南](CONTRIBUTING.md)

![MindFlow 画布示例，展示城市漫游项目的资料、任务分工和交付目标](docs/images/mindflow.png)

## 先试用，再开始自己的项目

打开「入门」，可以先看一张带有示例资料、分工和交付物的交互画布。示例不调用模型。准备好后选择自己的 Orca 工作区，核对本机可用的 Agent 和登录状态。

**想改 MindFlow 本身？** 在本机从任务右侧拉线，选择「连接 MindFlow 客户端」。试着让 Agent「把左下角的『＋ 新建』改成『＋ 新建任务』」。查看改动、运行验证，确认后再应用。个人版本留在本机，支持检查官方更新和撤销最近一次应用或升级。[了解源码定制](docs/client.md)

## 跑通第一条任务

1. 打开 [本机 MindFlow](http://127.0.0.1:18960/)，从顶部选择一个已在 Orca 中打开的项目和工作区。若当前显示「活跃总览」，先切到具体项目。
2. 点左下角「＋ 新建」（空画布也可点「＋ 创建首个 AI 任务」），选本机和你已登录的 Orca 模型。把下面这段话填入「启动指令」，点「创建并运行」。

   > 调用 context_dock 的 get_active_context，列出本次选中的资料标题。没有资料就说明为空。只读查看当前项目的 README，写三条新人上手建议，用 record_task_output 归档到当前节点。不要修改项目文件。

3. 打开任务，检查回复和产出里的 `result.md`。把这份报告选为下一次任务的输入，就可以继续让另一个 Agent 核对建议。

没有 README 的工作区也能试用。把读取 README 的部分换成「只列出当前目录的一级文件夹，并将结果归档到当前节点」。

## 接下来可以做什么

| 想做的事 | 在 MindFlow 里怎么做 |
| --- | --- |
| 让 Agent 记住不同项目的规范 | 将通用规则放到全局，在项目下勾选专属 Markdown、文件或飞书文档。每次调用 MCP 读取当前选择。 |
| 让开发和验收分开做 | 给父任务连接两个子任务，分别填写职责。父 Agent 可以分派工作、读取回复，再把结论交给你。 |
| 让任务按顺序执行 | 用「派活」安排步骤，在发布前加一个人工审批。失败时查看记录，再决定重试或返工。 |
| 让 Agent 在后台处理网页 | 在本机 Orca 托管的 Codex 对话里选[「后台浏览器」](docs/workflows.md#后台浏览器)。需单独接入 Playwright MCP，登录状态与日常 Chrome 分开。 |
| 关联 HZPJ 事项 | 把项目连到任务上游做查询，连到下游并明确要求交付才会写入。需要另行配置个人 MCP。 |
| 从另一台机器继续 | 可选部署 Hub 和 Worker。先准备好目标机上的目录和账号，文件不会随路径自动迁移。 |

## 本机安装会改变什么

- 默认面向 **macOS + Orca ≥ 1.4.291**。准备 Git 2.38 或更高版本、Node.js 22 或更高版本、Python 3 和可用的 Orca CLI。前端已构建，无需运行 `npm install`。
- 从官方仓库完整克隆并首次安装时，安装器会在干净的 `main` 上创建本机 `personal` 分支。安装器将本机插件目录加载到 Orca，注册 `context_dock` MCP，并用用户级 LaunchAgent 启动只监听本机的画布服务。**安装后请保留仓库目录。**
- 默认资料库在仓库内的 `ContextVault/`，已被 Git 忽略。删除仓库或执行 `git clean -fdx` 前务必备份。已挂载外部资料库的用户应备份实际目录和挂载配置。
- 本地存储不等于离线推理。发给 Agent 的内容会交给选定的模型处理。飞书、HZPJ、后台浏览器和远程 Hub 均为可选项。

[MIT 许可证](LICENSE) · [反馈问题](https://github.com/100days-YongLin/context-dock/issues)
