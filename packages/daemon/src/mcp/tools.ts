import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

export interface CoveMcpContext {
  daemonUrl: string;
  defaultProjectId?: string;
  defaultSessionId?: string;
  defaultGoalId?: string;
  spawnDepth?: number;
  allowedTools?: Set<string>;
}

export function createCoveMcpServer(context: CoveMcpContext): McpServer {
  const daemonUrl = context.daemonUrl.replace(/\/+$/, '');
  const server = new McpServer({
    name: 'coveworker-pmo',
    version: '0.2.0',
  });

  async function api<T>(urlPath: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${daemonUrl}${urlPath}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        'x-cove-actor': 'agent',
        ...(init?.headers || {}),
      },
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Daemon API ${res.status} (${urlPath}): ${text}`);
    }
    return text ? (JSON.parse(text) as T) : ({} as T);
  }

  async function resolveProjectId(projectId?: string): Promise<string> {
    if (projectId) return projectId;
    if (context.defaultProjectId) return context.defaultProjectId;
    const projects = await api<Array<{ id: string }>>('/api/projects');
    if (projects.length === 0) {
      throw new Error('No projects found in CoveWorker.');
    }
    return projects[0].id;
  }

  function okJson(data: unknown) {
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
    };
  }

  const allowTool = (name: string) => !context.allowedTools || context.allowedTools.has(name);

  if (allowTool('board_read')) server.tool(
    'board_read',
    '读取项目看板（第一性原理、Goals、Ideas、Decisions、Worktrees、活跃 Runs 与子 Agent 状态索引）',
    {
      projectId: z.string().optional(),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ projectId }) => {
      const pid = await resolveProjectId(projectId);
      const [board, subRes] = await Promise.all([
        api<Record<string, unknown>>(`/api/projects/${encodeURIComponent(pid)}/board`),
        api<{
          subagents?: Array<{
            childSessionId: string;
            roleName: string;
            goalId: string | null;
            status: string;
            updatedAt: number;
          }>;
        }>(`/api/subagents?projectId=${encodeURIComponent(pid)}&limit=20`).catch(() => ({
          subagents: [],
        })),
      ]);
      const subagents = (subRes.subagents ?? []).map((s) => ({
        childSessionId: s.childSessionId,
        roleName: s.roleName,
        goalId: s.goalId,
        status: s.status,
        updatedAt: s.updatedAt,
      }));
      return okJson({ ...board, subagents });
    }
  );

  if (allowTool('board_update_principles')) server.tool(
    'board_update_principles',
    '更新项目第一性原理',
    {
      projectId: z.string().optional(),
      firstPrinciples: z.string(),
    },
    async ({ projectId, firstPrinciples }) => {
      const pid = await resolveProjectId(projectId);
      const data = await api(`/api/projects/${encodeURIComponent(pid)}/principles`, {
        method: 'PATCH',
        body: JSON.stringify({ firstPrinciples }),
      });
      return okJson(data);
    }
  );

  if (allowTool('goal_upsert')) server.tool(
    'goal_upsert',
    '新建或更新看板 Goal（省略 goalId 则新建）。title / description 直接面向用户展示，请用简洁人话讲清解决什么问题，工程细节放进 context_publish 或专才指令',
    {
      projectId: z.string().optional(),
      goalId: z.string().optional(),
      title: z
        .string()
        .optional()
        .describe(
          '面向用户的简洁任务标题（可带阶段编号如「[阶段一·1A] 修复作品资产版本错乱与景别丢失」）：直接说清解决什么问题/带来什么结果，不要堆角色名、源码文件名或内部开关/变量名'
        ),
      description: z
        .string()
        .optional()
        .describe(
          '面向用户的简洁任务说明：先用 2~3 句人话讲清「现在有什么痛点 → 改完后能看到什么变化」（可附 2~4 条简洁结果要点）；文件名、行号、环境变量/开关名、Git 分支等工程细节请写入 context_publish（任务胶囊）或 subagent_spawn 指令，不要堆在这里'
        ),
      horizon: z.enum(['near', 'mid', 'far']).optional(),
      status: z
        .enum([
          'not_started',
          'developing',
          'awaiting_test',
          'testing',
          'awaiting_acceptance',
          'needs_decision',
          'done',
        ])
        .optional(),
      track: z.enum(['main', 'side', 'watcher']).optional(),
      parentGoalId: z.string().nullable().optional(),
      acceptanceMode: z.enum(['ai_auto', 'human']).optional(),
      assignedRoleId: z.string().nullable().optional().describe('负责人 roleId 或 roleSlug'),
      stageAssignments: z
        .object({
          plan: z.string().nullable().optional(),
          develop: z.string().nullable().optional(),
          test: z.string().nullable().optional(),
          accept: z.string().nullable().optional(),
        })
        .optional()
        .describe('整块覆盖四阶段负责角色'),
      deliverables: z
        .array(z.string())
        .optional()
        .describe('用户可感知的交付结果列表（简短人话，不堆内部代码文件名）'),
      acceptanceCriteria: z
        .array(z.string())
        .optional()
        .describe('验收达标标准（面向业务结果与用户可见体验）'),
      checkpoints: z
        .array(
          z.object({
            id: z.string(),
            label: z.string(),
            stage: z.enum(['plan', 'develop', 'test', 'accept']).optional(),
            status: z.enum(['pending', 'passed', 'blocked']).default('pending'),
            gateType: z.enum(['auto', 'human_decision']).optional(),
            note: z.string().optional(),
          })
        )
        .optional()
        .describe('整块覆盖检查点数组'),
      assessment: z
        .object({
          complexity: z.enum(['S', 'M', 'L']).optional(),
          priorityReason: z.string().optional(),
          collabMode: z.enum(['single', 'relay', 'parallel_worktree', 'blind_review']).optional(),
          estimatedEffort: z.string().optional(),
          risks: z.array(z.string()).optional(),
        })
        .nullable()
        .optional(),
      priority: z.number().int().min(1).max(5).optional(),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ projectId, goalId, ...fields }) => {
      const pid = await resolveProjectId(projectId);
      const data = goalId
        ? await api(`/api/goals/${encodeURIComponent(goalId)}`, {
            method: 'PATCH',
            body: JSON.stringify(fields),
          })
        : await api('/api/goals', {
            method: 'POST',
            body: JSON.stringify({
              projectId: pid,
              ...fields,
              title: fields.title || '未命名任务',
            }),
          });
      return okJson(data);
    }
  );

  if (allowTool('goal_dependency')) server.tool(
    'goal_dependency',
    '管理 Goal 依赖（blocks/relates）',
    {
      action: z.enum(['list', 'add', 'remove']).default('list'),
      projectId: z.string().optional(),
      dependencyId: z.string().optional(),
      fromGoalId: z.string().optional().describe('前置 Goal ID'),
      toGoalId: z.string().optional().describe('下游 Goal ID'),
      kind: z.enum(['blocks', 'relates']).default('blocks'),
    },
    async ({ action, projectId, dependencyId, fromGoalId, toGoalId, kind }) => {
      const pid = await resolveProjectId(projectId);
      if (action === 'list') {
        return okJson(await api(`/api/projects/${encodeURIComponent(pid)}/dependencies`));
      }
      if (action === 'add') {
        if (!fromGoalId || !toGoalId) {
          throw new Error('fromGoalId and toGoalId are required when action=add.');
        }
        return okJson(
          await api('/api/dependencies', {
            method: 'POST',
            body: JSON.stringify({ projectId: pid, fromGoalId, toGoalId, kind }),
          })
        );
      }
      if (!dependencyId) {
        throw new Error('dependencyId is required when action=remove.');
      }
      return okJson(
        await api(`/api/dependencies/${encodeURIComponent(dependencyId)}`, {
          method: 'DELETE',
        })
      );
    }
  );

  if (allowTool('goal_delete')) server.tool(
    'goal_delete',
    '删除单个 Goal（需已批准的 decisionId）',
    {
      goalId: z.string(),
      decisionId: z.string(),
    },
    async ({ goalId, decisionId }) => {
      const data = await api(
        `/api/goals/${encodeURIComponent(goalId)}?decisionId=${encodeURIComponent(decisionId)}`,
        { method: 'DELETE' }
      );
      return okJson(data);
    }
  );

  if (allowTool('goals_clear')) server.tool(
    'goals_clear',
    '批量清空看板 Goal（需已批准的 decisionId）',
    {
      projectId: z.string().optional(),
      decisionId: z.string(),
      horizon: z.enum(['near', 'mid', 'far']).optional(),
      includeDoneOnly: z.boolean().optional(),
    },
    async ({ projectId, decisionId, horizon, includeDoneOnly }) => {
      const pid = await resolveProjectId(projectId);
      const data = await api(`/api/projects/${encodeURIComponent(pid)}/goals/clear`, {
        method: 'POST',
        body: JSON.stringify({
          decisionId,
          horizon,
          includeDoneOnly: Boolean(includeDoneOnly),
        }),
      });
      return okJson(data);
    }
  );

  if (allowTool('idea_triage')) server.tool(
    'idea_triage',
    '更新灵感 Idea 状态',
    {
      ideaId: z.string(),
      status: z.enum(['inbox', 'scheduled', 'merged', 'conflict', 'archived']),
      linkedGoalId: z.string().optional(),
      pmoNote: z.string().optional(),
      conflictReason: z.string().optional(),
    },
    async ({ ideaId, ...body }) => {
      const data = await api(`/api/ideas/${encodeURIComponent(ideaId)}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      });
      return okJson(data);
    }
  );

  if (allowTool('decision_create')) server.tool(
    'decision_create',
    '创建人类拍板决策卡（删数据/花钱/高风险操作前必调；卡片直接给人看，请用简洁人话写清影响与选项）',
    {
      projectId: z.string().optional(),
      goalId: z.string().optional(),
      sessionId: z.string().optional(),
      title: z.string().describe('面向用户的简明拍板问题标题（一眼看懂要决定什么，不堆代码黑话）'),
      summary: z
        .string()
        .describe('2~4 句简洁人话说明背景、利弊与影响，不堆文件名、变量名或长日志'),
      recommendation: z.string().describe('推荐方案及一句话理由（简洁人话）'),
      options: z
        .array(
          z.object({
            id: z.string(),
            label: z.string().describe('简短选项名（人话）'),
            consequence: z.string().default('').describe('选这项的直接后果或权衡（1 句人话）'),
          })
        )
        .min(1),
      riskType: z
        .enum(['normal', 'frontend_ux', 'high_risk_guard', 'review_limit', 'db_destructive'])
        .default('normal'),
    },
    async ({ projectId, goalId, sessionId, ...rest }) => {
      const pid = await resolveProjectId(projectId);
      const sid = sessionId || context.defaultSessionId;
      const gid = goalId ?? context.defaultGoalId ?? undefined;
      const data = await api('/api/decisions', {
        method: 'POST',
        body: JSON.stringify({
          projectId: pid,
          goalId: gid,
          sessionId: sid,
          ...rest,
        }),
      });
      return okJson(data);
    }
  );

  if (allowTool('ask_question')) server.tool(
    'ask_question',
    '在对话中弹出轻量澄清选择题卡（不污染决策看板）',
    {
      sessionId: z.string().optional(),
      questions: z
        .array(
          z.object({
            id: z.string().optional(),
            question: z.string(),
            options: z
              .array(
                z.object({
                  id: z.string().optional(),
                  label: z.string(),
                  recommended: z.boolean().optional(),
                })
              )
              .min(1),
          })
        )
        .min(1)
        .max(5),
    },
    async ({ sessionId, questions }) => {
      const sid = sessionId || context.defaultSessionId;
      if (!sid) {
        throw new Error('sessionId is required for ask_question.');
      }
      const data = await api(`/api/sessions/${encodeURIComponent(sid)}/questions`, {
        method: 'POST',
        body: JSON.stringify({ questions }),
      });
      return okJson(data);
    }
  );

  if (allowTool('loop_schedule')) server.tool(
    'loop_schedule',
    '管理定时巡检任务（/loop；仅用于外部定时检查如 CI/部署/服务健康，严禁用于轮询 subagent_spawn / subagent_send 进度——后台子任务完成或遇阻断时系统会自动事件驱动唤醒 PMO，零额外 token）',
    {
      action: z.enum(['create', 'list', 'pause', 'resume', 'cancel']).default('list'),
      projectId: z.string().optional(),
      sessionId: z.string().optional(),
      goalId: z.string().optional(),
      loopId: z.string().optional(),
      prompt: z.string().optional(),
      intervalSec: z.number().int().min(10).max(86400).optional(),
      maxRuns: z.number().int().min(1).max(200).optional(),
    },
    async ({ action, projectId, sessionId, goalId, loopId, prompt, intervalSec, maxRuns }) => {
      const pid = await resolveProjectId(projectId);
      const sid = sessionId || context.defaultSessionId;
      if (action === 'list') {
        const q = sid ? `?sessionId=${encodeURIComponent(sid)}` : '';
        return okJson(await api(`/api/loops${q}`));
      }
      if (action === 'create') {
        if (!sid || !prompt || !intervalSec) {
          throw new Error('sessionId, prompt, and intervalSec are required when action=create.');
        }
        return okJson(
          await api('/api/loops', {
            method: 'POST',
            body: JSON.stringify({
              projectId: pid,
              sessionId: sid,
              goalId: goalId ?? context.defaultGoalId ?? null,
              prompt,
              intervalSec,
              maxRuns: maxRuns ?? 10,
            }),
          })
        );
      }
      if (!loopId) {
        throw new Error('loopId is required for pause/resume/cancel.');
      }
      if (action === 'cancel') {
        return okJson(await api(`/api/loops/${encodeURIComponent(loopId)}`, { method: 'DELETE' }));
      }
      return okJson(
        await api(`/api/loops/${encodeURIComponent(loopId)}/${action}`, { method: 'POST' })
      );
    }
  );

  if (allowTool('context_read')) server.tool(
    'context_read',
    '读取上下文：scope="goal" 读单任务胶囊（facts_only/full）；scope="domain" 读项目级领域记忆卡（frontend/backend/qa/infra/general，跨任务共享架构与踩坑）',
    {
      scope: z.enum(['goal', 'domain']).default('goal'),
      goalId: z.string().optional(),
      projectId: z.string().optional(),
      domain: z.enum(['frontend', 'backend', 'qa', 'infra', 'general']).optional(),
      mode: z.enum(['facts_only', 'full']).default('facts_only'),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ scope, goalId, projectId, domain, mode }) => {
      if (scope === 'domain' || (!goalId && !context.defaultGoalId && domain)) {
        const pid = await resolveProjectId(projectId);
        const query = domain ? `?domain=${encodeURIComponent(domain)}` : '';
        const data = await api(
          `/api/projects/${encodeURIComponent(pid)}/domain-memories${query}`
        );
        return okJson(data);
      }
      const gid = goalId || context.defaultGoalId;
      if (!gid) {
        throw new Error(
          'goalId is required for scope="goal" when current session is not bound to a Goal (use scope="domain" to read project domain memory).'
        );
      }
      const data = await api(
        `/api/goals/${encodeURIComponent(gid)}/capsule?mode=${encodeURIComponent(mode)}`
      );
      return okJson(data);
    }
  );

  if (allowTool('context_publish')) server.tool(
    'context_publish',
    '沉淀上下文：scope="goal" 写单任务胶囊；scope="domain" 更新项目级领域记忆卡（仅在摸清可跨任务复用的核心目录、验证命令或真实踩坑时顺手整理更新，自动限长防膨胀）',
    {
      scope: z.enum(['goal', 'domain']).default('goal'),
      goalId: z.string().optional(),
      projectId: z.string().optional(),
      domain: z.enum(['frontend', 'backend', 'qa', 'infra', 'general']).optional(),
      factsLayer: z.string().optional(),
      handoffLayer: z.string().optional(),
      fileMap: z.array(z.string()).optional(),
      architecture: z.string().optional(),
      keyFiles: z.array(z.string()).optional(),
      pitfalls: z.array(z.string()).optional(),
      verifiedCommands: z.array(z.string()).optional(),
      sessionId: z.string().optional(),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({
      scope,
      goalId,
      projectId,
      domain,
      architecture,
      keyFiles,
      pitfalls,
      factsLayer,
      handoffLayer,
      fileMap,
      verifiedCommands,
      sessionId,
    }) => {
      if (scope === 'domain') {
        if (!domain) {
          throw new Error('domain (frontend|backend|qa|infra|general) is required for scope="domain".');
        }
        const pid = await resolveProjectId(projectId);
        const data = await api(
          `/api/projects/${encodeURIComponent(pid)}/domain-memories/${encodeURIComponent(domain)}`,
          {
            method: 'PUT',
            body: JSON.stringify({
              ...(architecture !== undefined || factsLayer !== undefined
                ? { architecture: architecture ?? factsLayer }
                : {}),
              ...(keyFiles !== undefined || fileMap !== undefined
                ? { keyFiles: keyFiles ?? fileMap }
                : {}),
              ...(verifiedCommands !== undefined ? { verifiedCommands } : {}),
              ...(pitfalls !== undefined ? { pitfalls } : {}),
              updatedBySessionId: sessionId || context.defaultSessionId || null,
            }),
          }
        );
        return okJson(data);
      }
      const gid = goalId || context.defaultGoalId;
      if (!gid) {
        throw new Error(
          'goalId is required for scope="goal" when current session is not bound to a Goal (or pass scope="domain" + domain).'
        );
      }
      const data = await api(`/api/goals/${encodeURIComponent(gid)}/capsule`, {
        method: 'PUT',
        body: JSON.stringify({
          ...(factsLayer !== undefined ? { factsLayer } : {}),
          ...(handoffLayer !== undefined ? { handoffLayer } : {}),
          ...(fileMap !== undefined ? { fileMap } : {}),
          ...(verifiedCommands !== undefined ? { verifiedCommands } : {}),
          updatedBySessionId: sessionId || context.defaultSessionId || null,
        }),
      });
      return okJson(data);
    }
  );

  if (allowTool('artifact_read')) server.tool(
    'artifact_read',
    '按 ID 读取被折叠的原始工具输出产物（#art-xxx）',
    {
      artifactId: z.string(),
    },
    async ({ artifactId }) => {
      const cleanId = artifactId.replace(/^#/, '');
      const data = await api(`/api/artifacts/${encodeURIComponent(cleanId)}`);
      return okJson(data);
    }
  );

  if (allowTool('lead_dispatch')) server.tool(
    'lead_dispatch',
    '将主线/支线 Goal 指令委托给对应 Task Lead（默认异步非阻塞；全部后台任务完成或遇阻断时系统会自动唤醒 PMO，无需建 /loop 轮询）',
    {
      goalId: z.string(),
      prompt: z.string(),
      parentSessionId: z.string().optional(),
      wait: z
        .boolean()
        .default(false)
        .describe('默认 false 异步委托并立刻交还主控；仅极短任务需同步等结果时传 true'),
    },
    { destructiveHint: false },
    async ({ goalId, prompt, parentSessionId, wait }) => {
      const data = await api(`/api/goals/${encodeURIComponent(goalId)}/lead-dispatch`, {
        method: 'POST',
        body: JSON.stringify({
          prompt,
          parentSessionId: parentSessionId || context.defaultSessionId,
          wait,
        }),
      });
      return okJson(data);
    }
  );

  if (allowTool('genie_list')) server.tool(
    'genie_list',
    '列出所有可用 Genie（含自定义角色、权限、引擎与模型）',
    {},
    async () => {
      const roles = await api<
        Array<{
          id: string;
          slug: string;
          name: string;
          title: string;
          description: string;
          permission: string;
          primaryEngineId: string;
          primaryModel: string;
          skillNames: string[];
          isCoordinator: boolean;
        }>
      >('/api/roles');
      return okJson({
        roles: roles.map((r) => ({
          id: r.id,
          slug: r.slug,
          name: r.name,
          title: r.title,
          description: r.description,
          permission: r.permission,
          primaryEngineId: r.primaryEngineId,
          primaryModel: r.primaryModel,
          skillNames: r.skillNames,
          isCoordinator: r.isCoordinator,
        })),
      });
    }
  );

  if (allowTool('subagent_spawn')) server.tool(
    'subagent_spawn',
    '派生 Subagent（支持嵌套协同，超大任务可按需派专项总控；优先传已有 roleSlug，可先调 genie_list；无匹配时传具体 label）',
    {
      projectId: z.string().optional(),
      parentSessionId: z.string().optional(),
      goalId: z.string().optional(),
      roleSlug: z.string().optional().describe('已有 Genie 的 slug 或名称'),
      label: z.string().optional().describe('临时专才具体称谓'),
      prompt: z.string(),
      systemPrompt: z.string().optional(),
      engineId: z.string().optional(),
      model: z.string().optional(),
      effort: z.string().optional(),
      permission: z.enum(['read_only', 'worktree_write', 'full_write']).optional(),
      workspaceMode: z
        .enum(['inherit', 'shared_worktree', 'isolated_worktree'])
        .optional()
        .describe('省略时：只读走 inherit；可写自动落入 shared_worktree（有 goalId）或 isolated_worktree'),
      contextMode: z.enum(['isolated', 'facts_only', 'handoff']).default('facts_only'),
      wait: z
        .boolean()
        .default(true)
        .describe('false=后台异步执行，本批全部完成或遇阻断时系统会自动事件驱动唤醒 PMO，无需建 /loop 定时巡检轮询'),
    },
    async ({ projectId, parentSessionId, goalId, ...rest }) => {
      const pid = await resolveProjectId(projectId);
      const parentId = parentSessionId || context.defaultSessionId;
      if (!parentId) {
        throw new Error('parentSessionId is required (not found in MCP context or arguments).');
      }
      const data = await api('/api/subagents/spawn', {
        method: 'POST',
        body: JSON.stringify({
          projectId: pid,
          parentSessionId: parentId,
          goalId: goalId ?? context.defaultGoalId ?? null,
          ...rest,
        }),
      });
      return okJson(data);
    }
  );

  if (allowTool('subagent_send')) server.tool(
    'subagent_send',
    '向已有 Subagent 会话追问或继续迭代（复用原会话与工作树上下文，支持按需切换 engineId/model）',
    {
      childSessionId: z.string(),
      content: z.string(),
      parentSessionId: z.string().optional(),
      engineId: z.string().optional(),
      model: z.string().optional(),
      effort: z.string().optional(),
      wait: z
        .boolean()
        .default(true)
        .describe('false=后台异步执行，本批全部完成或遇阻断时系统会自动事件驱动唤醒 PMO，无需建 /loop 轮询'),
    },
    async ({ childSessionId, content, parentSessionId, engineId, model, effort, wait }) => {
      const data = await api(`/api/subagents/${encodeURIComponent(childSessionId)}/send`, {
        method: 'POST',
        body: JSON.stringify({
          content,
          parentSessionId: parentSessionId || context.defaultSessionId,
          ...(engineId ? { engineId } : {}),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          wait,
        }),
      });
      return okJson(data);
    }
  );

  if (allowTool('subagent_read')) server.tool(
    'subagent_read',
    '查询已有 Subagent 状态与摘要，或按 childSessionId 读取其最新完整输出（只读）',
    {
      projectId: z.string().optional(),
      parentSessionId: z.string().optional(),
      goalId: z.string().optional(),
      childSessionId: z
        .string()
        .optional()
        .describe('传入则读取该子会话最新输出；省略则列出当前任务/父会话下所有子会话状态'),
      limit: z.number().int().min(1).max(50).default(20),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ projectId, parentSessionId, goalId, childSessionId, limit }) => {
      if (childSessionId) {
        const data = await api(`/api/subagents/${encodeURIComponent(childSessionId)}`);
        return okJson(data);
      }
      const pid = await resolveProjectId(projectId);
      const effectiveGoalId = goalId ?? context.defaultGoalId ?? undefined;
      const effectiveParentId =
        parentSessionId || (!effectiveGoalId ? context.defaultSessionId : undefined);
      const query = new URLSearchParams({
        projectId: pid,
        limit: String(limit),
      });
      if (effectiveParentId) query.set('parentSessionId', effectiveParentId);
      if (effectiveGoalId) query.set('goalId', effectiveGoalId);
      const data = await api(`/api/subagents?${query.toString()}`);
      return okJson(data);
    }
  );

  if (allowTool('subagent_close')) server.tool(
    'subagent_close',
    '软归档关闭已完成且不再续聊的临时 Subagent 会话（清理花名册与侧边栏；后续如仍需追问，subagent_send 可随时自动恢复）',
    {
      childSessionId: z.string().optional().describe('单个要关闭的子会话 ID'),
      childSessionIds: z.array(z.string()).optional().describe('批量要关闭的子会话 ID 列表'),
    },
    { destructiveHint: false, idempotentHint: true },
    async ({ childSessionId, childSessionIds }) => {
      const ids = Array.from(
        new Set([...(childSessionIds ?? []), ...(childSessionId ? [childSessionId] : [])])
      ).filter(Boolean);
      if (ids.length === 0) {
        throw new Error('childSessionId or childSessionIds is required.');
      }
      const data = await api('/api/subagents/close', {
        method: 'POST',
        body: JSON.stringify({ childSessionIds: ids }),
      });
      return okJson(data);
    }
  );

  if (allowTool('role_dispatch')) server.tool(
    'role_dispatch',
    '向指定 Genie 派发任务（兼容接口，优先用 subagent_spawn）',
    {
      projectId: z.string().optional(),
      roleSlug: z.string(),
      label: z.string().optional(),
      goalId: z.string().optional(),
      content: z.string(),
      modelOverride: z.string().optional(),
      effortOverride: z.string().optional(),
      useWorktree: z.boolean().optional(),
      sessionId: z.string().optional(),
    },
    async ({ projectId, roleSlug, label, goalId, content, modelOverride, effortOverride, useWorktree, sessionId }) => {
      const pid = await resolveProjectId(projectId);
      const effectiveGoalId = goalId ?? context.defaultGoalId ?? null;
      let parentId = sessionId || context.defaultSessionId;
      if (!parentId) {
        const sessions = await api<
          Array<{
            id: string;
            mode: string;
            pmoRole?: string;
            goalId?: string | null;
            archived?: boolean;
          }>
        >(`/api/sessions?projectId=${encodeURIComponent(pid)}`);
        const activeSessions = sessions.filter((s) => !s.archived);
        const goalOverview = effectiveGoalId
          ? activeSessions.find(
              (s) => s.goalId === effectiveGoalId && s.pmoRole === 'task_overview'
            )
          : undefined;
        const primaryPmo = activeSessions.find((s) => s.pmoRole === 'primary');
        parentId = goalOverview?.id || primaryPmo?.id;
      }
      if (parentId) {
        const data = await api('/api/subagents/spawn', {
          method: 'POST',
          body: JSON.stringify({
            projectId: pid,
            parentSessionId: parentId,
            goalId: effectiveGoalId,
            roleSlug,
            ...(label ? { label } : {}),
            prompt: content,
            model: modelOverride,
            effort: effortOverride,
            workspaceMode: useWorktree ? 'isolated_worktree' : 'shared_worktree',
            contextMode: 'facts_only',
            wait: true,
          }),
        });
        return okJson(data);
      }

      const roles = await api<Array<{ id: string; slug: string; name: string }>>('/api/roles');
      const needle = roleSlug.trim().toLowerCase();
      const role = roles.find(
        (r) => r.slug.toLowerCase() === needle || r.name.toLowerCase() === needle
      );
      if (!role) {
        const available = roles.map((r) => `${r.slug}(${r.name})`).join(' / ');
        throw new Error(`Unknown role slug or name: ${roleSlug}. Available roles: ${available}`);
      }
      // Never fall back to posting into a primary PMO console session; create an isolated genie session instead.
      const created = await api<{ id: string }>('/api/sessions', {
        method: 'POST',
        body: JSON.stringify({
          projectId: pid,
          title: `MCP Dispatch: ${role.name}`,
          mode: 'pmo_chat',
          pmoRole: 'task_genie',
          roleId: role.id,
          goalId: effectiveGoalId,
        }),
      });
      const chatRes = await api(`/api/sessions/${encodeURIComponent(created.id)}/chat`, {
        method: 'POST',
        body: JSON.stringify({
          content,
          roleId: role.id,
          modelOverride,
          effortOverride,
          goalId: effectiveGoalId ?? undefined,
        }),
      });
      return okJson(chatRes);
    }
  );

  if (allowTool('plan_update')) server.tool(
    'plan_update',
    '更新当前会话的多步进度清单',
    {
      sessionId: z.string().optional(),
      items: z.array(
        z.object({
          id: z.string().optional(),
          label: z.string(),
          status: z.enum(['pending', 'in_progress', 'completed']).default('pending'),
        })
      ),
    },
    async ({ sessionId, items }) => {
      const sid = sessionId || context.defaultSessionId;
      if (!sid) {
        throw new Error('sessionId is required when updating task plan.');
      }
      const data = await api(`/api/sessions/${encodeURIComponent(sid)}/plan`, {
        method: 'POST',
        body: JSON.stringify({ items }),
      });
      return okJson(data);
    }
  );

  // Worktree Inspection, Integration & Delivery Pipeline MCP Tools
  if (allowTool('worktree_diff')) server.tool(
    'worktree_diff',
    '查看隔离 Worktree 的文件变更与 Diff（只读）',
    {
      worktreeId: z.string().min(1),
    },
    async ({ worktreeId }) => {
      const data = await api(`/api/worktrees/${encodeURIComponent(worktreeId)}/diff`);
      return okJson(data);
    }
  );

  if (allowTool('worktree_merge')) server.tool(
    'worktree_merge',
    '合并隔离 Worktree 回主干并清理（破坏性 DB 变更需 decisionId）',
    {
      worktreeId: z.string().min(1),
      commitMessage: z.string().optional(),
      decisionId: z.string().optional(),
    },
    async ({ worktreeId, commitMessage, decisionId }) => {
      const data = await api(`/api/worktrees/${encodeURIComponent(worktreeId)}/merge-local`, {
        method: 'POST',
        body: JSON.stringify({
          commitMessage,
          decisionId,
          sessionId: context.defaultSessionId,
        }),
      });
      return okJson(data);
    }
  );

  if (allowTool('delivery_trigger')) server.tool(
    'delivery_trigger',
    '触发交付门禁流水线（DB 守卫/红队审查/PR/部署；dryRun 仅预检）',
    {
      projectId: z.string().optional(),
      goalId: z.string().optional(),
      worktreeId: z.string().optional(),
      dryRun: z.boolean().default(false),
    },
    async ({ projectId, goalId, worktreeId, dryRun }) => {
      const pid = await resolveProjectId(projectId);
      const data = await api(`/api/projects/${encodeURIComponent(pid)}/delivery/run`, {
        method: 'POST',
        body: JSON.stringify({
          goalId: goalId ?? context.defaultGoalId ?? undefined,
          worktreeId,
          dryRun,
          sessionId: context.defaultSessionId,
        }),
      });
      return okJson(data);
    }
  );

  // Tabbit Browser Automation MCP Tools
  if (allowTool('tabbit_diagnose')) server.tool(
    'tabbit_diagnose',
    '检查 Tabbit 浏览器连接并列出标签页',
    {
      taskName: z.string().optional(),
      instanceId: z.string().optional(),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ taskName, instanceId }) => {
      const data = await api('/api/tabbit/diagnose', {
        method: 'POST',
        body: JSON.stringify({ taskName, instanceId }),
      });
      return okJson(data);
    }
  );

  if (allowTool('tabbit_open')) server.tool(
    'tabbit_open',
    '在 Tabbit 打开 URL 或接管 tabId 并返回页面快照',
    {
      url: z.string().optional(),
      taskName: z.string().optional(),
      claimTabId: z.number().int().optional(),
      observe: z.boolean().optional(),
      maxChars: z.number().int().optional(),
      group: z.boolean().optional(),
      instanceId: z.string().optional(),
    },
    { destructiveHint: false },
    async (args) => {
      const data = await api('/api/tabbit/open', {
        method: 'POST',
        body: JSON.stringify(args),
      });
      return okJson(data);
    }
  );

  if (allowTool('tabbit_run')) server.tool(
    'tabbit_run',
    '在 Tabbit 持久化 Playwright 上下文中执行 JS 脚本',
    {
      taskName: z.string().min(1),
      script: z.string().min(1),
      claimTabId: z.number().int().optional(),
      group: z.boolean().optional(),
      instanceId: z.string().optional(),
      timeoutMs: z.number().int().optional(),
    },
    { destructiveHint: false },
    async (args) => {
      const data = await api('/api/tabbit/run', {
        method: 'POST',
        body: JSON.stringify(args),
      });
      return okJson(data);
    }
  );

  if (allowTool('tabbit_finish')) server.tool(
    'tabbit_finish',
    '结束 Tabbit 任务并释放标签页句柄',
    {
      taskName: z.string().min(1),
      discard: z.boolean().optional(),
      instanceId: z.string().optional(),
    },
    { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (args) => {
      const data = await api('/api/tabbit/finish', {
        method: 'POST',
        body: JSON.stringify(args),
      });
      return okJson(data);
    }
  );

  // macOS Native Desktop Computer Use MCP Tools
  if (allowTool('desktop_status')) server.tool(
    'desktop_status',
    '查看桌面辅助功能授权、分辨率与前台应用',
    {},
    async () => {
      const data = await api('/api/computer/status');
      return okJson(data);
    }
  );

  if (allowTool('desktop_screenshot')) server.tool(
    'desktop_screenshot',
    '截取屏幕 PNG 并内联返回图像与逻辑尺寸',
    {
      region: z
        .object({
          x: z.number(),
          y: z.number(),
          width: z.number(),
          height: z.number(),
        })
        .optional(),
    },
    async ({ region }) => {
      const data = await api<Record<string, unknown>>('/api/computer/screenshot', {
        method: 'POST',
        body: JSON.stringify({ region }),
      });
      const content: Array<
        { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
      > = [{ type: 'text', text: JSON.stringify(data, null, 2) }];

      if (data.ok === true && typeof data.url === 'string' && data.url) {
        try {
          const imgRes = await fetch(`${daemonUrl}${data.url}`);
          if (imgRes.ok) {
            const buf = Buffer.from(await imgRes.arrayBuffer());
            if (buf.length > 0 && buf.length <= 3_700_000) {
              content.push({
                type: 'image',
                data: buf.toString('base64'),
                mimeType: imgRes.headers.get('content-type')?.split(';')[0] || 'image/png',
              });
            }
          }
        } catch {
          // non-fatal: metadata with filePath and url is already included above
        }
      }

      return { content };
    }
  );

  if (allowTool('desktop_click')) server.tool(
    'desktop_click',
    '在逻辑坐标 (x, y) 执行鼠标点击',
    {
      x: z.number(),
      y: z.number(),
      mode: z.enum(['left', 'right', 'double']).optional(),
    },
    async ({ x, y, mode }) => {
      const data = await api('/api/computer/click', {
        method: 'POST',
        body: JSON.stringify({ x, y, mode, sessionId: context.defaultSessionId }),
      });
      return okJson(data);
    }
  );

  if (allowTool('desktop_scroll')) server.tool(
    'desktop_scroll',
    '在坐标 (x, y) 滚轮滚动（dy 负值向下）',
    {
      x: z.number(),
      y: z.number(),
      dx: z.number().default(0),
      dy: z.number().default(-120),
    },
    async ({ x, y, dx, dy }) => {
      const data = await api('/api/computer/scroll', {
        method: 'POST',
        body: JSON.stringify({ x, y, dx, dy, sessionId: context.defaultSessionId }),
      });
      return okJson(data);
    }
  );

  if (allowTool('desktop_type')) server.tool(
    'desktop_type',
    '向当前焦点窗口输入文本',
    {
      text: z.string().min(1),
    },
    async ({ text }) => {
      const data = await api('/api/computer/type', {
        method: 'POST',
        body: JSON.stringify({ text, sessionId: context.defaultSessionId }),
      });
      return okJson(data);
    }
  );

  if (allowTool('desktop_key')) server.tool(
    'desktop_key',
    '发送按键或快捷键（如 "enter"、"cmd+v"）',
    {
      combo: z.string().min(1),
    },
    async ({ combo }) => {
      const data = await api('/api/computer/key', {
        method: 'POST',
        body: JSON.stringify({ combo, sessionId: context.defaultSessionId }),
      });
      return okJson(data);
    }
  );

  if (allowTool('desktop_open_app')) server.tool(
    'desktop_open_app',
    '打开或切到前台指定 macOS 应用',
    {
      appName: z.string().min(1),
    },
    async ({ appName }) => {
      const data = await api('/api/computer/open-app', {
        method: 'POST',
        body: JSON.stringify({ appName, sessionId: context.defaultSessionId }),
      });
      return okJson(data);
    }
  );

  if (allowTool('pmo_report')) server.tool(
    'pmo_report',
    '向 PMO 上报阻断或异常（blocker/error 默认自动唤醒 PMO）',
    {
      projectId: z.string().optional(),
      goalId: z.string().optional(),
      sessionId: z.string().optional(),
      severity: z.enum(['info', 'warning', 'blocker', 'error']).default('blocker'),
      summary: z.string().min(1).max(400),
      detail: z.string().max(4000).optional(),
      wakePmo: z.boolean().default(true),
    },
    async ({ projectId, goalId, sessionId, severity, summary, detail, wakePmo }) => {
      const pid = await resolveProjectId(projectId);
      const data = await api(`/api/projects/${encodeURIComponent(pid)}/incidents`, {
        method: 'POST',
        body: JSON.stringify({
          goalId: goalId ?? context.defaultGoalId ?? null,
          sessionId: sessionId || context.defaultSessionId || null,
          severity,
          category: 'mcp_escalation',
          summary,
          detail,
          wakePmo,
        }),
      });
      return okJson(data);
    }
  );

  return server;
}
