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

## 视觉对照

评分规则见 [visual.md](visual.md)。从仓库根目录运行，沿用上文隔离 HOME、SDK 和浏览器依赖。专用 speed35 模拟器需为 Android 15、1080×2400、420 dpi、初始亮色且没有尺寸或密度覆盖。使用与该 AVD 已有测试包相同的临时签名。只在专用 AVD 上运行，脚本会临时切换显示尺寸和夜间模式并在结束后恢复。

```bash
set -eu
work=$(mktemp -d)
mkdir "$work/base" "$work/tmp"
export TMPDIR="$work/tmp"
git archive d554c92 android context-dock-plugin/src mindflow-hub/public/index.html | tar -xf - -C "$work/base"
node tests/android-live/scenes.mjs "$work/base" "$work/pc" visual
shasum -a 256 tests/android-live/visual.md "$work/pc/assets/scenes.json" > "$work/checksums"
bash tests/android-live/visual.sh "$work/base/android" "$work/pc/assets" "$work/key.p12" "$work/old" "$work/dim"
```

保留 work 目录。收到新版验收通知后复用同一份资产和签名，另存两套截图。

```bash
shasum -a 256 -c "$work/checksums"
bash tests/android-live/visual.sh "$PWD/android" "$work/pc/assets" "$work/key.p12" "$work/new" "$work/new-dim"
```

visual 阶段用相同的五节点任务树生成 PC 明暗主题和安卓离线资源。此处基线已支持排队，因此两版都使用 visual 阶段，不能使用早期无排队版本的 old 参数。脚本的通过标记仅说明场景执行成功。视觉分数来自逐图复核。
