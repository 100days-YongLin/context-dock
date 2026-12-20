# Android 会话界面对照

在仓库根目录执行。需要 Node、Playwright Chromium、JDK 17+、Android SDK 35、已启动的专用 Android 15 模拟器及其独立 ADB 服务。将 NODE_PATH 和 PLAYWRIGHT_BROWSERS_PATH 指向已安装的依赖，PATH 包含 Node、JDK、platform-tools、build-tools/35.0.0。先指定 ANDROID_SERIAL、ANDROID_ADB_SERVER_PORT 和 LIVE_AVD（模拟器名称）。仅在专用 AVD 运行，脚本会覆盖并清空 app.mindflow.livetest。

```bash
set -eu
work=$(mktemp -d)
mkdir -p "$work"/{base,old,new,home,tmp}
git archive 43c2e8b android context-dock-plugin/src mindflow-hub/public/index.html | tar -xf - -C "$work/base"
export HOME="$work/home" TMPDIR="$work/tmp"
for phase in old new; do
    root=$PWD
    if [ "$phase" = old ]; then root="$work/base"; fi
    out="$work/$phase"
    node tests/android-live/scenes.mjs "$root" "$out" "$phase"
    bash tests/android-live/build.sh "$root/android" "$out/live.apk" "$work/key.p12" "$out/assets"
    bash tests/android-live/run.sh "$phase" "$out"
done
echo "$work"
```

PC 页面使用本地 HTML，浏览器请求全部拦截。相同的任务快照与消息经 mobileAction 投影到测试包资源。测试包无 INTERNET 权限，HTTPS 由进程内夹具应答。旧版队列由 PC 样例推进，新版由手机点击排队触发。待答由模拟的 PC 端推进至完成，未实际提交手机答复。完成阶段额外模拟旧归档提示且没有可领取文件。写入丢回执后再中断快照读取，观察自动恢复及请求次数。

对照 pc-*.png 和手机编号截图，检查进度、待发预览、问答表单、键盘和恢复后的草稿。日志中 legacyHint 表示旧文件提示是否显示，staleQueueNotice 表示任务结束后是否仍显示入队成功提示，后者供人工复核。视图可见区域断言只检查裁剪，实际遮挡需核对截图。输出、密钥和测试 APK 留在临时目录。
