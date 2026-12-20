# Android 稳定版更新源

更新文件可被任何知道地址的人下载。仅发布经批准可公开分发、使用既有签名的 release APK。客户端在同一 HTTPS 域名下读取 `/mindflow/updates/stable.json`，根据数字版本号自行拼接 `/mindflow/updates/MindFlow-<versionCode>.apk`。清单只有以下五个字段。示例摘要和大小仅用于演示格式。

```json
{"versionCode":42,"versionName":"2.1","sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","size":1234567,"notes":"修复连接问题"}
```

## 上线顺序

从仓库根目录运行。替换示例 SSH 别名和域名，域名必须与 Android 客户端固定入口一致，末尾不带路径或斜线。使用 Python 3.9+。按 [Android 构建说明](../android/README.md) 准备签好的 APK、现有发布证书指纹、JDK 和 Build Tools 35.0.0。发布工具不会生成签名或触发构建。

```sh
HOST=ubuntu-example
ORIGIN=https://relay.example
NOTES='修复连接问题'
python3 -B scripts/publish-android.py check --notes "$NOTES"
```

`check` 只在本机校验 APK 副本的证书、单一签名者、包名、入口和非调试状态，从 APK 读取版本并计算字节数和小写 SHA-256。默认使用构建脚本的输出路径，也可在 check 和 publish 同时指定相同的 `--apk PATH`。核对输出和预期版本。发布会重新校验。

### 首次接入

确认现有 Syncnote gateway 已按 [中继部署说明](DEPLOY.md) 安装，主机启用 SSH 免交互连接并信任主机密钥。Ubuntu 使用原非 root 部署用户，需要 Docker、Compose、ss、curl、系统 CA 和访问公网入口的能力。回环 18968 必须空闲，确认 8080 的现有网关和公网入口都健康。无需新增公网端口、域名或证书。

```sh
python3 -B scripts/publish-android.py setup --host "$HOST" --origin "$ORIGIN"
```

此命令复用网关镜像，创建独立静态容器 `mindflow-android-updates`，只读挂载专用 public 目录。容器仅绑定 127.0.0.1:18968。网关增加更长的路径前缀，只接收 GET 和 HEAD，丢弃请求头和请求体。新路径绕过账号中继。其他路径不变。脚本复用中继部署锁，备份网关配置，隔离执行两次 nginx -t，原位写入单文件挂载的配置并平滑 reload。不会重启网关、中继或 Hub。请勿用中继全量部署命令替代此步骤。

接入前后检查本机和公网的 /health、/syncnote/health、/mindflow/health。首次尚无清单时，stable.json 应返回 404 并带 X-MindFlow-Updates: stable。已有清单时应为 200。外层入口须保留该响应头、允许 APK 大小并遵守缓存策略。网关验收失败时脚本尝试恢复原配置并平滑重载，保留独立静态容器和网关备份。若 SSH 中断，先核查实际配置、容器状态和健康响应，再决定是否重试。备份在远端 ~/apps/mindflow-android-updates/gateway-*/nginx.before。

### 每次发版

```sh
python3 -B scripts/publish-android.py publish --host "$HOST" --origin "$ORIGIN" --notes "$NOTES"
```

脚本通过 SSH 标准输入上传清单与 APK，远端复核长度和摘要。APK 最大 256 MiB，说明最大 8192 个 UTF-8 字节。包先写临时文件并同步，再以不覆盖方式创建带版本号的文件。Ubuntu 经本机网关及公网 HTTPS 分别完整下载比对 APK，验证类型和 immutable 缓存策略，成功后才同目录原子替换 stable.json 并校验 JSON 字节及 no-store。拒绝跳转、降级和改写已发布版本。完全相同的发布可重复验收。每次发版均无需 reload。

清单验收失败会尝试恢复原清单，首次失败移除新清单。上一版副本位于静态目录外的 stable.previous.json。若进程中断，核对公网实际清单和包，保留所有已上传版本包。清单切换前失败可能留下可下载但未推荐的包，同版本只能重试相同文件。已安装的新版本无法靠回退清单降级，修复应递增版本号并用同一证书重新签发。

### 独立验收

用 check 输出的版本号替换示例。确认 HTTPS 无跳转，两个响应均为 200，清单与 check 输出逐字段相同，APK 字节数、摘要、签名证书及版本均匹配。用隔离测试设备验证同证书升级，检查旧安装设置保留。

```sh
D=$(mktemp -d)
CODE=42
curl -q -fsS -D "$D/manifest.headers" "$ORIGIN/mindflow/updates/stable.json" -o "$D/stable.json"
curl -q -fsS -D "$D/apk.headers" "$ORIGIN/mindflow/updates/MindFlow-$CODE.apk" -o "$D/update.apk"
python3 -B scripts/publish-android.py check --apk "$D/update.apk" --notes "$NOTES"
```

离线回归使用虚构样例，不访问线上服务。

```sh
HOME="$(mktemp -d)" python3 -B -m unittest discover -s mindflow-relay -p 'test*.py'
```
