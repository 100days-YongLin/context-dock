# Android 15 脑图和会话验收

只在名为 `parity35` 的全新 Pixel 6 竖屏模拟器上运行。固定 Android 15、1080 × 2400、420 dpi、默认字号，使用独立的 ADB 端口和 AVD 目录。不要指向日常使用的模拟器或真机。

测试包名为 `app.mindflow.parity`，不声明网络权限。两个版本共用本轮临时签名。测试在应用进程中拦截 HTTPS，用 9 个虚构任务、一个账号和一台虚构电脑响应。只允许登录、获取设备、读取快照、读取会话和获取模拟更新清单。不会连接中继、运行引擎、下载或安装更新包。

在仓库根目录执行。预先配置 Android SDK 35、JDK 17+、Build Tools 35、platform-tools 和 Android 15 系统镜像，设置 ANDROID_HOME、JAVA_HOME 和 PATH。使用独立 ADB 服务，设置 ANDROID_ADB_SERVER_PORT 和 ANDROID_SERIAL（如 emulator-5948）。启动前确认所选端口未占用。

```bash
set -eu
work=$(mktemp -d)
mkdir "$work/old"
git archive 041bf85 android | tar -xf - -C "$work/old"
bash tests/android-parity/build.sh "$work/old/android" "$work/old.apk" "$work/key.p12"
bash tests/android-parity/build.sh "$PWD/android" "$work/new.apk" "$work/key.p12"
bash tests/android-parity/run.sh "$work"
```

验收条件

- 旧版通过登录界面提交一次，进入任务列表。新版覆盖安装保留 Android Keystore 和本地授权，冷启动访问设备时使用旧令牌，登录调用为零。
- 首屏选中脑图，切到列表点开“样地选择”，验证会话 s1，点返回仍在列表。切回脑图，适配全图并回到根节点。
- 双指平移并缩放，按屏幕坐标点开根节点，验证会话 s0。按系统返回键，比较脑图的 tx、ty、scale。节点选中描边允许改变。
- 在两个会话核对标题字号、项目符号、等宽代码和表格单元格。检查更新时只读一次虚构 2.0.0 清单，不携带账号授权或 Cookie，出现下载按钮后取消。
- 每次运行会在系统临时目录创建独立的 `mindflow-parity-shots.*` 文件夹，路径由脚本打印。成功和失败截图均保存在这里。日志位于 `$work/old.log`、`$work/new.log`。若调试已升级的测试包，可用相同签名和工作目录执行 `bash tests/android-parity/run.sh "$work" resume`，该模式不单独证明升级。

测试 APK 使用原版 Java 源码、独立测试清单及浅色主题。未覆盖正式包签名、线上接口、后台自动更新、真实安装器或其他屏幕尺寸。视口断言依赖当前 Board 内部字段和固定布局，布局变更时需重新核对坐标。
