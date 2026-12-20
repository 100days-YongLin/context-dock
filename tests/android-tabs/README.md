# Android 双层画布标签回归

使用专用 Android 15 AVD、隔离的 HOME 和 TMPDIR、独立 ADB 服务端口。保持飞行模式，关闭 Wi-Fi 和移动数据。设置 ANDROID_SERIAL、ANDROID_ADB_SERVER_PORT、LIVE_AVD（AVD 名称）及 ANDROID_HOME。PATH 需包含 Node.js、JDK 17+、Android Build Tools 35 和 platform-tools。

从仓库根目录运行。参数一为 Android 工程绝对路径，参数二为尚不存在的外部输出目录。同一 AVD 复测时请使用相同的输出父目录，以复用夹具签名。

```sh
work=$(mktemp -d)
bash tests/android-tabs/run.sh "$PWD/android" "$work/all"
bash tests/android-tabs/run.sh "$PWD/android" "$work/part" narrow refresh timeout
```

- `directory.mjs` 使用仓库中的 PC projectGroups 和手机 cloudAction 对照同一套虚构分组、排序与别名。只导出手机目录，生成的 Java 文件和 APK 均留在输出目录。
- 无 INTERNET 权限的独立包 `app.mindflow.tabsfixture` 在进程内应答 HTTPS，单次只返回所选画布的任务与正文。每个模式仅清空该测试包。拒绝写入、未知画布、错绑正文和任何额外操作。
- `switch` 验证同组、跨组、首次进入和本次连接内的组记忆。选中项必须每排唯一且完整可见。
- `narrow` 使用 420 dpi 专用 AVD，临时切为 840×1680 像素（320 dp 宽），两排分别注入滑动和点按，离开该场景时恢复尺寸。检测到已有尺寸覆盖时中止。
- `drafts` 在同名、同任务 ID、同会话 ID 的不同画布间来回切换，检查正文与草稿隔离。
- `refresh` 检查只改组名以及重命名和排序更新。`prune` 检查撤掉旧画布后回到组内首张，重新授权同 ID 时旧草稿不再出现。
- `search` 跨组搜索并点选。`timeout` 首次切换丢失响应，先核对原画布，用户再次点击才切换。
- `legacy` 旧目录回退到全部画布。`invalid` 组内引用未授权 ID 时只展示有效扁平目录。`single` 单画布授权不显示标签。
- 各场景保存截图和日志，记录实际访问顺序、快照与正文读取次数。测试不覆盖真实账号、生产网络或跨登录持久化。
