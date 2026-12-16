# 参与 ContextDock 开发

先读[安装说明](INSTALL.md)。本地开发使用 Git 和 Node.js，仓库已包含前端依赖及其许可证。不要把私有资料库、个人路径、令牌或真实会话截图提交到仓库。

| 路径 | 维护内容 |
| --- | --- |
| `context-dock-plugin/src/` | 本机 MCP、资料库、Dashboard 和 Orca 桥接 |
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
