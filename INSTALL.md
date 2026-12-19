# MindFlow 安装说明

## 独立安装（明确选择直连或未安装 Orca）

使用登录用户的 Mac，准备 macOS 13+、Git、Node.js 22+、Python 3、Swift 命令行工具和已登录的 Codex CLI 或 Antigravity CLI。用 `command -v codex` 或 `command -v agy` 确认至少一项存在。无需安装 Orca 或 npm 依赖。仅在用户要求时安装。

全新安装按[首页独立安装步骤](README.md#独立安装无需-orca)完整克隆并运行 `./Install.command`。安装器已包含预检和自检，成功后无需重复安装。已有安装在原目录按[升级说明](docs/setup.md#独立安装与原地升级)先备份。升级源码后或需要分步排障时，依次执行以下步骤。

```bash
node scripts/setup.mjs --standalone --check
node scripts/setup-macos.mjs --standalone --check
node scripts/setup-macos.mjs --standalone
node scripts/setup-macos.mjs --standalone --doctor
open "$HOME/Applications/MindFlow.app"
```

只要网页时保留第一步，随后运行 `node scripts/setup.mjs --standalone`、`node scripts/setup.mjs --standalone --doctor` 和 `open http://127.0.0.1:18960/`。也可使用 `./open-console.sh` 或 `./open-console.sh --web`。未安装 Orca 时，默认自检可识别独立模式。验收报告注明版本、App、服务、引擎可见性和未验证的登录状态。不要替用户发送推理请求。至此结束独立安装。

## 默认 Orca 安装

用户要求通过 Orca 安装 ContextDock 时，从这里开始。目标是在用户的 Mac 上加载 Orca 插件、安装并打开 MindFlow.app，并给出可核实的结果。只在用户明确要求安装或更新时执行。若用户只想了解仓库，介绍功能即可。

## 1. 找到稳定的安装目录

确认当前终端运行在目标 Mac 的登录用户下。桌面版要求 macOS 13 或更高版本和 Swift 编译器，先用 `xcrun swiftc --version` 检查。若缺少命令行工具，可让用户选择完成系统安装提示后续装，或先使用下文的网页版流程。两种入口都要求 Orca ≥ 1.4.291 和 Node.js ≥ 22。客户端升级合并需要 Git ≥ 2.38。检查 `git --version`、`node --version`、`python3 --version`，确认 Orca 桌面端已启动，插件功能可用。没有本机执行权限时，报告缺少的能力。

源码定制需要完整的 Git 历史。不要下载 ZIP 或浅克隆。优先复用已有的官方仓库，核对 `git remote get-url origin` 和 `git status --short --branch`。不要覆盖别人的目录、重置本地改动或在临时目录安装。首次安装且目标目录不存在时执行以下命令。

```bash
mkdir -p "$HOME/Applications"
git clone --branch main https://github.com/100days-YongLin/context-dock.git "$HOME/Applications/context-dock"
cd "$HOME/Applications/context-dock"
git rev-parse --short HEAD
```

更新已有桌面 App 前请先退出 MindFlow（⌘Q），保留后台服务。已有安装先从它的根目录执行 `node scripts/setup.mjs --doctor`。若健康，继续检查桌面端，缺少 App 时在原目录加装。若上次停在插件授权，批准后回到同一目录续装。旧版没有该脚本，或用户要求更新时，按[更新说明](docs/setup.md#更新)处理。

## 2. 预检、安装、验收

在仓库根目录逐条执行。每条成功后再继续。

```bash
node scripts/setup.mjs --check
node scripts/setup-macos.mjs --check
node scripts/setup-macos.mjs
node scripts/setup-macos.mjs --doctor
./open-console.sh
```

- `--check` 只检查前置条件。成功不表示已安装。
- 全新官方克隆会从干净的 `main` 创建本机 `personal` 分支。保留这个分支及其本地改动，不要推送到官方仓库。已有安装不要擅自切分支。
- 遇到退出码 3，告诉用户插件来源、名称、MCP 命令及路径，并留下恢复指令「请在 Orca → Settings → Plugins 核对并批准 ContextDock，完成后回复『已批准，继续安装』」。不要代替用户批准指纹或绕过信任设置。批准后回到原仓库，从 `node scripts/setup-macos.mjs` 继续，再验收和打开画布。
- 遇到其他安装目录或端口冲突，保留正在运行的实例，报告检测到的路径或端口。不要杀进程、删除资料、覆盖已有配置或反复安装。
- 不自动安装 Playwright MCP、开通飞书或 HZPJ、部署远程 Hub，也不索取任何第三方令牌。

默认安装器复用 `scripts/setup.mjs` 处理服务和插件，在当前用户的 `~/Applications` 下安装 MindFlow.app。保留原仓库。若明确只要网页，使用 `node scripts/setup.mjs --check`、`node scripts/setup.mjs`、`node scripts/setup.mjs --doctor` 和 `./open-console.sh --web`。桌面版安装失败时，报告具体失败项，不要把网页打开当作 App 安装成功。

## 3. 回报结果

运行 `git status --short --branch`，分别记录源码和 App 路径、当前分支、提交版本、插件状态、MCP 握手和本机服务健康状态，附上 http://127.0.0.1:18960/ 。如果当前会话能调用 `context_dock.get_active_context`，只报告调用成败，不回显资料内容。旧会话看不到新工具时，请用户新开 Orca 对话验证。

给用户一条新会话验证指令「请实际调用 context_dock 的 get_active_context，只报告成功或失败，不输出资料」。空资料也算成功。若工具不可见，先在插件设置里检查启用状态和目录，再排查当前模型能否使用 MCP。不要把 CLI 自检结果当成新会话的调用结果。

指给用户看「入门」和示例画布。区分安装目录和用户想处理的项目，提醒用户选择自己的工作区、核对目录和模型，再决定何时开始[第一条任务](README.md#跑通第一条任务)。若要修改 MindFlow 本身，参考[客户端定制](docs/client.md)。

分别说明哪些检查已通过、哪些仍待授权或验证。只打开网页不能证明 Agent 已连接 MCP。不要为了验收发送真实任务或修改用户的业务项目。
