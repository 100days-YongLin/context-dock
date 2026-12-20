# Android 连接与会话加载对比

仅使用独立 Android 15 Pixel 6 模拟器 speed35 和非默认 ADB 端口。安装的包名为 app.mindflow.speedtest，不声明 INTERNET 权限，仪器测试在进程内模拟 HTTPS。每个样本会清空该包的数据，重新写入虚构登录。不要连接真机、正式应用或日常模拟器。

需要 JDK 17+、Android SDK 35 和 Build Tools 35.0.0。提前在独立 HOME 和 AVD 目录启动空模拟器，配置 ANDROID_HOME、JAVA_HOME、ANDROID_SERIAL、ANDROID_ADB_SERVER_PORT。以下从仓库根目录运行，所有构建文件和日志均写入临时目录。

```bash
set -eu
work=$(mktemp -d /private/tmp/mf-speed.XXXXXXXX)
mkdir "$work/base" "$work/tmp"
export FIXTURE_KEY="$work/fixture.p12" TMPDIR="$work/tmp"
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/build-tools/35.0.0:/usr/bin:/bin"
git archive bada5c4 android | tar -xf - -C "$work/base"
bash tests/android-load/build.sh "$work/base/android" "$work/base.apk" android-speed
bash tests/android-load/build.sh android "$work/candidate.apk" android-speed
bash tests/android-speed/run.sh "$work/candidate.apk" "$work/bundled" bundled
bash tests/android-speed/run.sh "$work/base.apk" "$work/baseline" baseline
bash tests/android-speed/run.sh "$work/candidate.apk" "$work/legacy" legacy
python3 -B tests/android-speed/summary.py "$work/baseline" "$work/legacy" "$work/bundled"
```

三组均使用一台虚构电脑、24 个画布索引项、每个活动画布 300 个任务、每段会话 40 条消息。DELAY 默认为 180 毫秒，每次手机请求独立等待，可并行。COUNT 默认为 5，编号 0 的预热样本不计入结果。每组另做一次切换和一次会话替换，不纳入五次中位数。

- baseline 使用旧客户端，设备列表请求为空对象。legacy 使用新客户端，旧中继忽略 initialSnapshot。两组首屏均应请求设备列表和快照各一次。
- bundled 要求自动进入时 POST /devices 的唯一字段是布尔值 initialSnapshot=true。仅一台设备且快照有效时，首屏只请求一次设备列表。目录携带的快照由样例预先生成，未模拟中继向电脑读取快照的耗时。
- bundled 还会独立检查快照缺失、设备 ID 错配、快照无效时回退一次，以及两台设备时手选、返回电脑列表不再请求合并快照、手动重新进入必须读取新快照。可另跑 tests/relay-server.test.mjs 和 tests/relay-mobile-transfer.test.mjs 验证实际中继的授权及固定只读操作。

| 阶段 | 起点与终点 |
| --- | --- |
| cold | 登录样例写入后新进程启动 Activity，直到初始画布标题可见 |
| restart | 访问过画布后重新启动测试进程，直到新版本标记的标题可见 |
| warm | 画布暂停后在同进程调用 Activity 恢复回调，直到新快照标题可见 |
| open | 已加载列表点击任务，直到对应会话末条消息可见 |
| chatResume | 会话暂停后恢复，直到新版本末条消息可见 |
| reopen | 从会话返回列表再立即重开同一任务，包含返回触发的请求 |
| switch / openB | 在 A 刷新挂起时选择 B 至标题可见，再从 B 列表打开同 ID 的任务 |

每阶段输出毫秒数及启动的设备列表、快照、会话读取请求数。切换测试延迟释放 A 的响应，检查 B 会话未被覆盖，然后切回 A 再次核对。stale 在恢复时挂起快照，让旧会话历史先到，再返回已换绑的快照，验证核对前后均不显示旧消息。prefetched 表示挂起快照时发起的新增历史请求数。

统计为可见视图树采样，约 5 ms 一次，不含进程创建、准备数据和真实出帧。恢复通过 Instrumentation 生命周期回调模拟，不代表系统后台杀进程。没有公网、TLS、局域网发现、真实引擎或服务端排队。三组顺序运行，调度与模拟器负载可能造成波动。

## 单独复测列表点击至正文

沿用上面的专用模拟器、独立 ADB 和工具环境。以下命令在仓库根目录执行，使用当前测试代码构建指定提交的 Android 源码。对比时每次用新输出目录，沿用同一测试签名。

```bash
set -eu
run=$(mktemp -d /private/tmp/mf-body.XXXXXXXX)
mkdir "$run/tmp"
export TMPDIR="$run/tmp"
git rev-parse HEAD > "$run/commit"
git archive "$(cat "$run/commit")" android | tar -xf - -C "$run"
bash tests/android-load/build.sh "$run/android" "$run/body.apk" android-speed
bash tests/android-speed/body.sh "$run/body.apk" "$run/results"
cat "$run/results/summary.txt"
```

每轮交替注入 0、180、900 ms 的 readChat 延时，其他请求固定 180 ms。每档预热一轮后默认采集 5 轮，可用 COUNT 调整。每轮新进程加载虚构画布，首次从列表点击任务，返回同一列表后立即再次点击，两个阶段的末条消息分别为 A Message 0、A Message 1。点击回调前开始计时，排除返回列表和查找控件时间。检查正文 TextView 完整可见，再用 Android 帧提交回调计时。测量不含手指输入分发、实际屏幕扫描及公网链路。

- visible_ms 为首个可见正文的中位数，允许再次打开时先展示本会话旧正文。current_ms 要求本轮新正文。最小值和最大值针对新正文。
- 单轮 first 和 again 各记录新正文总耗时、请求前耗时、模拟传输耗时、响应后至画面提交耗时、快照次数和历史次数。各列独立取中位数。响应后耗时包括客户端解码、布局和绘制。
- mismatch 首次返回 B 会话的正文，检查未出现在 A 的绘制帧中，直至重新读取正确正文。stale 验证前台恢复时会话替换，isolate 验证跨画布切换时迟到的快照。三项单独运行，不计入延时统计。

### 区分快照摘要、缓存和最新正文

在上述专用模拟器上，用相同测试代码和签名分别构建两个 APK。按以下方式对照，输出目录须尚不存在。

```bash
PREVIEW=baseline bash tests/android-speed/body.sh "$run/body.apk" "$run/before"
bash tests/android-load/build.sh android "$run/candidate.apk" android-speed
PREVIEW=required bash tests/android-speed/body.sh "$run/candidate.apk" "$run/after"
```

两组都在任务 n0 的 lastAssistantMessage 放入 “A Snapshot”，并增加一轮 5000 ms 慢响应（首开、重开各一次，无预热）。不指定 PREVIEW 时沿用无摘要样例。会话页必须出现返回按钮，避免把任务列表的摘要误计为预览。firstSource 和 againSource 表示首个可见内容来源。

- snapshot 表示首开看到快照摘要，cache 表示再次打开看到已读取的 A Message 0，history 表示直接看到本轮新正文。current_ms 始终等到新正文提交。0 ms 和短延时下允许直接显示新正文。
- required 在 900 和 5000 ms 下要求预览帧早于历史响应。swap 先打开 A 建立缓存，再切到同节点 ID、不同会话的 B，逐帧检查加载期间不得显示 A 的摘要或正文，并要求看到 B 的摘要及新正文。
- sources 给出各来源的样本数。模拟延时仅施加于历史请求，时间包括模拟器调度误差。5000 ms 单次值只用于复现慢响应，无统计推断意义。

## 已登录冷启动至可以发送

沿用上面的专用 Android 15 模拟器、独立 ADB、临时签名、HOME 和 SDK 环境。在仓库根目录执行以下命令。两个版本使用同一套测试、相同的单设备合并响应和相同的双设备目录。

```bash
set -eu
run=$(mktemp -d /private/tmp/mf-journey.XXXXXXXX)
mkdir "$run/tmp"
export TMPDIR="$run/tmp"
git archive 9671b26 android | tar -xf - -C "$run"
bash tests/android-load/build.sh "$run/android" "$run/head.apk" android-speed
bash tests/android-load/build.sh android "$run/current.apk" android-speed
bash tests/android-speed/journey.sh "$run/head.apk" "$run/head" bundled
bash tests/android-speed/journey.sh "$run/current.apk" "$run/new" journeyNew
```

默认每个手机请求独立模拟 DELAY=1000 毫秒，COUNT=3 轮计入统计，另有一轮预热。脚本清空专用测试包并写入虚构登录，在新进程启动 Activity，双设备首次手选 Demo 后另起进程复用该包数据重开。单设备单独重置后自动进入。重开使用不同的新正文，防止旧正文满足结束条件。测试包没有联网权限，只接受模拟登录和读取。

- devices 是启动到双设备列表，select 是点击进入到工作区，未出现设备选择时两者记 0。workspace 从 Activity 启动前计至工作区标题和列表按钮可见，包含手选耗时。navigate 是切换列表到点击任务。
- preview、input、fresh、ready 均从点击任务计时。input 要求可见、启用且可编辑，随后实际请求焦点并写入虚构草稿。fresh 要求本次新正文完整可见。ready 同时要求新正文、原草稿和可点击的发送按钮，检查同步期间未提前启用发送，绝不点击发送。
- total 直接测量 Activity 启动至 ready。逐轮等于 workspace + navigate + ready。各列取独立中位数。界面时间使用帧提交回调，不包含进程拉起、样例生成、输入法弹出、人工阅读或真实公网耗时。
- before 和 requests 分别是进入工作区及达到 ready 时设备列表、快照、历史的累计请求次数。单设备的目录响应内含预制快照，未额外模拟中继至电脑的耗时。journeyNew 要求双设备重开直接核验快照，且在秒级延迟下历史返回前可写草稿。
