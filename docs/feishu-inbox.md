# 飞书群机器人接入 MindFlow

白名单成员在指定群内用飞书的 @ 功能选中应用机器人并发送文字。Hub 通过长连接接收事件，核对群、成员和画布授权。机器人在原消息话题里回复一张卡片，随后在该卡片上更新进度和结果。每次追问都要再次 @ 机器人，每条新问题各有一张卡。

**旧版未指定模式的绑定继续使用文本问答。** 需要让群成员操作真实项目时，先为该群准备专用节点，再显式选择 `inboxMode:"mindflow"` 并确认风险。不要把私人任务直接发布到群里。

## 先选择群成员能做什么

| 范围 | 文本问答（`text`，默认） | MindFlow 深度模式（`mindflow`） |
| --- | --- | --- |
| 一次 @ 的作用 | 发送独立的 `feishuInbox` 文本问答作业 | 在指定设备上运行绑定的真实 Codex 直连节点 |
| 谁共享上下文 | 同一成员、同一群、同一话题最近 6 轮已确认问答。另一位成员回复这张卡时不继承历史 | 同群获准成员共用节点原会话。换人或另开话题不会创建隔离会话 |
| 模型与费用 | Mini 上的专用 Responses API 模型，独立计费 | 沿用节点的模型、强度和原有执行环境，无需另配飞书专用 OpenAI API 密钥 |
| 文件与权限 | 仅公开预设、话题问答和本次问题。不能读写工作区或调用工具 | 沿用节点工作区和上下游关系，在默认权限内可能读写文件、运行命令、调用工具或触发下游操作 |
| 群内可见内容 | 本次文字回答 | 本轮节点最终回复，可能含历史信息、文件内容或下游结果 |

**只有白名单成员能发起请求，回复对全群可见。** 两种模式都只接收用户在指定群内 @ 本机器人的文本事件。私聊、其他机器人、仅输入显示名、图片和文件不会触发。深度模式即使只接收文字，也能按指令操作工作区。

### 启用真实节点前的检查

- 为每个群单独创建固定到目标执行机的 Codex 直连节点，使用最小权限的专用工作区。核对节点已有会话、提示词、挂载资源、项目授权、上下游和通知目标。只有全部内容都适合向该群公开时才继续。
- 仅加入有权使用该节点能力的可信成员。按节点已有权限评估每位成员可造成的实际影响。不要把切换话题、删除群消息或编辑公开预设当成清空节点历史的手段。
- 如只希望成员问答，不希望他们操作项目，请保留 `text`。该模式的请求使用 `store:false`、`tools:[]`、`tool_choice:'none'`，不继承节点会话、模型、权限或下游。公开预设和群问答会发送给模型服务，勿填写密钥或私人信息。

## 1. 准备飞书应用

在飞书开放平台创建企业自建应用，启用机器人能力，为应用身份申请下列权限，按租户要求发布审批并将机器人添加到目标群。群应允许机器人发言。

| 用途 | 配置 |
| --- | --- |
| [接收群内用户 @](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive) | `im:message.group_at_msg:readonly`，无需申请读取全部群消息 |
| [回复消息](https://open.feishu.cn/document/server-docs/im-v1/message/reply)和[更新同一张卡](https://open.feishu.cn/document/server-docs/im-v1/message-card/patch) | `im:message:send_as_bot`，用同一应用身份发送和更新共享卡片 |
| 事件与回调 | 选择使用长连接接收事件，订阅「接收消息」`im.message.receive_v1`。由 Hub 主动连接，无需开放公网回调端口 |

准备应用 App ID（`cli_`）、App Secret、唯一的群 chat_id（`oc_`）和至少一位成员在**该应用下**的 open_id（`ou_`）。不能用姓名、手机号或另一个应用的 open_id 替代。自定义 Webhook 仍只支持下游通知，不接收群事件。

## 2. 准备 Hub

按[独立 Hub 和常驻 Worker 指南](hub.md)准备 Node.js 22、受保护的 Hub 连接及持久化数据目录。更新前等作业结束，备份原版本、服务配置和整个数据目录。以下路径对应仓库随附的安装脚本。

1. 在部署副本的 `mindflow-hub/` 目录安装官方 SDK。以下示例固定为本次离线验证过的版本。在容器中应将依赖纳入镜像，确保运行用户从 `feishu-channel.mjs` 能直接导入该包。

   ```sh
   npm install --prefix . --no-save --package-lock=false --ignore-scripts @larksuiteoapi/node-sdk@1.78.0
   node --input-type=module -e "const s=await import('@larksuiteoapi/node-sdk'); console.log(typeof s.WSClient)"
   ```

2. 在 **Hub 进程**环境设置 `MINDFLOW_FEISHU_INBOX=1`。随附 Ubuntu 安装器生成 `/etc/systemd/system/mindflow-hub.service`，读取 `/etc/mindflow-hub.env`（0600）。保留已有令牌及其他设置，可用 `sudo systemctl edit mindflow-hub.service` 增加以下覆盖项。仅在空闲维护窗口执行 `sudo systemctl daemon-reload` 和 `sudo systemctl restart mindflow-hub.service`，再检查 `systemctl is-active mindflow-hub.service`。容器部署则在原服务定义中传入相同变量，沿用原数据卷，避免两个实例同时消费事件。

   ```ini
   [Service]
   Environment=MINDFLOW_FEISHU_INBOX=1
   ```

3. Hub 需能向飞书发起 HTTPS 与 WebSocket 连接。应用绑定生效后才加载 SDK，并通过 `GET /open-apis/bot/v3/info` 取得机器人自身 open_id。飞书若要求长连接在线才能保存订阅，先完成下文绑定，再回控制台保存并发布订阅。界面显示模式名称只说明开关和绑定状态，仍需验收长连接。

数据目录优先使用 `--data-dir`，其次使用 `MINDFLOW_DATA_DIR`。Ubuntu 安装脚本默认使用安装用户的 `~/.mindflow-hub/data`，直接运行仓库服务且未指定目录时默认使用 `mindflow-hub/data`。请将以下内容一起保护和备份，勿手工改图授权。

| 相对路径 | 内容 |
| --- | --- |
| `hub-state.json` | 任务、应用与群、成员白名单和连线。白名单并非秘密存储，限制 Dashboard 访问范围 |
| `bot-secrets.json` | 应用密钥和绑定授权，文件 0600。仅复制画布不能恢复授权 |
| `feishu-inbox/` | 事件去重标记、文本问答的话题引用及历史文本，目录 0700、文件 0600。历史截断不等于目录自动清理 |

## 3. 配置常驻 Mini

以下以独立 `mindflow-hub/worker-agent.mjs` 为例。核对原 Worker ID，确保 Mini 可连 Hub，避免同一设备重复安装或同时启两个相同 ID 的 Worker。

- 按[常驻 Worker 安装步骤](hub.md#安装常驻-worker)在 Mini 使用完整部署副本，配置 `MINDFLOW_HUB_URL` 和 `MINDFLOW_TOKEN`。按下文选定模式准备环境，再运行安装脚本。不要把密钥粘到脚本、命令参数、画布或群里。
- 新装示例为 `bash mindflow-hub/deploy/install-mac-worker.sh --standalone --id mini --name Mini`。更新已安装的独立 Worker 时在原目录保留原 ID 和模式，空闲时再运行脚本，它会重载服务。配置写入 `~/Library/LaunchAgents/com.contextdock.mindflow-worker.plist` 的 `EnvironmentVariables`，文件 0600，含明文秘密，不要打印或分享。LaunchAgent 依赖用户登录会话，保持设备在线、唤醒。

### MindFlow 深度模式

- 同步更新 Hub、Dashboard 页面和常驻 Worker。确认 Mini 在线、Codex 已登录且支持节点的模型与强度。Worker 心跳应声明 `capabilities.feishuTurnResult=true`，用于按会话和请求取回本轮最终结果。此模式无需下节的 API 配置，也不能靠开启 `feishuInbox` 替代本轮结果能力。
- 使用 Mini 已获授权的规范绝对目录，不能是根目录。优先使用节点工作目录，缺省时使用画布工作目录。目录归属必须与固定执行机一致。不要为开通群聊扩大项目授权。
- **只支持默认权限。** 节点不能设为完全访问，Mini 最近一次有效心跳也必须报告 `accessMode:"default"`。仅在 Hub 给节点设上限，不能代替 Mini 自身的默认权限。设备报告完全访问、权限未知或心跳过期时，深度任务会被拒绝。由管理员在原执行机核对当前权限和其他任务的需求，勿为了接入群聊直接改动在用设备。
- 可使用空白的群专属节点，首次成功启动后沿用该会话。已有会话必须属于原机、原节点的 Codex 直连，且不得有其他节点共用同一会话。群任务会留下真实直连历史，备份与保留策略还要覆盖 Mini 的 `~/.mindflow-direct-v1/`。

### 文本问答专用配置

- 确保 Mini 可连 `https://api.openai.com/v1/responses`。在安装前通过私密环境同时提供 `MINDFLOW_FEISHU_OPENAI_API_KEY` 与 `MINDFLOW_FEISHU_OPENAI_MODEL`。后者必须是明确的 API 模型 ID，不能为 `default`。
- **两个专用变量必须同时配置且格式有效**，Mini 才会上报 `capabilities.feishuInbox=true`。通用 `OPENAI_API_KEY` 和私人 CLI 登录都不能替代。心跳声明只代表本地配置通过校验，仍需确认专用密钥有模型访问权和可用额度。Hub 只向任务指定的设备派发，作业使用 `model:'default'`、`effort:''`，由 Mini 选择专用 API 模型并跟随其默认强度。这里的 `default` 只用于内部作业，环境变量仍须填真实模型 ID。切换私人任务的 CLI 模型、强度或登录状态不会改变群问答模型。未就绪时不会改派给其他机器。

## 4. 发布和核对授权

1. 在已连接目标 Hub 的新版 Dashboard 打开固定到 Mini 的 Codex 直连任务。选择「发布到飞书」，新建应用机器人或选择已有应用。自动选机、归档、只读、计划任务、待接手或跨机绑定不一致的任务不适用。
2. 勾选「启用群内 @ 与同话题追问」。核对应用信息和目标群，填写至少一位可信成员的 open_id，多位成员用换行、空格或逗号分隔。一个应用与群的组合只能指定一个上游任务。深度模式的节点不能同时接入其他飞书上游机器人。
3. 在「群聊模式」选择「文本问答 · 独立 API」或「MindFlow 深度模式 · 真实节点」。选择深度模式时，逐项核实群专属节点、可信成员、历史共享、工具和文件访问及回复可见范围，再在表单底部勾选风险确认。无法确认任一项就取消发布。
4. 点「发布到飞书」或「保存群聊设置」。重新打开绑定，核对群、成员、执行机、模式和机器人到任务的上游连线。每次保存深度授权都要重新确认。发布本身不会发送测试消息。已有下游通知有独立的发送目标和触发条件，应另外检查。

### 升级兼容性

通过 `mindflow.mutate` 的 `upsertBotTarget` 保存应用机器人。共同字段为 `mode:"app"`、`inboxEnabled:true`、`allowedOpenIds`、`connectDirection:"upstream"` 和 `connectToTaskId`。`mode` 表示接入方式，`inboxMode` 表示群内 @ 的处理方式。

- 旧版未声明模式的文本问答授权仍按 `text` 处理。更新 Hub、Worker 或界面本身都不会授予真实节点权限。
- 深度模式需显式提交 `inboxMode:"mindflow"` 和 `confirmMindflow:true`。请通过发布表单重新授权，不要在画布文件中直接修改模式。更换执行机、目录、会话或权限上限后，先核对专用范围并重新授权。若保存后读回的模式与选择不一致，先检查 Hub 与页面版本，暂停群内验收。

## 5. 如何验收

**离线回归**在仓库根目录使用临时 HOME、虚构群成员与回环服务。无需飞书密钥或发送群消息。

```sh
tmp="$(mktemp -d)"
mkdir "$tmp/home" "$tmp/tmp" "$tmp/bin"
ln -s "$(command -v node)" "$tmp/bin/node"
env -i HOME="$tmp/home" TMPDIR="$tmp/tmp" PATH="$tmp/bin:/usr/bin:/bin" LANG=en_US.UTF-8 \
  node --test --test-concurrency=3 tests/feishu-inbox.test.mjs tests/feishu-inbox-worker.test.mjs \
  tests/feishu-inbox-bindings.test.mjs tests/feishu-inbox-integration.test.mjs \
  tests/feishu-mindflow*.test.mjs tests/feishu-turn-result-worker.test.mjs
```

上述命令覆盖授权、两种派发路径和本轮结果校验，浏览器界面和官方 SDK 另测。

**真实联调**需另获授权。只在测试群、专用测试节点和空白测试工作区验收，使用不含业务信息的样例。

| 操作 | 应观察到的结果 |
| --- | --- |
| 升级后打开原有文本问答绑定 | 仍为文本问答。第二名成员在同话题 @ 时不继承第一人的上下文，节点原会话无新增轮次 |
| 选择深度模式，未勾选风险确认 | 无法保存深度授权 |
| 已授权成员 @ 并让节点记住一个虚构代号 | 原消息话题中新增一张卡，进度和本轮最终回复更新在这张卡上。核对固定设备与节点实际收到的轮次 |
| 同群另一名可信成员再次 @ 并询问代号 | 深度模式沿用该节点的共享历史。用新话题也不能获得独立会话 |
| 非白名单成员 @、其他群 @、只输入机器人名称 | 不应触发该节点或泄露已有答案 |
| 关闭并解绑后再次 @ | 不再派发新请求。仍需单独检查原任务的下游通知 |

### 如何判定一次群任务完成

同一节点收到的群请求按顺序处理，跨成员或话题也共用这一顺序。遇到已有待发、暂停、待答、待审批或接手未确认时，先在 MindFlow 核对，不要通过群消息操作原队列。旧 Worker 缺少本轮结果能力时不会自动改用文本问答。发送前、Worker 领取时和回卡前都要重新核对授权。

深度模式先核对节点的送达回执，再以原会话 ID 和本次请求 ID 查询 Worker。只有能明确归属于本轮、已完成且通过公开检查的文字才会写入原卡。不能用上一轮答案、任务预览或中途生成的片段代替。卡片不会自动附带工作区文件或工具日志，但模型可能把其中的内容写进最终回复。

送达确认后，Hub 最多等待约 15 分钟查询本轮结果。等待超时不会自动停止节点。单条问题最多 4000 个 UTF-16 代码单元，回复最多 8000，超长回复不会截取发布。深度模式拒绝斜杠命令和部分含凭据或本地路径的内容。过滤无法辨认所有商业秘密。出现失败卡或卡片未更新时，先在 MindFlow 核实该轮是否已执行及实际影响。再次 @ 会产生新消息，可能重复执行已完成的操作。

## 6. 故障处理和停用

- 无入口时检查当前页面版本、任务类型、固定设备和 Hub 进程开关。无卡时核对应用发布范围、群成员关系、订阅、SDK、机器人身份以及同应用的白名单。卡片停在处理中时核对更新权限与 Mini 心跳。文本问答检查专用 API 模型和额度。深度模式检查节点状态、直连登录和原设备授权。不要记录密钥、群正文或完整快照。
- Hub 按应用、租户、群和消息 ID 持久去重。超时或回执不明不会自动重新执行。不要删除去重记录或用重复消息做生产探测。
- 单项停用时在原任务打开「发布到飞书」，取消勾选，选择「关闭并解绑」。保留下游通知。解绑不会撤回群里已发出的卡片，也不会自动擦除历史。已派发的节点任务可能仍在运行，请到 MindFlow 核对。切换回文本问答也不会清空节点原会话，勿将保留旧群历史的节点改供其他群使用。
- 全局停用时移除 Hub 开关或设为 `0`，在空闲窗口重启 Hub。普通 Webhook 通知仍可使用。若还需撤销 Mini 的文本问答能力，在原安装环境中将上述两个专用变量都显式设为空值并重新运行原安装脚本，复核心跳后撤销专用 API 密钥。仅在当前终端 unset 可能沿用旧 plist 的值。
