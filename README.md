# CoveStack

轻量级本地 24/7 多 CLI Agent 协同调度平台（Daemon + SQLite + MCP + Cast 风格 Web UI + Tauri v2 原生桌面应用）。

> 📖 **完整功能说明与上手指南**：查看 [docs/USER_GUIDE.md](./docs/USER_GUIDE.md)（含任务完整生命周期、派单协同方式、9 位 Genie 分工、斜杠命令、协同星图 / 智能复盘 / RSI 自进化及内置 MCP 工具全览，既方便直接阅读，也可直接喂给 AI 问答）。

## 核心特性

- **多「项目组」隔离 + 全局共享资源池**：每个项目组拥有独立的 PMO 上下文、第一性原理、项目看板、灵感表、Git Worktree 沙箱与交付配置；9 位 Genie 工牌与 CLI 额度池全局共享。
- **纯无头 CLI 统一编排 + 自动模型发现**：原生适配 `Claude Code`、`Codex CLI`（自动读取 `~/.codex/models_cache.json`）、`Gemini / Antigravity` 与通用 CLI 模板（支持 `CatPaw CLI`、`DSH` 插件模型自动发现），并支持首次启动 CLI 检测/一键安装向导与**智能打造 Genies** 模型组合推荐。
- **统一 MCP 控制面与 Subagent 网格**：Daemon 原生提供 Streamable HTTP `/mcp` 与 stdio 桥接，支持 `subagent_spawn` / `subagent_send` 多轮深搜、Context Capsule 事实层/草稿层隔离、高危操作 `DecisionModal` 审批守卫及按目录细粒度锁。
- **顺滑交互与自动化**：支持 `/grill-me` 会话内轻量点选澄清卡、Daemon 托管 `/loop` 定时巡检、`/` 技能与指令自动补全、图片/文件上传与大图灯箱、`Cmd+K` 快速切换，以及可拖拽调宽的右侧审阅预览栏。
- **Tauri v2 原生 macOS 桌面壳**：透明融合无边框顶栏、深浅色主题联动、菜单栏托盘常驻、自动拉起/复用本地 Daemon。

## 快速启动

```bash
npm install
npm run build
npm start
```

启动后访问 `http://localhost:4321`（开发模式可运行 `npm run dev` 热更新）。

Daemon 默认只监听 `127.0.0.1`，并且只接受来自本机页面（Web UI、Vite 开发服务器、Tauri 窗口）的请求。确需从其他设备访问时，可设置：

- `COVE_HOST=0.0.0.0`：监听所有网卡；
- `COVE_ALLOWED_HOSTS`：额外允许的 Host 名（逗号分隔，例如转发飞书回调的隧道域名；`*` 表示不检查）；
- `COVE_ALLOWED_ORIGINS`：额外允许的浏览器来源（逗号分隔）。

Daemon 可以调起 CLI 并执行命令，请只在可信网络中放开以上限制。

### 原生桌面应用（Tauri v2，macOS）

前置依赖：Node.js、Rust 工具链（`rustup`）以及 Xcode Command Line Tools（`xcode-select --install`）。

#### 一键构建并安装

```bash
./scripts/install-macos-app.sh
```

脚本会自动检查并安装 npm 依赖、构建 `CoveStack.app`，将其安装到 `/Applications/CoveStack.app`（若 `/Applications` 不可写则回退到 `~/Applications/CoveStack.app`），并自动启动。

如果已安装过 npm 依赖，也可以直接运行：

```bash
npm run tauri:install
```

常用参数：`--no-open`（仅安装不打开）、`--skip-build`（直接安装已构建好的 `.app`）、`--dir <目录>`（指定安装目录）。

#### 手动开发与打包

```bash
npm run tauri:dev    # 桌面端开发调试（首次需先运行一次 npm run build 或已启动本地 Daemon）
npm run tauri:build  # 仅构建，产物在 src-tauri/target/release/bundle/macos/CoveStack.app
```

手动打开构建产物：在 Finder 中双击 `src-tauri/target/release/bundle/macos/CoveStack.app`（或拖入 `/Applications`），也可执行：

```bash
open src-tauri/target/release/bundle/macos/CoveStack.app
```

#### 使用提示

- 点击窗口关闭按钮会隐藏到顶部菜单栏托盘；点击托盘图标可重新显示窗口、在浏览器中打开或彻底退出。
- `CoveStack.app` 启动时会自动拉起当前仓库中的本地 Daemon（或复用已在 `127.0.0.1:4321` 监听的 Daemon），请保留本地仓库目录不要删除或移动。

## 测试与校验

```bash
npm run typecheck
npm test
```
