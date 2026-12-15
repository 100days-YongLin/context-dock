# 给 Orca Agent 的安装说明

用户要求安装 ContextDock 时，从这里开始。目标是在用户的 Mac 上加载 Orca 插件、启动 MindFlow，并给出可核实的结果。只在用户明确要求安装或更新时执行。若用户只想了解仓库，介绍功能即可。

## 1. 找到稳定的安装目录

确认当前终端运行在目标 Mac 的登录用户下。要求 Orca ≥ 1.4.291 和 Node.js ≥ 22。客户端升级合并需要 Git ≥ 2.38。检查 `git --version`、`node --version`、`python3 --version`，确认 Orca 桌面端已启动，插件功能可用。没有本机执行权限时，报告缺少的能力。

源码定制需要完整的 Git 历史。不要下载 ZIP 或浅克隆。优先复用已有的官方仓库，核对 `git remote get-url origin` 和 `git status --short --branch`。不要覆盖别人的目录、重置本地改动或在临时目录安装。首次安装且目标目录不存在时执行以下命令。

```bash
mkdir -p "$HOME/Applications"
git clone --branch main https://github.com/100days-YongLin/context-dock.git "$HOME/Applications/context-dock"
cd "$HOME/Applications/context-dock"
git rev-parse --short HEAD
```

已有安装先从它的根目录执行 `node scripts/setup.mjs --doctor`。若健康直接打开画布。旧版没有该脚本，或用户要求更新时，按[更新说明](docs/setup.md#更新)处理。

## 2. 预检、安装、验收

在仓库根目录逐条执行。每条成功后再继续。

```bash
node scripts/setup.mjs --check
node scripts/setup.mjs
node scripts/setup.mjs --doctor
./open-console.sh
```

- `--check` 只检查前置条件。成功不表示已安装。
- 全新官方克隆会从干净的 `main` 创建本机 `personal` 分支。保留这个分支及其本地改动，不要推送到官方仓库。已有安装不要擅自切分支。
- 遇到 Orca 要求批准插件，告知用户来源、插件名、MCP 命令及路径。让用户在 Settings → Plugins 核对并批准。不要代替用户批准指纹或绕过信任设置。授权后重跑安装，再验收。
- 遇到其他安装目录或端口冲突，保留正在运行的实例，报告检测到的路径或端口。不要杀进程、删除资料、覆盖已有配置或反复安装。
- 不自动安装 Playwright MCP、开通飞书或 HZPJ、部署远程 Hub，也不索取任何第三方令牌。

## 3. 回报结果

运行 `git status --short --branch`，记录安装路径、当前分支、提交版本、插件状态、MCP 握手和本机服务健康状态，附上 http://127.0.0.1:18960/ 。如果当前会话能调用 `context_dock.get_active_context`，只报告调用成败，不回显资料内容。旧会话看不到新工具时，请用户新开 Orca 对话验证。

指给用户看「入门」和示例画布。请用户主动选择模型并决定何时开始真实任务。若要修改 MindFlow 本身，参考[客户端定制](docs/client.md)。

分别说明哪些检查已通过、哪些仍待授权或验证。只打开网页不能证明 Agent 已连接 MCP。不要为了验收发送真实任务或修改用户的业务项目。
