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
    '读取项目看板快照（第一性原理、任务列表 Goals、待处理灵感 Ideas、待拍板决策 Decisions、Worktrees 与活跃 Runs）',
    {
      projectId: z.string().optional().describe('项目 ID；留空则使用当前会话项目或默认项目'),
    },
    async ({ projectId }) => {
      const pid = await resolveProjectId(projectId);
      const data = await api(`/api/projects/${encodeURIComponent(pid)}/board`);
      return okJson(data);
    }
  );

  if (allowTool('board_update_principles')) server.tool(
    'board_update_principles',
    '更新项目第一性原理文档',
    {
      projectId: z.string().optional(),
      firstPrinciples: z.string().describe('项目第一性原理 Markdown 文本'),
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
    '新增或更新看板任务 Goal（含阶段负责 Genie、主/支线、父子归属、交付物、验收标准、检查点与评估信息）',
    {
      projectId: z.string().optional(),
      goalId: z.string().optional().describe('更新现有 Goal 时传入；省略则创建新 Goal'),
      title: z.string().optional(),
      description: z.string().optional(),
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
      parentGoalId: z.string().nullable().optional().describe('父级主线 Goal ID（拆分大型任务时传入）'),
      acceptanceMode: z.enum(['ai_auto', 'human']).optional(),
      assignedRoleId: z
        .string()
        .nullable()
        .optional()
        .describe(
          'Task Lead 的 roleId（如 role-pmo/role-frontend/role-backend/role-researcher/role-tester/role-reviewer/role-idea-king/role-copywriter/role-checker；若传入 roleSlug 服务端会自动归一化）'
        ),
      stageAssignments: z
        .object({
          plan: z.string().nullable().optional(),
          develop: z.string().nullable().optional(),
          test: z.string().nullable().optional(),
          accept: z.string().nullable().optional(),
        })
        .optional()
        .describe('四阶段负责 Genie 的 roleId 映射（整块覆盖，更新时需保留其余阶段）'),
      deliverables: z.array(z.string()).optional().describe('明确可验证的交付产物清单'),
      acceptanceCriteria: z.array(z.string()).optional().describe('验收标准（机械检查命令或可核查质量判据）'),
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
        .describe('关键检查点清单与当前状态（整块覆盖，增量更新时必须回传完整数组）'),
      assessment: z
        .object({
          complexity: z.enum(['S', 'M', 'L']).optional(),
          priorityReason: z.string().optional(),
          collabMode: z.enum(['single', 'relay', 'parallel_worktree', 'blind_review']).optional(),
          estimatedEffort: z.string().optional(),
          risks: z.array(z.string()).optional(),
        })
        .nullable()
        .optional()
        .describe('任务整体评估（复杂度、优先级依据、协同模式、风险点；整块覆盖）'),
      priority: z.number().int().min(1).max(5).optional(),
    },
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
    '管理看板任务之间的前后置依赖（blocks 阻塞 / relates 关联，自动检测并拦截循环依赖）',
    {
      action: z.enum(['list', 'add', 'remove']).default('list'),
      projectId: z.string().optional(),
      dependencyId: z.string().optional().describe('action=remove 时的依赖 ID'),
      fromGoalId: z.string().optional().describe('前置任务 Goal ID（必须先完成）'),
      toGoalId: z.string().optional().describe('下游任务 Goal ID（被前置任务阻塞或关联）'),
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
    '删除单个看板任务 Goal（受服务端决策审批守卫保护：必须先通过 decision_create 创建决策卡并由用户拍板 approved 后传入 decisionId）',
    {
      goalId: z.string().describe('要删除的 Goal ID'),
      decisionId: z.string().describe('已批准（approved）的人类决策卡 ID'),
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
    '批量清空项目看板任务（受服务端决策审批守卫保护：必须先调用 decision_create 等待用户拍板 approved 后传入 decisionId）',
    {
      projectId: z.string().optional(),
      decisionId: z.string().describe('已批准（approved）的人类决策卡 ID'),
      horizon: z.enum(['near', 'mid', 'far']).optional().describe('可选：仅清空指定视野区间'),
      includeDoneOnly: z.boolean().optional().describe('可选：若为 true 则仅清空 done 状态任务'),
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
    '更新灵感箱 Idea 分拣状态（scheduled / merged / conflict / archived）',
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
    '生成人类拍板决策卡（并在当前对话中联立可点击选项卡；危险/批量删除操作前必调）',
    {
      projectId: z.string().optional(),
      goalId: z.string().optional(),
      sessionId: z.string().optional().describe('发起决策卡的对话 Session ID；默认当前会话'),
      title: z.string(),
      summary: z.string(),
      recommendation: z.string(),
      options: z
        .array(
          z.object({
            id: z.string(),
            label: z.string(),
            consequence: z.string().default(''),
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
    '在当前对话流中弹出轻量级「渐进澄清提问卡」（适用于 /grill-me 需求对齐与交互选择题，不会污染待拍板看板）',
    {
      sessionId: z.string().optional().describe('目标会话 ID；默认当前会话'),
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
    '管理当前会话的 Daemon 定时巡检任务（/loop）：创建、查询、暂停、恢复或取消周期巡检',
    {
      action: z.enum(['create', 'list', 'pause', 'resume', 'cancel']).default('list'),
      projectId: z.string().optional(),
      sessionId: z.string().optional(),
      goalId: z.string().optional(),
      loopId: z.string().optional(),
      prompt: z.string().optional().describe('action=create 时的巡检指令'),
      intervalSec: z.number().int().min(10).max(86400).optional().describe('巡检周期秒数（最少 10 秒）'),
      maxRuns: z.number().int().min(1).max(200).optional().describe('最大执行轮次，默认 10'),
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
    '读取任务共享上下文胶囊（Task Context Capsule）：facts_only 仅返回代码事实层（文件路径/行号/已验证命令），用于独立盲审与冷启动降本；full 返回事实层与交接草稿层',
    {
      goalId: z.string().optional().describe('Goal ID；留空则使用当前会话所属 Goal'),
      mode: z.enum(['facts_only', 'full']).default('facts_only'),
    },
    async ({ goalId, mode }) => {
      const gid = goalId || context.defaultGoalId;
      if (!gid) {
        throw new Error('goalId is required when current session is not bound to a Goal.');
      }
      const data = await api(
        `/api/goals/${encodeURIComponent(gid)}/capsule?mode=${encodeURIComponent(mode)}`
      );
      return okJson(data);
    }
  );

  if (allowTool('context_publish')) server.tool(
    'context_publish',
    '向任务上下文胶囊写入客观事实层（factsLayer/fileMap/verifiedCommands）或交接草稿层（handoffLayer），减少下游 agent 重复全库扫描',
    {
      goalId: z.string().optional().describe('Goal ID；留空则使用当前会话所属 Goal'),
      factsLayer: z.string().optional().describe('客观事实层：文件映射、符号锚点、已跑通/失败的命令与结论'),
      handoffLayer: z.string().optional().describe('主观交接草稿：设计取舍、待办建议（隔离盲审模式下不会被读取）'),
      fileMap: z.array(z.string()).optional(),
      verifiedCommands: z.array(z.string()).optional(),
      sessionId: z.string().optional(),
    },
    async ({ goalId, sessionId, ...body }) => {
      const gid = goalId || context.defaultGoalId;
      if (!gid) {
        throw new Error('goalId is required when current session is not bound to a Goal.');
      }
      const data = await api(`/api/goals/${encodeURIComponent(gid)}/capsule`, {
        method: 'PUT',
        body: JSON.stringify({
          ...body,
          updatedBySessionId: sessionId || context.defaultSessionId || null,
        }),
      });
      return okJson(data);
    }
  );

  if (allowTool('artifact_read')) server.tool(
    'artifact_read',
    '按 ID 读取被工具输出折叠的原始大文本产物（如 #art-xxx）',
    {
      artifactId: z.string().describe('产物 ID（例如 art-xxxxxxxx）'),
    },
    async ({ artifactId }) => {
      const cleanId = artifactId.replace(/^#/, '');
      const data = await api(`/api/artifacts/${encodeURIComponent(cleanId)}`);
      return okJson(data);
    }
  );

  if (allowTool('lead_dispatch')) server.tool(
    'lead_dispatch',
    '将归属于某个主线 Goal 的任务指令直接委托给该任务的 Task Lead（任务协作舱负责人）统筹拆解、管理或由其派生 Subagent；推荐全局 PMO 推进已有主线任务时优先调用此工具',
    {
      goalId: z.string().describe('目标主线/支线 Goal ID'),
      prompt: z.string().describe('交代给该任务 Task Lead 的明确需求与验收标准'),
      parentSessionId: z.string().optional(),
      wait: z.boolean().default(true).describe('true=等待 Task Lead 执行并返回结果；false=异步转交'),
    },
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
    '列出当前可用 Genie（角色/工牌）清单，含 slug、名称、权限、绑定引擎、模型与技能（只读，含用户自定义 Genie）',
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
    '派遣或临时派生一个 Subagent。优先使用现有工牌 roleSlug 或名称（可先调用 genie_list 查看含用户自定义 Genie 在内的完整清单，如调研优先选 researcher）；仅当现有 Genie 均不满足时才传具体的专才 label（禁止留空或使用泛泛的「临时专家」）',
    {
      projectId: z.string().optional(),
      parentSessionId: z.string().optional().describe('父会话 ID；默认当前会话'),
      goalId: z.string().optional().describe('关联 Goal ID；默认当前 Goal'),
      roleSlug: z
        .string()
        .optional()
        .describe(
          '填写已有 Genie 的 slug 或名称（如 pmo / idea-king / frontend / backend / reviewer / tester / copywriter / researcher / fact-checker 或自定义 Genie，可先调 genie_list 查看）'
        ),
      label: z
        .string()
        .optional()
        .describe('仅当上述 9 个预设工牌均不满足时填写具体专才称谓（如「SQLite 锁审计员」，禁止填「临时专家」）'),
      prompt: z.string().describe('派给该 subagent 的明确任务指令与完成判据'),
      systemPrompt: z.string().optional().describe('可选：为临时 subagent 追加专项系统提示'),
      engineId: z.string().optional().describe('可选：指定路由的 CLI 引擎（gemini / codex / catpaw / dsh）'),
      model: z.string().optional().describe('可选：指定具体模型'),
      effort: z.string().optional().describe('可选：推理强度（low / medium / high / xhigh / max）'),
      permission: z.enum(['read_only', 'worktree_write', 'full_write']).optional(),
      workspaceMode: z
        .enum(['inherit', 'shared_worktree', 'isolated_worktree'])
        .default('inherit')
        .describe('inherit=沿用当前目录；shared_worktree=复用任务 Worktree；isolated_worktree=新开独立并行 Worktree'),
      contextMode: z
        .enum(['isolated', 'facts_only', 'handoff'])
        .default('facts_only')
        .describe('isolated=完全盲审零上游；facts_only=仅注入胶囊事实层；handoff=同时附带交接草稿'),
      wait: z.boolean().default(true).describe('true=同步等待完成并返回输出；false=后台异步启动'),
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
    '向已派生的 Subagent 会话追加多轮消息或补充追问',
    {
      childSessionId: z.string().describe('由 subagent_spawn 返回的 childSessionId'),
      content: z.string().describe('发送给该 Subagent 的后续消息'),
      parentSessionId: z.string().optional(),
      wait: z.boolean().default(true),
    },
    async ({ childSessionId, content, parentSessionId, wait }) => {
      const data = await api(`/api/subagents/${encodeURIComponent(childSessionId)}/send`, {
        method: 'POST',
        body: JSON.stringify({
          content,
          parentSessionId: parentSessionId || context.defaultSessionId,
          wait,
        }),
      });
      return okJson(data);
    }
  );

  if (allowTool('role_dispatch')) server.tool(
    'role_dispatch',
    '向指定 Genie 角色派发任务（向后兼容接口；若存在当前父会话则自动通过 subagent_spawn 建立可通信子会话）',
    {
      projectId: z.string().optional(),
      roleSlug: z.string(),
      label: z.string().optional().describe('可选：当 roleSlug 非已有工牌时，作为临时专才名称透传'),
      goalId: z.string().optional(),
      content: z.string(),
      modelOverride: z.string().optional(),
      effortOverride: z.string().optional(),
      useWorktree: z.boolean().optional(),
      sessionId: z.string().optional(),
    },
    async ({ projectId, roleSlug, label, goalId, content, modelOverride, effortOverride, useWorktree, sessionId }) => {
      const pid = await resolveProjectId(projectId);
      const parentId = sessionId || context.defaultSessionId;
      if (parentId) {
        const data = await api('/api/subagents/spawn', {
          method: 'POST',
          body: JSON.stringify({
            projectId: pid,
            parentSessionId: parentId,
            goalId: goalId ?? context.defaultGoalId ?? null,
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
      const sessions = await api<Array<{ id: string; mode: string; goalId?: string | null }>>(
        `/api/sessions?projectId=${encodeURIComponent(pid)}`
      );
      let sid = sessions.find((s) => s.goalId === goalId || s.mode === 'pmo_chat')?.id;
      if (!sid) {
        const created = await api<{ id: string }>('/api/sessions', {
          method: 'POST',
          body: JSON.stringify({
            projectId: pid,
            title: `MCP Dispatch: ${roleSlug}`,
            mode: 'pmo_chat',
            goalId: goalId ?? null,
          }),
        });
        sid = created.id;
      }
      const chatRes = await api(`/api/sessions/${encodeURIComponent(sid)}/chat`, {
        method: 'POST',
        body: JSON.stringify({
          content,
          roleId: role.id,
          modelOverride,
          effortOverride,
          goalId,
        }),
      });
      return okJson(chatRes);
    }
  );

  if (allowTool('plan_update')) server.tool(
    'plan_update',
    '更新当前会话的实时多步任务清单卡片（仅在多步复杂任务时调用，前端将以简洁三态清单展示进度）',
    {
      sessionId: z.string().optional().describe('目标会话 ID；留空则使用当前会话'),
      items: z
        .array(
          z.object({
            id: z.string().optional(),
            label: z.string(),
            status: z.enum(['pending', 'in_progress', 'completed']).default('pending'),
          })
        )
        .describe('按执行顺序排列的步骤列表；传空数组可清空清单'),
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
    '查看指定隔离 Git Worktree 分支的文件变更统计与 Diff 内容（只读，供 PMO/Task Lead/审查官核查并行子任务产出）。',
    {
      worktreeId: z
        .string()
        .min(1)
        .describe('Worktree ID（来自 board_read.worktrees 或 subagent_spawn 返回的 worktreeId）'),
    },
    async ({ worktreeId }) => {
      const data = await api(`/api/worktrees/${encodeURIComponent(worktreeId)}/diff`);
      return okJson(data);
    }
  );

  if (allowTool('worktree_merge')) server.tool(
    'worktree_merge',
    '将指定隔离 Git Worktree 分支安全合并回本地当前主干分支并自动归档清理该工作树（只读角色禁调；若含破坏性 DB 变更须先通过 decision_create 取得 approved 的 decisionId；发生合并冲突会自动安全回滚）。',
    {
      worktreeId: z.string().min(1).describe('要合并的 Worktree ID'),
      commitMessage: z.string().optional().describe('可选：合并提交说明'),
      decisionId: z
        .string()
        .optional()
        .describe('当分支包含破坏性数据库变更时必填：已批准（approved）的人类决策卡 ID'),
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
    '触发项目交付门禁流水线（破坏性 DB 变更扫描 → 红队审查 → 可选 PR/合并/部署/冒烟验证；支持 dryRun=true 仅做门禁预检，只读角色仅可 dryRun=true）。',
    {
      projectId: z.string().optional(),
      goalId: z.string().optional().describe('关联 Goal ID；留空则使用当前会话所属 Goal'),
      worktreeId: z.string().optional().describe('可选：要纳入交付检查的 Worktree ID'),
      dryRun: z
        .boolean()
        .default(false)
        .describe('true=仅执行 DB 守卫与红队审查演练，不推送 PR 或执行部署命令'),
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
    '检查本机 Tabbit 浏览器连接状态，并列出当前打开的所有标签页（tabId/title/url）与标签组。',
    {
      taskName: z.string().optional().describe('可选：查看指定任务当前已接管的标签页'),
      instanceId: z.string().optional().describe('可选：指定 TABBIT_PLAYWRIGHT_INSTANCE ID'),
    },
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
    '在 Tabbit 浏览器中打开 URL（或接管已有 tabId），并返回页面标题、真实 URL 与可读文本快照（保留登录态）。',
    {
      url: z.string().optional().describe('要打开的网页 URL；如只观察已接管标签页可留空'),
      taskName: z.string().optional().describe('Tabbit 任务名（建议同一任务复用），默认 "CoveStack Browse"'),
      claimTabId: z.number().int().optional().describe('可选：接管 diagnose 返回的已有 tabId'),
      observe: z.boolean().optional().describe('是否附带抓取页面结构文本快照，默认 true'),
      maxChars: z.number().int().optional().describe('快照最大字符数，默认 4000'),
      group: z.boolean().optional().describe('是否自动归入新建标签组'),
      instanceId: z.string().optional().describe('可选：指定 TABBIT_PLAYWRIGHT_INSTANCE ID'),
    },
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
    '在 Tabbit 浏览器的持久化 Playwright 上下文中执行自定义脚本（可使用 page / context / tabbit.observe），适合点击、填表与多步页面交互。',
    {
      taskName: z.string().min(1).describe('任务名称，同一工作流保持一致以复用标签页状态'),
      script: z.string().min(1).describe('Playwright JS 代码体，支持 await 与 return'),
      claimTabId: z.number().int().optional().describe('可选：先接管指定 tabId 再作为当前 page'),
      group: z.boolean().optional().describe('是否将新开标签页自动分组'),
      instanceId: z.string().optional().describe('可选：指定 TABBIT_PLAYWRIGHT_INSTANCE ID'),
      timeoutMs: z.number().int().optional().describe('超时毫秒数（3000..120000，默认 45000）'),
    },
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
    '结束指定 Tabbit 任务并释放标签页句柄（默认保留用户标签页，仅释放占锁）。',
    {
      taskName: z.string().min(1).describe('要结束的 Tabbit 任务名称'),
      discard: z.boolean().optional().describe('为 true 时关闭本任务新建的临时标签页'),
      instanceId: z.string().optional().describe('可选：指定 TABBIT_PLAYWRIGHT_INSTANCE ID'),
    },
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
    '获取本机桌面 Computer Use 状态：辅助功能授权、屏幕逻辑分辨率、缩放比与当前前台应用名称。',
    {},
    async () => {
      const data = await api('/api/computer/status');
      return okJson(data);
    }
  );

  if (allowTool('desktop_screenshot')) server.tool(
    'desktop_screenshot',
    '截取本机屏幕 PNG 并返回本地路径（可用 read_file 看图定位桌面控件坐标）及屏幕逻辑宽高。',
    {
      region: z
        .object({
          x: z.number(),
          y: z.number(),
          width: z.number(),
          height: z.number(),
        })
        .optional()
        .describe('可选：仅截取指定逻辑矩形区域'),
    },
    async ({ region }) => {
      const data = await api('/api/computer/screenshot', {
        method: 'POST',
        body: JSON.stringify({ region }),
      });
      return okJson(data);
    }
  );

  if (allowTool('desktop_click')) server.tool(
    'desktop_click',
    '在桌面逻辑像素坐标 (x, y) 执行鼠标左键/右键/双击（需授予辅助功能权限，只读角色禁止调用）。',
    {
      x: z.number().describe('屏幕逻辑 X 坐标'),
      y: z.number().describe('屏幕逻辑 Y 坐标'),
      mode: z.enum(['left', 'right', 'double']).optional().describe('点击类型，默认 left'),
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
    '在桌面坐标 (x, y) 执行滚轮滚动（dy 负值向下滚动，正值向上滚动）。',
    {
      x: z.number().describe('屏幕逻辑 X 坐标'),
      y: z.number().describe('屏幕逻辑 Y 坐标'),
      dx: z.number().default(0).describe('水平像素偏移'),
      dy: z.number().default(-120).describe('垂直像素偏移（负值向下）'),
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
    '向当前焦点窗口输入中英文文本（通过 Unicode CGEvent 发送）。',
    {
      text: z.string().min(1).describe('要输入的文本内容'),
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
    '向当前焦点窗口发送快捷键或控制键，如 "enter"、"escape"、"tab"、"cmd+c"、"cmd+v"、"cmd+space"。',
    {
      combo: z.string().min(1).describe('按键或组合键，如 "cmd+v" 或 "enter"'),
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
    '打开或切到前台指定 macOS 应用（相当于 open -a），如 "Tabbit"、"Finder"、"Notes"。',
    {
      appName: z.string().min(1).describe('应用名称'),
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
    '向全局 PMO 指挥台主动上报专才/Task Lead 遇到的阻断、环境故障、风险预警或关键异常；severity 为 blocker/error 时默认自动唤醒 PMO 介入处置。',
    {
      projectId: z.string().optional(),
      goalId: z.string().optional().describe('关联 Goal ID；留空则使用当前会话所属 Goal'),
      sessionId: z.string().optional().describe('上报来源会话 ID；默认当前会话'),
      severity: z
        .enum(['info', 'warning', 'blocker', 'error'])
        .default('blocker')
        .describe('问题严重度：blocker/error 将立即唤醒 PMO；warning/info 仅记入同步'),
      summary: z.string().min(1).max(400).describe('一句话说清遇到的核心阻断或异常'),
      detail: z.string().max(4000).optional().describe('可选：报错详情、命令输出或恢复建议'),
      wakePmo: z.boolean().default(true).describe('是否在阻断/异常时立即唤醒 PMO 自动处置'),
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
