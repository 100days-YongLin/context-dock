# 多机协作与远程连接（可选）

[返回首页](../README.md) · [本机安装](setup.md) · [工作流程](workflows.md)

一台 Mac 就能让多个 Agent 同时工作。使用本机画布时，无需部署 Hub 或填写连接信息。需要笔记本合盖后继续调度、用手机审批，或让另一台 Mac 执行任务时，再考虑这套部署。Hub 保存状态并调度，Worker 需要保持在线，模型和项目文件都在执行机器上准备。

## 部署前先检查访问范围

不要直接运行未设置 `MINDFLOW_TOKEN` 的独立 Hub。当前 [Hub 安装脚本](../mindflow-hub/deploy/install-ubuntu-hub.sh) 需要 sudo，写入 systemd 服务并监听 `0.0.0.0`。新安装会把令牌保存在仅限 root 读取的 `/etc/mindflow-hub.env` 中，安装完成时只显示文件位置。[Worker 脚本](../mindflow-hub/deploy/install-mac-worker.sh) 将令牌写入当前用户的 LaunchAgent，通过环境变量交给 Worker。仅在受信任且访问受控的设备上使用，事先限制端口访问。不要把令牌、终端记录或服务配置发到聊天、Issue 或代码仓库。

## 连接已有 Hub

如果团队已经部署了 MindFlow Hub，请向管理员获取服务地址和访问令牌。无需重复部署服务器。

1. 点击画布顶部的「本机直连」，在「运行设备」中选「连接 Hub」。
2. 输入地址与访问密钥，点「保存并连接」。核对在线设备和项目目录。
3. 已连接时可从「连接设置」修改配置。地址不变时，密钥留空会沿用原值。更换 Hub 时请填写新密钥。

要恢复本机画布，点「连接设置」里的「切回本机」。已保存的连接会保留。

## 自行部署示例（Ubuntu + macOS）

以下命令适用于仓库随附的 Ubuntu 服务脚本和 macOS 执行端。

1. 在 Ubuntu 上准备 Node.js 和仓库，在仓库根目录运行 `bash mindflow-hub/deploy/install-ubuntu-hub.sh --port 18960`。由管理员从上述受限文件中取得 `MINDFLOW_TOKEN` 的值，通过私密渠道交给执行机。用 `systemctl is-active mindflow-hub.service` 检查服务。
2. 通过受控内网或带 HTTPS 的反向代理访问 Hub，保留长连接。不要将 18960 直接开放到公网。
3. 在执行任务的 Mac 上按下文[安装常驻 Worker](#安装常驻-worker)。可直接使用 Codex CLI 或 Antigravity CLI，无需安装 Orca。已经通过本机 Dashboard 接入同一 Hub 的设备无需重复安装。
4. 在本机 MindFlow 的 Hub 设置中填写同一地址和令牌。确认目标机在线，再用不改文件的任务核对执行目录和结果。跨机接力携带摘要，文件路径不会自动复制。

## Mac Dashboard 可选的 SSH 快照通道

仅适用于已通过 HTTPS 连接、带路径前缀的 Hub。保持原 Hub 配置。管理员须先确认私网 SSH 主机、主机公钥和远端回环端口对应同一 Hub 的认证入口。该入口必须校验原 Bearer，支持相同路径和 `X-Original-URI`。不要指向裸 Hub 或关闭证书验证。

在仓库及挂载目录外准备当前用户独占的 JSON 文件（权限 0600），包含以下字段。

| 字段 | 值 |
| --- | --- |
| `host`、`user` | SSH 私网 IPv4 地址和登录名，使用默认 SSH 端口 |
| `hostKey` | 已独立核验的 `ssh-ed25519` 主机公钥，保留算法和公钥两段 |
| `identity` | 已授权 SSH 身份文件的绝对路径，使用非交互登录 |
| `port` | Ubuntu 上认证入口的回环端口，整数 |
| `binding` | 对原连接的 `JSON.stringify([hubUrl,workerId,token])` 的 UTF-8 字节取 SHA-256 小写十六进制。使用桥接读取的规范化值，在本机内存中计算，不写入令牌 |

仅给 Dashboard 进程设置 `MINDFLOW_SNAPSHOT_SSH` 为该文件绝对路径，`MINDFLOW_SNAPSHOT_SSH_SHA256` 为文件原始字节的 SHA-256 小写十六进制。文件或原连接变化后须重新确认绑定。移除文件即可让后续读取走原 HTTPS。

本机桌面仅对空参数 `mindflow.getSnapshot` 使用该通道。SSH 固定主机密钥，使用私有 Unix 套接字，首次读取在后台建立隧道并匿名核对健康接口（预热最多 12 秒）。预热完成前，每次读取立即走原 HTTPS，后台不补发快照。就绪后，后续读取重新校验绑定，优先走私网，不并行请求 HTTPS。支持 Brotli、gzip 和快照版本复用，旧 Hub 可返回完整快照。热连接读取预算 2 秒，故障后回退原 HTTPS，15 秒内不再尝试直连，空闲 60 秒关闭。心跳、消息、队列和强制刷新仍走原连接。

## 安装常驻 Worker

在目标 Mac 的登录用户下准备 Node.js 22+ 和完整仓库。直连需要仓库中的 `context-dock-plugin/src/mcp-server.mjs`，请保留源码和业务工作目录。先在同一账号下安装并登录 `codex` 或 `agy`，用 `command -v codex` 或 `command -v agy` 核对路径。只用 Orca 时保留原有 Orca CLI 即可。

通过私密渠道在本机环境中设置 `MINDFLOW_HUB_URL` 和 `MINDFLOW_TOKEN`，不要把令牌直接写在命令行。首次安装时，在仓库根目录运行以下命令。每台设备使用不同的 ID。

```bash
bash mindflow-hub/deploy/install-mac-worker.sh --standalone --id studio --name Studio
```

- `--standalone` 要求至少一个直连 CLI，只安装或更新 Worker，不创建、重载或移除 Orca 守护服务。已安装的 Orca 仍可能被 Worker 发现。省略该选项时，检测到 Orca CLI 会同时配置原有的 Orca 服务，找不到 Orca 时自动使用直连。
- 安装器把实际找到的引擎目录和 Node 目录写入用户级 LaunchAgent 的 PATH，也查找 `~/.local/bin` 和 `~/.npm-global/bin`。安装完成后在「运行设备」核对设备、引擎和登录状态。安装成功只表明已向 launchd 注册，连通性和登录要另行确认。
- 更新前等待任务完成，私密备份 `~/Library/LaunchAgents/com.contextdock.mindflow-worker.plist`、实际资料库和 `~/.mindflow-direct-v1/`。更新原仓库后，在原目录重新运行上面的命令，省略 `--id` 和 `--name` 沿用原值。同一 Hub 可沿用原令牌，更换 Hub 必须提供新令牌。脚本会重载 Worker，若提示安装目录不同，请回到原目录核对，勿删除旧配置。
- 保留原资料库和 Orca 历史目录，卸载 Orca 不会把旧会话自动转成直连。新任务可选直连，原 Orca 会话续聊仍需要原运行环境。

## 数据与更新

Hub 默认数据目录为 `~/.mindflow-hub/data`。备份整个目录，包括画布、`plans.json`、排队附件和 `bot-secrets.json`。本机资料库和远端数据应分别备份。不要将包含密钥的文件放进公开备份。

更新前等任务结束，记录当前提交、服务设置和令牌。更新 Hub 时同步整个 `mindflow-hub/`，更新直连 Worker 时同步完整仓库。重启对应服务，检查 Worker 心跳和原有页面。重新运行随附的 Ubuntu 安装脚本时，默认沿用已有令牌。若旧服务使用自定义配置且脚本无法识别，请先核对配置并显式提供原有的 `MINDFLOW_TOKEN`。更换令牌后，需要更新所有执行机和客户端的连接。
