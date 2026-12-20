# Android 图片发送隔离测试

用新建的 API 35 Google APIs 英文模拟器，名称以 `ImageFixture` 开头。测试会调整该模拟器的分辨率、主题和键盘设置，清空独立测试包的数据，向媒体库临时写入两张合成色卡。不要使用个人设备或已有资料的模拟器。

在仓库根目录执行。沿用 Android 测试工具链，需 JDK 17、Android SDK 35、Build Tools 35、platform-tools 及独立的 ADB 服务。将 `LIVE_AVD`、`ANDROID_SERIAL` 和 `ANDROID_ADB_SERVER_PORT` 分别设为新建模拟器名称、序列号和独立服务端口。

```bash
out=$(mktemp -d)
bash tests/android-images/run.sh "$out"
```

可以在输出目录后追加一个或多个场景。截图和日志按场景放在输出目录下。测试 APK、临时签名文件及报告不加入仓库。

- `standard` 从系统相册点选合成 PNG 和 JPEG，验证缩略图、放大、移除、纯图补文案、双图配文、回执丢失后保留草稿和手动确认重试、切换禁图任务与返回。检查 320dp 宽度下的执行设备、模型、推理、后台浏览器、队列和键盘。
- `queue` 在深色运行中任务排队发送，核对待发数量和发送次数。
- `handoff` 从待接手卡片首次发送图片，确认前禁止写入，确认后返回新线程。
- `revoke` 图文编辑期间撤去快照中的图片授权，验证不能发送纯文字、恢复授权后不会自动提交。
- `limit` 连续添加四张，检查第五张入口禁用、发送顺序和成功后恢复。

测试包没有网络权限，运行真实 MainActivity 和 Android Photo Picker。通过合成色块定位并点选，未注入选图结果。ImageRelay 在进程内处理 HTTPS 请求，逐张解码并检查图片内容、顺序、格式、单张和总字节数，核对目标会话和消息正文。测试覆盖 Android 请求边界，不证明远端已实际执行。
