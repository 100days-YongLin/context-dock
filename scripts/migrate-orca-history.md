# 离线迁移 Orca 历史

已有归档时，直接跳到「恢复和离线阅读」。只要有 Node.js 22 和完整仓库，恢复、阅读、导出和准备接力都无需 Orca、SQLite 命令、引擎登录或网络。首次备份仍需原始数据和系统 SQLite。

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

## 恢复和离线阅读

在仓库根目录运行。把 BACKUP 指向已有备份，RESTORED 指向要独立使用的私有目录。

```sh
umask 077
BACKUP="$HOME/orca-visible-backup-01"
RESTORED="$HOME/.mindflow-orca-archive-v1"
node scripts/migrate-orca-history.mjs verify --source "$BACKUP"
node scripts/migrate-orca-history.mjs restore --source "$BACKUP" --out "$RESTORED"
node scripts/migrate-orca-history.mjs list --source "$RESTORED"
```

用 list 返回的 orcaSessionId 选择会话。list 会核验所有会话，输出标题、来源、模型、可见条数、附件数量和忙碌标记，不打印消息正文。终端输出也可能包含隐私。要单独读取一条会话，使用 export。它只核验所选会话，按时间顺序输出全部可见条目，不受接力长度限制。

```sh
SID="替换为列表中的 UUID"
node scripts/migrate-orca-history.mjs export --source "$RESTORED" --session "$SID" --out "$HOME/orca-$SID.json"
```

用文本编辑器核对 JSON 的 entries 数量、首尾消息和附件。archiveAttachments 保存原路径和恢复后的可用路径，文件本体在归档内。移动归档后重新导出到新文件。导出的 JSON 和接力文本都不能替代完整备份。

## 在新直连节点接力

先在私有目录写好一份 UTF-8 纯文本的新指令。只有确认本轮任务后才生成下面的接力文件。省略 `--instruction-file` 可只导出背景。

```sh
node scripts/migrate-orca-history.mjs handoff --source "$RESTORED" --session "$SID" \
  --instruction-file "$HOME/new-task.txt" --out "$HOME/orca-$SID-handoff.txt"
```

先检查文件中的来源、任务和本机路径。为同设备上的新直连节点选择工作目录和引擎，将文件内容作为首条消息发送一次。工具只生成文件，不自动发送、上传附件或续写原会话。接力背景最多约 48 KiB，出现 `"truncated":true` 表示已裁剪，需保留的细节请对照完整导出补充。快照若含未完成的执行、提问或队列，仍可离线查看，接力前需等原会话结束后重新备份。

## 重试与回退

- 同一路径重复运行 backup、restore、export 或 handoff，内容一致时复用原件。backup 比较来源和全部归档内容时忽略新生成的备份时间。内容不同、目标损坏或权限不符时停止，换新路径并保留原件。重复生成文件不会去重手动发送的消息。
- 读取服务默认使用 `~/.mindflow-orca-archive-v1`。使用其他路径时，在服务启动环境设置 `MINDFLOW_ORCA_ARCHIVE` 并重启。原库存在时界面优先读取原库，只有原库缺失时才回退到同设备归档。不要为了测试删除或移动原库，命令行 list、export 和 handoff 始终直接读取指定归档。
- 需要回退时切回先前归档路径并重启读取服务，保留两份目录以便排查。不要用归档覆盖 Orca 数据库。
