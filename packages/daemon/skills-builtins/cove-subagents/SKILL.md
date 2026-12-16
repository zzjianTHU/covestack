---
name: cove-subagents
description: Subagent 派遣、物理工作区并发、异步扇出、上下文胶囊（Facts vs Handoff）隔离与多轮协同最佳实践。
---

# CoveWorker Subagent 协同与上下文调度规范

在多 Agent 并行协作时，最大成本来自**反复扫库冷启动**与**草稿互相污染**。整体任务规划与检查点治理见 `cove-task-orchestrator`，具体派活遵循以下协议：

## 1. 上下文隔离模式选择（`contextMode`）
- **`isolated`（盲审 / 独立验证）**：Subagent 仅收到项目第一性原理与当前明确指令，不读上游草稿与推理过程。适用于方案盲评（`idea-king`）、红队查错（`reviewer`）、独立端到端验收（`tester`）与事实核查（`fact-checker`）。
- **`facts_only`（默认 · 省冷启动）**：自动附带当前 Goal 的 **Task Context Capsule 事实层**（关键文件映射 `fileMap`、已验证命令 `verifiedCommands`、客观结论 `factsLayer`），不传主观草稿 `handoffLayer`。既省下重复探索，又守住客观底线。
- **`handoff`（顺延交接）**：同方向接力（如前端接力微调、排障接力修复）时携带 `handoffLayer` 完整上下文。

## 2. 及时沉淀「任务上下文胶囊」与「项目领域记忆卡」
- **单任务胶囊**：摸清本任务模块结构、接口路径、调研出处或跑通关键测试后，调用 `context_publish` 更新 `fileMap`、`verifiedCommands` 与 `factsLayer`；需要查看已有胶囊时调 `context_read`。
- **跨任务领域记忆卡（按需顺手更新）**：仅当你本轮新摸清了**可跨任务复用**的核心入口路径、实测构建/测试命令或真实踩坑（如环境/沙箱工具限制、构建前置依赖），或发现自动注入的领域记忆卡中有过时路径时，顺手调用 `context_publish(scope="domain", domain="frontend|backend|qa|infra|general", ...)` 精炼整理更新；常规小改动无需额外调用。
- 长输出请查阅折叠锚点 `#art-xxx` 并按需调 `artifact_read(artifactId)`，不要在对话里全文复制大段日志。

## 3. 工作区隔离、真并发与 GUI 互斥（`workspaceMode` & `wait`）
- **`inherit`**：纯调查、读代码、文档写作、网页浏览或追问确认优先用 `inherit`（零建分支开销，兼容非 Git 目录）。
- **`shared_worktree`**：同任务内单线读写共享 Goal Worktree。
- **`isolated_worktree`**：同时派出多名可写开发者独立实现不同模块/对照实验方案时启用，CoveWorker 会为每个子会话分配独立物理 Worktree 锁与分支，**真正并发互不阻塞**。
  - 需真正并行扇出时显式传 `wait: false`（默认 `wait: true` 为同步等待）；
  - 子任务完成后，先用 `worktree_diff(worktreeId)` 核查分支改动，验收通过再按序调 `worktree_merge(worktreeId)` 合回本地主干（冲突会自动回滚，破坏性 DB 变更需先 `decision_create` 获批）；需要走红队审查与发布门禁时可调 `delivery_trigger`。
- **GUI 操作严禁并发**：使用 macOS `desktop_*` 操控原生桌面应用时，屏幕鼠标/键盘焦点为全局独占资源，**必须单线程串行执行**，禁止并行派多个桌面操作 Subagent。

## 4. 多轮续聊、阻断上报与递归深度
- 对未完成或需要追问细节的 Subagent，直接用 `subagent_send(childSessionId, content)` 继续对话，避免重复 `spawn` 丢失历史。
- Subagent 或专才如遇工具权限被拒、环境依赖缺失或关键外部阻断导致任务无法继续，立即调用 `pmo_report(severity="blocker", summary=..., detail=...)` 主动同步 PMO，禁止静默失败。
- Subagent 嵌套深度上限为 `3`（`spawnDepth <= 3`），越接近底层越应快速收敛并回传结构化事实结论。
