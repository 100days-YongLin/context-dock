# Android 历史对话继续

在专用 Android 15 模拟器上启用飞行模式。使用临时 HOME、TMPDIR、独立 ADB 服务端口和空白 AVD，设置 ANDROID_SERIAL、ANDROID_ADB_SERVER_PORT、LIVE_AVD（AVD 名称）、ANDROID_HOME。PATH 需含 JDK 17+、Android Build Tools 35、platform-tools。只清空测试包 app.mindflow.historyfixture。夹具不声明 INTERNET，HTTPS 由进程内虚构数据应答。

在仓库根目录运行，两个输出目录必须不存在。临时签名密钥仅用于测试包。

```sh
work=$(mktemp -d)
git archive 5b96532 android | tar -x -C "$work"
BASELINE=1 bash tests/android-history-continue/run.sh "$work/android" "$work/before"
bash tests/android-history-continue/run.sh "$PWD/android" "$work/after"
```

可在输出目录参数后追加场景名。各场景保存 log 和截图。基线通过表示符合旧版行为，包括历史输入框消失。

- legacy 和 same-old 验证未授权旧分享不请求执行机、不配置、不发送。新版可写草稿。
- direct 验证原直连会话只发送一次。
- hub、online、same-hub 和 offline 分别模拟离线 Orca、在线 Orca、同名 Hub 的 Orca 历史和离线直连历史。有权限时选定 Mini，确认前零发送，确认后仅允许 direct 请求一次，新旧正文在同一卡片显示。新版还检查配置前草稿保留。
- unready 验证无就绪执行机时禁止发送。
- same-old 和 same-hub 故意返回两条同名同标签记录并按顺序点选，逐请求检查设备 ID。当前中继给已绑定账号只返回 Hub，此组合仅用于兼容性测试。

测试使用真实 Android 界面和请求构造逻辑。新线程与正文来自模拟响应，不能据此证明服务端实际执行、历史持久化或生产设备授权。
