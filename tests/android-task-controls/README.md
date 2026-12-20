# Android 任务菜单隔离测试

夹具直接编译当前 Android 源码，使用独立测试包 `app.mindflow.taskcontrolsfixture`，不申请网络权限。测试进程内拦截 HTTPS，所有设备、画布、会话和消息均为虚构数据。不会向真实服务发送请求。

## 运行

需要 JDK 17、Android SDK 35 和 Build Tools 35.0.0，设置 `JAVA_HOME` 和 `ANDROID_HOME`。在本目录执行下列命令。

```sh
./run.sh --build-only
JSON_JAR=/path/to/org.json.jar ./host/run.sh
```

第一条仅构建、验签并检查包名及网络权限，不调用 ADB。第二条使用已有的 org.json JAR 在本机核对真实菜单权限及回执解析逻辑，不覆盖 Android 交互行为。

在测试同事确认专用 AVD 空闲后，使用对方提供的 `ANDROID_SERIAL`、`ANDROID_ADB_SERVER_PORT` 和 `LIVE_AVD`。只支持已运行、开启飞行模式且 API 29 以上的隔离模拟器。拒绝默认 ADB 端口和已有同名安装。

```sh
AVD_IDLE_CONFIRMED=1 ./run.sh
AVD_IDLE_CONFIRMED=1 ./run.sh sibling sibling-root
```

脚本只安装、清空和卸载本次测试包，临时签名和 APK 随运行结束清理。每个用例使用独立进程。不会启停模拟器或修改设备配置。

| 用例 | 期望 |
| --- | --- |
| legacy | 旧服务未下发能力，隐藏菜单，无写请求 |
| denied | 三项权限均为 false，隐藏菜单，无写请求 |
| child | 新任务以原任务为父节点，打开新卡，返回原卡后草稿仍在 |
| sibling | 从非根任务创建同级任务，父节点与来源相同，不继承草稿 |
| sibling-root | 来源为根任务时，新建同级任务也没有父节点，返回后原草稿仍在 |
| rename | 预填原标题，改名后原节点、会话和草稿不变 |
| retry | 首次回执指向未知任务，拒绝切换，显式同名重试沿用 requestId |

写入用例都在首个响应返回前连续点击两次，要求提交按钮和名称输入框锁定且只有一次写请求。夹具拒绝错误的设备、画布、原任务、会话、名称和额外字段，创建时仅接受默认 Codex 或显式选择已授权的 Codex。任何意外发送草稿的操作都会令用例失败。
