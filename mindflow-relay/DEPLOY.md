# 部署 MindFlow 账号中继

在仓库根目录执行下列命令。将两个示例参数换成已核对的 SSH 别名和客户端固定使用的 HTTPS 地址，保留末尾斜杠。

```sh
python3 mindflow-relay/deploy.py SSH_ALIAS https://relay.example/mindflow/
```

本机需要 Python 3、Node.js 22 和已信任主机密钥的 SSH 免交互连接。Ubuntu 端使用普通用户，需可执行 Docker、Compose v2、Python 3、ss 和 curl，能访问公网入口并使用或拉取 node:22-alpine。沿用现有 TLS 和 FRP，不创建公网端口或证书。公网探测从 Ubuntu 发出，使用系统 CA 验证，拒绝跳转。

## 变更与检查

- 仅通过 SSH 标准输入传送部署逻辑、网关片段和三个运行模块。目标为用户主目录下的 apps/mindflow-relay。部署锁阻止同一工具并发执行。
- 现有 apps/syncnote-gateway 必须有运行中的 Compose 服务 gateway，宿主网络监听回环 8080，单文件挂载 nginx.conf。先检查网关挂载、语法、端口和原有健康入口。发现同名非托管容器、异常权限或路由冲突会停止。
- 每次创建私有 release-* 目录，保存 nginx.before、nginx.after 和只读代码。用现有网关镜像隔离执行 nginx -t。中继采用宿主普通用户 UID/GID、只读根文件系统、移除全部 capabilities、禁止提权、禁用 Docker 日志。仅发布 127.0.0.1:18967，容器内 Node 监听 0.0.0.0:18967。独立 data 目录权限 0700，挂载到 /data，设置 DATA_DIR=/data。
- 中继升级时先停旧容器，再启新容器，账号目录始终单进程写入。内存中的分享和长轮询会中断，安排空闲窗口，写操作超时后先核对执行结果。旧容器保留为 mindflow-relay-release-*-previous。
- 只更新网关中的托管区，保留挂载文件 inode。核对容器内配置，执行 nginx -t 和 nginx -s reload。保留根路径及 /syncnote/。/mindflow/ 去前缀，不转发 Cookie，禁用访问及错误日志、缓存、代理重试和请求与响应落盘缓冲。普通请求上限 1 MiB，result 上限 48 MiB。共享入口外层的日志、大小限制及 TLS 终止策略由入口运营方管理，中继可见明文。
- 验收要求本机和公网 /health、/syncnote/health、/mindflow/health 均返回 200，中继还须返回 JSON 的 ok 为 true。只重试健康 GET。

## 回滚

切换失败会自动恢复已改的网关配置并平滑重载，移除本次候选容器，恢复旧容器，再检查原服务。首次安装失败保留私有目录。脚本不复制、清空或回写账号库，升级须保持数据格式向后兼容。

若主机断电、Docker 无响应或出现“回滚需核查”，先核对本次输出的 release-* 目录和当前容器。确认没有其他人改动网关后，将该目录 nginx.before 内容原位写回 nginx.conf，保留 inode，在 gateway 内执行 nginx -t，通过后执行 nginx -s reload。确认新容器已停止并移走后，才可将本次对应的 previous 容器改回 mindflow-relay 并启动。首次安装没有旧容器。复查原有健康入口。不要同时启动两个中继或覆盖 data。

离线回归可用 `python3 -B mindflow-relay/test_deploy.py`，测试模拟 SSH、Docker 及公网响应。
