# MindFlow Android

这是独立的 Android Java 工程。用 Android Studio 打开本目录，或从仓库根目录进入 `android/` 执行以下命令。入口为 `app/src/main/java/app/mindflow/mobile/MainActivity.java`。应用 ID 为 `app.mindflow.mobile`，最低支持 Android 8.0（API 26），编译和目标版本均为 API 35。

## 1.6.1 双层画布标签

- **切换画布**。云端连接获「全部画布」授权时，上排显示分组和画布数量，下排显示当前组的画布。两排可分别左右滑动。点下排标签打开画布，当前画布和所属分组会同时高亮。
- **切换分组**。点上排分组，返回本次连接中该组上次选中的画布。首次进入该组或原画布已不可用时，打开组内第一张。
- **跨组搜索**。点下排右侧的放大镜，或点任务列表顶部的画布标题，按名称搜索所有已授权画布。点选结果后，两排标签随之更新。

旧服务只返回画布列表时，所有可选画布归入「全部画布」一组。旧版手机仍可用原列表切换。仅授权单张画布或使用局域网连接时，不显示双层标签。

## 1.6.0 任务操作指南

- **管理待发消息**。任务执行中若允许排队，输入普通消息，点右下角叠层按钮加入队尾。点输入框上方的待发摘要或工具栏「发送队列」，按可用选项上移、下移或移除消息。空闲时可确认「立即发送」指定消息。队列暂停后，先核对内容和顺序，再确认「恢复队列」。移除无法撤销。
- **设置任务权限**。点输入栏的盾牌可单独设置当前任务，也可点聊天标题进入「执行设置」。选「仅使用默认权限」或「遵循执行机本机授权」，点「应用」后从下一轮生效。执行设置中勾选「同时应用到子任务」会扩大本次设置的范围，请先核对。设备授权上限不等于任务实际权限。任一上级任务限制为默认权限时，下级仍受限。手机不能绕过 Hub 限制或在执行机上开启完全访问。
- **在原机接手历史对话**。先处理待答和队列，等原会话空闲且历史已同步。点「用 Codex 继续」或标题中的「选择执行机」，选已就绪、获项目授权的原设备并应用。保存设置不会发送消息。显示「待接手」后，输入普通消息，核对设备并点「接手并发送」。Codex 会新建线程，原卡保留历史。只有核验通过才能复用原目录。若需从项目快照恢复，则使用隔离目录和默认权限。
- **创建或改名**。点聊天顶部「⋯」任务菜单，选「新增子任务」或「新增同项目平级任务」。子任务挂在当前任务下，平级任务与当前任务共用同一父任务。若当前任务是根任务，新增的平级任务也是根任务。双引擎都可用时，可在「执行引擎」中选择 Codex 或 Antigravity。填写任务名称后点「创建并打开」，不会自动执行。选「重命名任务」并点「保存」只修改任务标题。

可用操作以服务端授权和当前状态为准。旧服务可能只显示队列摘要、权限说明，或不显示任务菜单。同步未完成、会话换绑或操作结果未确认时，先刷新核对对话和队列，避免重复提交。

## macOS 内测签名包

在仓库根目录执行一条命令。请先确认 MainActivity、LanClient 和 WorkspaceView 均为本轮完整实现，脚本只检查源文件是否存在且非空。

```sh
python3 android/build-release.py
```

脚本优先使用 `JAVA_HOME`、`ANDROID_HOME`（或 `ANDROID_SDK_ROOT`）和 `GRADLE_USER_HOME`，默认使用下节的 Mac 路径。它从本机 Gradle 8.14.3 bin 缓存直接执行离线 `:app:assembleRelease`，使用临时工程副本，不依赖调试包或已有构建目录。缓存缺失时先按下节准备。成功后只取以下文件分发给内测用户。

```text
~/Library/Application Support/MindFlow/Builds/Android/MindFlow.apk
```

首次构建在 `~/Library/Application Support/MindFlow/Signing/Android/` 生成独立的 MindFlow 内测签名。目录权限为 700，文件为 600。签名工具从私有文件读取随机口令。签名材料不进入 Gradle 工程、命令行口令参数或 APK。构建后检查 APK 签名、证书、应用 ID、启动入口、非调试状态及版本号，全部通过才原子替换上次的包。

- 首次成功后将整个签名目录做加密离线备份，保留密钥库、口令文件和证书指纹。该目录等同于签名权限，不要上传到仓库、发送给测试人员或放进安装包目录。
- 后续发布在 `app/build.gradle` 递增 `versionCode`，按需修改 `versionName`，再执行同一命令。允许重建同版本，拒绝覆盖较高版本。已装 debug 包或其他证书签名的同包名应用不能直接覆盖升级。卸载会清除本地授权，重新安装需再次配对。
- 已有签名目录不完整、权限异常或证书与旧包不符时，先核对并恢复原备份，不要删除旧包或重建密钥。更换构建机前先恢复同一签名目录并确认属主和权限。若同时丢失签名和旧包，脚本无法识别过去的发行记录，新的证书无法覆盖旧安装。

## 离线构建与调试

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
