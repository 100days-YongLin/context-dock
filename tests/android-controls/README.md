# Android 队列与任务权限回归

对 Android 源码构建独立包 `app.mindflow.controlsfixture`。包不声明 INTERNET 权限，进程内的虚构 HTTPS 中继处理登录、快照、对话和写入。使用 Android Instrumentation 点击实际界面控件，校验手机请求和刷新后的显示。此套件不接入真实 Hub、Worker 或设备授权设置。

使用开启飞行模式的专用 Android 15 AVD、隔离 HOME 和 TMPDIR、独立 ADB 端口。指定 ANDROID_SERIAL、ANDROID_ADB_SERVER_PORT、LIVE_AVD（AVD 名称）和 ANDROID_HOME，PATH 包含 JDK 17+、Android Build Tools 35 和 platform-tools。每个场景仅清空本测试包。输出目录需使用仓库外尚不存在的绝对路径，复跑时使用同一父目录下的新路径以复用测试签名。

```sh
work=$(mktemp -d)
bash tests/android-controls/run.sh "$PWD/android" "$work/all"
bash tests/android-controls/run.sh "$PWD/android" "$work/subset" stale lost access-lost
```

- `queue-refresh` 校验确认框打开期间退回旧服务摘要、过期点击不写入、恢复后连续移除两项并保留草稿。同步检查能力撤销、运行中立即发送限制、重复标识、异常版本、过期回执和额外字段。
- `resume remove up down sendNow` 校验原会话、版本、不透明标识、移动方向、确认及移除取消，复查队列内容。
- `stale lost wrong-receipt` 模拟 409 冲突、已执行但回执超时、回执来自其他会话。检查未确认提示、刷新和零重发。
- `denied protected legacy missing no-revision` 覆盖显式禁用、无标识保护项、旧版摘要、缺失能力及缺失版本。只允许查看。
- `access-default access-inherit access-lost` 从权限盾牌或执行设置切换，检查请求只变更任务限制，刷新再打开核对。超时场景模拟服务端已保存。
- `access-legacy access-invalid` 缺少权限字段或返回非法的 full 时隐藏权限选项，普通执行设置仍可保存，不能附带 accessLimit。

各模式目录保存 log 和截图。测试在失败回执后的刷新及额外 2.5 秒内检查写入次数，有输入的发送场景核对草稿清除或保留。除受测写操作外，意外发送、停止、换设备或多写均使测试失败。

## 运行中插队

单独执行 `bash tests/android-controls/run.sh "$PWD/android" "$work/steer" steer`，或用具体模式复测。使用 420 dpi 的专用 Android 15 模拟器，脚本检查飞行模式和无默认网络。

- `steer-direct` 校验指令禁用、纯文本双击只产生一次带当前轮令牌及 requestId 的 runNode，队列长度不变。`steer-ordinary` 和 `steer-legacy` 检查新旧服务的普通发送均无插队字段，队列增加一项。
- `steer-row` 只允许确认后通过 queue 的 sendNow 提交原项，保留编辑器草稿。`steer-row-old` 和 `steer-row-denied` 分别缺少两项能力之一。
- `steer-error steer-lost steer-wrong-receipt` 分别模拟 409、响应超时和其他会话回执，刷新后再观察 2.6 秒，核对未确认提示、原草稿与写入次数。
- `steer-pending steer-disabled steer-bad-case steer-bad-length steer-bad-missing` 验证待答、禁用及无效令牌时无输入框插队按钮。
- `steer-narrow` 临时设置 840×1680，展开软键盘，检查输入框、停止、插队、排队发送可见且三个按钮不重叠，保存 keyboard.png，退出时恢复尺寸。
