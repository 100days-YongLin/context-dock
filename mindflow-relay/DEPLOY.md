# 部署 MindFlow 账号中继

在仓库根目录执行下列命令。将两个示例参数换成已核对的 SSH 别名和客户端固定使用的 HTTPS 地址，保留末尾斜杠。

```sh
python3 mindflow-relay/deploy.py SSH_ALIAS https://relay.example/mindflow/
```

本机需要 Python 3、Node.js 22 和已信任主机密钥的 SSH 免交互连接。Ubuntu 端使用普通用户，需可执行 Docker、Compose v2、Python 3、ss 和 curl，能访问公网入口并使用或拉取 node:22-alpine。沿用现有 TLS 和 FRP，不创建公网端口或证书。公网探测从 Ubuntu 发出，使用系统 CA 验证，拒绝跳转。

## 已有中继原地升级

先将 SHA 设为已验收的完整提交号，使用当前客户端的 HTTPS 地址。检查命令只在本机比对提交、部署脚本及模块闭包。正式切换需单独获准，在空闲窗口执行第二条命令。

```sh
python3 -B mindflow-relay/deploy.py SSH_ALIAS https://relay.example/mindflow/ --upgrade-only --commit "$SHA" --check
python3 -B mindflow-relay/deploy.py SSH_ALIAS https://relay.example/mindflow/ --upgrade-only --commit "$SHA"
```

此模式不读取 Mac 登录文件，不创建账号映射。原来经 Mac 分享的账号继续经 Mac 分享，无需先迁移 Hub。已绑定的中继复用原私有授权文件，核对运行容器的只读挂载、内容摘要、原账号、Hub 身份及专用网桥。旧中继退出后复核，再启动候选容器并检查新挂载。新旧容器共用的授权文件必须一直保留。

脚本只允许网关保持原样或增加精确的 /mindflow/request 图片限额。保留 FRP、Hub 入口及更新源。按下文两阶段排空和回退，服务切换时内存中的设备连接需要重建。确认原 Mac 已重新轮询、手机刷新设备列表，勿自动重发未确认的写操作。健康检查不能代替客户端重连验收。

## 普通部署的变更与检查

- 仅通过 SSH 标准输入传送部署逻辑、网关片段和入口及其依赖的 .mjs 模块，包含独立 mobile/ 投影闭包。目标为用户主目录下的 apps/mindflow-relay。部署锁阻止同一工具并发执行。
- 现有 apps/syncnote-gateway 必须有运行中的 Compose 服务 gateway，宿主网络监听回环 8080，单文件挂载 nginx.conf。先检查网关挂载、语法、端口和原有健康入口。发现同名非托管容器、异常权限或路由冲突会停止。
- 每次创建私有 release-* 目录，保存 nginx.before、nginx.after 和只读代码。用现有网关镜像隔离执行 nginx -t。中继采用宿主普通用户 UID/GID、只读根文件系统、移除全部 capabilities、禁止提权、禁用 Docker 日志。仅发布 127.0.0.1:18967，容器内 Node 监听 0.0.0.0:18967。独立 data 目录权限 0700，挂载到 /data，设置 DATA_DIR=/data。
- 中继升级时先停旧容器，再启新容器，账号目录始终单进程写入。内存中的分享和长轮询会中断，安排空闲窗口，写操作超时后先核对执行结果。旧容器保留为 mindflow-relay-release-*-previous。
- 只更新网关中的托管区，保留挂载文件 inode。核对容器内配置，执行 nginx -t 和 nginx -s reload。保留根路径及 /syncnote/。/mindflow/ 去前缀，不转发 Cookie，禁用访问及错误日志、缓存、代理重试和请求与响应落盘缓冲。普通请求上限 1 MiB，request 的图片 JSON 最多 4 MiB（解码合计 2 MiB），result 上限 48 MiB。共享入口外层的日志、大小限制及 TLS 终止策略由入口运营方管理，中继可见明文。
- 验收要求本机和公网 /health、/syncnote/health、/mindflow/health 均返回 200，中继还须返回 JSON 的 ok 为 true。只重试健康 GET。

## 回滚

切换失败会自动恢复已改的网关配置并平滑重载，移除本次候选容器，恢复旧容器，再检查原服务。首次安装失败保留私有目录。脚本不复制、清空或回写账号库，升级须保持数据格式向后兼容。

若主机断电、Docker 无响应或出现“回滚需核查”，先核对本次输出的 release-* 目录和当前容器。确认没有其他人改动网关后，将该目录 nginx.before 内容原位写回 nginx.conf，保留 inode，在 gateway 内执行 nginx -t，通过后执行 nginx -s reload。确认新容器已停止并移走后，才可将本次对应的 previous 容器改回 mindflow-relay 并启动。首次安装没有旧容器。复查原有健康入口。不要同时启动两个中继或覆盖 data。

离线回归可用 `python3 -B mindflow-relay/test_deploy.py`，测试模拟 SSH、Docker 及公网响应。


## 既有中继首次启用单账号 Hub 直连

仅适用于明确授权的升级。指定账号的设备列表将显示 Hub 虚拟设备，其他账号沿用原有 Mac 分享。仅接受当前 PC 本人已登录、已记住并明确授权全部画布的单个账号。两端都要求 JSON 布尔值 `allPages: true`，单画布、临时分享、字段缺失及非布尔值均拒绝。账号映射是独立的服务器配置，**本机停止分享、登出或原 PC 票据到期不会自动撤销已部署映射**。同一账号的其他有效登录也能使用它。需要跟随 PC 在线状态或自动撤权时不要启用。Hub 仍从所属 Worker 读取历史，离线时不保证能看到历史。

在仓库根目录使用 Node.js 22 和 Python 3.9+。固定完整提交号和客户端已有的 HTTPS 入口。以下检查只打包、核对提交，不读登录凭据、不发 SSH 请求。

```sh
python3 -B mindflow-relay/deploy.py SSH_ALIAS https://relay.example/mindflow/ --bind-current-pc --commit "$SHA" --check
```

1. 发布前确认该提交包含组装脚本、网关片段、Hub 虚拟设备、服务端以及全部投影依赖。只打包运行模块，不上传 Vault、共享页面、历史或登录文件。先跑隔离测试和预检，核对旧容器代码、网关、回滚点、更新源现状。任何预检异常先停止。
2. **收到明确上线指令后**才能去掉上述命令的 `--check`。脚本核对当前安装仓库、挂载、记住的范围及绑定摘要。授权证明限五分钟，只通过已信任的 SSH 标准输入传送。远端核对证明恰好匹配一条未过期、未撤销的登录记录及一个已有账号，并确认同一 Hub 身份。使用同源 HTTPS /mindflow-hub 时，校验本机入口凭证证明、Ubuntu 网关现用只读密钥挂载、原入口路由和本机 Hub 密钥。独立发布副本还需核对启动工作目录、私有预加载模块及客户端地址。不会根据账号名称猜测、注册账号或改写账号库。未保存自动分享、授权已改变、票据无效或已有直连配置均拒绝。
3. Hub 需已有专用 Docker bridge、服务别名 mindflow-hub 和 18960 健康入口。网桥初始只能有该 Hub。先用隔离容器做无凭证健康检查，实际切换时只将新中继接入此网桥，不重启 Hub。中继入口包含 `hub-device.mjs`。从插件源码收集的运行时依赖单独只读挂载至 `/app/mobile/`，入口为 `/app/mobile/mobile-cloud.mjs`。不挂载 Vault 或 Hub 数据目录。Ubuntu 就地生成进程属主的 `release-*.grant`，使用 0400 权限，仅接受 0400 或 0600。文件只读挂载，环境变量仅设置 `MINDFLOW_RELAY_HUB_CONFIG=/run/secrets/mindflow-hub.json`。地址固定为 `http://mindflow-hub:18960`，账号列表仅一项，沿用原授权页 ID，设备名 MindFlow Hub，标签为“全部画布”。该文件含 Hub 密钥，不得复制到日志、备份包或仓库。
4. 使用同一发布锁，仅允许上述图片限额差异。第一阶段拒绝新业务，允许旧长轮询领取及回传。第二阶段仅开放中继健康路径。两次均等旧 Nginx 工作进程退出，连接清零后复核授权再切换。新请求可能短暂收到 503。保持原数据卷、旧容器及 nginx.before。静态更新路径独立，已配置时比较升级前后清单状态和摘要，未配置时不创建。
5. 验收要求新中继自身、原三个健康入口、容器内到 Hub 的无凭证健康检查全部通过，网关恢复到已核对的目标配置，历史容器处于停止状态。不得用真实用户的请求验证写入。入口开放后出错要再次排空才回退。排空失败或远程连接中断时人工核对，禁止直接再次执行或强停可能仍有在途业务的容器。

### 绑定无法验证时

保持原中继，不手填用户名或令牌。本人在当前安装的 Mac 上核对工作区与 Hub，用已有账号登录手机分享功能。仅在确实同意整个工作区可见时选择全部画布，开启自动恢复并确认已连接。只愿分享单画布时继续使用原中继。登录已撤销时由本人重新登录，不能用过期凭据补建映射。安装组仅在拿到明确发布指令和最终提交号后运行授权升级。脚本只验证现有登录和已记住的授权，不能独立核实操作者的自然人身份。

### 回退及撤销

使用同一次发布的 release-* 目录和 previous 容器。确认原配置没有并发修改，按 drain、closed 顺序原位切换到该目录的维护片段并平滑重载，每步都要检查旧工作进程退出。确认无在途后停止新中继并移走其名称，确认没有运行中的第二个数据卷写入者，再恢复 previous 的名称和运行状态。核对直连健康后原位恢复 nginx.before，检查语法、平滑重载，复核原入口和更新清单。只有确认没有容器或回退点引用时才能移除废弃授权文件。不要将账号数据回滚到旧快照。普通部署拒绝覆盖运行中的授权版。

离线部署回归使用 `HOME="$(mktemp -d)" python3 -B -m unittest discover -s mindflow-relay -p 'test*.py'`。
