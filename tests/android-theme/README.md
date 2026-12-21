# Android 脑图主题回归

使用专用 Android 15 模拟器，420 dpi、无尺寸覆盖、飞行模式且无默认网络。每次使用独立 HOME、TMPDIR、ADB 服务端口及仓库外输出目录。设置 ANDROID_SERIAL、ANDROID_ADB_SERVER_PORT、LIVE_AVD、ANDROID_HOME，将 Node、JDK 17、Android Build Tools 35 和 platform-tools 加入 PATH。在仓库根目录运行：

```sh
work=$(mktemp -d)
bash tests/android-theme/run.sh "$PWD/android" "$work/theme"
```

复测时使用相同父目录下的新输出目录以复用夹具签名。独立包 app.mindflow.themefixture 无网络权限，复用 android-tabs 虚构目录和只读中继，仅启动时清空该测试包一次。脚本按正式工程配置生成测试 Activity 的 configChanges，退出时恢复模拟器夜间模式和屏幕尺寸。

- toggle 在浅色系统下写入草稿，拖动脑图并点击主题按钮，检查明暗画面、按钮描述和位置、视口偏移与缩放、草稿恢复。对照截图为 toggle-light.png 和 toggle-dark.png。
- dark 和 light 分别在相反的系统外观下重启进程，验证手动选择仍生效。后者长按恢复跟随系统。
- follow 冷启动后再次变更系统外观，验证前台自动跟随。
- narrow 在 840×1680 像素下验证按钮可见性、布局、切换、适配全图和回到根节点。

日志中的数值是截图脑图区采样的绿色通道均值，范围 0–255，深色要求低于 90，浅色要求高于 165。草稿仅检查同一进程内的主题切换。
