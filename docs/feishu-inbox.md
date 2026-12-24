# 飞书群文字问答：@ 机器人，由常驻 Mac mini 回答

群成员在指定群内 @ 应用机器人并输入文字。Hub 通过飞书长连接接收事件，核对群、成员和画布授权，交给任务固定的 Mini。机器人在原消息话题内回复一张卡片，依次更新排队、执行、结果或失败。**追问时仍需 @ 同一个机器人**，可在原话题内回复上一张卡片。每次新提问有自己的进度卡。

## 群成员可以做什么

**只支持文字问答。** 绑定的 Codex 直连节点用于确定接收问题的 Mini。Hub 派发独立的 `feishuInbox` 作业，不会把群消息送入节点原有会话。

| 项目 | 群问答的实际行为 |
| --- | --- |
| 模型输入 | 只使用机器人的公开预设、同一提问者在同一话题中已确认的问答和本次问题。不会读取节点原有的私密资料、提示词、会话历史、挂载资源或交付物 |
| 模型与计费 | Mini 使用单独配置的 OpenAI Responses API 模型，独立计费。不继承节点模型、推理强度或私人 Codex CLI 登录态 |
| 权限与工具 | 不继承节点的项目访问、审批或执行权限。不能读写工作区文件、运行命令、调用工具或处理附件。请求使用 `store:false`、`tools:[]` 和 `tool_choice:'none'` |
| 下游 | 不继承节点的下游连线，不派发子任务，也不把问答转入下游通知。原任务已有的完成通知按原配置独立运行 |

白名单控制谁能提问，**群内卡片对群成员可见**。公开预设、问题和相关话题历史都会发送给模型服务。不要在其中填写密钥或私人信息。

仅接收用户在指定群内真正 @ 本机器人的文本事件。私聊、其他机器人、仅输入显示名、图片或文件不会触发。每条问题最多 4000 个 UTF-16 代码单元，回复最多 8000。每位提问者在同一话题内最多保留最近 6 轮已确认问答。换人即使回复同一张卡，也不会继承前一人的历史。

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

2. 在 **Hub 进程**环境设置 `MINDFLOW_FEISHU_INBOX=1`。随附 Ubuntu 安装器生成 `/etc/systemd/system/mindflow-hub.service`，读取 `/etc/mindflow-hub.env`（0600）。保留已有令牌及其他设置，可用 `sudo systemctl edit mindflow-hub.service` 增加以下覆盖项。仅在空闲维护窗口重载服务配置并重启 Hub，再检查 `systemctl is-active mindflow-hub.service`。容器部署则在原服务定义中传入相同变量，沿用原数据卷，避免两个实例同时消费事件。

   ```ini
   [Service]
   Environment=MINDFLOW_FEISHU_INBOX=1
   ```

3. Hub 需能向飞书发起 HTTPS 与 WebSocket 连接。应用绑定生效后才加载 SDK，并通过 `GET /open-apis/bot/v3/info` 取得机器人自身 open_id。飞书若要求长连接在线才能保存订阅，先完成下文绑定，再回控制台保存并发布订阅。界面显示「群聊已启用」只说明开关和绑定状态，仍需验收长连接。

数据目录优先使用 `--data-dir`，其次使用 `MINDFLOW_DATA_DIR`。Ubuntu 安装脚本默认使用安装用户的 `~/.mindflow-hub/data`，直接运行仓库服务且未指定目录时默认使用 `mindflow-hub/data`。请将以下内容一起保护和备份，勿手工改图授权。

| 相对路径 | 内容 |
| --- | --- |
| `hub-state.json` | 任务、应用与群、成员白名单和连线。白名单并非秘密存储，限制 Dashboard 访问范围 |
| `bot-secrets.json` | 应用密钥和绑定授权，文件 0600。仅复制画布不能恢复授权 |
| `feishu-inbox/` | 事件去重标记、话题引用及群问答文本，目录 0700、文件 0600。历史截断不等于目录自动清理 |

## 3. 配置常驻 Mini

本功能使用独立 `mindflow-hub/worker-agent.mjs`。核对原 Worker ID，避免同一设备重复安装或同时启两个相同 ID 的 Worker。确保 Mini 可连 Hub 和 `https://api.openai.com/v1/responses`。

- 按[常驻 Worker 安装步骤](hub.md#安装常驻-worker)在 Mini 使用完整部署副本，配置 `MINDFLOW_HUB_URL` 和 `MINDFLOW_TOKEN`。通过私密环境同时提供 `MINDFLOW_FEISHU_OPENAI_API_KEY` 与 `MINDFLOW_FEISHU_OPENAI_MODEL`，后者必须是明确的 API 模型 ID，不能为 `default`。不要把密钥粘到脚本、命令参数、画布或群里。
- 新装示例为 `bash mindflow-hub/deploy/install-mac-worker.sh --standalone --id mini --name Mini`。更新已安装的独立 Worker 时在原目录保留原 ID 和模式，空闲时再运行脚本，它会重载服务。配置写入 `~/Library/LaunchAgents/com.contextdock.mindflow-worker.plist` 的 `EnvironmentVariables`，文件 0600，含明文秘密，不要打印或分享。LaunchAgent 依赖用户登录会话，保持设备在线、唤醒。
- **两个专用变量必须同时配置且格式有效**，Mini 才会上报 `capabilities.feishuInbox=true`。通用 `OPENAI_API_KEY` 和私人 CLI 登录都不能替代。心跳声明只代表本地配置通过校验，仍需确认专用密钥有模型访问权和可用额度。Hub 只向任务指定的设备派发，作业使用 `model:'default'`、`effort:''`，由 Mini 选择专用 API 模型并跟随其默认强度。这里的 `default` 只用于内部作业，环境变量仍须填真实模型 ID。切换私人任务的 CLI 模型、强度或登录状态不会改变群问答模型。未就绪时不会改派给其他机器。

## 4. 绑定与验收

在已连接目标 Hub 的新版 Dashboard，打开固定到 Mini 的 Codex 直连任务，选「发布到飞书」→「新建应用机器人」或选择已有应用。自动选机、归档、只读、计划任务、待接手或跨机绑定不一致的任务不适用。

1. 勾选「启用群内 @ 与同话题追问」，填写应用信息、目标群和允许的成员 open_id。多位成员可用换行、空格或逗号分隔。核对预设后保存。每个应用与群组合只绑定一个上游任务。发布本身不会发送测试消息。
2. 保存走 `mindflow.mutate` 的 `upsertBotTarget`，使用 `mode:'app'`、`inboxEnabled:true`、`allowedOpenIds`、`connectDirection:'upstream'` 和 `connectToTaskId`。应看到机器人作为任务上游。下游完成通知是独立配置，审核其公开范围。
3. **离线验收**可在仓库根目录用临时 HOME 运行以下命令。集成用例使用回环 Hub、模拟飞书 SDK、真实 Worker 传输和受限请求构造、模拟模型响应，不需要真实令牌或发送群消息。

   ```sh
   HOME="$(mktemp -d)" node --test tests/feishu-inbox.test.mjs tests/feishu-inbox-worker.test.mjs tests/feishu-inbox-integration.test.mjs
   ```

4. **正式联调需另获授权**。在测试群用白名单成员 @ 机器人提问，核对话题里只新增一张卡，状态从排队到执行再到答案。回复该卡并再次 @，核对可承接上文。用其他成员、其他群和未 @ 文本验证边界。确认私人任务、消息队列和下游通知没有产生额外动作。

## 5. 故障处理和停用

- 无入口时检查当前页面版本、任务类型、固定设备和 Hub 进程开关。无卡时核对应用发布范围、群成员关系、订阅、SDK、机器人身份以及同应用的白名单。卡片停在处理中时核对更新权限及 Mini 心跳、专用模型和额度。不要记录密钥、群正文或完整快照。
- Hub 按应用、租户、群和消息 ID 持久去重。超时或回执不明不会自动重新执行。不要删除去重记录或用重复消息做生产探测。
- 单项停用时在原任务打开「发布到飞书」，取消勾选，选择「关闭并解绑」。保留下游通知。解绑不会撤回群里已发出的卡片，也不会自动擦除历史或取消已开始的推理。
- 全局停用时移除 Hub 开关或设为 `0`，在空闲窗口重启 Hub。普通 Webhook 通知仍可使用。若还需撤销 Mini 能力，在原安装环境中将上述两个专用变量都显式设为空值并重新运行原安装脚本，复核心跳后撤销专用 API 密钥。仅在当前终端 unset 可能沿用旧 plist 的值。
