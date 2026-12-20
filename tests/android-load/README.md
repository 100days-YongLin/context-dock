# Android 加载回归

用全新、单独的 Android 15 模拟器运行。测试包自带 Activity 和模拟 HTTPS 响应，无联网权限。测试账号只保存在测试包内。不要将命令指向真机或日常使用的模拟器。

在仓库根目录使用 Bash、JDK 17 或更高版本、Android SDK 35 和 Build Tools 35.0.0。设置 ANDROID_HOME 和 ANDROID_SERIAL，后者必须指向这次新建的模拟器。若使用独立 ADB 端口，同时设置 ANDROID_ADB_SERVER_PORT。

```bash
set -eu
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/build-tools/35.0.0:$PATH"
case "${ANDROID_SERIAL:?}" in emulator-*) ;; *) exit 1 ;; esac
work=$(mktemp -d)
export FIXTURE_KEY="$work/test.p12"
git archive 25f2dc3 android | tar -x -C "$work"
bash tests/android-load/build.sh "$work/android" "$work/base.apk"
bash tests/android-load/build.sh android "$work/new.apk"
bash tests/android-load/build.sh android "$work/cloud.apk" android-cloud
device() { adb -s "$ANDROID_SERIAL" "$@"; }
sample() {
    device shell am instrument -w -e mode "$1" app.mindflow.loadtest/app.mindflow.mobile.LoadTest
}
device install --no-incremental -r "$work/cloud.apk"
device shell am instrument -w app.mindflow.cloudtest/app.mindflow.mobile.CloudClientTest
device install --no-incremental -r "$work/new.apk"
sample seed
for i in {1..10}; do
    for version in base new; do
        device install --no-incremental -r "$work/$version.apk"
        mode=test
        if [ "$version" = base ]; then mode=baseline; fi
        sample "$mode" | tee "$work/pair-$version-$i.log"
        grep -q 'result=passed' "$work/pair-$version-$i.log"
    done
done
for mode in mismatch back scroll map pending draft; do
    sample "$mode" | tee "$work/$mode.log"
    grep -q 'result=passed' "$work/$mode.log"
done
echo "$work"
```

每轮重新启动测试进程。每个请求固定等待 180 ms，模拟一台电脑、300 个任务、100 条消息。查看每组 10 次的中位数。每次成功应返回 INSTRUMENTATION_CODE -1。

- createUs 只计主线程 Activity.onCreate 耗时，单位为微秒。
- canvasMs 从 startActivitySync 调用前到画布标题出现在可见视图树，包含凭据恢复、设备列表、首张画布。计时不含进程创建和样例生成。
- listMs 包含新版从默认脑图切换到列表，直到任务首行可见的耗时。旧版无需切换。
- chatMs 从找到首行到模拟点击后末条消息出现在可见视图树。每 5 ms 检查一次。上述指标均不代表屏幕实际出帧时间。
- snapshots 和 chats 为累计次数。正常点击从 2 次快照加 1 次会话降至各 1 次。mismatch 首次返回错误会话 ID，应重新获取快照与会话。back 和 scroll 分别从第 1 项和第 46 项进入会话，检查返回后首行及像素偏移，防止列表跳至第 99 项。
- map 使用单节点样例，适配全图并拖动后点击节点，返回后再次点击相同位置验证脑图仍可用。pending 检查待答选项，draft 检查输入草稿和文件领取入口。测试不会提交答复、下载文件或执行更新。

不访问真实中继，不测公网速度、冷 DNS、TLS 或真实排队耗时。测试包通过 d8 编译，正式 APK 单独验证安装和签名。
