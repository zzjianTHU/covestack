---
name: cove-routing
description: 多模型按强项真路由指南：小改直办、多任务并发派独立分支与盲审分工（零假配额篡改）。
---

# CoveWorker 多模型强项路由指南

CoveWorker 的核心价值是**既保持轻量灵活，又能让不同订阅/API 的最强模型在多任务时各司其职**（例如：Gemini / Claude 统筹架构与验收 → Codex 在独立分支攻坚代码与单测 → 独立模型做红队盲审）。

## 1. 弹性路由原则：小事直办，大事/多任务一步直派专才
- **轻量单点小改（`≤ 2` 个文件快修 / 配置微调）**：当前项目经理可直接动手改完并自检，无需绕弯派单。
- **多任务并行 / 跨模块功能 / 耗时构建单测**：建单时直接把最匹配的专才设为 `assignedRoleId`，随即调 `lead_dispatch(goalId, prompt, wait: false)` 异步拉起独立 Git Worktree 分支，不层层传话；若目标专才暂不可用，可在独立分支自行兜底完成。

## 2. 按任务形态匹配预设工牌（`roleId` / `roleSlug`）
- **后端架构 / 核心逻辑 / 并发 / 算法攻坚** → `role-backend`（`backend`，后端大师，默认绑定 `Codex`）
- **自动化测试 / 回归守卫 / 类型与构建验证** → `role-tester`（`tester`，测试工程师，默认绑定 `Codex`）
- **前端界面 / 苹果极简视觉与丝滑交互** → `role-frontend`（`frontend`，前端设计师）
- **合入前红队把关（独立盲审 `contextMode: "isolated"`）** → `role-reviewer`（`reviewer`，审查官）
- **源码与外部文档深搜调研** → `role-researcher`（`researcher`，调研员）
- **路径/数字/承诺真实性核查** → `role-checker`（`fact-checker`，核查员）
- **方案盲评发散 / 界面人话文案润色** → `role-idea-king`（`idea-king`） / `role-copywriter`（`copywriter`）

> `goal_upsert` 的 `assignedRoleId` 填 `role-...`；`subagent_spawn` 的 `roleSlug` 填短名（如 `backend` / `frontend` / `reviewer`）。确需临时派生新专才时，必须提供具体职责名称（禁填“临时专家”）。
