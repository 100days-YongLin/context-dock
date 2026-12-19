# macOS 安装、更新与排障

[首页](../README.md) · [交给 Agent 安装](../INSTALL.md) · [第一条任务](../README.md#跑通第一条任务)

## 独立安装与原地升级

首次安装按[首页](../README.md#独立安装无需-orca)操作。完整克隆后执行 `./Install.command` 即可完成预检、安装、自检并打开 App。手动独立安装用 `--standalone`，省略该选项的安装命令保留 Orca 插件流程。两个入口共用同一仓库、用户级 Dashboard、App 和 Vault。独立安装不生成插件清单，不注册 Orca 插件，不切换远端模式。新装服务只监听 `127.0.0.1:18960`，launchd 在登录后启动并持续守护，退出 App 不会停止服务。

从干净的官方 `main` 全新安装到默认资料库时，安装器会创建本机 `personal` 分支。已有安装、已挂载资料库或已存在个人分支时，独立安装不会替你切换分支。请保留仓库目录。

**默认自检**　`node scripts/setup-macos.mjs --doctor` 在 Orca CLI 不存在或已有服务且没有插件清单时走独立诊断。可直接运行 `./open-console.sh`，网页入口加 `--web`。若仍装有 Orca 并保留插件清单，但只希望核对直连，请显式加 `--standalone` 运行自检。插件待授权时按原流程核对。

### 升级前备份

等队列、审批、远端 Worker 任务结束，暂停新派发。核对原仓库、当前分支、`git rev-parse HEAD` 和 `git status --short --branch`，记录版本。使用私密的完整备份或一致性快照，备份不放在 Git 仓库中。不要输出配置内容、令牌或历史记录。

- 保留原仓库及忽略文件、`.contextdock-mount.json`、实际 Vault 全目录（含 `vault.json`、`remote-hub.json`、任务和附件）、原业务工作目录及未提交修改。Dashboard 的 `CONTEXT_DOCK_VAULT` 优先，其次是挂载文件，最后是原仓库的 `ContextVault/`。先确认外置盘在线。已有挂载丢失时先恢复，不能靠新建空目录修复。
- 备份 `~/Applications/MindFlow.app`、`~/Library/LaunchAgents/local.context-dock.dashboard.plist`、原插件清单和本机 `~/.mindflow-direct-v1/`（如有）。远端 Hub 的数据需在服务器另行备份。保留原 Worker 身份和引擎本地会话。
- 旧历史仍依赖原 Orca 数据目录（默认 `~/Library/Application Support/orca/`，自定义时看 `ORCA_USER_DATA_PATH`）。保留整个目录，包括 `agent-session-domain.db`、`orca-profile-index.json` 和 `profiles/*/profile-state.db`。复制前退出相关写入进程或使用一致性快照，连同 SQLite 的 WAL、SHM 文件一起保留。新建独立服务会保留安装时指定的 `ORCA_USER_DATA_PATH`。原有服务不会改写，若使用自定义路径，先核对原 LaunchAgent 中的设置。独立安装不转换历史，旧节点仍按 Orca 执行。无原库时历史可能不可读，续聊旧节点仍需原 Orca 环境。

### 在原目录更新

已在 `personal` 的用户从「入门」→「客户端与版本」检查更新，核对目标后点「升级」。旧独立版仍在干净的官方 `main` 时，先核对 `git status --short --branch`、`git remote get-url origin` 和 `git branch --list personal`，再用 `git pull --ff-only origin main`。若没有同名个人分支，可执行 `git switch --no-track -c personal` 启用界面升级和应用定制。已有同名分支时先核对历史，勿覆盖。开发分支按[更新](#更新)处理，保留改动。不要另建仓库替换现有目录。更新源码后依次运行下列命令。

```bash
node scripts/setup.mjs --standalone --check
node scripts/setup-macos.mjs --standalone --check
node scripts/setup-macos.mjs --standalone
```

预检提示 App 需要更新且正在运行时先按 ⌘Q。安装器复用健康服务，已卸载但配置匹配的服务会重新加载。旧服务进程仍在运行时，确认归属、备份、挂载和所有任务均已核对后再执行下面第一条命令加载新代码。等几秒再验收。新装无需重启。

```bash
launchctl kickstart -k "gui/$(id -u)/local.context-dock.dashboard"
node scripts/setup-macos.mjs --standalone --doctor
open "$HOME/Applications/MindFlow.app"
```

自检核对后台配置、监听进程、健康接口、App 来源、版本和签名。引擎探测使用服务配置的 PATH，Mac 也检查 `~/.local/bin` 和 `~/.npm-global/bin`，旧服务更新后无需重写 plist 即可发现这些目录中的 `agy`。引擎可见只代表找到可执行文件。若终端可用而服务不可见，请核对 CLI 所在目录与原服务 PATH，避免覆盖原配置。重新加载画布后核对项目数、工作目录、挂载、远端开关及执行设备，再用新直连任务验证登录。远端设备需单独更新和自检。

### 回退条件

仅需恢复 Orca 使用时，保留新版和所有数据，在原目录按默认流程检查插件与授权，继续使用原节点。必须回退旧程序时，先停派、等所有任务结束、退出 App 并停止对应服务，保存当前完整快照。只有原版本能读取现有数据且没有直连节点、待处理消息或不兼容变更时，才可直接恢复原程序。否则先协调 Hub 和各 Worker，用同一时间点的备份恢复兼容的数据与程序，单独保留升级后新增的成果。无法确认一致性时停止回退，不要让旧版派发直连节点。恢复到原路径，核对原挂载、工作目录和服务配置后再启动，按原版本自检。不要执行 `git clean -fdx` 或强制重置。

## 安装

以下为默认 Orca 流程。

桌面版在本机编译，需要 macOS 13 或更高版本和带 Swift 的 Xcode 命令行工具。画布使用系统 WebKit，建议先更新 Safari。若系统缺少画布需要的显示功能，可用新版浏览器访问网页入口。可用 `xcrun swiftc --version` 检查，缺少时运行 `xcode-select --install` 并完成系统提示。

准备一台已经登录桌面的 Mac，启动 Orca ≥ 1.4.291，并确认在其中能使用一个 Agent。本机需要 Git（升级合并需要 2.38 或更高版本）、Node.js ≥ 22、Python 3，以及 Orca 自带的 CLI。无需 sudo、npm 依赖、云服务器或第三方 API 密钥。

首次安装时，选择一个长期保留的目录。下例使用用户自己的 Applications 文件夹。已有安装请跳到[更新](#更新)。

```bash
mkdir -p "$HOME/Applications"
git clone --branch main https://github.com/100days-YongLin/context-dock.git "$HOME/Applications/context-dock"
cd "$HOME/Applications/context-dock"
node scripts/setup-macos.mjs --check
```

预检通过后，在同一目录运行安装命令。

```bash
node scripts/setup-macos.mjs
```

全新安装会在干净、与官方 `origin/main` 一致且尚无 `personal` 的仓库中创建本地 `personal` 分支。它用于保留个人定制。已安装的开发目录会保留原分支。请不要用 ZIP 替代 Git 克隆。

安装器根据当前 Node 和项目路径生成 `context-dock-plugin/orca-plugin.json`。Orca 将这个目录作为开发插件加载。本地清单由 Git 忽略。用户级服务名为 `local.context-dock.dashboard`，登录后由 launchd 启动。

若提示授权，在 Orca → Settings → Plugins 查看 ContextDock，核对它使用本机 Node 运行此仓库的 `context-dock-plugin/src/mcp-server.mjs`。若没有对应条目，在插件设置中添加该开发目录并核对权限。批准后再运行同一条安装命令。完成后验收并打开画布。

```bash
node scripts/setup-macos.mjs --doctor
./open-console.sh
```

打开 `~/Applications/MindFlow.app` 后可以将它保留在程序坞。按住左上角的 MindFlow 标志，或顶部两行标签栏的空白处，即可拖动窗口。拖动标签本身仍可调整顺序。

按 ⌘W 关窗，点击程序坞图标恢复。按 ⌘R 重新加载画布，按 ⌘Q 退出 App。App 使用系统 WebKit 显示同一份画布。请保留安装目录，服务和插件仍依赖其中的文件。

`./open-console.sh` 会先自检，失败时停止。按提示处理后再打开，不会自动重装。

验收检查 Orca 记录的插件来源、本机 MCP 握手和工具清单、服务所属进程和健康接口。再开一个 Orca 会话，发送「请用 context_dock 的 get_active_context 检查当前资料是否为空，只汇报成败」。空资料库也可以正常返回。

## 网页入口与手机访问

在 Mac 上选择「文件 → 在浏览器中打开」（⌘O），或访问 [本机画布](http://127.0.0.1:18960/)。独立网页版按[独立安装说明](../INSTALL.md)操作。Orca 只装网页版时，把前述命令的 `scripts/setup-macos.mjs` 换成 `scripts/setup.mjs`，最后运行 `./open-console.sh --web`。已有网页用户只需在更新后的原仓库运行 `node scripts/setup-macos.mjs`。

App 和网页共用后台服务、项目与已保存的对话。主题和未提交的草稿等本地状态可能各自保留。关窗或退出 App 不会卸载服务，也不会让睡眠中的 Mac 继续执行任务。

### 连接手机

同一受信任的 Wi-Fi 下，无需安装手机 App 或部署 Hub。二维码在 Mac 本地生成，扫码不依赖公网。运行任务仍需要执行设备能够访问对应引擎。

1. 在 Mac 本机 App 打开要共享的画布，选择「连接手机」。确认私网地址对应手机所在的网络，默认优先选 `en0`。点击「在受信任的 Wi-Fi 开启」后才会在该地址开设独立临时端口。原 Dashboard 仍监听 `127.0.0.1:18960`。
2. 用手机相机扫描二维码，在浏览器中打开。链接含一次性票据，有效期 2 分钟。两端六位码完全一致时，在 Mac 点「一致，允许连接」。未主动扫码、号码不一致或来历不明时点「拒绝」。过期后在 Mac 刷新二维码，重新扫码。
3. 手机获得独立的短时浏览器凭据，授权有效期 15 分钟。只可操作本次授权的画布，能查看可用任务和对话、发送消息、回答提问和停止任务。手机不能管理配对、Worker 或配置。要换画布，请在 Mac 关闭连接后重新配对。
4. 用完在 Mac 点「撤销」移除指定设备，或点「关闭连接」停止整个入口。刷新二维码不会撤销已授权设备。关掉弹窗或手机页面也不能代替撤销。已派发的任务如需停止，请单独操作。

**默认 HTTP 未加密。** 请勿在公共或多人共用的不可信网络中开启，不要转发配对链接、截图、六位码或浏览器凭据。获准的手机能看到对话内容，也能向 Agent 下达可能改动文件或消耗额度的任务。只授权自己控制的设备。不要把手机端口或 Dashboard 端口映射到公网。

找不到地址时，确认 Mac 已连接 Wi-Fi 并获得私网 IPv4 地址，再点「刷新」。扫码后打不开时，先核对两端网络、访客网络隔离和 Mac 防火墙设置，保持 Mac 唤醒。手机上的 `127.0.0.1` 指向手机自己。跨网络访问请另行使用[已配置身份验证的 Hub](hub.md)。

## 常见问题

| 现象 | 下一步 |
| --- | --- |
| 退出码 1 | 根据报错检查版本、桌面登录、开发目录和端口归属。 |
| 退出码 2 | 运行 `node scripts/setup-macos.mjs --help` 查看参数。 |
| 退出码 3 | Orca 等待你核对权限。完成授权后再次运行安装命令。 |
| 发现另一份安装 | 在 Orca 插件设置中找到原开发目录，回到对应仓库运行自检。先备份原资料库，再考虑迁移。 |
| 能看见画布但没有模型或项目 | 确认 Orca 正在运行，先在 Orca 内核对模型和项目目录，再回到 MindFlow 重新加载。 |
| 18960 被占用 | 运行 `lsof -nP -iTCP:18960 -sTCP:LISTEN` 查看使用者，避免误停其他服务。 |
| 画布打不开 | 运行 `curl -fsS http://127.0.0.1:18960/api/health`，应看到 `context-dock-local`。查看 `~/Library/Logs/local.context-dock.dashboard.log`，分享前先脱敏。 |
| 画布能打开，Agent 看不到工具 | 在安装目录运行 `node scripts/setup-macos.mjs --doctor`。若自检通过，核对插件启用状态和目录，用能调用 MCP 的 Agent 新开对话，实际调用 `get_active_context`。若仍失败，记录模型、Orca 版本和脱敏报错。 |
| 模型显示未登录或状态未知 | 在 Orca 中用同一模型发一条测试消息。未登录时先完成登录。状态未知只表示画布无法确认，不能据此断定登录失败。 |
| 已有回复，找不到文件 | 点击任务卡右上角的文件图标，或展开任务详情顶部的「产出」，查看结果报告。没有产出时，核对 Agent 是否成功调用了 `record_task_output` 并归档到当前节点。 |
| 移动了目录或更换了 Node | 已有清单引用的是绝对路径。先备份原目录、清单、资料库和挂载配置，卸载旧引用后在新目录安装。 |
| 查不到工作区 | 先在 Orca 打开自己的项目目录，再到「入门」打开工作区。顶部有两个「＋」时，使用工作区栏的按钮，项目栏的按钮用于创建分组。 |

## 更新

等正在执行的任务结束。先备份实际资料库与 `.contextdock-mount.json`（如有），再核对当前目录、分支和本地更改。默认资料库是 `ContextVault/`。设置过 `CONTEXT_DOCK_VAULT` 时它优先于挂载配置。资料库可能包含文件副本、消息和机器人密钥，备份请保持私密。

**当前在 `personal` 上**　从本机画布进入「入门」→「客户端与版本」，先检查更新，核对目标版本后再更新。不要直接将个人分支重置为 `main`。如有冲突，先保留你的个人版本，按[客户端定制指南](client.md)检查。

**当前在开发分支上**　保留自己的分支和改动。先在开发流程中合并官方更新。不要让 Agent 擅自切换工作区或强制覆盖。

以下命令适用于干净的官方 `main` 分支。旧版若有未提交的 `orca-plugin.json`，先在仓库外私密备份并核对差异。定制内容需单独迁移，避免强制覆盖。

```bash
git status --short --branch
git remote get-url origin
git pull --ff-only origin main
node scripts/setup-macos.mjs
```

安装器复跑会保留健康的后台进程。更新包含后台代码时，在确认是本目录的服务且没有活跃任务后，运行以下命令让服务重新载入代码。

```bash
launchctl kickstart -k "gui/$(id -u)/local.context-dock.dashboard"
node scripts/setup-macos.mjs --doctor
```

服务启动需要几秒。若 Orca 未刷新开发插件，在设置中重新加载此目录，再新开会话。

更新涉及原生窗口、图标或应用菜单时，先退出 App，再从更新后的原仓库运行 `node scripts/setup-macos.mjs` 并重新打开。只改画布内容时可重新加载画布。

## 停用并保留资料

只想回到网页版时，退出 MindFlow 后将 `~/Applications/MindFlow.app` 移到废纸篓即可。请保留源码、插件和后台服务。

确认本目录是正在使用的安装，先备份，再从 Orca → Settings → Plugins 移除 ContextDock 的开发目录。要同时停止本机画布并取消登录启动，可在终端执行以下命令。第二条将服务配置移出自动加载目录并保留副本。

```bash
launchctl bootout "gui/$(id -u)/local.context-dock.dashboard"
mv -i "$HOME/Library/LaunchAgents/local.context-dock.dashboard.plist" "$HOME/local.context-dock.dashboard.plist.backup"
```

停用不会删除资料库、业务项目或 Orca 会话。可选的 Hub、Worker 和[后台浏览器](workflows.md#后台浏览器)独立管理。
