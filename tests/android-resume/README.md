# Android 熄屏恢复验收

使用专用、无账号、无锁屏凭据的 API 35 模拟器和独立 adb server。先设置 ANDROID_HOME，把 JDK 17、platform-tools 和 build-tools 35 放入 PATH。ANDROID_ADB_SERVER_PORT、ANDROID_SERIAL、LIVE_AVD 分别指定独立端口、模拟器序列号和 AVD 名称。脚本会操作电源键、解除模拟器滑动锁屏并清空 app.mindflow.resumetest。测试 APK 无联网权限，HTTPS 请求由进程内虚构数据响应。

在仓库根目录执行，两个版本共用临时签名。每次请使用新的仓库外输出目录。

```bash
root=$(mktemp -d)
git archive 0dec1de android | tar -xf - -C "$root"
bash tests/android-resume/run.sh "$root/android" "$root/old"
bash tests/android-resume/run.sh "$PWD/android" "$root/new"
```

末尾可加场景名。每个子目录保存 log 和实际屏幕 PNG。

- wake 熄屏约一秒后唤醒，快照与历史各延迟 2000 ms。旧版检查遮罩行为，新版检查旧正文和草稿可见、同步时禁发、核验后可发送。
- late 扣住甲历史，按 Home 后回前台，切到乙再释放，检查两个任务的正文及草稿归属。
- revoked 和 unshare 分别模拟快照返回 401 和 403，历史先返回敏感标记，检查逐帧未展示标记和最终退出路径。403 仅新版默认执行。
- rebind 同任务更换会话，检查重新选择后没有原草稿和旧正文。
- queue 模拟排队已受理但回执迟到，恢复后释放回执再观察 2800 ms，检查队列可见且累计仅一次写请求。

previewMs 和 freshMs 从 Activity 恢复回调开始到视图树首次预绘制对应文案。计时不含解锁，不等于物理屏幕显示延迟。snapshots 与 reads 是进入后台前到场景结束的增量，包含轮询及切换。writes 是全场景累计。撤权结果到达前可能短暂显示上次已核验内容。测试不覆盖进程被杀、真实网络和长时休眠。

1.5.6 默认再执行以下两项，签名测试包按 versionCode 14 及以上识别新版。

- early 让新增历史先返回，扣住快照。原消息和草稿应可见，新增历史不可见。检查发送按钮禁用，并直接触发点击回调验证写请求仍为零。放行快照后检查新增正文。
- anchor 用 45 条记录滚到中段，草稿光标移到第一个字后。在快照放行前和核验完成后检查首行索引、顶部像素偏移和草稿选区。新增消息在屏外，freshMs 为 none 属预期。

每项在 onPause 结束后、后台每隔约 100 ms 共 10 次和 onResume 入口检查应用根视图不可见。预绘制监听记录全屏核对文案和禁止展示的历史标记。正常截图要求活动窗口属于测试包。测试使用程序设定草稿及光标，不模拟键盘重开，不检查系统最近任务缩略图。

1.6.14（32）起默认增加前台断线场景。用相同夹具分别对 1.6.13 和新版指定 `snapshot502 history503 timeout` 可对比遮罩与恢复。旧版检查遮挡，新版核对正文位置、草稿光标、禁发和自动恢复。超时由传输夹具直接抛出 SocketTimeoutException，recoveryMs 从解除模拟故障到按钮重新可用，不含等待真实网络超时的时间。

- prolonged 持续 502 超过 12 秒，检查内容被遮挡及网络恢复后自动显示。
- retryDenied 在重试时撤回分享，确认立即退出且原消息和草稿不可见。
- uncertain 让发送返回 503，检查未确认提示、保留草稿和后续轮询不会重发。
