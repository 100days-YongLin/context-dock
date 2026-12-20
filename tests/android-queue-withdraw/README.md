# Android 队列撤回修改测试

使用独立的无网络权限测试包，所有云端响应均由进程内夹具提供。需要 JDK 17、Android SDK 35、Build Tools 35 和已设置的 ANDROID_HOME。以下命令从仓库根目录执行，ANDROID_SERIAL 指向空闲、开启飞行模式的隔离模拟器。不要在个人设备上运行。

```bash
set -eu
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/build-tools/35.0.0:$ANDROID_HOME/platform-tools:$PATH"
out=$(mktemp -d)
cp tests/android-queue-withdraw/*.java tests/android-queue-withdraw/AndroidManifest.xml tests/android-resume/build.sh "$out/"
bash "$out/build.sh" "$PWD/android" "$out/test.apk" "$out/key"
pkg=app.mindflow.withdrawfixture
[[ $ANDROID_SERIAL == emulator-* ]]
[[ $(adb shell settings get global airplane_mode_on | tr -d '\r') == 1 ]]
[[ -z $(adb shell pm path "$pkg") ]]
adb install --no-incremental -t "$out/test.apk"
trap 'adb uninstall "$pkg" >/dev/null' EXIT
for mode in success changed missing lost collision; do
    adb shell pm clear "$pkg" | grep -q Success
    adb shell am instrument -w -e mode "$mode" "$pkg/app.mindflow.mobile.WithdrawTest" | tee "$out/$mode.log"
    grep -Fq "result=passed $mode writes=1" "$out/$mode.log"
done
```

- success 检查纯空格草稿和模拟图片占位均不能进入确认，回填时完整保留空格、制表符、换行和超过摘要长度的原文。
- changed 和 missing 检查错误会话及缺少原文时保持输入框为空。
- lost 模拟响应丢失，重复确认同一条目仍只写一次。
- collision 在请求期间注入新草稿，验证回执不会覆盖它。

所有场景均双击确认，夹具拒绝额外请求字段、重复写入和自动发送。
