import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

export interface CoveMcpContext {
  daemonUrl: string;
  allowedTools?: Set<string>;
  internalKey?: string;
  memberId?: string;
  defaultProjectId?: string;
  defaultSessionId?: string;
  defaultGoalId?: string;
  spawnDepth?: number;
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
        ...(context.internalKey ? {Authorization:'Bearer '+context.internalKey} : {}),
        ...(context.memberId ? {'x-cove-board-member':context.memberId} : {}),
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

  if (!context.allowedTools || context.allowedTools.has('board_read')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('board_update_principles')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('goal_upsert')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('goal_dependency')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('goal_delete')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('goals_clear')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('idea_triage')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('decision_create')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('ask_question')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('loop_schedule')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('context_read')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('context_publish')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('artifact_read')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('lead_dispatch')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('subagent_spawn')) server.tool(
    'subagent_spawn',
    '派遣或临时派生一个 Subagent。必须优先匹配 9 个已有预设工牌 roleSlug（pmo/idea-king/frontend/backend/reviewer/tester/copywriter/researcher/fact-checker，如代码或方案调研必优先选 researcher）；仅当预设均不满足时才传具体的专才 label（禁止留空或使用泛泛的「临时专家」）',
    {
      projectId: z.string().optional(),
      parentSessionId: z.string().optional().describe('父会话 ID；默认当前会话'),
      goalId: z.string().optional().describe('关联 Goal ID；默认当前 Goal'),
      roleSlug: z
        .string()
        .optional()
        .describe(
          '优先填写已有工牌 slug：pmo(项目经理) | idea-king(点子王) | frontend(前端设计师) | backend(后端大师) | reviewer(审查官) | tester(测试工程师) | copywriter(文案高手) | researcher(调研员) | fact-checker(核查员)'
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

  if (!context.allowedTools || context.allowedTools.has('subagent_send')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('role_dispatch')) server.tool(
    'role_dispatch',
    '向指定 Genie 角色派发任务（向后兼容接口；若存在当前父会话则自动通过 subagent_spawn 建立可通信子会话）',
    {
      projectId: z.string().optional(),
      roleSlug: z.string(),
      goalId: z.string().optional(),
      content: z.string(),
      modelOverride: z.string().optional(),
      effortOverride: z.string().optional(),
      useWorktree: z.boolean().optional(),
      sessionId: z.string().optional(),
    },
    async ({ projectId, roleSlug, goalId, content, modelOverride, effortOverride, useWorktree, sessionId }) => {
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

      const roles = await api<Array<{ id: string; slug: string }>>('/api/roles');
      const role = roles.find((r) => r.slug === roleSlug);
      if (!role) throw new Error(`Unknown role slug: ${roleSlug}`);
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

  if (!context.allowedTools || context.allowedTools.has('plan_update')) server.tool(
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
  if (!context.allowedTools || context.allowedTools.has('worktree_diff')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('worktree_merge')) server.tool(
    'worktree_merge',
    '将指定隔离 Git Worktree 分支安全合并回本地当前主干分支并自动归档清理该工作树（只读角色禁调；若含破坏性 DB 变更须先通过 decision_create 取得 approved 的 decisionId；发生合并冲突会自动安全回滚）。',
    {
      worktreeId: z.string().min(1).describe('要合并的 Worktree ID'),
      commitMessage: z.string().optional().describe('可选：合并提交说明'),
      decisionId: z
        .string()
        .optional()
        .describe('当分支包含破坏性数据库变更时必填：已批准（approved）的人类决策卡 ID'),
      autoStash: z
        .boolean()
        .optional()
        .default(true)
        .describe('主工作区存在未提交本地修改时，自动 git stash 暂存并在合并完成后恢复（默认 true）'),
    },
    async ({ worktreeId, commitMessage, decisionId, autoStash }) => {
      const data = await api(`/api/worktrees/${encodeURIComponent(worktreeId)}/merge-local`, {
        method: 'POST',
        body: JSON.stringify({
          commitMessage,
          decisionId,
          autoStash: autoStash !== false,
          sessionId: context.defaultSessionId,
        }),
      });
      return okJson(data);
    }
  );

  if (!context.allowedTools || context.allowedTools.has('worktree_cleanup')) server.tool(
    'worktree_cleanup',
    '安全归档快照并清理移除指定的过期/废弃 Git Worktree 分支（不会删除主仓库代码，清理前自动保存未合并快照以备恢复）。',
    {
      worktreeId: z.string().min(1).describe('要归档清理的 Worktree ID'),
      deleteBranch: z.boolean().optional().default(false).describe('是否同时删除对应的本地分支引用（默认 false）'),
      reason: z.string().optional().describe('归档清理原因备注'),
    },
    async ({ worktreeId, deleteBranch, reason }) => {
      const data = await api(`/api/worktrees/${encodeURIComponent(worktreeId)}/cleanup`, {
        method: 'POST',
        body: JSON.stringify({
          deleteBranch: Boolean(deleteBranch),
          reason: reason || 'agent_cleanup',
        }),
      });
      return okJson(data);
    }
  );

  if (!context.allowedTools || context.allowedTools.has('delivery_trigger')) server.tool(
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
  if (!context.allowedTools || context.allowedTools.has('tabbit_diagnose')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('tabbit_open')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('tabbit_run')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('tabbit_finish')) server.tool(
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
  if (!context.allowedTools || context.allowedTools.has('desktop_status')) server.tool(
    'desktop_status',
    '获取本机桌面 Computer Use 状态：辅助功能授权、屏幕逻辑分辨率、缩放比与当前前台应用名称。',
    {},
    async () => {
      const data = await api('/api/computer/status');
      return okJson(data);
    }
  );

  if (!context.allowedTools || context.allowedTools.has('desktop_screenshot')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('desktop_click')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('desktop_scroll')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('desktop_type')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('desktop_key')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('desktop_open_app')) server.tool(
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

  if (!context.allowedTools || context.allowedTools.has('genie_list')) server.tool(
    'genie_list',
    '查询当前全部 Genie 角色列表（含 slug、职责、绑定引擎/模型、权限与技能）及当前可用引擎列表',
    {},
    async () => {
      const [roles, engines] = await Promise.all([
        api<Array<Record<string, unknown>>>('/api/roles'),
        api<Array<Record<string, unknown>>>('/api/engines'),
      ]);
      return okJson({
        roles,
        engines: engines
          .filter((e) => e.type !== 'mock')
          .map((e) => ({
            id: e.id,
            name: e.name,
            type: e.type,
            healthStatus: e.healthStatus,
            defaultModel: e.defaultModel,
            availableModels: e.availableModels,
          })),
      });
    }
  );

  if (!context.allowedTools || context.allowedTools.has('genie_upsert')) server.tool(
    'genie_upsert',
    '新建或更新 Genie 角色工牌（保存后后端会自动通过 WebSocket 实时同步刷新前端界面，无需用户手动刷新页面）',
    {
      roleId: z.string().optional().describe('更新现有 Genie 时传入 roleId；若省略但 slug 已存在也会自动更新对应 Genie'),
      slug: z
        .string()
        .optional()
        .describe('小写英文标识（仅限 a-z、0-9 与连字符，如 video-director、data-analyst）'),
      name: z.string().optional().describe('Genie 显示名称（如「数据分析师」）'),
      title: z.string().optional().describe('工牌头衔（如「指标与归因专家」）'),
      description: z.string().optional().describe('工牌一句话职责简介'),
      systemPrompt: z.string().optional().describe('该 Genie 的核心系统提示词与工作准则'),
      permission: z.enum(['read_only', 'worktree_write', 'full_write']).optional(),
      primaryEngineId: z.string().optional().describe('默认引擎 ID（可先通过 genie_list 查看；留空则自动继承项目经理当前可用引擎）'),
      primaryModel: z.string().optional().describe('默认模型名（留空则自动使用对应引擎的默认模型）'),
      primaryEffort: z.enum(['low', 'medium', 'high']).optional(),
      avatarKey: z
        .string()
        .optional()
        .describe('头像标识（可选 pmo / idea / frontend / backend / researcher / tester / reviewer / copywriter / checker）'),
      accentColor: z.string().optional().describe('工牌主题色 Hex（如 #3b82f6）'),
      skillNames: z.array(z.string()).optional().describe('默认绑定的 Skill 名称列表'),
    },
    async (input) => {
      const [roles, engines] = await Promise.all([
        api<
          Array<{
            id: string;
            slug: string;
            name: string;
            primaryEngineId: string;
            primaryModel: string;
            isCoordinator?: boolean;
          }>
        >('/api/roles'),
        api<
          Array<{
            id: string;
            type: string;
            healthStatus: string;
            defaultModel: string;
          }>
        >('/api/engines'),
      ]);

      const normalizedSlug = input.slug
        ? input.slug
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, '-')
            .replace(/^-+|-+$/g, '')
        : undefined;

      const existing =
        (input.roleId ? roles.find((r) => r.id === input.roleId) : undefined) ||
        (normalizedSlug ? roles.find((r) => r.slug === normalizedSlug) : undefined);

      if (existing) {
        const patchBody: Record<string, unknown> = {};
        if (normalizedSlug) patchBody.slug = normalizedSlug;
        if (input.name !== undefined) patchBody.name = input.name;
        if (input.title !== undefined) patchBody.title = input.title;
        if (input.description !== undefined) patchBody.description = input.description;
        if (input.systemPrompt !== undefined) patchBody.systemPrompt = input.systemPrompt;
        if (input.permission !== undefined) patchBody.permission = input.permission;
        if (input.primaryEngineId !== undefined) patchBody.primaryEngineId = input.primaryEngineId;
        if (input.primaryModel !== undefined) patchBody.primaryModel = input.primaryModel;
        if (input.primaryEffort !== undefined) patchBody.primaryEffort = input.primaryEffort;
        if (input.avatarKey !== undefined) patchBody.avatarKey = input.avatarKey;
        if (input.accentColor !== undefined) patchBody.accentColor = input.accentColor;
        if (input.skillNames !== undefined) patchBody.skillNames = input.skillNames;

        const updated = await api(`/api/roles/${encodeURIComponent(existing.id)}`, {
          method: 'PATCH',
          body: JSON.stringify(patchBody),
        });
        return okJson({ action: 'updated', role: updated });
      }

      if (!input.name) {
        throw new Error('创建新 Genie 时必须提供 name。');
      }
      const pmoRole = roles.find((r) => r.isCoordinator) || roles[0];
      const readyEngine =
        (input.primaryEngineId
          ? engines.find((e) => e.id === input.primaryEngineId)
          : undefined) ||
        engines.find((e) => e.id === pmoRole?.primaryEngineId && e.healthStatus === 'ready') ||
        engines.find((e) => e.healthStatus === 'ready' && e.type !== 'mock') ||
        engines[0];

      const engineId = input.primaryEngineId || readyEngine?.id || pmoRole?.primaryEngineId || 'gemini';
      const model =
        input.primaryModel ||
        (readyEngine && readyEngine.id === engineId ? readyEngine.defaultModel : undefined) ||
        pmoRole?.primaryModel ||
        'default';
      const finalSlug =
        normalizedSlug && normalizedSlug.length >= 2
          ? normalizedSlug
          : `genie-${Date.now().toString(36).slice(-5)}`;

      const created = await api('/api/roles', {
        method: 'POST',
        body: JSON.stringify({
          slug: finalSlug,
          name: input.name.trim(),
          title: (input.title || input.name).trim(),
          avatarKey: input.avatarKey || 'researcher',
          accentColor: input.accentColor || '#3b82f6',
          permission: input.permission || 'worktree_write',
          description: (input.description || `${input.name} 专项协作 Genie`).trim(),
          systemPrompt: (
            input.systemPrompt ||
            `你是「${input.name}」（${input.title || input.name}）。请围绕当前工作区目标提供高质量、可验证的交付成果。`
          ).trim(),
          primaryEngineId: engineId,
          primaryModel: model,
          primaryEffort: input.primaryEffort || 'medium',
          fallbackChain: [],
          skillNames: input.skillNames || [],
          isCoordinator: false,
        }),
      });
      return okJson({ action: 'created', role: created });
    }
  );

  if (!context.allowedTools || context.allowedTools.has('genie_delete')) server.tool(
    'genie_delete',
    '删除指定的自定义 Genie 角色（总控项目经理不可删除；删除后自动实时刷新前端界面）',
    {
      roleId: z.string().optional().describe('要删除的 Genie roleId'),
      slug: z.string().optional().describe('或传入要删除的 Genie slug'),
    },
    async ({ roleId, slug }) => {
      let targetId = roleId;
      if (!targetId && slug) {
        const roles = await api<Array<{ id: string; slug: string }>>('/api/roles');
        targetId = roles.find((r) => r.slug === slug.trim().toLowerCase())?.id;
      }
      if (!targetId) {
        throw new Error('未找到对应的 Genie（请传入有效的 roleId 或 slug）。');
      }
      const data = await api(`/api/roles/${encodeURIComponent(targetId)}`, {
        method: 'DELETE',
      });
      return okJson(data);
    }
  );

  if (!context.allowedTools || context.allowedTools.has('pmo_report')) server.tool(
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
