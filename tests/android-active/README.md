# Android 活跃总览仪器回归

从仓库根目录运行。使用专用 Android 15 AVD（实测 Pixel 6，1080×2400，420 dpi），开启飞行模式并关闭 Wi-Fi 和移动数据。设置独立 HOME、TMPDIR、ANDROID_HOME、ANDROID_SERIAL、ANDROID_ADB_SERVER_PORT（非 5037）、LIVE_AVD（专用 AVD 名称）。PATH 需要 Node.js、JDK 17、Android Build Tools 35 和 platform-tools。

```sh
work=$(mktemp -d)
bash tests/android-active/run.sh "$PWD/android" "$work/result"
```

仅安装、清空和运行无 INTERNET 权限的 app.mindflow.activefixture。复测同一台 AVD 时请在同一输出父目录下使用新的目录名，以复用夹具签名。日志和截图保存在输出目录。

- scenario.mjs 运行 PC 分区函数与真实 cloudAction，对照树计数和节点归属。虚构数据包含活跃子节点的闲置父任务、待答、暂停待发、一小时内结束及过期任务。
- 进程内 HTTPS 夹具仅接受虚构登录、设备列表、版本检查、快照和指定会话的只读历史。切换时两张画布使用同一任务 ID、不同会话，换绑后禁止读取任何正文。
- 在实际界面点击总览、筛选、任务、返回、分区、刷新、进入画布和排序，检查空态及恢复。旧网关缺少总览时应提示升级，返回普通画布后可再次进入，恢复字段并刷新后应显示任务。单独暂停的队列应保留任务且不亮运行标记。
- 不覆盖公网传输、生产登录或真实模型执行。
- 二级「全部」按活跃分区的无障碍描述定位，筛选「全部」按按钮定位。分别核对跨画布保留运行中筛选、清除筛选后仍留在交付分区。
