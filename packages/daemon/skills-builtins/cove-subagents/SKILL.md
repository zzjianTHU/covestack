---
name: cove-subagents
description: Subagent 派遣、物理工作区并发、异步扇出、上下文胶囊（Facts vs Handoff）隔离与多轮协同最佳实践。
---

# CoveWorker Subagent 协同与上下文调度规范

在多 Agent 并行协作时，最大成本来自**反复扫库冷启动**与**草稿互相污染**。整体任务规划与检查点治理见 `cove-task-orchestrator`，具体派活遵循以下协议：

## 1. 首轮派单三要素 & 上下文隔离模式（`contextMode`）
- **首轮派单三要素（针对非极简研发/交付任务，减少多轮拉扯）**：PMO 首次 `subagent_spawn` 派出开发或审查专才前，先在派单指令里一次讲清三件事（探索性 Spike 或极简小活只需给目标，不必强凑）：
  1. **改动边界**：本次做什么、明确不碰什么（如不碰共享主工作区、不改未授权契约）；
  2. **可执行验收口径**：具体验证命令、通过判据与必测边界用例（让开发者与红队审查官对齐同一把尺子，避免标准漂移反复返工）；
  3. **硬约束与红线**：数据迁移/权限/兼容性/回滚或环境前置限制。
- **`isolated`（盲审 / 独立验证）**：Subagent 仅收到项目第一性原理与当前明确指令，不读上游草稿与推理过程。适用于方案盲评（`idea-king`）、红队查错（`reviewer`）、独立端到端验收（`tester`）与事实核查（`fact-checker`）。其中 `reviewer` / `idea-king` / `fact-checker` 还会自动豁免领域记忆卡注入，守住盲审独立性。
- **`facts_only`（默认 · 省冷启动）**：自动附带当前 Goal 的 **Task Context Capsule 事实层**（关键文件映射 `fileMap`、已验证命令 `verifiedCommands`、客观结论 `factsLayer`），不传主观草稿 `handoffLayer`。既省下重复探索，又守住客观底线。
- **`handoff`（顺延交接）**：同方向接力（如前端接力微调、排障接力修复）时携带 `handoffLayer` 完整上下文。

## 2. 及时沉淀「任务上下文胶囊」与「项目领域记忆卡」
- **单任务胶囊**：摸清本任务模块结构、接口路径、调研出处或跑通关键测试后，调用 `context_publish` 更新 `fileMap`、`verifiedCommands` 与 `factsLayer`；需要查看已有胶囊时调 `context_read`。
- **跨任务领域记忆卡（首卡初始化 + 按需维护）**：
  - 若你所属领域尚无领域记忆卡（首轮未见注入），且本轮已完整摸清该模块的目录结构、核心入口与实测构建/测试命令，收尾前顺手调一次 `context_publish(scope="domain", domain="frontend|backend|qa|infra|general", ...)` 初始化精炼首卡，帮后续同类任务直接省掉冷启动扫库；
  - 已有卡片时，仅在新发现跨任务复用的核心入口/验证命令/真实坑点（如环境或沙箱限制），或发现旧路径已失效时再顺手更新；常规小改动无需重复写入。
- 长输出请查阅折叠锚点 `#art-xxx` 并按需调 `artifact_read(artifactId)`，不要在对话里全文复制大段日志。

## 3. 工作区隔离、真并发与 GUI 互斥（`workspaceMode` & `wait`）
- **`inherit`**：纯调查、读代码、文档写作、网页浏览或追问确认优先用 `inherit`（零建分支开销，兼容非 Git 目录）。
- **`shared_worktree`**：同任务内单线读写共享 Goal Worktree。
- **`isolated_worktree`**：同时派出多名可写开发者独立实现不同模块/对照实验方案时启用，CoveWorker 会为每个子会话分配独立物理 Worktree 锁与分支，**真正并发互不阻塞**。
  - 需真正并行扇出时显式传 `wait: false`（默认 `wait: true` 为同步等待）；
  - 子任务完成后，先用 `worktree_diff(worktreeId)` 核查分支改动，验收通过再按序调 `worktree_merge(worktreeId)` 合回本地主干（冲突会自动回滚，破坏性 DB 变更需先 `decision_create` 获批）；需要走红队审查与发布门禁时可调 `delivery_trigger`。
- **GUI 操作严禁并发**：使用 macOS `desktop_*` 操控原生桌面应用时，屏幕鼠标/键盘焦点为全局独占资源，**必须单线程串行执行**，禁止并行派多个桌面操作 Subagent。

## 4. 多轮续聊、红队分级复审、阻断上报与递归深度
- 对未完成或需要追问细节的 Subagent，直接用 `subagent_send(childSessionId, content)` 继续对话，避免重复 `spawn` 丢失历史。
- **红队审查分级策略（兼顾客观性与 Token 成本）**：
  - **初审**：必须新开 `contextMode: "isolated"` 独立盲审官，不继承开发者草稿；
  - **小幅定向返工的二轮复核**：若返工改动集中且距初审不久、原审查官上下文未膨胀，优先用 `subagent_send` 复用同批次初审官，并明确要求**基于最新 `git diff` 与当前 HEAD 重新核验（勿凭旧记忆判断）**，避免换人反复翻旧账拉扯；
  - **大改方案 / 高危模块（计费、权限、DB 迁移）或原审查官已超长/间隔较久**：新开 `isolated` 盲审官以防盲区与缓存失效重灌；
  - **二轮全过即收口放行**：除高危特例外，不要在二轮已全过后再机械加开第 3 轮「终审红队官」。
- Subagent 或专才如遇工具权限被拒、环境依赖缺失或关键外部阻断导致任务无法继续，立即调用 `pmo_report(severity="blocker", summary=..., detail=...)` 主动同步 PMO，禁止静默失败。
- Subagent 嵌套深度上限为 `3`（`spawnDepth <= 3`），越接近底层越应快速收敛并回传结构化事实结论。
