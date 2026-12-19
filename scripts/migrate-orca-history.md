# 离线迁移 Orca 历史

请在会话所属 Mac 上用原登录用户操作。工具不会启动推理、发送消息、改写会话绑定或恢复 Orca 的数据库。迁移只保存当前活动档案中本地可见项目和文件夹的可见会话标签，按当前历史页规则过滤隐藏、删除、退出登录和子代理记录。已关闭的标签、其他档案、原始工具输入输出和推理内容不在范围内。归档只反映备份时的可见性，之后在 Orca 删除内容不会撤销旧备份。

## 备份

1. 等待执行、提问和待发队列结束，暂停相关 Worker 和 Dashboard 写入，正常退出 Orca。保留完整 Orca 数据目录、MindFlow 资料库和 Hub 状态的独立加密备份，包含数据库的 WAL 文件和附件。不要删除原件。
2. 在仓库根目录运行以下命令。先将 SOURCE 指向本人原始数据目录，使用仓库外的私有加密存储。不要把输出放进云同步、共享目录或 Git。工具只在临时副本上做 SQLite 检查。若检测到原库变化，等写入结束后重试。
3. 优先使用单个 UUID 试迁。明确需要批量时可把 `--session "$SID"` 换为 `--all`。默认只供本机 Dashboard 读取。只有确认某个 Worker 可以共享这批历史时，才在 backup 加 `--host` 和该 Worker 的确切 ID。不同设备请分开备份。

```sh
umask 077
SOURCE="$HOME/Library/Application Support/orca"
SID="替换为原会话 UUID"
BACKUP="$HOME/orca-visible-backup-01"
node scripts/migrate-orca-history.mjs backup --source "$SOURCE" --session "$SID" --out "$BACKUP"
node scripts/migrate-orca-history.mjs verify --source "$BACKUP"
```

检查 sessions、entries、attachments 和 missing。仅复制原生附件目录内有可见记录引用的本人普通文件。外部引用、链接和缺失文件保留原路径，按引用计入 missing，请另行保管原件。核对 manifest.json 中的会话、来源档案、模型和设备。SHA256 可发现损坏，无法证明来源可信，请只恢复自己的备份。

## 恢复和回退

```sh
RESTORED="$HOME/.mindflow-orca-archive-v1"
node scripts/migrate-orca-history.mjs restore --source "$BACKUP" --out "$RESTORED"
node scripts/migrate-orca-history.mjs verify --source "$RESTORED"
node scripts/migrate-orca-history.mjs handoff --source "$RESTORED" --session "$SID" --out "$HOME/orca-handoff-01.txt"
```

所有输出目标都必须是新路径。默认路径已存在时请选择另一个目录，核对后在读取服务启动环境设置 `MINDFLOW_ORCA_ARCHIVE` 并重启该服务。恢复后核对前后计数、首尾消息、分页和附件。原库仍在时优先使用原库，原库缺失才会自动回退到同设备归档。可先通过 handoff 和 verify 离线验收，无需移走原库。若要回退，切回先前的归档路径并重启读取服务，保留两份目录以便排查。不要用归档覆盖 Orca 数据库。

接力文本含历史和本机路径。请先检查内容，再作为背景交给同设备的新直连节点，单独输入当前指令。长历史按已有接力预算截断，原始分页保留。忙碌或有待发项目的快照只允许查看，结束后要重新备份。接力文件不会自动上传附件，也不会续写旧会话。
