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
