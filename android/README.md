# MindFlow Android

这是独立的 Android Java 工程。用 Android Studio 打开本目录，或从仓库根目录进入 `android/` 执行以下命令。入口为 `app/src/main/java/app/mindflow/mobile/MainActivity.java`。应用 ID 为 `app.mindflow.mobile`，最低支持 Android 8.0（API 26），编译和目标版本均为 API 35。

## 离线构建

使用 JDK 17、Android SDK Platform 35 和 Build Tools 35.0.0。以下是 macOS 上使用 Android Studio 内置 JDK 的示例。已有可用环境时沿用原路径即可。

```sh
cd android
export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
export ANDROID_HOME="$HOME/Library/Android/sdk"
./gradlew --offline --no-daemon clean :app:assembleDebug
```

调试包位于 `app/build/outputs/apk/debug/app-debug.apk`。可用以下命令检查 APK 的签名、包名、入口和权限。

```sh
apk=app/build/outputs/apk/debug/app-debug.apk
tools="$ANDROID_HOME/build-tools/35.0.0"
"$tools/apksigner" verify "$apk"
"$tools/aapt" dump badging "$apk"
"$tools/aapt" dump xmltree "$apk" AndroidManifest.xml
```

离线构建前请确认本机已安装并接受 SDK 许可。Gradle 用户目录默认为 `~/.gradle`，也可以通过 `GRADLE_USER_HOME` 指定。需要以下缓存。

- `wrapper/dists/gradle-8.14.3-bin/` 中已解压的 Gradle 8.14.3 二进制发行版和对应的完成标记。
- `caches/modules-2/` 中的 Android Gradle Plugin 8.13.0、传递依赖和当前平台的 AAPT2 8.13.0-13719691，含仓库元数据。

Wrapper 会在 Gradle 处理 `--offline` 前检查发行版，缺失时会尝试下载。全新机器可先在允许联网的同平台环境执行一次 `./gradlew --no-daemon :app:assembleDebug` 准备缓存。只迁移所需缓存，不要复制签名密钥、个人 Gradle 配置或设备授权信息。仓库随附 Wrapper 启动脚本和 JAR，不包含 SDK、构建缓存或 APK。

## 运行边界

应用声明互联网、网络状态、Wi-Fi 状态和 Wi-Fi 多播权限。局域网发现只用于寻找设备，首次配对仍须本人确认。业务连接使用 HTTPS，原生套接字也须由连接代码验证对端身份。应用禁用明文流量、系统备份及设备迁移，重新安装后应重新配对。调试签名只用于开发，发布密钥应在仓库外管理。
