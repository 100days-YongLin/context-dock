# 参与 ContextDock 开发

先读[安装说明](INSTALL.md)。本地开发使用 Git 和 Node.js，仓库已包含前端依赖及其许可证。不要把私有资料库、个人路径、令牌或真实会话截图提交到仓库。

| 路径 | 维护内容 |
| --- | --- |
| `context-dock-plugin/src/` | 本机 MCP、资料库、Dashboard 和 Orca 桥接 |
| `macos/MindFlow/` | macOS 应用窗口、菜单、WebKit 与本机服务连接 |
| `mindflow-ui/` | 画布模板、样式、脚本和静态资源 |
| `mindflow-hub/` | 独立 Hub、Worker 和共享运行模块 |
| `scripts/` | 安装、诊断、清单模板和构建 |
| `tests/` | Node.js 回归测试 |

## 提交前

修改画布或共享模块时，先看 [构建脚本](scripts/build-mindflow.mjs) 的源文件列表。修改源文件后执行构建，连同生成结果提交。不要单独编辑 `context-dock-plugin/src/editor.html`、`mindflow-hub/public/index.html` 或脚本同步的副本。

```bash
node scripts/build-mindflow.mjs
node scripts/build-mindflow.mjs --check
HOME="$(mktemp -d)" node --test --test-concurrency=3 tests/*.test.mjs
git diff --check
```

使用临时 HOME 隔离用户配置。测试数据请使用虚构的工作区和账号。此仓库的回归测试是 Node.js 的 `.test.mjs` 文件。Orca 的 `plugin test` 只查找 `.test.ts(x)`，不适用于这套测试。安装完成后，在已信任的本机仓库中可以额外运行以下检查。

```bash
orca plugin validate ./context-dock-plugin
orca plugin check ./context-dock-plugin
node scripts/setup.mjs --doctor
```

提交问题时请附上系统与工具版本、复现步骤、预期行为和已脱敏的实际错误。涉及远程环境请分别记录 Hub 与 Worker 版本。提交 UI 改动时附一张使用示例数据的截图。

涉及弹窗内容、共享样式或交互时，按[弹窗评审清单](docs/dialog-review.md)检查。用同一组示例数据对比改前和改后，提交时说明改了哪个判断或操作，附上最容易出问题的窄屏状态。


## 桌面与网页兼容

桌面端与网页共用 `mindflow-ui/` 和 Dashboard 接口。画布、对话、文件与任务状态逻辑留在共享实现里，原生层负责窗口与系统交互。新增功能要保留浏览器可用的入口。不要要求网页必须注入原生对象，也不要为移动端预览修改本机监听范围。

改动桌面交互时，验证首次打开、重复打开、关窗后恢复、退出重启和服务不可用时的重试。改动画布时同时验证 WebKit 与普通浏览器，窄屏下检查触控入口，避免仅靠悬停或鼠标右键完成关键操作。安装和升级测试使用临时目录，不能覆盖开发者正在使用的 App。


仅验证打包与本机临时签名时，运行 `node scripts/setup-macos.mjs --build-only "$(mktemp -d)"`。该构建关联当前仓库，不能作为独立发行包发给其他机器。原生窗口测试按 [Smoke.swift](macos/MindFlow/Smoke.swift) 开头的命令在已登录桌面的 Mac 上运行。

## 待发队列发布检查

发布 Hub、Mac Dashboard 或独立 Worker 前，在同一候选版本的仓库根目录运行以下检查。使用 Node.js 22 和[临时安装的 Playwright 与 Chromium](docs/dialog-review.md)，沿用该指南设置的两个路径。

```sh
NODE_PATH="${tools_dir:?请先准备 Playwright}/node_modules" \
PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:?请先准备 Chromium}" \
node scripts/check-queue-release.mjs
```

[First-run checks](.github/workflows/first-run.yml) 的 `queue-release` 在面向 main 的 PR、main 推送、v 开头的标签和手动触发时执行。脚本先检查已生成页面与共享模块，再用临时 HOME、回环 Hub、虚构队列和模拟模型验证以下行为。

- 旧 Worker 仅支持普通图片时保留附件待发，领取任务前能力降级也不得误发。
- 停止后合并仍暂停，点击「继续」必须核对会话和队列版本，旧恢复请求不能放行下一次中断。
- Mac 内嵌 Worker 与独立 Worker 在模拟模型入口按字节核验附件。重复点击只能插队一次，回执不明或重启后不得擅自补发。

任何失败、跳过、TODO 或关键用例缺失均阻止通过。重命名关键用例时同步更新脚本清单。检查只覆盖候选代码。发布验收还应分别核对实际运行的 Hub、Dashboard 和 Worker 版本及能力，尤其注意[升级后保留的后台进程](docs/setup.md#更新)。普通图片能力不能证明支持带图插队。不要用用户待发消息试发。
