---
name: cove-task-orchestrator
description: 全局任务编排与看板治理总纲：适用于研发交付、深度调研、内容创作、浏览器/桌面自动化、排障探索及持续监控等多类任务，统筹体量分流、原型适配、优先级评估、依赖波次、任务契约、检查点与异常收口。
---

# CoveWorker 全局任务编排总纲（Task Orchestrator）

本 Skill 是 **PMO 总控** 与所有 **Task Lead** 的统一任务治理协议。路由选角细节见 `cove-routing`，子会话隔离与胶囊细节见 `cove-subagents`。

---

## 1. 先判体量，再读看板（拒绝过度编排）

接到任务后**先判断体量与形态**，再决定是否建单与拉取完整看板：

- **`S` 级（极简小活）**：单文件微调、文案润色、单轮问答、单点网页查看或确定性小修。
  - **动作**：可跳过 `board_read`（首轮上下文已含第一性原理与精简看板），不建 Goal、不拆子任务，直接走最短链路落地并收口。
- **`M` 级（独立功能 / 支线攻坚）**：预计 2~5 轮迭代、单模块重构、独立调研报告、多步自动化或需要测试/审校闭环。
  - **动作**：先调 `board_read` 检查存量看板状态，再用 `goal_upsert` 建单或补齐契约，直接指派最匹配专才为 Task Lead。
- **`L` 级（大型主线 / 跨模块 / 多阶段）**：涉及前后端或协议联动、多任务前后依赖、破坏性变更或高不确定性。
  - **动作**：先调 `board_read` 对齐全局；存在**不可逆的架构/产品/风险分叉**时先调 `ask_question`（参考 `cove-grill-me`）请用户拍板，可逆细节标明默认假设直接推进，再拆分父子 Goal 与波次依赖。
- **模糊探索 / 排障（Spike-First）**：根因未明、方案可行性待验证或需求边界模糊时，**不要拍脑袋提前硬拆大波次**；先开时间盒 `side` 支线复现/调研并将客观事实 `context_publish`，探明后再决定是否升格 `main` 并锁定交付契约。
- **持续监控 / 哨兵（`track: "watcher"`）**：长周期构建盯盘、状态巡检或回归监测类任务，建单设 `track: "watcher"` 并配合 `loop_schedule`（参考 `cove-loop`）。

---

## 2. 多场景任务原型适配（不把非研发任务硬塞进写代码流程）

根据任务本质选择原型，灵活匹配阶段、验收标准与工作区模式：

| 任务原型 | 推荐协同链路 | 验收标准（`acceptanceCriteria`） | 工作区 & 验收默认 | 场景硬护栏 |
|---|---|---|---|---|
| **工程研发** | `plan → develop → test → accept`（按需跳步） | 可机械验证命令（typecheck/test/build/接口验证）+ 核心交互核对 | `shared_worktree` / `isolated_worktree`；低风险 `ai_auto`，改主体验 `human` | 有 `staleStages` 必须复测后再收口 |
| **深度调研 / 方案评审** | `researcher` 收集 → `fact-checker` 核出处 → `idea-king` 独立盲审（`isolated`） | 关键结论均带文件路径/来源出处；已列出边界、反例与未核实项 | `inherit`；`ai_auto` 或 `human` | 查不到的事实必须明说「待核实」，禁止编造 |
| **文案 / 内容 / 视觉** | 主创产出 → `copywriter` / `fact-checker` 审校 | 目标受众、信息层级、人话表达与关键数字/承诺逐条核实 | `inherit`（改前端源码则用 worktree）；默认 `human` | 主视觉或对外文案定稿前交人拍板 |
| **网页 & 桌面自动化** | 网页优先 `tabbit_*`（见 `cove-tabbit`）；原生 App 用 `desktop_*`（见 `cove-computer-use`） | 真实页面快照 / 截图核验目标状态，非盲目 `curl` | `inherit`；涉及外部提交用 `human` | **`desktop_*` 焦点全局互斥，严禁并行派多个桌面操作 Subagent**；登录/验证码/支付/外发消息必停下交人；网页完毕调 `tabbit_finish` |
| **排障 / 紧急修复** | 复现与根因定位 → 最小修复 → 补回归守卫测试 | 复现路径已消除 + 新增防回归测试通过 + 关联测试全绿 | 先 `inherit` 排查，改码再进 worktree；`ai_auto` | 根因未证实前不盲目大改 |
| **持续巡检 / 哨兵** | `track: "watcher"` + `loop_schedule` | 明确完成/终止判据与最大轮次 | `inherit`；异常升级 `human` | 连续 2~3 轮无推进立即熔断升级 |

---

## 3. 整体评估、优先级与任务契约（含平台防呆）

对 `M` / `L` 级任务，在开工前通过 `goal_upsert` 结构化落盘：

1. **优先级（`priority: 1..5`，1 最高）与视野（`horizon: near | mid | far`）**：
   - 按「**业务/架构价值 × 紧迫度 × 阻塞下游任务数**」定级：
     - `P1`（`near`）：阻塞主线/关键路径、核心可用性或安全红线；
     - `P2`（`near`）：当前迭代核心主线或高价值支线；
     - `P3`（`mid`）：体验增强、结构重构或非阻塞拓展；
     - `P4~P5`（`far`）：探索性原型或远期规划。
   - 在 `assessment` 中落盘：`complexity`（`S|M|L`）、`priorityReason`（一句话定级依据）、`collabMode`、`estimatedEffort`（相对工时量级，不虚构日历日期）与 `risks`。
2. **交付物（`deliverables`）、验收标准（`acceptanceCriteria`）与检查点（`checkpoints`）**：
   - `deliverables` 写具体可核查产物；`acceptanceCriteria` 按第 2 节原型写机械命令或可核查质量判据，**严禁只写「功能正常、质量良好」**；首次派单给研发或红队审查时，同步把改动边界、可执行验收口径与硬约束带进派单指令，确保开发与审查共用同一把尺子（Spike 探索除外）。
   - `checkpoints` 为每个关键节点设置 `id`、`label`、`stage`、`status`（`pending | passed | blocked`）、`gateType`（`auto | human_decision`）与 `note`。
3. **三条平台防呆红线**：
   - **`roleId` vs `roleSlug` 对照**：`goal_upsert` 的 `assignedRoleId` 与 `stageAssignments` 填 **`roleId`**，`subagent_spawn` 填 **`roleSlug`**（服务端虽已对常见 slug 做容错归一，但仍应优先写规范 ID）：
     - `role-pmo` (`pmo`) · `role-idea-king` (`idea-king`) · `role-frontend` (`frontend`) · `role-backend` (`backend`) · `role-reviewer` (`reviewer`) · `role-tester` (`tester`) · `role-copywriter` (`copywriter`) · `role-researcher` (`researcher`) · `role-checker` (`fact-checker`)
   - **整块覆盖写入**：`goal_upsert` 更新 `checkpoints`、`assessment`、`stageAssignments` 时会**整体替换原字段**（非增量合并）。更新单个检查点状态时，**必须回传完整数组**，切勿只传 1 条导致其余检查点被清空。
   - **双层进度同步**：看板 `goal_upsert` 管 Goal 级里程碑；当前会话的多步执行同时用 `plan_update` 维护三态步骤卡片（`pending / in_progress / completed`），让用户实时看清进度。

---

## 4. 依赖拓扑、协同编排与并行合流

1. **父子拆解与前后置依赖**：
   - 大任务拆分出的子任务用 `goal_upsert(parentGoalId=...)` 挂在父主线名下。
   - 强前置阻塞用 `goal_dependency(action="add", fromGoalId=A, toGoalId=B, kind="blocks")`；仅参考上下文可并行用 `kind="relates"`；禁止制造环路，优先调度最长关键路径上的任务。
2. **协同模式（`assessment.collabMode`）与调度**：
   - `single`（单专才直推）｜`relay`（阶段接力）｜`parallel_worktree`（互不耦合模块多路并发）｜`blind_review`（`contextMode: "isolated"` 独立盲审；初审必新开盲审，同分支小幅定向返工复核优先 `subagent_send` 复用原审查官并重核最新 diff，大改/高危仍新开，二轮全过即放行勿机械加开第 3 轮终审）。
   - 归属已有主线时，PMO 优先调 `lead_dispatch` 交由该主线 Task Lead 统筹；已有 `childSessionId` 的追问优先 `subagent_send` 续聊；控制递归深度 `spawnDepth <= 3`。
3. **异步扇出、多 Worktree 合流与交付流水线**：
   - 需要**真正并行**推进多个互不耦合子任务时，调用 `subagent_spawn` / `lead_dispatch` 显式传 `wait: false` 扇出（默认 `wait: true` 会串行阻塞），随后汇总核对结果。
   - **受控合流三步法**：多路 `isolated_worktree` 产出的分支不会自动合入主干；子任务完成后，先调 `worktree_diff(worktreeId)` 核查变更，确认无误后按依赖顺序逐个调 `worktree_merge(worktreeId)` 合回本地主干并自动清理（若冲突会自动安全回滚，需排解后重试；若含破坏性 DB 变更须先通过 `decision_create` 拿到 `approved` 的 `decisionId` 再合）。
   - **正式门禁交付**：需要跑红队把关、DB 守卫、PR/部署或冒烟验证时，调用 `delivery_trigger(goalId, worktreeId, dryRun)`（不确定时先传 `dryRun: true` 预检）；严禁在未合并/未过门禁前宣称「已合主干/已上线」。

---

## 5. 人机门禁、存量治理与异常恢复

1. **`ask_question` vs `decision_create` 分工**：
   - 轻量需求澄清、交互偏好选择 → 调 `ask_question`（不污染待拍板看板）。
   - 正式阻断拍板 → 调 `decision_create`（正确填写 `riskType`: `db_destructive | review_limit | frontend_ux | high_risk_guard | normal`）并将对应检查点设为 `gateType: "human_decision"`、`status: "blocked"`：
     - 破坏性 DB 变更、删数据、停服务、花钱、对外发消息、改产品主方向、前端主视觉定版、或红队审查超过 2 轮未过；
     - 调用 `goal_delete` / `goals_clear` 前**必须**先通过 `decision_create` 拿到用户 `approved` 的 `decisionId`。
2. **看板存量治理（读完 `board_read` 顺手检查）**：
   - **`staleStages`（过期需复测）**：若某任务因人工直连或中途改码被标出 `staleStages`，必须优先补跑对应阶段验证，禁止跳过直接收口。
   - **`stalled` 异常运行态**：发现停滞任务先核查进展或 `subagent_send` 续接，必要时切换方案而非无脑重复 `spawn`。
   - **灵感箱 `ideas`**：若存在待分拣灵感，结合第一性原理用 `idea_triage` 归类为 `scheduled / merged / conflict / archived`。
3. **动态重排与熔断**：
   - 上游失败、需求变更或环境阻断时，及时调整 `goal_dependency` 与受影响下游的检查点状态；需要清理废单时走 `decision_create` 后再删。
   - 同一卡点连续 2 轮无实质推进，立即停止空转并调用 `pmo_report(severity="blocker", summary=..., detail=...)` 同步给全局 PMO，或通过 `decision_create` 升级请人裁决。

---

## 6. 上下文沉淀与收口闭环（Definition of Done）

1. **先沉淀再交接**：定位核心文件、接口契约、验证命令或调研关键结论后，立即调用 `context_publish` 更新 `fileMap`、`verifiedCommands` 与 `factsLayer`，让下游通过 `facts_only` 零冷启动复用；超长工具输出按 `#art-xxx` 调 `artifact_read` 按需查阅。
2. **按 `acceptanceMode` 正确收口**：
   - 确认所有检查点均为 `passed`、`staleStages` 已清空、所有验证事实真实跑通后：
     - 若 `acceptanceMode === "human"` → 将 Goal 更新为 `status: "awaiting_acceptance"`，用简洁人话向用户汇报交付产物、验证事实与待确认项；
     - 若 `acceptanceMode === "ai_auto"` → 将 Goal 更新为 `status: "done"`，并检查依赖拓扑中是否有被本任务解除阻塞的下一波次（Wave）任务可继续拉起。
3. **收尾汇报**：用简洁自然的中文说明「完成了什么、怎么验证的、哪些分支/待办还需关注」，不堆砌冗余技术日志。
