# 可选的 Ubuntu Hub 与 Mac Worker

[返回首页](../README.md) · [本机安装](setup.md) · [工作流程](workflows.md)

只有一台 Mac 时，直接用本机画布即可。需要笔记本合盖后继续调度、用手机审批，或让另一台 Mac 执行任务时，再考虑这套部署。Hub 保存状态并调度，Worker 需要保持在线，模型和项目文件都在执行机器上准备。

## 部署前先检查访问范围

不要直接运行未设置 `MINDFLOW_TOKEN` 的独立 Hub。当前 [Hub 安装脚本](../mindflow-hub/deploy/install-ubuntu-hub.sh) 需要 sudo，写入 systemd 服务并监听 `0.0.0.0`。它会将令牌写入服务配置并打印到终端。[Worker 脚本](../mindflow-hub/deploy/install-mac-worker.sh) 将连接信息写进 LaunchAgent 并传给进程。仅在受信任且访问受控的设备上使用，事先限制端口访问。不要把令牌、终端记录或服务配置发到聊天、Issue 或代码仓库。

## 连接顺序

1. 在 Ubuntu 上准备 Node.js 和仓库，在仓库根目录运行 `bash mindflow-hub/deploy/install-ubuntu-hub.sh --port 18960`。在本机私下保存生成的令牌。用 `systemctl is-active mindflow-hub.service` 检查服务。
2. 通过受控内网或带 HTTPS 的反向代理访问 Hub，保留长连接。不要将 18960 直接开放到公网。
3. 在已安装 Orca 的执行机上，按脚本说明在本机环境中提供 `MINDFLOW_HUB_URL` 和 `MINDFLOW_TOKEN`。运行 `bash mindflow-hub/deploy/install-mac-worker.sh --id studio --name Studio`。每台机器使用不同 ID。
4. 在本机 MindFlow 的 Hub 设置中填写同一地址和令牌。确认目标机在线，再用不改文件的任务核对执行目录和结果。跨机接力携带摘要，文件路径不会自动复制。

## 数据与更新

Hub 默认数据目录为 `~/.mindflow-hub/data`。备份整个目录，包括画布、`plans.json`、排队附件和 `bot-secrets.json`。本机资料库和远端数据应分别备份。不要将包含密钥的文件放进公开备份。

更新前等任务结束，记录当前提交、服务设置和令牌。同步整个 `mindflow-hub/` 后重启对应服务，检查 Worker 心跳和原有页面。未提供旧令牌重新运行 Ubuntu 安装脚本会生成新令牌，已有 Worker 将需要重新连接。
