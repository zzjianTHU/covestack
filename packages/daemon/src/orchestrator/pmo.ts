import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ChatMessage,
  CliInjectionPreview,
  CollapsedTrace,
  ConsumedReportRef,
  ContextIsolationMode,
  Decision,
  DecisionOption,
  DecisionRisk,
  EngineConfig,
  Goal,
  GoalStageKey,
  GoalStatus,
  GoalTrack,
  Idea,
  PmoIncident,
  PmoIncidentCategory,
  PmoIncidentSeverity,
  PmoIncidentStatus,
  Project,
  ProjectRuleFile,
  QueuedChatMessage,
  Role,
  RolePermission,
  ServerWsEvent,
  Session,
  SessionReport,
  SessionReportKind,
  SkillDescriptor,
  StageAssignments,
  TaskContextCapsule,
  TaskRun,
  TaskRunOriginKind,
  TraceStep,
  WorkspaceSpawnMode,
} from '@coveworker/shared';
import type { DaemonPaths } from '../config.js';
import { detectRateLimitMessage } from '../adapters/base.js';
import { resolveAllowedMcpTools, RunTokens } from '../mcp/scope.js';
import {
  getSkillPolicyMap,
  mapGoalRow,
  mapIdeaRow,
  mapMessageRow,
  mapPmoIncidentRow,
  mapProjectRow,
  mapRoleRow,
  mapSessionReportRow,
  mapSessionRow,
  mapTaskContextCapsuleRow,
  mapTaskRunRow,
  mapWorktreeRow,
  type DbHandle,
} from '../db/database.js';
import { resolveEffectiveSkillsForRole, scanSkills } from '../skills/scanner.js';
import type { WorkerRegistry } from '../workers/registry.js';
import {
  createWorktree,
  getDirtyWorkspaceSummary,
  hasHeadCommit,
  isGitRepo,
} from '../workers/worktree.js';
import { WorktreeWriteLock } from '../workers/write-lock.js';
import type { ContextManager } from './context.js';
import { createDecisionRecord } from './decisions.js';
import { buildDomainMemoryPromptBlock } from './domainMemory.js';
import { buildRsiPromptBlock } from './rsi.js';
import type { HeartbeatWatchdog } from './heartbeat.js';
import type { QuotaTracker } from './quota.js';

export interface HandleChatInput {
  content: string;
  roleId?: string;
  modelOverride?: string;
  effortOverride?: string;
  permissionPreset?: 'auto' | 'skip_confirm' | 'read_only';
  goalId?: string;
  attachments?: Array<{
    id: string;
    fileName: string;
    storedName: string;
    filePath: string;
    url: string;
    mimeType: string;
    size: number;
    isImage: boolean;
  }>;
}

export interface HandleChatResult {
  userMessage: ChatMessage;
  assistantMessages: ChatMessage[];
  runs: TaskRun[];
}

export function parseRoleMentions(content: string, roles: Role[]): Role[] {
  const matches = content.match(/@([^\s@，。！？,.:;!?]+)/g);
  if (!matches) return [];

  const found: Role[] = [];
  const seen = new Set<string>();

  for (const token of matches) {
    const clean = token.slice(1).toLowerCase();
    let role =
      roles.find((r) => r.slug.toLowerCase() === clean || r.name.toLowerCase() === clean) ||
      roles.find((r) => clean.startsWith(r.name.toLowerCase()) || clean.startsWith(r.slug.toLowerCase())) ||
      roles.find((r) => r.name.toLowerCase().startsWith(clean) || r.slug.toLowerCase().startsWith(clean));

    // Handle Chinese no-space shorthand like "@后端写模块" or "@审一下"
    if (!role) {
      const maxLen = Math.min(clean.length, 6);
      for (let len = maxLen; len >= 1; len--) {
        const prefix = clean.slice(0, len);
        const candidates = roles.filter(
          (r) =>
            r.name.toLowerCase().startsWith(prefix) ||
            r.slug.toLowerCase().startsWith(prefix)
        );
        if (candidates.length === 1 && (len >= 2 || prefix.length === 1)) {
          role = candidates[0];
          break;
        }
      }
    }

    if (role && !seen.has(role.id)) {
      seen.add(role.id);
      found.push(role);
    }
  }
  return found;
}

export function parseSkillMentions(content: string, skills: SkillDescriptor[]): SkillDescriptor[] {
  const matches = content.match(/(?:^|\s)\/([a-zA-Z0-9._-]+)/g);
  if (!matches) return [];

  const found: SkillDescriptor[] = [];
  const seen = new Set<string>();
  for (const raw of matches) {
    const clean = raw.trim().slice(1).toLowerCase();
    const skill = skills.find((s) => s.name.toLowerCase() === clean);
    if (skill && !seen.has(skill.name)) {
      seen.add(skill.name);
      found.push(skill);
    }
  }
  return found;
}

export function hasExplicitTaskCreationIntent(content: string): boolean {
  return /(?:专门|单独|新|另)?(?:加|建|开|立|创建|新增)(?:一个|个|条)?(?:支线|子?任务|任务舱|分支|项)|立个?项|开个?支线|create\s+a?\s*(?:new\s+)?(?:goal|task|side[\s-]?track)/i.test(
    content
  );
}

export function isReadOnlyReviewIntent(content: string): boolean {
  const hasReviewVerb =
    /(?:审阅|审查|拷问|评估|分析|看下|看看|解释|总结|调研|核查|review|audit|inspect)/i.test(
      content
    );
  const hasWriteVerb =
    /(?:修改|改代码|重构|实现|修复|新增功能|写代码|编写|edit|implement|fix|refactor)/i.test(
      content
    );
  return hasReviewVerb && !hasWriteVerb;
}

export function buildEffectiveSystemPrompt(params: {
  role: Role;
  project: Project;
  boundSkills?: SkillDescriptor[];
  invokedSkills?: SkillDescriptor[];
  ruleFiles?: ProjectRuleFile[];
  extraContextNote?: string;
}): string {
  const sections: string[] = [params.role.systemPrompt.trim()];

  const rawPrinciples = params.project.firstPrinciples?.trim() || '';
  const principlesText = !rawPrinciples
    ? '（当前项目尚未配置第一性原理）'
    : rawPrinciples.length > 1600
      ? `${rawPrinciples.slice(0, 1600).trim()}…\n（完整第一性原理可按需调用 board_read 查看）`
      : rawPrinciples;

  sections.push(
    [
      '[第一性原理与协作护栏]',
      principlesText,
      '【冲突护栏】当任何 Skill、规则文件或子指令与上述第一性原理或权限边界（read_only / worktree_write / full_write）冲突时，以第一性原理与权限边界为准。',
    ].join('\n')
  );

  const mergedSkills = new Map<string, { skill: SkillDescriptor; invoked: boolean }>();
  for (const skill of params.boundSkills ?? []) {
    mergedSkills.set(skill.name, { skill, invoked: false });
  }
  for (const skill of params.invokedSkills ?? []) {
    mergedSkills.set(skill.name, { skill, invoked: true });
  }

  if (mergedSkills.size > 0) {
    const lines = Array.from(mergedSkills.values()).map(({ skill, invoked }) => {
      const badge = invoked
        ? '[本轮 /显式点名] '
        : skill.tier === 'base'
          ? '[全局基础] '
          : '[专才选配] ';
      const desc =
        skill.description.length > 90
          ? `${skill.description.slice(0, 90).trim()}…`
          : skill.description;
      return `- ${badge}${skill.name}: ${desc} (${skill.filePath})`;
    });
    sections.push(
      ['[Skills 索引（按需读取 SKILL.md，勿提前全量加载）]', ...lines].join('\n')
    );
  }

  if ((params.ruleFiles ?? []).length > 0) {
    const names = (params.ruleFiles ?? []).map((r) => r.name).join(', ');
    sections.push(`[项目规范文件（按需查阅）] ${names}`);
  }

  if (params.extraContextNote?.trim()) {
    sections.push(params.extraContextNote.trim());
  }

  return sections.join('\n\n');
}

export function buildCliInjectionPreview(params: {
  role: Role;
  engine: EngineConfig;
  project: Project;
  allSkills: SkillDescriptor[];
  ruleFiles: ProjectRuleFile[];
}): CliInjectionPreview {
  const { allBoundSkills: boundSkills } = resolveEffectiveSkillsForRole(
    params.allSkills,
    params.role.skillNames ?? []
  );
  const effectiveSystemPrompt = buildEffectiveSystemPrompt({
    role: params.role,
    project: params.project,
    boundSkills,
    ruleFiles: params.ruleFiles,
  });

  const isReadOnly = params.role.permission === 'read_only';
  const worktreePolicy = isReadOnly
    ? 'read_only：仅允许在主仓库目录只读检索，禁止直接写入源码，不分配写入 Worktree。'
    : 'worktree_write：由 PMO 自动分配独立 Git Worktree 沙箱分支（.worktrees/<goal>）进行隔离修改，完成后仅回传结构化摘要。';

  let permissionFlags: string[] = [];
  let cliCommandPreview = '';
  const bin = params.engine.binaryPath || params.engine.type;
  const model = params.role.primaryModel || params.engine.defaultModel;
  const effort = params.role.primaryEffort || params.engine.defaultEffort;

  if (params.engine.type === 'claude') {
    permissionFlags = isReadOnly
      ? ['--add-dir', '<data/skills>', '--allowedTools', 'Read,Glob,Grep,...', '--permission-mode', 'plan']
      : ['--add-dir', '<data/skills>', '--dangerously-skip-permissions'];
    if (params.role.isCoordinator) {
      permissionFlags.push('--mcp-config', '<project>.mcp.json');
    }
    cliCommandPreview = `${bin} -p "<task_prompt>" --output-format stream-json --verbose --include-partial-messages --model ${model} --effort ${effort} ${permissionFlags.join(' ')} --append-system-prompt "<effectiveSystemPrompt>"`;
  } else if (params.engine.type === 'codex') {
    const sandbox = isReadOnly ? 'read-only' : 'workspace-write';
    permissionFlags = ['--sandbox', sandbox, '--add-dir', '<data/skills>', "-c 'notify=[]'"];
    cliCommandPreview = `${bin} exec --json --cd "${params.project.repoPath}" --sandbox ${sandbox} --add-dir "<data/skills>" --skip-git-repo-check -c 'notify=[]' -m ${model} -c model_reasoning_effort="${effort}" "[角色规范]\\n<effectiveSystemPrompt>\\n\\n[任务]\\n<task_prompt>"`;
  } else if (params.engine.type === 'gemini') {
    const hasEffortSuffix = /-(low|medium|high|xhigh|max)$/i.test(model);
    permissionFlags = isReadOnly
      ? ['--mode', 'auto', '--add-dir', '<data/skills>', '--settings:deny-writes']
      : ['--mode', 'auto', '--add-dir', '<data/skills>', '--dangerously-skip-permissions'];
    cliCommandPreview = `${bin} -p "[角色规范]\\n<effectiveSystemPrompt>\\n\\n[任务]\\n<task_prompt>" --output-format stream-json --model ${model}${hasEffortSuffix ? '' : ` --effort ${effort}`} ${permissionFlags.join(' ')}`;
  } else {
    permissionFlags = [`permission:${params.role.permission}`];
    cliCommandPreview = `${bin} ${params.engine.argsTemplate || `--cwd "${params.project.repoPath}" --model ${model} --prompt "<combined_prompt>"`}`;
  }

  return {
    roleId: params.role.id,
    engineId: params.engine.id,
    permission: params.role.permission,
    cliCommandPreview,
    permissionFlags,
    worktreePolicy,
    effectiveSystemPrompt,
    boundSkills,
    projectRules: params.ruleFiles,
  };
}

/**
 * Strictly isolated prompt for blind-review advisors (e.g. 点子王).
 * Never receives PMO drafts or tendencies — only raw user text, First Principles, and repo context.
 */
export function buildBlindAdvisorPrompt(
  project: Project,
  userRawPrompt: string
): string {
  return [
    '【独立盲审模式】请完全独立思考，不要猜测或顺从其他角色草稿。',
    '',
    `项目名称：${project.name}`,
    `仓库路径：${project.repoPath}`,
    '项目第一性原理：',
    project.firstPrinciples || '（尚未设置）',
    '',
    '用户原始需求：',
    userRawPrompt,
  ].join('\n');
}

export function detectGenieBlockerReport(
  text: string,
  trace?: CollapsedTrace | null
): {
  blocked: boolean;
  reason?: string;
} {
  const trimmed = text.trim();
  if (!trimmed) return { blocked: false };

  // Strip benign zero-blocker or resolved/historical lines so passing reviews and post-mortems do not false-positive
  const sanitized = trimmed
    .replace(/阻断项[（(]\s*0\s*条?[）)]/g, '')
    .replace(/无阻断项|未发现[^\n]{0,20}阻断/g, '')
    .replace(
      /[^\n]{0,30}(?:已解决|已修复|不再阻塞|不再阻断|历史(?:故障|问题|失败|阻塞))[^\n]{0,30}/g,
      ''
    );

  const lines = sanitized
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const hardEnvDenialRe =
    /(interactive approval is unavailable in exec mode|BROWSER_RUNTIME_CONNECT_DENIED|approval request failed|MCP\s*审批限制拦截|无头模式权限被拒)/i;
  const conclusionBlockedRe =
    /^(?:#{1,4}\s*|\*{2})?(?:最终)?(?:结论|状态|结果|验收结果)(?:\*{2})?[：:]\s*[^\n]{0,45}(?:阻塞|阻断|未完成|执行失败|无法继续|已中止|被拦截|\bBLOCKED\b)/i;
  const narrativeBlockedRe =
    /(?:本轮|本次)(?:任务|验收|执行)?(?:已|仍)?(?:阻塞在|阻断在|阻塞于|阻断于|被阻塞|被阻断|无法继续|执行失败|未完成)/;
  const headingBlockedRe =
    /^(?:#{1,4}\s*|\*{2})?(?:阻断复现|阻塞复现|卡点上报|阻断上报|BLOCKER\s*REPORT)(?:\*{2})?(?:\s*$|[：:])/i;

  let matchIndex = lines.findIndex((line) => conclusionBlockedRe.test(line));
  if (matchIndex === -1) {
    matchIndex = lines.findIndex((line) => hardEnvDenialRe.test(line));
  }
  if (matchIndex === -1) {
    matchIndex = lines.findIndex((line) => narrativeBlockedRe.test(line));
  }
  if (matchIndex === -1) {
    matchIndex = lines.findIndex((line) => headingBlockedRe.test(line));
  }

  if (matchIndex !== -1) {
    const snippetLines = lines.slice(matchIndex, matchIndex + 2).join(' ');
    const cleanReason = snippetLines.replace(/^[#*\s]+/, '').slice(0, 220);
    return {
      blocked: true,
      reason: cleanReason || '专才汇报当前任务遭遇阻断',
    };
  }

  // Fallback: check trailing tool/warning steps for unrecovered hard environment/permission errors
  const explicitPassRe =
    /^(?:#{1,4}\s*|\*{2})?(?:最终)?(?:结论|状态|结果|验收结果)(?:\*{2})?[：:]\s*[^\n]{0,30}(?:通过|已完成|成功|准许|PASS\b)/im;
  if (!explicitPassRe.test(trimmed)) {
    const tailSteps = (trace?.steps ?? []).slice(-4);
    const traceHardFailureRe =
      /(interactive approval is unavailable in exec mode|BROWSER_RUNTIME_CONNECT_DENIED|approval request failed|MCP\s*审批限制拦截|MCP_TOOL_ERROR|permission denied|\bEPERM\b|\bEACCES\b|connect ECONNREFUSED)/i;
    const hitStep = tailSteps.find(
      (step) =>
        (step.kind === 'tool' || step.kind === 'warning') &&
        traceHardFailureRe.test(`${step.label} ${step.detail ?? ''}`)
    );
    if (hitStep) {
      const snippet = `${hitStep.label}${hitStep.detail ? `：${hitStep.detail}` : ''}`
        .replace(/\s+/g, ' ')
        .trim();
      return {
        blocked: true,
        reason: `工具调用遭遇环境/权限阻断：${snippet.slice(0, 180)}`,
      };
    }
  }

  return { blocked: false };
}

const MAX_AUTO_RESUME_ATTEMPTS = 3;
const MAX_GRACEFUL_RESUMES_PER_10M = 5;
const GRACEFUL_RESUME_WINDOW_MS = 10 * 60 * 1000;
const GRACEFUL_SHUTDOWN_ERROR = 'Daemon graceful shutdown';
const MAX_RECOVERY_AGE_MS = 24 * 60 * 60 * 1000;

export class PmoOrchestrator {
  readonly runTokens = new RunTokens();
  private readonly writeLock: WorktreeWriteLock;
  private readonly pendingDecisionsBySession = new Map<string, string[]>();
  private readonly wakeTimers = new Map<string, NodeJS.Timeout>();
  private readonly activeWakeProjects = new Set<string>();
  private readonly pendingWakeProjects = new Set<string>();
  private readonly completionWakeTimers = new Map<string, NodeJS.Timeout>();
  private readonly pendingCompletionProjects = new Set<string>();
  private readonly pendingCompletionDigests = new Map<
    string,
    Array<{ label: string; sessionId: string; goalId?: string | null; summary: string }>
  >();
  private readonly sessionQueues = new Map<string, QueuedChatMessage[]>();
  private readonly activeChatSessions = new Set<string>();
  private readonly pendingSteerBySession = new Map<string, HandleChatInput>();
  private readonly compactingSessions = new Set<string>();
  private readonly autoWakeTimestamps = new Map<string, number[]>();
  private readonly completionWakeTimestamps = new Map<string, number[]>();
  private readonly partialWakeFirstQueuedAt = new Map<string, number>();
  private readonly activeRunLockKeys = new Map<string, string>();
  private readonly inflightSubagentSpawns = new Map<
    string,
    {
      childSessionId: string;
      promise: Promise<{
        childSessionId: string;
        runId?: string;
        status: 'completed' | 'running' | 'failed';
        roleId: string;
        roleName: string;
        engineId?: string;
        model?: string;
        worktreeId?: string | null;
        finalText?: string;
        error?: string;
      }>;
    }
  >();
  private autoWakeDebounceMs = 2500;
  private completionWakeDebounceMs = 4000;
  private partialCompletionWakeDelayMs = 90_000;
  private recoveryTimer: NodeJS.Timeout | null = null;
  private recoveryRunning = false;
  private disposed = false;
  private portResolver?: () => number;

  constructor(
    private readonly db: DbHandle,
    private readonly paths: DaemonPaths,
    private readonly workerRegistry: WorkerRegistry,
    private readonly quotaTracker: QuotaTracker,
    private readonly contextManager: ContextManager,
    private readonly heartbeatWatchdog: HeartbeatWatchdog,
    private readonly broadcast?: (event: ServerWsEvent) => void
  ) {
    this.writeLock = new WorktreeWriteLock(db);
  }

  setAutoWakeDebounceMs(ms: number): void {
    this.autoWakeDebounceMs = Math.max(0, ms);
  }

  setCompletionWakeDebounceMs(ms: number): void {
    this.completionWakeDebounceMs = Math.max(0, ms);
  }

  setPartialCompletionWakeDelayMs(ms: number): void {
    this.partialCompletionWakeDelayMs = Math.max(0, ms);
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.wakeTimers.values()) {
      clearTimeout(timer);
    }
    this.wakeTimers.clear();
    this.pendingWakeProjects.clear();
    for (const timer of this.completionWakeTimers.values()) {
      clearTimeout(timer);
    }
    this.completionWakeTimers.clear();
    this.pendingCompletionProjects.clear();
    this.pendingCompletionDigests.clear();
    this.pendingSteerBySession.clear();
    if (this.recoveryTimer) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
  }

  setPortResolver(resolver: () => number): void {
    this.portResolver = resolver;
  }

  private resolveDaemonPort(): number {
    const port = this.portResolver?.();
    return port && port > 0 ? port : this.paths.port;
  }

  notifyDecisionOnSession(sessionId: string | null | undefined, decision: Decision): void {
    if (!sessionId) return;
    const activeRun = this.db
      .prepare(`SELECT id FROM task_runs WHERE session_id = ? AND status IN ('running', 'queued') LIMIT 1`)
      .get(sessionId) as { id: string } | undefined;
    if (activeRun) {
      const list = this.pendingDecisionsBySession.get(sessionId) ?? [];
      list.push(decision.id);
      this.pendingDecisionsBySession.set(sessionId, list);
      return;
    }
    this.insertMessage({
      sessionId,
      senderType: 'system',
      content: `📋 已生成决策卡「${decision.title}」，请在下方卡片拍板。`,
      metadata: {
        kind: 'decision_card',
        decisionId: decision.id,
      },
    });
  }

  archiveGoalChildSessions(goalId: string): Session[] {
    const rows = this.db
      .prepare(`SELECT * FROM sessions WHERE goal_id = ? AND archived = 0`)
      .all(goalId) as Record<string, unknown>[];
    if (rows.length === 0) return [];
    const now = Date.now();
    this.db
      .prepare(`UPDATE sessions SET archived = 1, updated_at = ? WHERE goal_id = ? AND archived = 0`)
      .run(now, goalId);
    const updated = (
      this.db
        .prepare(`SELECT * FROM sessions WHERE id IN (${rows.map(() => '?').join(',')})`)
        .all(...rows.map((r) => String(r.id))) as Record<string, unknown>[]
    ).map(mapSessionRow);
    for (const s of updated) {
      this.broadcast?.({ type: 'session:updated', payload: { session: s } });
    }
    return updated;
  }

  getTaskCapsule(goalId: string, mode: 'facts_only' | 'full' = 'full'): TaskContextCapsule | null {
    const row = this.db
      .prepare('SELECT * FROM task_context_capsules WHERE goal_id = ?')
      .get(goalId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const capsule = mapTaskContextCapsuleRow(row);
    if (mode === 'facts_only') {
      return { ...capsule, handoffLayer: '' };
    }
    return capsule;
  }

  upsertTaskCapsule(
    goalId: string,
    input: {
      factsLayer?: string;
      handoffLayer?: string;
      fileMap?: string[];
      verifiedCommands?: string[];
      updatedBySessionId?: string | null;
    }
  ): TaskContextCapsule {
    const goalRow = this.db
      .prepare('SELECT project_id FROM goals WHERE id = ?')
      .get(goalId) as { project_id: string } | undefined;
    if (!goalRow) throw new Error(`Goal not found: ${goalId}`);

    const prev = this.getTaskCapsule(goalId, 'full');
    const now = Date.now();
    const factsLayer = input.factsLayer !== undefined ? input.factsLayer : prev?.factsLayer ?? '';
    const handoffLayer =
      input.handoffLayer !== undefined ? input.handoffLayer : prev?.handoffLayer ?? '';
    const fileMap = input.fileMap !== undefined ? input.fileMap : prev?.fileMap ?? [];
    const verifiedCommands =
      input.verifiedCommands !== undefined ? input.verifiedCommands : prev?.verifiedCommands ?? [];
    const updatedBySessionId =
      input.updatedBySessionId !== undefined
        ? input.updatedBySessionId
        : prev?.updatedBySessionId ?? null;

    this.db
      .prepare(
        `INSERT INTO task_context_capsules (
          goal_id, project_id, facts_layer, handoff_layer, file_map, verified_commands, updated_by_session_id, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(goal_id) DO UPDATE SET
          facts_layer = excluded.facts_layer,
          handoff_layer = excluded.handoff_layer,
          file_map = excluded.file_map,
          verified_commands = excluded.verified_commands,
          updated_by_session_id = excluded.updated_by_session_id,
          updated_at = excluded.updated_at`
      )
      .run(
        goalId,
        goalRow.project_id,
        factsLayer,
        handoffLayer,
        JSON.stringify(fileMap),
        JSON.stringify(verifiedCommands),
        updatedBySessionId,
        now
      );

    return this.getTaskCapsule(goalId, 'full')!;
  }

  getWriteLock(): WorktreeWriteLock {
    return this.writeLock;
  }

  listRoles(): Role[] {
    const rows = this.db
      .prepare('SELECT * FROM roles ORDER BY sort_order ASC')
      .all() as Record<string, unknown>[];
    return rows.map(mapRoleRow);
  }

  private getSessionOrThrow(sessionId: string): Session {
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Session not found: ${sessionId}`);
    return mapSessionRow(row);
  }

  private getProjectOrThrow(projectId: string): Project {
    const row = this.db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(projectId) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Project not found: ${projectId}`);
    return mapProjectRow(row);
  }

  private buildBoardHintLine(projectId: string): string {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM goals WHERE project_id = ? AND status != 'done'`)
      .get(projectId) as { cnt: number } | undefined;
    const activeCount = Number(row?.cnt ?? 0);
    if (activeCount === 0) return '';
    return `[看板按需查询] 当前项目有 ${activeCount} 项进行中任务，需要查看全局任务/决策/灵感时请按需调用 board_read。`;
  }

  private buildPassiveHandoverSummary(sessionId: string): string {
    const rows = this.db
      .prepare(
        `SELECT sender_type, role_id, content FROM messages
         WHERE session_id = ?
         ORDER BY created_at ASC`
      )
      .all(sessionId) as Array<{
      sender_type: string;
      role_id: string | null;
      content: string;
    }>;
    if (rows.length <= 1) return '';

    const firstUserIdx = rows.findIndex((r) => r.sender_type === 'user');
    if (firstUserIdx === -1) return '';

    // Exclude initial boilerplate and the just-inserted user turn
    let prior = rows.slice(firstUserIdx);
    if (prior.length > 0 && prior[prior.length - 1].sender_type === 'user') {
      prior = prior.slice(0, -1);
    }
    if (prior.length === 0) return '';

    const rolesMap = new Map(this.listRoles().map((r) => [r.id, r.name]));
    const formatted: string[] = [];
    for (const msg of prior.slice(-6)) {
      if (msg.sender_type !== 'user' && msg.sender_type !== 'role') continue;
      const text = (msg.content || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const clipped = text.length > 550 ? `${text.slice(0, 550)}…` : text;
      if (msg.sender_type === 'user') {
        formatted.push(`[用户]: ${clipped}`);
      } else {
        const rName = (msg.role_id && rolesMap.get(msg.role_id)) || 'Genie';
        formatted.push(`[${rName}]: ${clipped}`);
      }
    }
    if (formatted.length === 0) return '';

    const header = '[引擎切换交接摘要（仅在被动换班时注入，请无缝续接上方进展）]';
    const maxBodyChars = 3000 - header.length - 2;
    const keptRev: string[] = [];
    let used = 0;
    for (let i = formatted.length - 1; i >= 0; i--) {
      const piece = formatted[i];
      const sep = keptRev.length > 0 ? 2 : 0;
      if (used + sep + piece.length > maxBodyChars) {
        if (keptRev.length === 0 && maxBodyChars > 20) {
          keptRev.push(`${piece.slice(0, maxBodyChars - 1)}…`);
        }
        break;
      }
      keptRev.push(piece);
      used += sep + piece.length;
    }
    if (keptRev.length === 0) return '';
    keptRev.reverse();
    return `${header}\n\n${keptRev.join('\n\n')}`.slice(0, 3000);
  }

  /**
   * Reads the latest compaction or PMO shift-rotation anchor stored on a session
   * so that the very next turn (after externalSessionId is cleared/new) actually
   * receives the handover brief in its model prompt.
   */
  private buildPendingAnchorContext(sessionId: string): string {
    const anchorRow = this.db
      .prepare(
        `SELECT content, metadata FROM messages
         WHERE session_id = ?
           AND sender_type = 'system'
           AND (metadata LIKE '%"compaction_anchor"%' OR metadata LIKE '%"pmo_rotation_anchor"%')
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(sessionId) as { content: string; metadata: string | null } | undefined;
    if (!anchorRow?.content?.trim()) return '';
    let kind = 'compaction_anchor';
    if (anchorRow.metadata) {
      try {
        const parsed = JSON.parse(anchorRow.metadata) as { kind?: string };
        if (parsed.kind) kind = parsed.kind;
      } catch {
        // ignore malformed metadata
      }
    }
    const header =
      kind === 'pmo_rotation_anchor'
        ? '[上一任 PMO 换班交接备忘录（请严格遵守其中的已拍板决策、红线约束与活跃子任务状态无缝接班）]'
        : '[本会话上下文压缩交接锚点（历史 CLI 会话已压缩重置，请严格遵守其中的决策、约束与进展无缝续接）]';
    const body = anchorRow.content.trim().slice(0, 6000);
    return `${header}\n\n${body}`;
  }

  private async generateAgentHandoverSummary(params: {
    session: Session;
    project: Project;
    mode: 'compact' | 'rotate';
  }): Promise<{ text: string | null; source: 'agent' | 'fallback'; engineId?: string; model?: string }> {
    const { session, project, mode } = params;
    const msgRows = this.db
      .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC')
      .all(session.id) as Record<string, unknown>[];
    const allMessages = msgRows.map(mapMessageRow);

    // Find latest prior anchor so repeated compactions remain cumulative without re-feeding ancient chatter
    let lastAnchorIdx = -1;
    for (let i = allMessages.length - 1; i >= 0; i--) {
      const kind = (allMessages[i].metadata as Record<string, unknown> | null)?.kind;
      if (kind === 'compaction_anchor' || kind === 'pmo_rotation_anchor') {
        lastAnchorIdx = i;
        break;
      }
    }
    const priorAnchorText =
      lastAnchorIdx >= 0 ? allMessages[lastAnchorIdx].content.trim().slice(0, 4000) : '';
    const sinceAnchorMsgs = allMessages
      .slice(lastAnchorIdx + 1)
      .filter((m) => m.senderType === 'user' || m.senderType === 'role');

    // Nothing meaningful to summarize on an empty/fresh session
    if (sinceAnchorMsgs.length === 0 && !priorAnchorText) {
      return { text: null, source: 'fallback' };
    }

    const roles = this.listRoles();
    const roleMap = new Map(roles.map((r) => [r.id, r.name]));
    const sessionRole = this.resolveSessionRole(session, roles);

    let resolution: ReturnType<QuotaTracker['resolveEngineForRole']>;
    try {
      resolution = this.quotaTracker.resolveEngineForRole(sessionRole);
    } catch {
      return { text: null, source: 'fallback' };
    }

    const activeGoals = (
      this.db
        .prepare(
          `SELECT * FROM goals WHERE project_id = ? AND status != 'done' ORDER BY sort_order ASC LIMIT 12`
        )
        .all(project.id) as Record<string, unknown>[]
    ).map(mapGoalRow);
    const openIncidents = this.listOpenIncidents(project.id).slice(0, 8);
    const pendingDecisions = this.db
      .prepare(
        `SELECT id, title, summary FROM decisions WHERE project_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 6`
      )
      .all(project.id) as Array<{ id: string; title: string; summary: string }>;
    const activeSubs = this.db
      .prepare(
        `SELECT id, title, role_id, status, goal_id FROM sessions
         WHERE project_id = ? AND pmo_role = 'task_genie' AND archived = 0
         ORDER BY updated_at DESC LIMIT 10`
      )
      .all(project.id) as Array<{
      id: string;
      title: string;
      role_id: string;
      status: string;
      goal_id: string | null;
    }>;

    const stateSnapshot = [
      activeGoals.length > 0
        ? `活跃目标：\n${activeGoals
            .map((g) => `- [${g.track === 'side' ? '支线' : '主线'}/${g.status}] ${g.title} (${g.id})`)
            .join('\n')}`
        : '活跃目标：无',
      activeSubs.length > 0
        ? `活跃子会话：\n${activeSubs
            .map(
              (s) =>
                `- ${s.title} (id=${s.id}, role=${roleMap.get(s.role_id) || s.role_id}, status=${s.status}${s.goal_id ? `, goal=${s.goal_id}` : ''})`
            )
            .join('\n')}`
        : '',
      openIncidents.length > 0
        ? `未闭环异常/阻断：\n${openIncidents
            .map((inc) => `- [${inc.severity}/${inc.category}] ${inc.roleName}：${inc.summary}`)
            .join('\n')}`
        : '',
      pendingDecisions.length > 0
        ? `待拍板决策卡：\n${pendingDecisions
            .map((d) => `- ${d.title} (${d.id})：${d.summary.slice(0, 120)}`)
            .join('\n')}`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    // Build bounded transcript (prioritize newest turns while keeping prior anchor)
    const maxTranscriptChars = 22_000;
    const formattedTurns = sinceAnchorMsgs.map((m) => {
      const speaker =
        m.senderType === 'user'
          ? '用户'
          : (m.roleId && roleMap.get(m.roleId)) || 'Agent';
      const body = m.content.trim();
      const clipped = body.length > 2400 ? `${body.slice(0, 2400)}…（已截断）` : body;
      return `[${speaker}]:\n${clipped}`;
    });
    const keptTurnsRev: string[] = [];
    let usedChars = 0;
    for (let i = formattedTurns.length - 1; i >= 0; i--) {
      const piece = formattedTurns[i];
      if (usedChars + piece.length + 2 > maxTranscriptChars) {
        if (keptTurnsRev.length === 0) {
          keptTurnsRev.push(piece.slice(0, maxTranscriptChars));
        }
        break;
      }
      keptTurnsRev.push(piece);
      usedChars += piece.length + 2;
    }
    keptTurnsRev.reverse();

    const modeGoal =
      mode === 'rotate'
        ? '你即将结束本班次并交接给下一任 PMO 指挥台，请写一份高保真、可直接续跑的《PMO 换班交接备忘录》。'
        : '当前会话即将进行上下文压缩（清空底层 CLI 冗余历史），请写一份高保真、可直接续跑的《上下文压缩交接摘要》。';

    const formatRules = [
      '请严格按以下 5 节输出精炼的中文 Markdown（总字数控制在 400–1600 字，拒绝空话套话）：',
      '**1. 核心目标与当前阶段**（一句话说清当前主线/阶段进度）',
      '**2. 已拍板决策与硬性约束（不可违背）**（重点保留用户明确同意的方案编号/预算/只读红线/禁止事项）',
      '**3. 已验证事实与关键路径/产物**（保留文件路径、commit/release 号、artifact `#art-...`、已确认根因）',
      '**4. 进行中任务与活跃子会话**（保留关键 Goal ID、childSessionId、未闭环异常与待拍板卡）',
      '**5. 下一步行动与未决风险**（明确接手后第一件该做什么，以及需警惕的坑）',
      '',
      '硬性要求：只输出上述 Markdown 摘要正文，不要调用任何工具，不要修改任何文件，不要输出寒暄或多余解释。',
    ].join('\n');

    const systemPrompt = [
      '你是 CoveWorker 的高保真上下文交接专家。',
      '你的唯一任务是提炼可无缝续接的工程交接单，绝对不可丢失用户刚确认的决策、红线约束、具体 ID/路径和未完成动作。',
      '严禁调用工具或执行命令，直接输出纯 Markdown 摘要。',
    ].join('\n');

    const fullPrompt = [
      `[COVE_HANDOVER_SUMMARY] mode=${mode} project=${project.name} session=${session.title}`,
      modeGoal,
      `项目第一性原理：\n${project.firstPrinciples || '（未设置）'}`,
      `当前看板与运行态快照：\n${stateSnapshot}`,
      priorAnchorText ? `上一份交接锚点（需合并保留仍有效的结论与约束）：\n${priorAnchorText}` : '',
      keptTurnsRev.length > 0 ? `本阶段完整对话记录：\n${keptTurnsRev.join('\n\n')}` : '',
      formatRules,
    ]
      .filter(Boolean)
      .join('\n\n');

    const resumedPrompt = [
      `[COVE_HANDOVER_SUMMARY] mode=${mode} project=${project.name} session=${session.title}`,
      modeGoal,
      '请结合你在本会话中的完整记忆（含工具调用发现）与以下最新看板快照完成交接：',
      `当前看板与运行态快照：\n${stateSnapshot}`,
      formatRules,
    ].join('\n\n');

    const preferredWorkerId = resolution.engine.envVars?.COVE_REMOTE_WORKER_ID || 'local-main';
    const worker = this.workerRegistry.pickWorker(resolution.engine.type, preferredWorkerId);
    const timeoutMs = Math.max(
      5_000,
      Number(process.env.COVE_HANDOVER_TIMEOUT_MS || 45_000) || 45_000
    );

    const runOnce = async (useResume: boolean): Promise<string> => {
      const runId = `handover-${randomUUID().slice(0, 8)}`;
      const timer = setTimeout(() => {
        worker.cancel(runId);
      }, timeoutMs);
      timer.unref?.();
      try {
        const res = await worker.execute(
          {
            runId,
            sessionId: session.id,
            projectId: project.id,
            goalId: session.goalId ?? null,
            roleId: sessionRole.id,
            roleSlug: sessionRole.slug,
            engine: resolution.engine,
            model: resolution.model,
            effort: 'low',
            permission: 'read_only',
            permissionPreset: 'read_only',
            cwd: project.repoPath,
            prompt: useResume ? resumedPrompt : fullPrompt,
            systemPrompt,
            resumeSessionId: useResume ? session.externalSessionId : null,
            mcpConfigPath: null,
            mcpHttpUrl: null,
          },
          {
            onHeartbeat: () => {},
            onTextDelta: () => {},
            onTraceStep: () => {},
            onExternalSessionId: () => {},
            onRateLimit: () => {},
          }
        );
        return (res.finalText || '').trim();
      } finally {
        clearTimeout(timer);
      }
    };

    try {
      let summaryText = '';
      if (session.externalSessionId) {
        try {
          summaryText = await runOnce(true);
        } catch {
          summaryText = '';
        }
      }
      if (summaryText.length < 40) {
        summaryText = await runOnce(false);
      }
      if (summaryText.length >= 40) {
        return {
          text: summaryText.slice(0, 5000),
          source: 'agent',
          engineId: resolution.engine.id,
          model: resolution.model,
        };
      }
    } catch (err) {
      console.warn('[CoveWorker PMO] Agent handover summary failed, falling back:', err);
    }

    return { text: null, source: 'fallback' };
  }

  async compactSessionWithAgent(
    sessionId: string,
    options?: { trigger?: 'manual' | 'auto' }
  ): Promise<{ session: Session; summaryMessageId: string; summarySource: 'agent' | 'fallback' }> {
    const trigger = options?.trigger ?? 'manual';
    const session = this.getSessionOrThrow(sessionId);
    if (session.pmoRole === 'archived_readonly') {
      throw new Error('该 PMO 班次已换班归档为只读，无法压缩上下文。');
    }
    if (session.status === 'running') {
      if (trigger === 'auto') {
        return { session, summaryMessageId: '', summarySource: 'fallback' };
      }
      throw new Error('当前会话正在执行中，请等待本轮完成后再压缩上下文。');
    }
    if (this.compactingSessions.has(sessionId)) {
      if (trigger === 'auto') {
        return { session, summaryMessageId: '', summarySource: 'fallback' };
      }
      throw new Error('当前会话正在生成上下文压缩摘要，请稍候。');
    }

    this.compactingSessions.add(sessionId);
    try {
      const project = this.getProjectOrThrow(session.projectId);
      const summary = await this.generateAgentHandoverSummary({
        session,
        project,
        mode: 'compact',
      });
      // Re-verify session did not start running while we were summarizing (for auto-compact)
      const latest = this.getSessionOrThrow(sessionId);
      if (trigger === 'auto' && latest.status === 'running') {
        return { session: latest, summaryMessageId: '', summarySource: summary.source };
      }
      return this.contextManager.compactSession(sessionId, {
        summaryBody: summary.text,
        summarySource: summary.source,
        trigger,
        engineId: summary.engineId,
        model: summary.model,
      });
    } finally {
      this.compactingSessions.delete(sessionId);
    }
  }

  async dispatchRoleTask(params: {
    session: Session;
    project: Project;
    role: Role;
    prompt: string;
    goalId?: string | null;
    modelOverride?: string;
    effortOverride?: string;
    permissionPreset?: 'auto' | 'skip_confirm' | 'read_only';
    resumeSessionId?: string | null;
    externalSessionTargetId?: string | null;
    useWorktree?: boolean;
    forceIsolatedWorktree?: boolean;
    capsuleMode?: 'none' | 'facts_only' | 'full';
    extraContextNote?: string;
    streamToChat?: boolean;
    invokedSkills?: SkillDescriptor[];
    originKind?: TaskRunOriginKind;
    parentSyncRunId?: string | null;
    recoveryAttempt?: number;
    _isFallbackRetry?: boolean;
    _fallbackNotice?: string;
    _triedEngineIds?: string[];
    _retriedFreshThread?: boolean;
  }): Promise<{
    run: TaskRun;
    finalText: string;
    handoffSummary: string;
    trace: CollapsedTrace;
    degradedNotice?: string;
  }> {
    const resolution = this.quotaTracker.resolveEngineForRole(params.role, {
      modelOverride: params.modelOverride,
      effortOverride: params.effortOverride,
    });

    const isWritable =
      params.role.permission !== 'read_only' && params.permissionPreset !== 'read_only';
    const forceNewWorktree = Boolean(params.forceIsolatedWorktree && isWritable);
    const wantsWorktree =
      forceNewWorktree ||
      (isWritable &&
        (params.useWorktree === true ||
          (params.useWorktree !== false && params.role.permission === 'worktree_write')));

    let cwd = params.project.repoPath;
    let worktreeId: string | null = forceNewWorktree ? null : params.session.worktreeId ?? null;
    let resolvedWorktreeActive = false;

    if (!forceNewWorktree && !worktreeId && params.goalId) {
      const goalRow = this.db
        .prepare('SELECT worktree_id FROM goals WHERE id = ?')
        .get(params.goalId) as { worktree_id: string | null } | undefined;
      if (goalRow?.worktree_id) {
        worktreeId = goalRow.worktree_id;
      }
    }

    if (wantsWorktree) {
      let resolvedActive = false;
      if (!forceNewWorktree && worktreeId) {
        const wtRow = this.db
          .prepare(`SELECT * FROM worktrees WHERE id = ? AND status = 'active'`)
          .get(worktreeId) as Record<string, unknown> | undefined;
        if (wtRow) {
          const wt = mapWorktreeRow(wtRow);
          if (fs.existsSync(wt.path)) {
            cwd = wt.path;
            resolvedActive = true;
            resolvedWorktreeActive = true;
          }
        }
      }
      if (
        !resolvedActive &&
        (await isGitRepo(params.project.repoPath)) &&
        (await hasHeadCommit(params.project.repoPath))
      ) {
        const wt = await this.writeLock.withLock(`git-wt:${params.project.id}`, () =>
          createWorktree({
            db: this.db,
            worktreeRoot: this.paths.worktreeRoot,
            projectId: params.project.id,
            repoPath: params.project.repoPath,
            goalId: params.goalId,
            baseBranch: params.project.defaultBranch,
          })
        );
        worktreeId = wt.id;
        cwd = wt.path;
        resolvedWorktreeActive = true;
      }

      if (worktreeId && resolvedWorktreeActive) {
        const targetSessId = params.externalSessionTargetId || params.session.id;
        this.db
          .prepare('UPDATE sessions SET worktree_id = ?, updated_at = ? WHERE id = ?')
          .run(worktreeId, Date.now(), targetSessId);
        if (params.goalId && !forceNewWorktree) {
          this.db
            .prepare('UPDATE sessions SET worktree_id = ? WHERE goal_id = ? AND worktree_id IS NULL')
            .run(worktreeId, params.goalId);
        }
      }
    } else if (worktreeId && !isWritable) {
      const wtRow = this.db
        .prepare(`SELECT * FROM worktrees WHERE id = ? AND status = 'active'`)
        .get(worktreeId) as Record<string, unknown> | undefined;
      if (wtRow) {
        const wt = mapWorktreeRow(wtRow);
        if (fs.existsSync(wt.path)) {
          cwd = wt.path;
          resolvedWorktreeActive = true;
        }
      }
    }

    const effectivePermission: RolePermission = isWritable ? params.role.permission : 'read_only';
    const skipPrimaryMainCwdLock =
      params.session.pmoRole === 'primary' && !resolvedWorktreeActive;
    const promptWorktreeLockPath =
      isWritable && !resolvedWorktreeActive && !skipPrimaryMainCwdLock
        ? this.resolveUniquePromptWorktreePath(params.project.repoPath, params.prompt)
        : null;
    const basePhysicalLockKey =
      !isWritable || skipPrimaryMainCwdLock
        ? null
        : resolvedWorktreeActive && worktreeId
          ? `wt:${worktreeId}`
          : promptWorktreeLockPath
            ? `cwd:${promptWorktreeLockPath}`
            : `cwd:${path.resolve(cwd)}`;
    const parentHeldLockKey = params.parentSyncRunId
      ? this.activeRunLockKeys.get(params.parentSyncRunId)
      : undefined;
    const physicalLockKey =
      basePhysicalLockKey && parentHeldLockKey && parentHeldLockKey === basePhysicalLockKey
        ? `sub:${params.parentSyncRunId}:${basePhysicalLockKey}`
        : basePhysicalLockKey;
    const preAllocatedRunId = `run-${randomUUID().slice(0, 10)}`;

    type DispatchOutcome =
      | {
          retryFallback: false;
          retryFreshThread: false;
          result: {
            run: TaskRun;
            finalText: string;
            handoffSummary: string;
            trace: CollapsedTrace;
            degradedNotice?: string;
          };
        }
      | {
          retryFallback: true;
          retryFreshThread: false;
          failedEngineName: string;
          reason: string;
          originalError: unknown;
        }
      | {
          retryFallback: false;
          retryFreshThread: true;
          reason: string;
          originalError: unknown;
        };

    const executeLockedOrParallel = async (
      writeLease: { key: string; holderRunId: string; fencingToken: number; signal: AbortSignal } | null
    ): Promise<DispatchOutcome> => {
    if (basePhysicalLockKey) {
      this.activeRunLockKeys.set(preAllocatedRunId, basePhysicalLockKey);
    }

    const preferredWorkerId = resolution.engine.envVars?.COVE_REMOTE_WORKER_ID || 'local-main';
    const worker = this.workerRegistry.pickWorker(resolution.engine.type, preferredWorkerId);
    const runId = preAllocatedRunId;
    const now = Date.now();

    this.db
      .prepare(
        `INSERT INTO task_runs (
          id, session_id, project_id, goal_id, role_id, worker_node_id,
          engine_id, model, worktree_id, status, origin_kind, recovery_attempt, started_at, last_heartbeat_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?)`
      )
      .run(
        runId,
        params.session.id,
        params.project.id,
        params.goalId ?? null,
        params.role.id,
        worker.id,
        resolution.engine.id,
        resolution.model,
        worktreeId,
        params.originKind ?? 'chat',
        params.recoveryAttempt ?? 0,
        now,
        now
      );

    if (params.goalId) {
      this.db
        .prepare(
          `UPDATE goals SET active_run_id = ?, assigned_role_id = COALESCE(assigned_role_id, ?), runtime_health = 'active', last_heartbeat_at = ?, updated_at = ? WHERE id = ?`
        )
        .run(runId, params.role.id, now, now, params.goalId);
      const goalRow = this.db
        .prepare('SELECT * FROM goals WHERE id = ?')
        .get(params.goalId) as Record<string, unknown> | undefined;
      if (goalRow) {
        this.broadcast?.({
          type: 'board:updated',
          payload: { projectId: params.project.id, goal: mapGoalRow(goalRow) },
        });
      }
    }

    const runRowInitial = this.db
      .prepare('SELECT * FROM task_runs WHERE id = ?')
      .get(runId) as Record<string, unknown>;
    this.broadcast?.({
      type: 'run:status',
      payload: { run: mapTaskRunRow(runRowInitial) },
    });

    const mcpConfigPath: string | null = null;
    const mcpQuery = new URLSearchParams({
      projectId: params.project.id,
      sessionId: params.session.id,
      spawnDepth: String(params.session.spawnDepth ?? 0),
      ...(params.goalId ? { goalId: params.goalId } : {}),
    });
    const activePort = this.resolveDaemonPort();
    const mcpHttpUrl = `http://127.0.0.1:${activePort}/mcp?${mcpQuery.toString()}`;
    const mcpEnv: Record<string, string> = {
      COVE_DAEMON_URL: `http://127.0.0.1:${activePort}`,
      COVE_PROJECT_ID: params.project.id,
      COVE_SESSION_ID: params.session.id,
      COVE_SPAWN_DEPTH: String(params.session.spawnDepth ?? 0),
      ...(params.goalId ? { COVE_GOAL_ID: params.goalId } : {}),
    };

    const traceSteps: TraceStep[] = [];
    if (resolution.degraded && resolution.reason) {
      traceSteps.push({
        id: randomUUID().slice(0, 8),
        kind: 'warning',
        label: '已自动降级接力',
        detail: resolution.reason,
        timestamp: Date.now(),
      });
    }

    const skillScan = scanSkills(params.project.repoPath, {
      policyMap: getSkillPolicyMap(this.db),
    });
    const extraSkillNames =
      params.session.pmoRole === 'task_overview' ? ['cove-task-orchestrator'] : [];
    const { allBoundSkills: boundSkills } = resolveEffectiveSkillsForRole(
      skillScan.skills,
      params.role.skillNames ?? [],
      extraSkillNames
    );

    const capsuleMode = params.capsuleMode ?? 'facts_only';
    const capsule =
      params.goalId && capsuleMode !== 'none'
        ? this.getTaskCapsule(params.goalId, capsuleMode === 'full' ? 'full' : 'facts_only')
        : null;
    const capsuleParts: string[] = [];
    if (capsule) {
      if (capsule.factsLayer.trim()) {
        capsuleParts.push(`[Task Context Capsule · 事实层]\n${capsule.factsLayer.trim()}`);
      }
      if (capsule.fileMap.length > 0) {
        capsuleParts.push(`已定位关键文件：${capsule.fileMap.join(', ')}`);
      }
      if (capsule.verifiedCommands.length > 0) {
        capsuleParts.push(`已验证命令：${capsule.verifiedCommands.join(' ; ')}`);
      }
      if (capsuleMode === 'full' && capsule.handoffLayer.trim()) {
        capsuleParts.push(`[Task Context Capsule · 交接草稿层]\n${capsule.handoffLayer.trim()}`);
      }
    }
    let subagentRosterNote = '';
    let leadProgressNote = '';
    if (params.session.pmoRole === 'task_overview' && params.goalId) {
      const gRow = this.db
        .prepare('SELECT * FROM goals WHERE id = ?')
        .get(params.goalId) as Record<string, unknown> | undefined;
      if (gRow) {
        const g = mapGoalRow(gRow);
        const allRoles = this.listRoles();
        const roleLabel = (rid?: string | null) => {
          if (!rid) return '未指定';
          const r = allRoles.find((x) => x.id === rid);
          return r ? `${r.name}(${r.slug})` : rid;
        };
        const stages = g.stageAssignments || {};
        const stageSummary = [
          `plan=${roleLabel(stages.plan)}`,
          `develop=${roleLabel(stages.develop)}`,
          `test=${roleLabel(stages.test)}`,
          `accept=${roleLabel(stages.accept)}`,
        ].join(' | ');
        leadProgressNote = [
          `[当前任务] 「${g.title}」(${g.id}) | 状态：${g.status} | 赛道：${g.track} | 验收：${g.acceptanceMode}`,
          g.staleStages?.length ? `⚠️ 待复测阶段：${g.staleStages.join(', ')}` : '',
          `预设协同：${stageSummary}`,
          `按需工具：查全局看板用 board_read、查沉淀事实用 context_read、派专才用 subagent_spawn/subagent_send、更新进度用 goal_upsert(goalId="${g.id}")、遇阻断立即调 pmo_report(severity="blocker")。`,
        ]
          .filter(Boolean)
          .join('\n');
      }

      const activeSubs = this.db
        .prepare(
          `SELECT id, title, role_id, status, worktree_id FROM sessions
           WHERE goal_id = ? AND pmo_role = 'task_genie' AND archived = 0
           ORDER BY updated_at DESC`
        )
        .all(params.goalId) as Array<{
        id: string;
        title: string;
        role_id: string;
        status: string;
        worktree_id: string | null;
      }>;
      if (activeSubs.length > 0) {
        const lines = activeSubs.map((sub) => {
          const lastMsg = this.db
            .prepare(
              `SELECT content FROM messages WHERE session_id = ? AND sender_type = 'role' ORDER BY created_at DESC LIMIT 1`
            )
            .get(sub.id) as { content: string } | undefined;
          const summary = lastMsg?.content
            ? `｜最近汇报: ${lastMsg.content.replace(/\s+/g, ' ').trim().slice(0, 90)}`
            : '';
          return `- ${sub.title} (childSessionId=${sub.id}, roleId=${sub.role_id}, status=${sub.status}${sub.worktree_id ? `, worktree=${sub.worktree_id}` : ''})${summary}`;
        });
        subagentRosterNote = `[当前任务活跃 Subagents 花名册（可直接用 subagent_send(childSessionId, ...) 追问或接管）]\n${lines.join('\n')}`;
      }
    } else if (params.session.pmoRole === 'primary') {
      const activePrimarySubs = this.db
        .prepare(
          `SELECT id, title, role_id, goal_id, status, worktree_id FROM sessions
           WHERE parent_session_id = ? AND pmo_role = 'task_genie' AND archived = 0
           ORDER BY updated_at DESC LIMIT 8`
        )
        .all(params.session.id) as Array<{
        id: string;
        title: string;
        role_id: string;
        goal_id: string | null;
        status: string;
        worktree_id: string | null;
      }>;
      if (activePrimarySubs.length > 0) {
        const lines = activePrimarySubs.map((sub) => {
          return `- ${sub.title} (childSessionId=${sub.id}, roleId=${sub.role_id}${sub.goal_id ? `, goalId=${sub.goal_id}` : ''}, status=${sub.status}${sub.worktree_id ? `, worktree=${sub.worktree_id}` : ''})`;
        });
        subagentRosterNote = `[近期派生子会话索引（按需用 subagent_read(childSessionId) 读完整输出，或用 subagent_send 追问）]\n${lines.join('\n')}`;
      }
    }

    let dirtyWorkspaceNote = '';
    if (cwd !== params.project.repoPath) {
      const dirtyEntries = await getDirtyWorkspaceSummary(params.project.repoPath, 15);
      if (dirtyEntries.length > 0) {
        dirtyWorkspaceNote = [
          `[主工作区未提交/未跟踪文件提示]`,
          `当前执行目录为基于已提交 HEAD 检出的隔离 Worktree（${cwd}），不包含主工作区（${params.project.repoPath}）中以下未提交/未跟踪文件：`,
          ...dirtyEntries.map((line) => `- ${line}`),
          '若任务明确要求读取或审阅上述未提交文件，请注意当前隔离工作树内不存在它们，需上报或改用主工作区路径只读核对。',
        ].join('\n');
      }
    }

    const targetSessIdForResume = params.externalSessionTargetId || params.session.id;
    const lastCompletedRun = this.db
      .prepare(
        `SELECT engine_id FROM task_runs
         WHERE (session_id = ? OR (session_id = ? AND role_id = ?)) AND status = 'completed'
         ORDER BY started_at DESC LIMIT 1`
      )
      .get(targetSessIdForResume, params.session.id, params.role.id) as
      | { engine_id: string }
      | undefined;
    const switchedEngineMidSession = Boolean(
      lastCompletedRun && lastCompletedRun.engine_id !== resolution.engine.id
    );

    const passiveHandoverNote =
      switchedEngineMidSession || params._isFallbackRetry
        ? this.buildPassiveHandoverSummary(targetSessIdForResume)
        : '';

    const pendingAnchorNote =
      !params.resumeSessionId || switchedEngineMidSession
        ? this.buildPendingAnchorContext(targetSessIdForResume)
        : '';

    const isColdStartTurn = !params.resumeSessionId || switchedEngineMidSession;
    const isCoordinatorTurn = params.role.isCoordinator || params.session.pmoRole === 'primary';
    const domainMemoryNote =
      isColdStartTurn && capsuleMode !== 'none' && params.session.pmoRole !== 'side_ask'
        ? buildDomainMemoryPromptBlock(this.db, {
            projectId: params.project.id,
            roleSlug: params.role.slug,
            isCoordinator: isCoordinatorTurn,
            cwd,
          })
        : '';

    const rsiPolicyNote =
      isCoordinatorTurn && params.session.pmoRole !== 'side_ask'
        ? buildRsiPromptBlock(this.db, params.project.id)
        : '';

    const controlContextLine = `[CoveWorker 调度上下文] projectId=${params.project.id}, sessionId=${params.session.id}${params.goalId ? `, goalId=${params.goalId}` : ''}, spawnDepth=${params.session.spawnDepth ?? 0}`;
    const extraContextNote = [
      controlContextLine,
      rsiPolicyNote,
      domainMemoryNote,
      leadProgressNote,
      ...capsuleParts,
      subagentRosterNote,
      dirtyWorkspaceNote,
      pendingAnchorNote,
      passiveHandoverNote,
      params.extraContextNote || '',
    ]
      .filter(Boolean)
      .join('\n\n');

    const effectiveSystemPrompt = buildEffectiveSystemPrompt({
      role: params.role,
      project: params.project,
      boundSkills,
      invokedSkills: params.invokedSkills,
      ruleFiles: skillScan.ruleFiles,
      extraContextNote,
    });

    let effectiveResumeSessionId = params.resumeSessionId ?? null;
    if (effectiveResumeSessionId && switchedEngineMidSession) {
      effectiveResumeSessionId = null;
    }

    const isLoopTick = params.prompt.trimStart().startsWith('[定时巡检 #');
    const allowedTools = resolveAllowedMcpTools({
      permission: effectivePermission,
      isCoordinator: params.role.isCoordinator,
      pmoRole: params.session.pmoRole,
      roleSlug: params.role.slug,
      explicitSkillNames: params.role.skillNames ?? [],
      invokedSkillNames: (params.invokedSkills ?? []).map((s) => s.name),
      prompt: params.prompt,
      originKind: params.originKind,
    });

    const mcpToken = this.runTokens.issue({
      projectId: params.project.id,
      sessionId: params.session.id,
      goalId: params.goalId,
      permission: effectivePermission,
      spawnDepth: params.session.spawnDepth ?? 0,
      allowedTools,
      parentWriteLockKey: writeLease?.key ?? physicalLockKey,
      isLoopTick,
    });
    let rateLimitDetected = false;

    try {
      const result = await worker.execute(
        {
          runId,
          sessionId: params.session.id,
          projectId: params.project.id,
          goalId: params.goalId,
          worktreeId: resolvedWorktreeActive ? worktreeId : null,
          writeLease,
          roleId: params.role.id,
          roleSlug: params.role.slug,
          engine: resolution.engine,
          model: resolution.model,
          effort: resolution.effort,
          permission: effectivePermission,
          permissionPreset: params.permissionPreset,
          cwd,
          prompt: params.prompt,
          systemPrompt: effectiveSystemPrompt,
          resumeSessionId: effectiveResumeSessionId,
          mcpConfigPath,
          mcpHttpUrl: `${mcpHttpUrl}&mcpToken=${encodeURIComponent(mcpToken)}`,
          mcpEnv,
        },
        {
          onHeartbeat: () => this.heartbeatWatchdog.recordHeartbeat(runId),
          onTextDelta: (delta) => {
            if (params.streamToChat !== false) {
              this.broadcast?.({
                type: 'run:delta',
                payload: {
                  runId,
                  sessionId: params.session.id,
                  projectId: params.project.id,
                  goalId: params.goalId,
                  roleId: params.role.id,
                  delta,
                },
              });
            }
          },
          onTraceStep: (step) => {
            traceSteps.push(step);
            this.broadcast?.({
              type: 'run:trace',
              payload: {
                runId,
                sessionId: params.session.id,
                projectId: params.project.id,
                goalId: params.goalId,
                roleId: params.role.id,
                step,
              },
            });
          },
          onPlanUpdate: (items) => {
            this.broadcast?.({
              type: 'run:plan',
              payload: {
                runId,
                sessionId: params.session.id,
                projectId: params.project.id,
                goalId: params.goalId,
                items,
              },
            });
          },
          onExternalSessionId: (extId) => {
            const targetSessId = params.externalSessionTargetId || params.session.id;
            if (
              params.externalSessionTargetId ||
              params.role.isCoordinator ||
              params.session.roleId === params.role.id
            ) {
              this.db
                .prepare('UPDATE sessions SET external_session_id = ?, updated_at = ? WHERE id = ?')
                .run(extId, Date.now(), targetSessId);
            }
          },
          onRateLimit: (engineId, message, cooldownMs) => {
            rateLimitDetected = true;
            this.quotaTracker.markRateLimited(engineId, cooldownMs, message);
          },
        }
      );

      const finishedAt = Date.now();
      this.db
        .prepare(
          `UPDATE task_runs
           SET status = 'completed', finished_at = ?, last_heartbeat_at = ?,
               token_input = ?, token_output = ?, handoff_summary = ?
           WHERE id = ?`
        )
        .run(
          finishedAt,
          finishedAt,
          result.inputTokens,
          result.outputTokens,
          result.handoffSummary,
          runId
        );

      this.quotaTracker.clearQuotaStreak(resolution.engine.id);
      this.quotaTracker.recordUsage(
        resolution.engine.id,
        runId,
        params.role.id,
        resolution.model,
        result.inputTokens,
        result.outputTokens
      );
      this.contextManager.addSessionTokens(
        params.session.id,
        result.inputTokens + result.outputTokens
      );

      if (params.goalId) {
        this.db
          .prepare(
            `UPDATE goals SET active_run_id = NULL, runtime_health = 'idle', last_heartbeat_at = ?, updated_at = ? WHERE id = ?`
          )
          .run(finishedAt, finishedAt, params.goalId);
        const goalRow = this.db
          .prepare('SELECT * FROM goals WHERE id = ?')
          .get(params.goalId) as Record<string, unknown> | undefined;
        if (goalRow) {
          this.broadcast?.({
            type: 'board:updated',
            payload: { projectId: params.project.id, goal: mapGoalRow(goalRow) },
          });
        }
      }

      const doneRow = this.db
        .prepare('SELECT * FROM task_runs WHERE id = ?')
        .get(runId) as Record<string, unknown>;
      const doneRun = mapTaskRunRow(doneRow);
      this.broadcast?.({ type: 'run:status', payload: { run: doneRun } });

      const combinedNotice = [
        params._fallbackNotice,
        resolution.degraded ? resolution.reason : undefined,
      ]
        .filter(Boolean)
        .join('；');

      return {
        retryFallback: false as const,
        retryFreshThread: false as const,
        result: {
          run: doneRun,
          finalText: result.finalText,
          handoffSummary: result.handoffSummary,
          trace: {
            durationMs: finishedAt - now,
            steps: [...traceSteps, ...result.steps],
            artifactIds: result.artifactIds,
          },
          degradedNotice: combinedNotice || undefined,
        },
      };
    } catch (err) {
      const finishedAt = Date.now();
      const errMsg = err instanceof Error ? err.message : String(err);
      const isCancelled = /aborted/i.test(errMsg);
      const rlCheck = detectRateLimitMessage(errMsg);
      const isRateLimited = !isCancelled && (rateLimitDetected || rlCheck.matched);
      if (isRateLimited && !rateLimitDetected) {
        this.quotaTracker.markRateLimited(
          resolution.engine.id,
          rlCheck.cooldownMs || 30 * 60 * 1000,
          errMsg
        );
      }

      this.db
        .prepare(
          `UPDATE task_runs SET status = ?, finished_at = ?, error = ? WHERE id = ?`
        )
        .run(isCancelled ? 'cancelled' : 'failed', finishedAt, errMsg, runId);

      if (params.goalId) {
        this.db
          .prepare(
            `UPDATE goals SET active_run_id = NULL, runtime_health = 'idle', updated_at = ? WHERE id = ?`
          )
          .run(finishedAt, params.goalId);
      }

      const failRow = this.db
        .prepare('SELECT * FROM task_runs WHERE id = ?')
        .get(runId) as Record<string, unknown>;
      this.broadcast?.({ type: 'run:status', payload: { run: mapTaskRunRow(failRow) } });

      const triedEngines = new Set([...(params._triedEngineIds ?? []), resolution.engine.id]);
      const maxFallbackHops = 5;
      if (isRateLimited && triedEngines.size <= maxFallbackHops) {
        return {
          retryFallback: true as const,
          retryFreshThread: false as const,
          failedEngineName: resolution.engine.name,
          reason: errMsg,
          originalError: err,
        };
      }

      const isResumeThreadBroken =
        !isCancelled &&
        Boolean(effectiveResumeSessionId) &&
        !params._retriedFreshThread &&
        /thread[-_\s]?store\s+conflict|failed to acquire.*lock|session.*not\s+found|thread.*not\s+found|no\s+rollout\s+found|thread\/resume\s+failed|conversation[^\n]*not\s+found|no\s+recorded\s+session|could not resume|invalid.*session.*id/i.test(
          errMsg
        );
      if (isResumeThreadBroken) {
        this.db
          .prepare('UPDATE sessions SET external_session_id = NULL, updated_at = ? WHERE id = ?')
          .run(finishedAt, targetSessIdForResume);
        return {
          retryFallback: false as const,
          retryFreshThread: true as const,
          reason: errMsg,
          originalError: err,
        };
      }
      throw err;
    } finally {
      this.activeRunLockKeys.delete(runId);
      this.runTokens.revoke(mcpToken);
    }
    };

    const outcome = physicalLockKey
      ? await this.writeLock.withLock(physicalLockKey, executeLockedOrParallel, {
          holderRunId: preAllocatedRunId,
        })
      : await executeLockedOrParallel(null);

    if (outcome.retryFallback) {
      const nextTried = [...(params._triedEngineIds ?? []), resolution.engine.id];
      const nextRes = this.quotaTracker.resolveEngineForRole(params.role, {
        modelOverride: params.modelOverride,
        effortOverride: params.effortOverride,
      });
      if (
        !nextTried.includes(nextRes.engine.id) &&
        nextRes.engine.healthStatus === 'ok'
      ) {
        const stepNotice = `引擎 ${outcome.failedEngineName} 触发限流/配额冷却，已自动由 ${nextRes.engine.name} 接手继续`;
        const notice = params._fallbackNotice
          ? `${params._fallbackNotice}；${stepNotice}`
          : stepNotice;
        return this.dispatchRoleTask({
          ...params,
          resumeSessionId: null,
          _isFallbackRetry: true,
          _fallbackNotice: notice,
          _triedEngineIds: nextTried,
        });
      }
      throw outcome.originalError;
    }

    if (outcome.retryFreshThread) {
      const notice = '旧底层线程锁冲突或已失效，已在当前会话自动切入新线程并携带历史摘要续跑';
      return this.dispatchRoleTask({
        ...params,
        resumeSessionId: null,
        _isFallbackRetry: true,
        _retriedFreshThread: true,
        _fallbackNotice: params._fallbackNotice
          ? `${params._fallbackNotice}；${notice}`
          : notice,
      });
    }

    return outcome.result;
  }

  private saveRoleReplyMessage(params: {
    sessionId: string;
    roleId: string;
    content: string;
    collapsedTrace?: CollapsedTrace | null;
    metadata?: Record<string, unknown> | null;
  }): ChatMessage | null {
    const pendingDecisionIds = this.pendingDecisionsBySession.get(params.sessionId) ?? [];
    this.pendingDecisionsBySession.delete(params.sessionId);

    const trimmed = params.content.trim();
    const firstDecisionId =
      (params.metadata?.decisionId as string | undefined) || pendingDecisionIds[0];
    const mergedMeta: Record<string, unknown> = {
      ...(params.metadata || {}),
      ...(firstDecisionId ? { decisionId: firstDecisionId } : {}),
      ...(pendingDecisionIds.length > 0 ? { decisionIds: pendingDecisionIds } : {}),
    };

    if (!trimmed) {
      if (firstDecisionId) {
        return this.insertMessage({
          sessionId: params.sessionId,
          senderType: 'role',
          roleId: params.roleId,
          content: '📋 已生成决策卡（见下方卡片），请拍板确认后我再继续执行。',
          collapsedTrace: params.collapsedTrace ?? null,
          metadata: mergedMeta,
        });
      }
      this.insertMessage({
        sessionId: params.sessionId,
        senderType: 'system',
        content: '⚠️ 本轮调用未返回有效文本输出，可重新发送或切换模型重试。',
        collapsedTrace: params.collapsedTrace ?? null,
        metadata: { kind: 'empty_reply_notice', roleId: params.roleId },
      });
      return null;
    }

    return this.insertMessage({
      sessionId: params.sessionId,
      senderType: 'role',
      roleId: params.roleId,
      content: params.content,
      collapsedTrace: params.collapsedTrace ?? null,
      metadata: Object.keys(mergedMeta).length > 0 ? mergedMeta : null,
    });
  }

  private insertMessage(params: {
    sessionId: string;
    senderType: ChatMessage['senderType'];
    roleId?: string | null;
    content: string;
    collapsedTrace?: CollapsedTrace | null;
    mentions?: string[];
    metadata?: Record<string, unknown> | null;
  }): ChatMessage {
    const finalContent = params.content;
    const finalMetadata = params.metadata ? { ...params.metadata } : null;

    const id = `msg-${randomUUID().slice(0, 10)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO messages (id, session_id, sender_type, role_id, content, collapsed_trace, mentions, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        params.sessionId,
        params.senderType,
        params.roleId ?? null,
        finalContent,
        params.collapsedTrace ? JSON.stringify(params.collapsedTrace) : null,
        JSON.stringify(params.mentions ?? []),
        finalMetadata ? JSON.stringify(finalMetadata) : null,
        now
      );

    this.db
      .prepare('UPDATE sessions SET updated_at = ? WHERE id = ?')
      .run(now, params.sessionId);

    this.broadcast?.({
      type: 'message:created',
      payload: { sessionId: params.sessionId, messageId: id },
    });

    const row = this.db
      .prepare('SELECT * FROM messages WHERE id = ?')
      .get(id) as Record<string, unknown>;
    return mapMessageRow(row);
  }

  getPrimaryPmoSession(projectId: string): Session | null {
    const row = this.db
      .prepare(
        `SELECT * FROM sessions WHERE project_id = ? AND pmo_role = 'primary' ORDER BY updated_at DESC LIMIT 1`
      )
      .get(projectId) as Record<string, unknown> | undefined;
    return row ? mapSessionRow(row) : null;
  }

  listSessionReports(sessionId: string, limit = 50): SessionReport[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM session_reports
         WHERE target_session_id = ?
         ORDER BY CASE WHEN status = 'unread' THEN 0 ELSE 1 END ASC, created_at DESC
         LIMIT ?`
      )
      .all(sessionId, limit) as Record<string, unknown>[];
    return rows.map(mapSessionReportRow);
  }

  listUnreadSessionReports(sessionId: string, limit = 20): SessionReport[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM session_reports
         WHERE target_session_id = ? AND status = 'unread'
         ORDER BY created_at ASC
         LIMIT ?`
      )
      .all(sessionId, limit) as Record<string, unknown>[];
    return rows.map(mapSessionReportRow);
  }

  getUnreadReportCountsByProject(projectId: string): Record<string, number> {
    const rows = this.db
      .prepare(
        `SELECT r.target_session_id, COUNT(*) as c
         FROM session_reports r
         JOIN sessions s ON s.id = r.target_session_id
         WHERE r.project_id = ?
           AND r.status = 'unread'
           AND s.archived = 0
           AND (
             s.pmo_role != 'task_overview'
             OR EXISTS (
               SELECT 1 FROM messages m
               WHERE m.session_id = s.id AND m.sender_type IN ('user', 'role')
             )
             OR EXISTS (
               SELECT 1 FROM task_runs tr WHERE tr.session_id = s.id
             )
           )
         GROUP BY r.target_session_id`
      )
      .all(projectId) as Array<{ target_session_id: string; c: number }>;
    const out: Record<string, number> = {};
    for (const r of rows) {
      out[r.target_session_id] = Number(r.c ?? 0);
    }
    return out;
  }

  private broadcastSessionReports(projectId: string, sessionId: string): void {
    const reports = this.listSessionReports(sessionId, 50);
    const unreadCount = reports.filter((r) => r.status === 'unread').length;
    this.broadcast?.({
      type: 'session:reports',
      payload: { sessionId, reports, unreadCount },
    });
    this.broadcast?.({
      type: 'board:updated',
      payload: { projectId },
    });
  }

  createSessionReport(input: {
    projectId: string;
    targetSessionId: string;
    sourceSessionId?: string | null;
    goalId?: string | null;
    incidentId?: string | null;
    roleId?: string | null;
    roleName: string;
    kind: SessionReportKind;
    title: string;
    summary: string;
    detail?: string | null;
  }): SessionReport {
    const id = `rep-${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const cleanTitle = input.title.replace(/\s+/g, ' ').trim().slice(0, 180) || input.roleName;
    const cleanSummary = input.summary.replace(/\s+/g, ' ').trim().slice(0, 420) || cleanTitle;
    const cleanDetail = input.detail ? input.detail.trim().slice(0, 4000) : null;
    this.db
      .prepare(
        `INSERT INTO session_reports (
          id, project_id, target_session_id, source_session_id, goal_id, incident_id,
          role_id, role_name, kind, title, summary, detail, status, consumed_by_message_id,
          created_at, read_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unread', NULL, ?, NULL)`
      )
      .run(
        id,
        input.projectId,
        input.targetSessionId,
        input.sourceSessionId ?? null,
        input.goalId ?? null,
        input.incidentId ?? null,
        input.roleId ?? null,
        input.roleName,
        input.kind,
        cleanTitle,
        cleanSummary,
        cleanDetail,
        now
      );
    const created = mapSessionReportRow(
      this.db.prepare('SELECT * FROM session_reports WHERE id = ?').get(id) as Record<
        string,
        unknown
      >
    );
    this.broadcastSessionReports(input.projectId, input.targetSessionId);
    return created;
  }

  markSessionReportsRead(
    projectId: string,
    targetSessionId: string,
    reportIds: string[],
    consumedByMessageId?: string | null
  ): void {
    if (reportIds.length === 0) return;
    const now = Date.now();
    const stmt = this.db.prepare(
      `UPDATE session_reports
       SET status = 'read',
           read_at = COALESCE(read_at, ?),
           consumed_by_message_id = COALESCE(consumed_by_message_id, ?)
       WHERE id = ? AND target_session_id = ? AND status = 'unread'`
    );
    let changed = 0;
    for (const rid of reportIds) {
      const res = stmt.run(now, consumedByMessageId ?? null, rid, targetSessionId);
      changed += Number(res.changes ?? 0);
    }
    if (changed > 0) {
      this.broadcastSessionReports(projectId, targetSessionId);
    }
  }

  private buildConsumedReportRefs(reports: SessionReport[]): ConsumedReportRef[] {
    return reports.map((r) => ({
      id: r.id,
      roleName: r.roleName,
      kind: r.kind,
      title: r.title,
      summary: r.summary,
      sourceSessionId: r.sourceSessionId ?? null,
      goalId: r.goalId ?? null,
    }));
  }

  private buildUnreadReportsPromptSection(
    reports: SessionReport[],
    options?: { excludeIncidentIds?: Set<string>; excludeSourceSessionIds?: Set<string> }
  ): string {
    const filtered = reports.filter((r) => {
      if (r.incidentId && options?.excludeIncidentIds?.has(r.incidentId)) return false;
      if (r.sourceSessionId && options?.excludeSourceSessionIds?.has(r.sourceSessionId)) return false;
      return true;
    });
    if (filtered.length === 0) return '';
    const kindLabel = (k: SessionReportKind) =>
      k === 'blocker' ? '阻断' : k === 'error' ? '失败' : k === 'completion' ? '已完成' : '同步';
    const lines = filtered.slice(0, 12).map((r) => {
      const scope = [
        r.goalId ? `goalId=${r.goalId}` : '',
        r.sourceSessionId ? `sessionId=${r.sourceSessionId}` : '',
      ]
        .filter(Boolean)
        .join(', ');
      return `- [${kindLabel(r.kind)}] ${r.roleName}${scope ? ` (${scope})` : ''}：${r.summary.slice(0, 200)}`;
    });
    return `[未读子 Agent / 任务汇报（本轮首次同步给你；按需调用 subagent_read / context_read 查看完整详情）]\n${lines.join('\n')}`;
  }

  notifyPrimaryPmo(
    projectId: string,
    text: string,
    metadata?: Record<string, unknown>
  ): SessionReport | null {
    const primary = this.getPrimaryPmoSession(projectId);
    if (!primary) return null;
    const cleaned = text.replace(/^(?:✅|⚠️|⚠|🚨|🔄|🌿|ℹ️|ℹ)\s*/u, '').trim();
    const firstLine = cleaned.split('\n')[0] || cleaned;
    const event = typeof metadata?.event === 'string' ? metadata.event : '';
    const kind: SessionReportKind =
      event.includes('completed')
        ? 'completion'
        : event.includes('conflict') || event.includes('error') || event.includes('failed')
          ? 'error'
          : 'info';
    const roleName =
      typeof metadata?.roleName === 'string' && metadata.roleName.trim()
        ? metadata.roleName.trim()
        : (() => {
            const m = firstLine.match(/\*\*([^*]{1,40})\*\*/);
            return m ? m[1].trim() : '系统同步';
          })();
    const plainFirstLine = firstLine.replace(/\*\*/g, '').replace(/`/g, '').trim();
    const restDetail = cleaned.includes('\n')
      ? cleaned.slice(cleaned.indexOf('\n') + 1).trim()
      : cleaned.length > 260
        ? cleaned
        : null;
    return this.createSessionReport({
      projectId,
      targetSessionId: primary.id,
      sourceSessionId: typeof metadata?.sourceSessionId === 'string' ? metadata.sourceSessionId : null,
      goalId: typeof metadata?.goalId === 'string' ? metadata.goalId : null,
      roleId: typeof metadata?.roleId === 'string' ? metadata.roleId : null,
      roleName,
      kind,
      title: plainFirstLine.slice(0, 140),
      summary: plainFirstLine.slice(0, 360),
      detail: restDetail,
    });
  }

  listOpenIncidents(projectId: string): PmoIncident[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM pmo_incidents WHERE project_id = ? AND status = 'open' ORDER BY created_at DESC LIMIT 20`
      )
      .all(projectId) as Record<string, unknown>[];
    return rows.map(mapPmoIncidentRow);
  }

  listIncidents(projectId: string, limit = 50): PmoIncident[] {
    const rows = this.db
      .prepare(`SELECT * FROM pmo_incidents WHERE project_id = ? ORDER BY created_at DESC LIMIT ?`)
      .all(projectId, limit) as Record<string, unknown>[];
    return rows.map(mapPmoIncidentRow);
  }

  updateIncidentStatus(incidentId: string, status: PmoIncidentStatus): PmoIncident | null {
    const existing = this.db
      .prepare('SELECT * FROM pmo_incidents WHERE id = ?')
      .get(incidentId) as Record<string, unknown> | undefined;
    if (!existing) return null;
    const now = Date.now();
    this.db
      .prepare('UPDATE pmo_incidents SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, now, incidentId);
    const updated = mapPmoIncidentRow(
      this.db.prepare('SELECT * FROM pmo_incidents WHERE id = ?').get(incidentId) as Record<
        string,
        unknown
      >
    );
    this.broadcast?.({
      type: 'board:updated',
      payload: { projectId: updated.projectId },
    });
    return updated;
  }

  private buildOpenIncidentsPromptSection(
    projectId: string,
    preFetchedIncidents?: PmoIncident[]
  ): string {
    const openIncidents = preFetchedIncidents ?? this.listOpenIncidents(projectId).slice(0, 8);
    if (openIncidents.length === 0) return '';
    const lines = openIncidents.map((inc) => {
      const goalRow = inc.goalId
        ? (this.db.prepare('SELECT title FROM goals WHERE id = ?').get(inc.goalId) as
            | { title: string }
            | undefined)
        : undefined;
      const scope = goalRow ? `任务「${goalRow.title}」(${inc.goalId})` : inc.sessionId || '独立会话';
      const detailText = inc.detail ? `｜详情：${inc.detail.replace(/\s+/g, ' ').trim().slice(0, 180)}` : '';
      return `- [${inc.id}] (${inc.severity}/${inc.category}) ${inc.roleName} @ ${scope}：${inc.summary}${detailText}`;
    });
    return `[待关注专才异常 / 阻断事件（请主动评估处理、重派或生成决策卡）]\n${lines.join('\n')}`;
  }

  private acknowledgeShownIncidents(projectId: string, incidents: PmoIncident[]): void {
    if (incidents.length === 0) return;
    const now = Date.now();
    const ackStmt = this.db.prepare(
      `UPDATE pmo_incidents
       SET status = 'acknowledged',
           pmo_woken_at = COALESCE(pmo_woken_at, ?),
           updated_at = ?
       WHERE id = ? AND status = 'open'`
    );
    for (const inc of incidents) {
      ackStmt.run(now, now, inc.id);
    }
    this.broadcast?.({
      type: 'board:updated',
      payload: { projectId },
    });
  }

  reportIncidentToPmo(input: {
    projectId: string;
    goalId?: string | null;
    sessionId?: string | null;
    runId?: string | null;
    roleId?: string | null;
    roleName: string;
    severity: PmoIncidentSeverity;
    category: PmoIncidentCategory;
    summary: string;
    detail?: string | null;
    wakePmo?: boolean;
  }): PmoIncident {
    if (input.runId) {
      const existing = this.db
        .prepare(
          `SELECT * FROM pmo_incidents WHERE run_id = ? AND category = ? AND status = 'open' LIMIT 1`
        )
        .get(input.runId, input.category) as Record<string, unknown> | undefined;
      if (existing) {
        return mapPmoIncidentRow(existing);
      }
    }

    const id = `inc-${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const cleanSummary = input.summary.replace(/\s+/g, ' ').trim().slice(0, 400) || '专才运行异常';
    const cleanDetail = input.detail ? input.detail.trim().slice(0, 4000) : null;
    const primary = this.getPrimaryPmoSession(input.projectId);
    const isSelfPrimary = Boolean(primary && input.sessionId && input.sessionId === primary.id);

    this.db
      .prepare(
        `INSERT INTO pmo_incidents (
          id, project_id, goal_id, session_id, run_id, role_id, role_name,
          severity, category, summary, detail, status, pmo_notified_at, pmo_woken_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, NULL, ?, ?)`
      )
      .run(
        id,
        input.projectId,
        input.goalId ?? null,
        input.sessionId ?? null,
        input.runId ?? null,
        input.roleId ?? null,
        input.roleName,
        input.severity,
        input.category,
        cleanSummary,
        cleanDetail,
        primary && !isSelfPrimary ? now : null,
        now,
        now
      );

    const incident = mapPmoIncidentRow(
      this.db.prepare('SELECT * FROM pmo_incidents WHERE id = ?').get(id) as Record<string, unknown>
    );

    if (primary && !isSelfPrimary) {
      const goalRow = input.goalId
        ? (this.db.prepare('SELECT title FROM goals WHERE id = ?').get(input.goalId) as
            | { title: string }
            | undefined)
        : undefined;
      const reportKind: SessionReportKind =
        input.severity === 'error' ? 'error' : 'blocker';
      const title = `${input.roleName}${goalRow ? ` · ${goalRow.title}` : ''} 遇到问题`;
      this.createSessionReport({
        projectId: input.projectId,
        targetSessionId: primary.id,
        sourceSessionId: input.sessionId ?? null,
        goalId: input.goalId ?? null,
        incidentId: incident.id,
        roleId: input.roleId ?? null,
        roleName: input.roleName,
        kind: reportKind,
        title,
        summary: cleanSummary,
        detail: cleanDetail,
      });

      if (input.goalId) {
        const activeOverview = this.findActiveTaskOverviewSession(input.goalId);
        if (
          activeOverview &&
          activeOverview.id !== primary.id &&
          activeOverview.id !== input.sessionId
        ) {
          this.createSessionReport({
            projectId: input.projectId,
            targetSessionId: activeOverview.id,
            sourceSessionId: input.sessionId ?? null,
            goalId: input.goalId,
            incidentId: incident.id,
            roleId: input.roleId ?? null,
            roleName: input.roleName,
            kind: reportKind,
            title,
            summary: cleanSummary,
            detail: cleanDetail,
          });
        }
      }
    }

    this.broadcast?.({
      type: 'board:updated',
      payload: { projectId: input.projectId },
    });

    const shouldTriggerWake =
      !this.disposed &&
      input.wakePmo !== false &&
      Boolean(primary) &&
      !isSelfPrimary &&
      (input.severity === 'blocker' ||
        input.severity === 'error' ||
        (input.severity === 'warning' && input.category === 'stalled'));

    if (shouldTriggerWake) {
      this.schedulePrimaryPmoWake(input.projectId);
    }

    return incident;
  }

  handleRunStalled(run: TaskRun): void {
    const primary = this.getPrimaryPmoSession(run.projectId);
    if (primary && run.sessionId === primary.id) return;
    const role = this.listRoles().find((r) => r.id === run.roleId);
    const roleName = role?.name || run.roleId;
    this.reportIncidentToPmo({
      projectId: run.projectId,
      goalId: run.goalId ?? null,
      sessionId: run.sessionId,
      runId: run.id,
      roleId: run.roleId,
      roleName,
      severity: 'warning',
      category: 'stalled',
      summary: '任务运行已停滞（超过心跳阈值无响应）',
      detail: `runId=${run.id}, engine=${run.engineId}, model=${run.model || 'default'}`,
      wakePmo: true,
    });
  }

  schedulePrimaryPmoWake(projectId: string): void {
    if (this.disposed) return;
    const primary = this.getPrimaryPmoSession(projectId);
    if (!primary || primary.pmoRole === 'archived_readonly') return;

    const busyRun = this.db
      .prepare(
        `SELECT id FROM task_runs WHERE session_id = ? AND status IN ('running', 'queued') LIMIT 1`
      )
      .get(primary.id) as { id: string } | undefined;
    if (busyRun || this.activeWakeProjects.has(projectId)) {
      this.pendingWakeProjects.add(projectId);
      return;
    }

    const existingTimer = this.wakeTimers.get(projectId);
    if (existingTimer) clearTimeout(existingTimer);

    const timer = setTimeout(() => {
      this.wakeTimers.delete(projectId);
      void this.runPrimaryPmoWake(projectId);
    }, this.autoWakeDebounceMs);
    timer.unref?.();
    this.wakeTimers.set(projectId, timer);
  }

  private async runPrimaryPmoWake(projectId: string): Promise<void> {
    if (this.disposed) return;
    const primary = this.getPrimaryPmoSession(projectId);
    if (!primary || primary.pmoRole === 'archived_readonly') return;

    const busyRun = this.db
      .prepare(
        `SELECT id FROM task_runs WHERE session_id = ? AND status IN ('running', 'queued') LIMIT 1`
      )
      .get(primary.id) as { id: string } | undefined;
    if (busyRun || this.activeWakeProjects.has(projectId)) {
      this.pendingWakeProjects.add(projectId);
      return;
    }

    const openUnwoken = (
      this.db
        .prepare(
          `SELECT * FROM pmo_incidents
           WHERE project_id = ? AND status = 'open' AND pmo_woken_at IS NULL
           ORDER BY created_at ASC LIMIT 10`
        )
        .all(projectId) as Record<string, unknown>[]
    ).map(mapPmoIncidentRow);

    if (openUnwoken.length === 0) return;

    const now = Date.now();
    const fiveMinAgo = now - 5 * 60_000;
    const recentWakes = (this.autoWakeTimestamps.get(projectId) ?? []).filter(
      (ts) => ts > fiveMinAgo
    );
    if (recentWakes.length >= 3) {
      this.autoWakeTimestamps.set(projectId, recentWakes);
      const markWoken = this.db.prepare('UPDATE pmo_incidents SET pmo_woken_at = ? WHERE id = ?');
      for (const inc of openUnwoken) {
        markWoken.run(now, inc.id);
      }
      this.insertMessage({
        sessionId: primary.id,
        senderType: 'system',
        content: '⏸️ 5 分钟内已连续自动唤醒 PMO 3 次，暂缓自动触发以避免循环；请查看上方异常上报并人工介入。',
        metadata: { kind: 'pmo_wake_throttled' },
      });
      return;
    }

    recentWakes.push(now);
    this.autoWakeTimestamps.set(projectId, recentWakes);
    this.activeWakeProjects.add(projectId);

    const markWokenStmt = this.db.prepare('UPDATE pmo_incidents SET pmo_woken_at = ? WHERE id = ?');
    for (const inc of openUnwoken) {
      markWokenStmt.run(now, inc.id);
    }

    const project = this.getProjectOrThrow(projectId);
    const roles = this.listRoles();
    const pmoRole =
      roles.find((r) => r.id === primary.roleId) || roles.find((r) => r.isCoordinator) || roles[0];

    this.db
      .prepare(`UPDATE sessions SET status = 'running', updated_at = ? WHERE id = ?`)
      .run(now, primary.id);
    this.broadcast?.({
      type: 'session:updated',
      payload: { session: this.getSessionOrThrow(primary.id) },
    });

    try {
      const incidentDigest = openUnwoken
        .map((inc) => {
          const gTitle = inc.goalId
            ? (
                this.db.prepare('SELECT title FROM goals WHERE id = ?').get(inc.goalId) as
                  | { title: string }
                  | undefined
              )?.title
            : undefined;
          const scope = gTitle ? `任务「${gTitle}」(${inc.goalId})` : inc.sessionId || '独立会话';
          const detailLine = inc.detail
            ? `\n  详情：${inc.detail.replace(/\s+/g, ' ').trim().slice(0, 320)}`
            : '';
          return `- [${inc.id}] **${inc.roleName}** @ ${scope}（${inc.severity}/${inc.category}）：${inc.summary}${detailLine}`;
        })
        .join('\n');

      const unreadReports = this.listUnreadSessionReports(primary.id, 15);
      const childUpdatesSection = this.buildChildSubagentUpdatesSection(primary);
      const extraUnreadSection = this.buildUnreadReportsPromptSection(unreadReports, {
        excludeIncidentIds: new Set(openUnwoken.map((i) => i.id)),
      });
      const wakePrompt = [
        `【PMO 异常自动唤醒 · 专才问题同步】`,
        `项目：${project.name} (${project.repoPath})`,
        `以下专才或子任务在执行中遇到阻断/异常，请你作为 PMO 立即知悉并决策处置：`,
        incidentDigest,
        childUpdatesSection,
        extraUnreadSection,
        `请按第一性原理快速判断：\n1. 若可通过调整派工、切换策略/角色或调用 subagent_send / subagent_spawn 自主解决，可直接协调推进；\n2. 若涉及环境/登录/外部依赖/方向风险需人类确认，请用 decision_create 生成决策卡或用简洁人话向用户说明卡点与恢复建议；\n3. 切勿假装成功，也不要对同一卡点无脑死循环重试。`,
      ]
        .filter(Boolean)
        .join('\n\n');

      const res = await this.dispatchRoleTask({
        session: primary,
        project,
        role: pmoRole,
        prompt: wakePrompt,
        resumeSessionId: primary.externalSessionId,
        useWorktree: false,
        streamToChat: true,
        originKind: 'pmo_wake',
      });

      const savedWakeMsg = this.saveRoleReplyMessage({
        sessionId: primary.id,
        roleId: pmoRole.id,
        content: res.finalText,
        collapsedTrace: res.trace,
        metadata: {
          kind: 'pmo_escalation_response',
          incidentIds: openUnwoken.map((i) => i.id),
          ...(unreadReports.length > 0
            ? { consumedReports: this.buildConsumedReportRefs(unreadReports) }
            : {}),
          degradedNotice: res.degradedNotice,
        },
      });

      this.acknowledgeShownIncidents(projectId, openUnwoken);
      if (unreadReports.length > 0) {
        this.markSessionReportsRead(
          projectId,
          primary.id,
          unreadReports.map((r) => r.id),
          savedWakeMsg?.id ?? null
        );
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (!this.disposed && !/aborted/i.test(errMsg)) {
        this.insertMessage({
          sessionId: primary.id,
          senderType: 'system',
          content: `⚠️ PMO 自动响应专才异常时执行失败：${errMsg}`,
          metadata: { kind: 'pmo_wake_error' },
        });
      }
    } finally {
      this.activeWakeProjects.delete(projectId);
      if (!this.disposed) {
        try {
          this.db
            .prepare(`UPDATE sessions SET status = 'idle', updated_at = ? WHERE id = ?`)
            .run(Date.now(), primary.id);
          this.broadcast?.({
            type: 'session:updated',
            payload: { session: this.getSessionOrThrow(primary.id) },
          });
        } catch {
          // Ignore if DB already closed during shutdown
        }
        if (!this.drainNextQueuedOrSteered(primary.id, true)) {
          if (this.pendingWakeProjects.delete(projectId)) {
            this.schedulePrimaryPmoWake(projectId);
          } else if (this.pendingCompletionProjects.delete(projectId)) {
            this.schedulePrimaryCompletionWake(projectId);
          }
        }
      }
    }
  }

  isSessionBusy(sessionId: string): boolean {
    if (this.activeChatSessions.has(sessionId)) return true;
    const busyRun = this.db
      .prepare(
        `SELECT id FROM task_runs WHERE session_id = ? AND status IN ('running', 'queued') LIMIT 1`
      )
      .get(sessionId) as { id: string } | undefined;
    return Boolean(busyRun);
  }

  listQueuedMessages(sessionId: string): QueuedChatMessage[] {
    return [...(this.sessionQueues.get(sessionId) ?? [])];
  }

  private broadcastSessionQueue(sessionId: string): void {
    this.broadcast?.({
      type: 'session:queue',
      payload: {
        sessionId,
        items: this.listQueuedMessages(sessionId),
      },
    });
  }

  enqueueChatMessage(sessionId: string, input: HandleChatInput): QueuedChatMessage {
    const session = this.getSessionOrThrow(sessionId);
    if (session.pmoRole === 'archived_readonly') {
      throw new Error('该 PMO 班次已换班归档为只读，请切换到当前「PMO 指挥台」继续对话。');
    }
    if (session.pmoRole === 'primary') {
      this.cancelPendingCompletionWake(session.projectId);
    }
    const item: QueuedChatMessage = {
      id: `q-${randomUUID().slice(0, 8)}`,
      sessionId,
      content: input.content,
      roleId: input.roleId,
      modelOverride: input.modelOverride,
      effortOverride: input.effortOverride,
      permissionPreset: input.permissionPreset,
      goalId: input.goalId,
      attachments: input.attachments,
      createdAt: Date.now(),
    };
    const queue = this.sessionQueues.get(sessionId) ?? [];
    queue.push(item);
    this.sessionQueues.set(sessionId, queue);
    this.broadcastSessionQueue(sessionId);

    // If the session became idle right before enqueue arrived, drain immediately.
    if (!this.isSessionBusy(sessionId)) {
      this.drainNextQueuedOrSteered(sessionId, true);
    }
    return item;
  }

  removeQueuedMessage(sessionId: string, queueId: string): QueuedChatMessage[] {
    const queue = this.sessionQueues.get(sessionId);
    if (!queue) return [];
    const next = queue.filter((q) => q.id !== queueId);
    if (next.length > 0) {
      this.sessionQueues.set(sessionId, next);
    } else {
      this.sessionQueues.delete(sessionId);
    }
    this.broadcastSessionQueue(sessionId);
    return next;
  }

  steerChatMessage(
    sessionId: string,
    input: (Partial<HandleChatInput> & { queueId?: string })
  ): { steered: true; sessionId: string; cancelledActiveRuns: number } {
    const session = this.getSessionOrThrow(sessionId);
    if (session.pmoRole === 'archived_readonly') {
      throw new Error('该 PMO 班次已换班归档为只读，请切换到当前「PMO 指挥台」继续对话。');
    }
    if (session.pmoRole === 'primary') {
      this.cancelPendingCompletionWake(session.projectId);
    }

    let payload: HandleChatInput | null = null;
    if (input.queueId) {
      const queue = this.sessionQueues.get(sessionId) ?? [];
      const idx = queue.findIndex((q) => q.id === input.queueId);
      if (idx !== -1) {
        const [picked] = queue.splice(idx, 1);
        if (queue.length > 0) {
          this.sessionQueues.set(sessionId, queue);
        } else {
          this.sessionQueues.delete(sessionId);
        }
        this.broadcastSessionQueue(sessionId);
        payload = {
          content: picked.content,
          roleId: picked.roleId,
          modelOverride: picked.modelOverride,
          effortOverride: picked.effortOverride,
          permissionPreset: picked.permissionPreset,
          goalId: picked.goalId,
          attachments: picked.attachments,
        };
      }
    }
    if (!payload && input.content?.trim()) {
      payload = {
        content: input.content.trim(),
        roleId: input.roleId,
        modelOverride: input.modelOverride,
        effortOverride: input.effortOverride,
        permissionPreset: input.permissionPreset,
        goalId: input.goalId,
        attachments: input.attachments,
      };
    }
    if (!payload) {
      throw new Error('缺少插队指令内容或有效的 queueId');
    }

    const activeRuns = this.db
      .prepare(`SELECT id FROM task_runs WHERE session_id = ? AND status IN ('running', 'stalled')`)
      .all(sessionId) as Array<{ id: string }>;

    if (this.isSessionBusy(sessionId) || activeRuns.length > 0) {
      this.pendingSteerBySession.set(sessionId, payload);
      let cancelledActiveRuns = 0;
      for (const r of activeRuns) {
        if (this.workerRegistry.cancelRunAnywhere(r.id)) cancelledActiveRuns += 1;
      }
      // If no live handle in workerRegistry (e.g. stale DB status), start immediately
      if (cancelledActiveRuns === 0 && !this.activeChatSessions.has(sessionId) && !this.activeWakeProjects.has(session.projectId)) {
        const immediate = this.pendingSteerBySession.get(sessionId);
        this.pendingSteerBySession.delete(sessionId);
        if (immediate) {
          setImmediate(() => {
            void this.handleChat(sessionId, immediate).catch((err) => {
              console.error('[CoveWorker PMO] steer chat failed:', err);
            });
          });
        }
      }
      return { steered: true, sessionId, cancelledActiveRuns };
    }

    const directPayload = payload;
    setImmediate(() => {
      void this.handleChat(sessionId, directPayload).catch((err) => {
        console.error('[CoveWorker PMO] steer chat failed:', err);
      });
    });
    return { steered: true, sessionId, cancelledActiveRuns: 0 };
  }

  private drainNextQueuedOrSteered(sessionId: string, allowQueuedDrain: boolean): boolean {
    if (this.disposed) return false;
    const steer = this.pendingSteerBySession.get(sessionId);
    if (steer) {
      this.pendingSteerBySession.delete(sessionId);
      setImmediate(() => {
        void this.handleChat(sessionId, steer).catch((err) => {
          console.error('[CoveWorker PMO] steered chat failed:', err);
        });
      });
      return true;
    }
    if (!allowQueuedDrain) return false;
    const queue = this.sessionQueues.get(sessionId);
    if (!queue || queue.length === 0) return false;
    const next = queue.shift()!;
    if (queue.length === 0) {
      this.sessionQueues.delete(sessionId);
    }
    this.broadcastSessionQueue(sessionId);
    setImmediate(() => {
      void this.handleChat(sessionId, {
        content: next.content,
        roleId: next.roleId,
        modelOverride: next.modelOverride,
        effortOverride: next.effortOverride,
        permissionPreset: next.permissionPreset,
        goalId: next.goalId,
        attachments: next.attachments,
      }).catch((err) => {
        console.error('[CoveWorker PMO] queued chat failed:', err);
      });
    });
    return true;
  }

  private resolveUniquePromptWorktreePath(repoPath: string, prompt: string): string | null {
    const matches = prompt.match(/\.pmo-worktrees\/[A-Za-z0-9._-]+/g);
    if (!matches || matches.length === 0) return null;
    const resolvedDirs = new Set<string>();
    const repoRoot = path.resolve(repoPath);
    for (const rel of matches) {
      const candidate = path.resolve(repoRoot, rel);
      if (!candidate.startsWith(path.join(repoRoot, '.pmo-worktrees') + path.sep)) continue;
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
          resolvedDirs.add(candidate);
        }
      } catch {
        // ignore fs errors
      }
    }
    return resolvedDirs.size === 1 ? Array.from(resolvedDirs)[0] : null;
  }

  /**
   * Returns an existing, actively-used Task Lead (task_overview) session for a Goal.
   * Never creates an empty shell session when PMO is orchestrating subagents directly in 2-tier mode.
   */
  findActiveTaskOverviewSession(goalId: string): Session | null {
    const row = this.db
      .prepare(
        `SELECT s.* FROM sessions s
         WHERE s.goal_id = ? AND s.pmo_role = 'task_overview' AND s.archived = 0
           AND (
             EXISTS (
               SELECT 1 FROM messages m
               WHERE m.session_id = s.id AND m.sender_type IN ('user', 'role')
             )
             OR EXISTS (
               SELECT 1 FROM task_runs r WHERE r.session_id = s.id
             )
           )
         ORDER BY s.updated_at DESC LIMIT 1`
      )
      .get(goalId) as Record<string, unknown> | undefined;
    return row ? mapSessionRow(row) : null;
  }

  closeSubagentSessions(childSessionIds: string[]): {
    closedIds: string[];
    skippedRunningIds: string[];
    notFoundIds: string[];
  } {
    const closedIds: string[] = [];
    const skippedRunningIds: string[] = [];
    const notFoundIds: string[] = [];
    const now = Date.now();
    for (const rawId of childSessionIds) {
      const id = rawId.trim();
      if (!id) continue;
      const row = this.db
        .prepare(`SELECT * FROM sessions WHERE id = ? AND pmo_role = 'task_genie'`)
        .get(id) as Record<string, unknown> | undefined;
      if (!row) {
        notFoundIds.push(id);
        continue;
      }
      const sess = mapSessionRow(row);
      const activeRun = this.db
        .prepare(
          `SELECT id FROM task_runs WHERE session_id = ? AND status IN ('running', 'queued') LIMIT 1`
        )
        .get(id) as { id: string } | undefined;
      if (sess.status === 'running' || activeRun) {
        skippedRunningIds.push(id);
        continue;
      }
      this.db
        .prepare(`UPDATE sessions SET archived = 1, updated_at = ? WHERE id = ?`)
        .run(now, id);
      closedIds.push(id);
      this.broadcast?.({
        type: 'session:updated',
        payload: { session: this.getSessionOrThrow(id) },
      });
    }
    return { closedIds, skippedRunningIds, notFoundIds };
  }

  reconcileUnreadCompletionWakes(): void {
    if (this.disposed) return;
    const rows = this.db
      .prepare(
        `SELECT DISTINCT r.project_id
         FROM session_reports r
         JOIN sessions s ON s.id = r.target_session_id
         WHERE r.status = 'unread'
           AND r.kind = 'completion'
           AND s.pmo_role = 'primary'
           AND s.archived = 0`
      )
      .all() as Array<{ project_id: string }>;
    for (const row of rows) {
      this.schedulePrimaryCompletionWake(row.project_id);
    }
  }

  private cancelPendingCompletionWake(projectId: string, clearDigests = true): void {
    const timer = this.completionWakeTimers.get(projectId);
    if (timer) {
      clearTimeout(timer);
      this.completionWakeTimers.delete(projectId);
    }
    this.pendingCompletionProjects.delete(projectId);
    this.partialWakeFirstQueuedAt.delete(projectId);
    if (clearDigests) {
      this.pendingCompletionDigests.delete(projectId);
    }
  }

  private countActiveBackgroundDispatches(
    projectId: string,
    primarySessionId: string,
    excludeSessionId?: string
  ): number {
    const excluded = excludeSessionId ?? '';
    const runRow = this.db
      .prepare(
        `SELECT COUNT(*) as c FROM task_runs
         WHERE project_id = ?
           AND session_id != ?
           AND session_id != ?
           AND status IN ('running', 'queued')
           AND origin_kind IN ('subagent_spawn', 'subagent_send', 'lead_dispatch', 'auto_resume')`
      )
      .get(projectId, primarySessionId, excluded) as { c: number } | undefined;
    const sessRow = this.db
      .prepare(
        `SELECT COUNT(*) as c FROM sessions
         WHERE project_id = ?
           AND id != ?
           AND id != ?
           AND pmo_role IN ('task_genie', 'task_overview')
           AND status = 'running'
           AND archived = 0`
      )
      .get(projectId, primarySessionId, excluded) as { c: number } | undefined;
    return Number(runRow?.c ?? 0) + Number(sessRow?.c ?? 0);
  }

  private hasPendingCompletionWork(projectId: string, primarySessionId: string): boolean {
    if ((this.pendingCompletionDigests.get(projectId)?.length ?? 0) > 0) return true;
    const row = this.db
      .prepare(
        `SELECT 1 FROM session_reports
         WHERE target_session_id = ? AND status = 'unread' AND kind = 'completion'
         LIMIT 1`
      )
      .get(primarySessionId);
    return Boolean(row);
  }

  private recordAsyncCompletionForPmo(
    projectId: string,
    entry: { label: string; sessionId: string; goalId?: string | null; summary: string }
  ): void {
    if (this.disposed) return;
    const list = this.pendingCompletionDigests.get(projectId) ?? [];
    const filtered = list.filter((x) => x.sessionId !== entry.sessionId);
    filtered.push(entry);
    this.pendingCompletionDigests.set(projectId, filtered.slice(-20));
    this.schedulePrimaryCompletionWake(projectId, entry.sessionId);
  }

  schedulePrimaryCompletionWake(projectId: string, excludeSessionId?: string): void {
    if (this.disposed) return;
    const primary = this.getPrimaryPmoSession(projectId);
    if (!primary || primary.pmoRole === 'archived_readonly') return;

    // P0 user queue always wins — do not schedule a separate P2 completion wake;
    // the queued user turn will naturally absorb the updated child/lead state.
    if (
      (this.sessionQueues.get(primary.id)?.length ?? 0) > 0 ||
      this.pendingSteerBySession.has(primary.id)
    ) {
      this.cancelPendingCompletionWake(projectId);
      return;
    }

    if (!this.hasPendingCompletionWork(projectId, primary.id)) {
      return;
    }

    if (this.isSessionBusy(primary.id) || this.activeWakeProjects.has(projectId)) {
      this.pendingCompletionProjects.add(projectId);
      return;
    }

    const activeCount = this.countActiveBackgroundDispatches(
      projectId,
      primary.id,
      excludeSessionId
    );
    const existingTimer = this.completionWakeTimers.get(projectId);

    if (activeCount === 0) {
      // All background tasks completed: collapse any partial window immediately to fast 4s debounce.
      this.partialWakeFirstQueuedAt.delete(projectId);
      if (existingTimer) clearTimeout(existingTimer);
      const timer = setTimeout(() => {
        this.completionWakeTimers.delete(projectId);
        void this.runPrimaryCompletionWake(projectId);
      }, this.completionWakeDebounceMs);
      timer.unref?.();
      this.completionWakeTimers.set(projectId, timer);
      return;
    }

    // Some tasks completed while others are still running: use a fixed coalescing window
    // from the FIRST unread completion (default 90s) so tight pairs merge cleanly while
    // finished tracks don't stall for 5–10 minutes waiting on unrelated slow runs.
    this.pendingCompletionProjects.add(projectId);
    if (existingTimer) {
      // Already counting down from the first unread completion; keep the fixed deadline.
      return;
    }
    const now = Date.now();
    const firstAt = this.partialWakeFirstQueuedAt.get(projectId) ?? now;
    this.partialWakeFirstQueuedAt.set(projectId, firstAt);
    const delayMs = Math.max(
      this.completionWakeDebounceMs,
      this.partialCompletionWakeDelayMs - (now - firstAt)
    );
    const timer = setTimeout(() => {
      this.completionWakeTimers.delete(projectId);
      void this.runPrimaryCompletionWake(projectId);
    }, delayMs);
    timer.unref?.();
    this.completionWakeTimers.set(projectId, timer);
  }

  private async runPrimaryCompletionWake(projectId: string): Promise<void> {
    if (this.disposed) return;
    const primary = this.getPrimaryPmoSession(projectId);
    if (!primary || primary.pmoRole === 'archived_readonly') return;

    // Re-check P0 priority and PMO busy state right before firing
    if (
      (this.sessionQueues.get(primary.id)?.length ?? 0) > 0 ||
      this.pendingSteerBySession.has(primary.id)
    ) {
      this.cancelPendingCompletionWake(projectId);
      return;
    }
    if (this.isSessionBusy(primary.id) || this.activeWakeProjects.has(projectId)) {
      this.pendingCompletionProjects.add(projectId);
      return;
    }

    const unreadReports = this.listUnreadSessionReports(primary.id, 15);
    const unreadCompletions = unreadReports.filter((r) => r.kind === 'completion');
    const memoryDigests = this.pendingCompletionDigests.get(projectId) ?? [];
    if (unreadCompletions.length === 0 && memoryDigests.length === 0) {
      this.partialWakeFirstQueuedAt.delete(projectId);
      return;
    }

    // Separate P2 completion relay throttle (10 min / 8 wakes) from P1 error loop-breaker (5 min / 3 wakes)
    const now = Date.now();
    const tenMinAgo = now - 10 * 60_000;
    const recentCompletionWakes = (this.completionWakeTimestamps.get(projectId) ?? []).filter(
      (ts) => ts > tenMinAgo
    );
    if (recentCompletionWakes.length >= 8) {
      this.completionWakeTimestamps.set(projectId, recentCompletionWakes);
      this.pendingCompletionDigests.delete(projectId);
      this.partialWakeFirstQueuedAt.delete(projectId);
      this.insertMessage({
        sessionId: primary.id,
        senderType: 'system',
        content: '⏸️ 10 分钟内已连续自动接力唤醒 PMO 8 次，暂缓自动汇总以避免循环；已有新完工汇报留在右上角汇报箱，等你发言继续。',
        metadata: { kind: 'pmo_wake_throttled' },
      });
      return;
    }

    recentCompletionWakes.push(now);
    this.completionWakeTimestamps.set(projectId, recentCompletionWakes);
    this.activeWakeProjects.add(projectId);
    this.pendingCompletionDigests.delete(projectId);
    this.pendingCompletionProjects.delete(projectId);
    this.partialWakeFirstQueuedAt.delete(projectId);

    const project = this.getProjectOrThrow(projectId);
    const roles = this.listRoles();
    const pmoRole =
      roles.find((r) => r.id === primary.roleId) || roles.find((r) => r.isCoordinator) || roles[0];

    this.db
      .prepare(`UPDATE sessions SET status = 'running', updated_at = ? WHERE id = ?`)
      .run(now, primary.id);
    this.broadcast?.({
      type: 'session:updated',
      payload: { session: this.getSessionOrThrow(primary.id) },
    });

    try {
      const stillRunningCount = this.countActiveBackgroundDispatches(projectId, primary.id);

      // Build ONE clean deduplicated completion list from DB reports + any in-memory digests
      const seenSessionIds = new Set<string>();
      const completedLines: string[] = [];
      for (const rep of unreadReports) {
        if (rep.sourceSessionId) seenSessionIds.add(rep.sourceSessionId);
        const tag =
          rep.kind === 'blocker'
            ? '阻断'
            : rep.kind === 'error'
              ? '失败'
              : rep.kind === 'completion'
                ? '已完成'
                : '同步';
        const scope = [
          rep.goalId ? `goalId=${rep.goalId}` : '',
          rep.sourceSessionId ? `sessionId=${rep.sourceSessionId}` : '',
        ]
          .filter(Boolean)
          .join(', ');
        completedLines.push(
          `- [${tag}] **${rep.roleName}**${scope ? ` (${scope})` : ''}：${rep.summary.slice(0, 200)}`
        );
      }
      for (const d of memoryDigests) {
        if (seenSessionIds.has(d.sessionId)) continue;
        seenSessionIds.add(d.sessionId);
        completedLines.push(
          `- [已完成] **${d.label}** (${d.goalId ? `goalId=${d.goalId}, ` : ''}sessionId=${d.sessionId})：${d.summary.slice(0, 200)}`
        );
      }

      // Concise list of still-running tasks only when activeCount > 0 (prevents double-dispatching)
      let runningSection = '';
      if (stillRunningCount > 0) {
        const runningRows = this.db
          .prepare(
            `SELECT id, title, goal_id, role_id FROM sessions
             WHERE project_id = ? AND id != ? AND pmo_role IN ('task_genie', 'task_overview')
               AND status = 'running' AND archived = 0
             ORDER BY updated_at DESC LIMIT 8`
          )
          .all(projectId, primary.id) as Array<{
          id: string;
          title: string;
          goal_id: string | null;
          role_id: string;
        }>;
        if (runningRows.length > 0) {
          const rLines = runningRows.map(
            (r) =>
              `- **${r.title}** (${r.goal_id ? `goalId=${r.goal_id}, ` : ''}sessionId=${r.id}, 运行中)`
          );
          runningSection = `[仍在后台并行运行的任务（请勿重复派发）]\n${rLines.join('\n')}`;
        }
      }

      const introLine =
        stillRunningCount > 0
          ? `以下后台委托的专才 / 子任务已率先完工（另有 ${stillRunningCount} 个后台任务仍在运行中）：`
          : `本批后台委托的专才 / 子任务已全部执行完毕：`;

      const wakePrompt = [
        `【PMO 后台任务完结同步】`,
        `项目：${project.name} (${project.repoPath})`,
        introLine,
        completedLines.join('\n'),
        runningSection,
        `请汇总进展并按既定计划自主推进下一棒或向用户汇报（如需细节按需调 subagent_read / context_read；需人类拍板调 decision_create；确认不再续聊的临时子会话可调 subagent_close 归档，切勿重复派发已完成或仍在运行中的任务）。`,
      ]
        .filter(Boolean)
        .join('\n\n');

      const res = await this.dispatchRoleTask({
        session: primary,
        project,
        role: pmoRole,
        prompt: wakePrompt,
        resumeSessionId: primary.externalSessionId,
        useWorktree: false,
        streamToChat: true,
        originKind: 'pmo_wake',
      });

      const savedCompletionMsg = this.saveRoleReplyMessage({
        sessionId: primary.id,
        roleId: pmoRole.id,
        content: res.finalText,
        collapsedTrace: res.trace,
        metadata: {
          kind: 'pmo_completion_response',
          completedSessionIds: Array.from(seenSessionIds),
          ...(unreadReports.length > 0
            ? { consumedReports: this.buildConsumedReportRefs(unreadReports) }
            : {}),
          degradedNotice: res.degradedNotice,
        },
      });

      if (unreadReports.length > 0) {
        this.markSessionReportsRead(
          projectId,
          primary.id,
          unreadReports.map((r) => r.id),
          savedCompletionMsg?.id ?? null
        );
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (!this.disposed && !/aborted/i.test(errMsg)) {
        this.insertMessage({
          sessionId: primary.id,
          senderType: 'system',
          content: `⚠️ PMO 自动汇总后台任务结果时执行失败：${errMsg}`,
          metadata: { kind: 'pmo_wake_error' },
        });
      }
    } finally {
      this.activeWakeProjects.delete(projectId);
      if (!this.disposed) {
        try {
          this.db
            .prepare(`UPDATE sessions SET status = 'idle', updated_at = ? WHERE id = ?`)
            .run(Date.now(), primary.id);
          this.broadcast?.({
            type: 'session:updated',
            payload: { session: this.getSessionOrThrow(primary.id) },
          });
        } catch {
          // Ignore if DB already closed during shutdown
        }
        if (!this.drainNextQueuedOrSteered(primary.id, true)) {
          if (this.pendingWakeProjects.delete(projectId)) {
            this.schedulePrimaryPmoWake(projectId);
          } else if (
            this.pendingCompletionProjects.delete(projectId) ||
            this.hasPendingCompletionWork(projectId, primary.id)
          ) {
            this.schedulePrimaryCompletionWake(projectId);
          }
        }
      }
    }
  }

  markInterruptedRunsForRecovery(now = Date.now()): number {
    this.db
      .prepare(
        `UPDATE task_runs
         SET status = 'cancelled',
             finished_at = ?,
             error = COALESCE(error, 'Daemon restarted'),
             recovery_status = 'pending'
         WHERE status IN ('running', 'queued', 'stalled')`
      )
      .run(now);
    this.db
      .prepare(
        `UPDATE sessions SET status = 'idle', updated_at = ? WHERE status IN ('running', 'stalled')`
      )
      .run(now);
    this.db
      .prepare(
        `UPDATE goals SET active_run_id = NULL, runtime_health = 'idle', updated_at = ?
         WHERE active_run_id IS NOT NULL OR runtime_health != 'idle'`
      )
      .run(now);
    const row = this.db
      .prepare(`SELECT COUNT(*) as c FROM task_runs WHERE recovery_status = 'pending'`)
      .get() as { c: number };
    return row.c;
  }

  markGracefulShutdownInterruptedRuns(now = Date.now()): number {
    try {
      this.db
        .prepare(
          `UPDATE task_runs
           SET status = 'cancelled',
               finished_at = ?,
               error = COALESCE(error, ?),
               recovery_status = 'pending'
           WHERE status IN ('running', 'queued', 'stalled')`
        )
        .run(now, GRACEFUL_SHUTDOWN_ERROR);
      this.db
        .prepare(
          `UPDATE sessions SET status = 'idle', updated_at = ? WHERE status IN ('running', 'stalled')`
        )
        .run(now);
      this.db
        .prepare(
          `UPDATE goals SET active_run_id = NULL, runtime_health = 'idle', updated_at = ?
           WHERE active_run_id IS NOT NULL OR runtime_health != 'idle'`
        )
        .run(now);
      const row = this.db
        .prepare(`SELECT COUNT(*) as c FROM task_runs WHERE recovery_status = 'pending'`)
        .get() as { c: number };
      return row.c;
    } catch {
      return 0;
    }
  }

  clearPendingRecoveryForSession(sessionId: string): void {
    this.db
      .prepare(
        `UPDATE task_runs SET recovery_status = 'skipped' WHERE session_id = ? AND recovery_status = 'pending'`
      )
      .run(sessionId);
  }

  listPendingRecoveryRuns(): TaskRun[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM task_runs WHERE recovery_status = 'pending' ORDER BY started_at DESC`
      )
      .all() as Record<string, unknown>[];
    return rows.map(mapTaskRunRow);
  }

  scheduleStartupRecovery(params: { delayMs?: number; waitFor?: Promise<unknown> } = {}): void {
    if (this.disposed || process.env.COVE_AUTO_RESUME === '0') return;
    if (this.listPendingRecoveryRuns().length === 0) return;

    const delayMs = Math.max(0, params.delayMs ?? 1200);
    const waitFor = params.waitFor ?? Promise.resolve();

    void waitFor
      .catch(() => undefined)
      .then(() => {
        if (this.disposed) return;
        if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
        this.recoveryTimer = setTimeout(() => {
          this.recoveryTimer = null;
          void this.recoverInterruptedRuns();
        }, delayMs);
        this.recoveryTimer.unref?.();
      });
  }

  async resumeSessionTurn(
    sessionId: string,
    options?: {
      reason?: string;
      interruptedRunId?: string;
      recoveryAttempt?: number;
      isAutoResume?: boolean;
      isGracefulShutdown?: boolean;
      extraProgressNote?: string;
    }
  ): Promise<{
    status: 'completed' | 'failed' | 'skipped';
    finalText?: string;
    handoffSummary?: string;
    error?: string;
  }> {
    if (this.disposed) return { status: 'skipped' };

    const session = this.getSessionOrThrow(sessionId);
    if (
      session.archived ||
      session.mode === 'side_ask' ||
      session.pmoRole === 'side_ask' ||
      session.pmoRole === 'archived_readonly'
    ) {
      this.clearPendingRecoveryForSession(sessionId);
      return { status: 'skipped' };
    }

    const activeRun = this.db
      .prepare(
        `SELECT id FROM task_runs WHERE session_id = ? AND status IN ('running', 'queued') LIMIT 1`
      )
      .get(sessionId) as { id: string } | undefined;
    if (activeRun) {
      return { status: 'skipped' };
    }

    const project = this.getProjectOrThrow(session.projectId);
    const roles = this.listRoles();
    const role = this.resolveSessionRole(session, roles);

    const lastUserMsg = this.db
      .prepare(
        `SELECT content FROM messages WHERE session_id = ? AND sender_type = 'user' ORDER BY created_at DESC LIMIT 1`
      )
      .get(sessionId) as { content: string } | undefined;

    let originalPrompt = lastUserMsg?.content?.trim() || '';
    if (!originalPrompt && session.goalId) {
      const gRow = this.db
        .prepare('SELECT title, description FROM goals WHERE id = ?')
        .get(session.goalId) as { title: string; description: string } | undefined;
      if (gRow) {
        originalPrompt = `${gRow.title}${gRow.description ? `\n${gRow.description}` : ''}`;
      }
    }
    if (!originalPrompt && session.pmoRole === 'primary') {
      const openInc = this.listOpenIncidents(project.id);
      if (openInc.length > 0) {
        originalPrompt = '请继续处理上方未完结的专才异常/阻断事件并向用户汇报进展。';
      }
    }
    if (!originalPrompt) {
      this.clearPendingRecoveryForSession(sessionId);
      return { status: 'skipped' };
    }

    const recoveryAttempt = options?.recoveryAttempt ?? 0;
    const isAutoResume = options?.isAutoResume ?? recoveryAttempt > 0;
    const isGracefulShutdown = Boolean(options?.isGracefulShutdown);

    this.db
      .prepare(
        `UPDATE task_runs SET recovery_status = 'resumed' WHERE session_id = ? AND recovery_status = 'pending'`
      )
      .run(sessionId);

    this.db
      .prepare(`UPDATE sessions SET status = 'running', updated_at = ? WHERE id = ?`)
      .run(Date.now(), sessionId);
    this.broadcast?.({
      type: 'session:updated',
      payload: { session: this.getSessionOrThrow(sessionId) },
    });

    const resumeNotice = isAutoResume
      ? isGracefulShutdown
        ? '🔄 服务平滑重启后已自动续跑中断任务'
        : `🔄 服务重启后已自动续跑中断任务（第 ${recoveryAttempt}/${MAX_AUTO_RESUME_ATTEMPTS} 次恢复）`
      : '🔄 已手动续跑当前任务';

    this.insertMessage({
      sessionId,
      senderType: 'system',
      content: resumeNotice,
      metadata: {
        kind: 'auto_resume_notice',
        interruptedRunId: options?.interruptedRunId ?? null,
        recoveryAttempt,
        gracefulShutdown: isGracefulShutdown,
        manual: !isAutoResume,
      },
    });

    const shownOpenIncidents =
      session.pmoRole === 'primary' ? this.listOpenIncidents(project.id).slice(0, 8) : [];
    const incidentSection =
      session.pmoRole === 'primary'
        ? this.buildOpenIncidentsPromptSection(project.id, shownOpenIncidents)
        : '';
    const promptHeader = isAutoResume
      ? isGracefulShutdown
        ? '服务平滑重启自动续跑'
        : `服务重启自动续跑（第 ${recoveryAttempt}/${MAX_AUTO_RESUME_ATTEMPTS} 次恢复）`
      : '手动续跑任务';
    const originalPromptSection =
      session.externalSessionId && originalPrompt.length > 420
        ? `[中断前的原任务摘要（已复用原上下文线程，完整指令见上文）]\n${originalPrompt.slice(0, 400).trim()}…`
        : `[中断前的原任务指令]\n${originalPrompt}`;
    const isCoordinatorSession =
      session.pmoRole === 'primary' || session.pmoRole === 'task_overview';
    const unreadReports = isCoordinatorSession
      ? this.listUnreadSessionReports(session.id, 15)
      : [];
    const childUpdatesSection = this.buildChildSubagentUpdatesSection(session);
    const extraUnreadSection = this.buildUnreadReportsPromptSection(unreadReports, {
      excludeIncidentIds: new Set(shownOpenIncidents.map((i) => i.id)),
    });
    const resumePrompt = [
      `【系统通知 · ${promptHeader}】`,
      options?.reason || '上一轮执行因 Daemon 重启意外中断。',
      '请先快速核查当前工作区状态（如 git status、已有文件改动、context_read 上下文胶囊或看板状态），确认上一轮已完成的部分，避免重复改动或重复创建资源，然后接着完成原任务直到收口。',
      incidentSection,
      childUpdatesSection,
      extraUnreadSection,
      options?.extraProgressNote || '',
      originalPromptSection,
    ]
      .filter(Boolean)
      .join('\n\n');

    const useWorktree =
      role.permission !== 'read_only' &&
      (Boolean(session.worktreeId) ||
        (Boolean(session.goalId) && role.permission === 'worktree_write'));

    try {
      const res = await this.dispatchRoleTask({
        session,
        project,
        role,
        prompt: resumePrompt,
        goalId: session.goalId ?? null,
        permissionPreset: role.permission === 'read_only' ? 'read_only' : 'auto',
        resumeSessionId: session.externalSessionId,
        useWorktree,
        streamToChat: true,
        originKind: isAutoResume ? 'auto_resume' : 'chat',
        recoveryAttempt,
      });

      const saved = this.saveRoleReplyMessage({
        sessionId,
        roleId: role.id,
        content: res.finalText,
        collapsedTrace: res.trace,
        metadata: {
          kind: 'auto_resume_reply',
          resumedFromRunId: options?.interruptedRunId ?? null,
          recoveryAttempt,
          ...(unreadReports.length > 0
            ? { consumedReports: this.buildConsumedReportRefs(unreadReports) }
            : {}),
          degradedNotice: res.degradedNotice,
        },
      });

      if (saved && session.pmoRole === 'primary' && shownOpenIncidents.length > 0) {
        this.acknowledgeShownIncidents(project.id, shownOpenIncidents);
      }
      if (saved && unreadReports.length > 0) {
        this.markSessionReportsRead(
          project.id,
          session.id,
          unreadReports.map((r) => r.id),
          saved.id
        );
      }

      if (session.pmoRole !== 'primary') {
        const blocker = detectGenieBlockerReport(res.finalText, res.trace);
        if (blocker.blocked) {
          this.reportIncidentToPmo({
            projectId: project.id,
            goalId: session.goalId ?? null,
            sessionId,
            runId: res.run.id,
            roleId: role.id,
            roleName: role.name,
            severity: 'blocker',
            category: 'self_reported_blocker',
            summary: blocker.reason || `${role.name} 续跑后汇报遇到阻断`,
            detail: res.handoffSummary,
            wakePmo: true,
          });
        } else if (!saved) {
          this.reportIncidentToPmo({
            projectId: project.id,
            goalId: session.goalId ?? null,
            sessionId,
            runId: res.run.id,
            roleId: role.id,
            roleName: role.name,
            severity: 'error',
            category: 'empty_reply',
            summary: '重启续跑未返回有效文本输出',
            wakePmo: true,
          });
        } else {
          const brief = (res.handoffSummary || res.finalText)
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 140);
          if (session.pmoRole === 'task_genie' && session.goalId) {
            const activeOverview = this.findActiveTaskOverviewSession(session.goalId);
            if (activeOverview) {
              this.createSessionReport({
                projectId: project.id,
                targetSessionId: activeOverview.id,
                sourceSessionId: sessionId,
                goalId: session.goalId,
                roleId: role.id,
                roleName: role.name,
                kind: 'completion',
                title: `${role.name} 重启续跑已完成`,
                summary: brief || '已输出结论',
                detail: res.finalText.trim().slice(0, 2000) || null,
              });
            }
          }
          this.notifyPrimaryPmo(
            project.id,
            `✅ **${role.name}**（任务「${session.title}」）重启续跑已完成：${brief || '已输出结论'}`,
            {
              goalId: session.goalId ?? null,
              sourceSessionId: sessionId,
              roleId: role.id,
              roleName: role.name,
              event: 'auto_resume_completed',
            }
          );
          this.recordAsyncCompletionForPmo(project.id, {
            label: role.name,
            sessionId,
            goalId: session.goalId ?? null,
            summary: brief || '已输出结论',
          });
        }
      }

      return {
        status: 'completed',
        finalText: res.finalText,
        handoffSummary: res.handoffSummary,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (!this.disposed && !/aborted/i.test(errMsg)) {
        this.insertMessage({
          sessionId,
          senderType: 'system',
          content: `⚠️ 重启续跑执行失败：${errMsg}`,
          metadata: { kind: 'chat_error', roleId: role.id },
        });
        if (session.pmoRole !== 'primary') {
          this.reportIncidentToPmo({
            projectId: project.id,
            goalId: session.goalId ?? null,
            sessionId,
            roleId: role.id,
            roleName: role.name,
            severity: 'error',
            category: 'runtime_error',
            summary: `重启续跑失败：${errMsg.slice(0, 200)}`,
            detail: errMsg,
            wakePmo: true,
          });
        }
      }
      return { status: 'failed', error: errMsg };
    } finally {
      if (!this.disposed) {
        try {
          this.db
            .prepare(`UPDATE sessions SET status = 'idle', updated_at = ? WHERE id = ?`)
            .run(Date.now(), sessionId);
          this.broadcast?.({
            type: 'session:updated',
            payload: { session: this.getSessionOrThrow(sessionId) },
          });
        } catch {
          // Ignore if DB already closed
        }
      }
    }
  }

  async recoverInterruptedRuns(options?: { maxConcurrency?: number }): Promise<{
    resumedSessionIds: string[];
    skippedSessionIds: string[];
    exhaustedSessionIds: string[];
  }> {
    if (this.recoveryRunning || this.disposed) {
      return { resumedSessionIds: [], skippedSessionIds: [], exhaustedSessionIds: [] };
    }
    this.recoveryRunning = true;

    const resumedSessionIds: string[] = [];
    const skippedSessionIds: string[] = [];
    const exhaustedSessionIds: string[] = [];

    try {
      const now = Date.now();
      const pendingRuns = this.listPendingRecoveryRuns();
      if (pendingRuns.length === 0) {
        return { resumedSessionIds, skippedSessionIds, exhaustedSessionIds };
      }

      const markRunStatus = this.db.prepare(
        `UPDATE task_runs SET recovery_status = ? WHERE id = ?`
      );

      // Deduplicate by session_id (newest run wins; older pending rows are skipped)
      const newestBySession = new Map<string, TaskRun>();
      for (const run of pendingRuns) {
        if (!newestBySession.has(run.sessionId)) {
          newestBySession.set(run.sessionId, run);
        } else {
          markRunStatus.run('skipped', run.id);
        }
      }

      type RecoveryCandidate = {
        run: TaskRun;
        session: Session;
        nextAttempt: number;
        isGraceful: boolean;
      };
      const eligible: RecoveryCandidate[] = [];

      for (const [sessionId, run] of newestBySession.entries()) {
        const sessRow = this.db
          .prepare('SELECT * FROM sessions WHERE id = ?')
          .get(sessionId) as Record<string, unknown> | undefined;
        const session = sessRow ? mapSessionRow(sessRow) : null;

        if (
          !session ||
          session.archived ||
          session.mode === 'side_ask' ||
          session.pmoRole === 'side_ask' ||
          session.pmoRole === 'archived_readonly'
        ) {
          markRunStatus.run('skipped', run.id);
          skippedSessionIds.push(sessionId);
          continue;
        }

        const ageMs = now - (run.lastHeartbeatAt || run.startedAt);
        if (ageMs > MAX_RECOVERY_AGE_MS) {
          markRunStatus.run('skipped', run.id);
          skippedSessionIds.push(sessionId);
          continue;
        }

        if (session.goalId) {
          const gRow = this.db
            .prepare('SELECT status FROM goals WHERE id = ?')
            .get(session.goalId) as { status: string } | undefined;
          if (!gRow || gRow.status === 'done' || gRow.status === 'needs_decision') {
            markRunStatus.run('skipped', run.id);
            skippedSessionIds.push(sessionId);
            continue;
          }
          const pendingDec = this.db
            .prepare(`SELECT id FROM decisions WHERE goal_id = ? AND status = 'pending' LIMIT 1`)
            .get(session.goalId) as { id: string } | undefined;
          if (pendingDec) {
            markRunStatus.run('skipped', run.id);
            skippedSessionIds.push(sessionId);
            continue;
          }
        }

        const isGraceful = run.error === GRACEFUL_SHUTDOWN_ERROR;
        const prevAttempts = run.recoveryAttempt ?? 0;

        if (isGraceful) {
          const recentGraceful = this.db
            .prepare(
              `SELECT COUNT(*) as c FROM task_runs
               WHERE session_id = ? AND origin_kind = 'auto_resume' AND started_at >= ?`
            )
            .get(sessionId, now - GRACEFUL_RESUME_WINDOW_MS) as { c: number };
          if (recentGraceful.c >= MAX_GRACEFUL_RESUMES_PER_10M) {
            markRunStatus.run('exhausted', run.id);
            exhaustedSessionIds.push(sessionId);
            this.insertMessage({
              sessionId,
              senderType: 'system',
              content: `⏸️ 该任务在 10 分钟内已因重启自动续跑 ${MAX_GRACEFUL_RESUMES_PER_10M} 次，为防循环已暂停自动续跑，请人工检查后手动继续。`,
              metadata: { kind: 'auto_resume_exhausted', interruptedRunId: run.id },
            });
            const roles = this.listRoles();
            const role = this.resolveSessionRole(session, roles);
            this.reportIncidentToPmo({
              projectId: session.projectId,
              goalId: session.goalId ?? null,
              sessionId,
              runId: run.id,
              roleId: role.id,
              roleName: role.name,
              severity: 'error',
              category: 'runtime_error',
              summary: `10 分钟内连续重启自动续跑达 ${MAX_GRACEFUL_RESUMES_PER_10M} 次上限，已暂停自动恢复`,
              detail: `sessionId=${sessionId}, lastRunId=${run.id}`,
              wakePmo: session.pmoRole !== 'primary',
            });
            continue;
          }
          eligible.push({ run, session, nextAttempt: prevAttempts, isGraceful: true });
          continue;
        }

        if (prevAttempts >= MAX_AUTO_RESUME_ATTEMPTS) {
          markRunStatus.run('exhausted', run.id);
          exhaustedSessionIds.push(sessionId);
          this.insertMessage({
            sessionId,
            senderType: 'system',
            content: `⏸️ 该任务在连续 ${MAX_AUTO_RESUME_ATTEMPTS} 次重启续跑后仍被中断，已暂停自动续跑，请人工检查后手动继续。`,
            metadata: { kind: 'auto_resume_exhausted', interruptedRunId: run.id },
          });
          const roles = this.listRoles();
          const role = this.resolveSessionRole(session, roles);
          this.reportIncidentToPmo({
            projectId: session.projectId,
            goalId: session.goalId ?? null,
            sessionId,
            runId: run.id,
            roleId: role.id,
            roleName: role.name,
            severity: 'error',
            category: 'runtime_error',
            summary: `连续 ${MAX_AUTO_RESUME_ATTEMPTS} 次重启自动续跑均中断，已暂停自动恢复`,
            detail: `sessionId=${sessionId}, lastRunId=${run.id}`,
            wakePmo: session.pmoRole !== 'primary',
          });
          continue;
        }

        eligible.push({ run, session, nextAttempt: prevAttempts + 1, isGraceful: false });
      }

      if (eligible.length === 0 || this.disposed) {
        return { resumedSessionIds, skippedSessionIds, exhaustedSessionIds };
      }

      // Notify each affected project's Primary PMO once before launching workers
      const byProject = new Map<string, RecoveryCandidate[]>();
      for (const item of eligible) {
        if (item.session.pmoRole === 'primary') continue;
        const list = byProject.get(item.session.projectId) ?? [];
        list.push(item);
        byProject.set(item.session.projectId, list);
      }
      for (const [projectId, items] of byProject.entries()) {
        this.notifyPrimaryPmo(
          projectId,
          `🔄 服务已重启，正在自动续跑 ${items.length} 个中断任务：${items
            .map((x) => `「${x.session.title}」`)
            .join('、')}`,
          { event: 'auto_resume_started', count: items.length }
        );
      }

      const maxConcurrency = Math.max(1, options?.maxConcurrency ?? 4);
      let activeCount = 0;
      const waitQueue: Array<() => void> = [];
      const runWithLimit = async <T>(fn: () => Promise<T>): Promise<T> => {
        if (activeCount >= maxConcurrency) {
          await new Promise<void>((resolve) => waitQueue.push(resolve));
        }
        activeCount += 1;
        try {
          return await fn();
        } finally {
          activeCount -= 1;
          const next = waitQueue.shift();
          next?.();
        }
      };

      const tier1 = eligible.filter((c) => c.session.pmoRole === 'task_genie');
      const tier2 = eligible.filter(
        (c) => c.session.pmoRole !== 'task_genie' && c.session.pmoRole !== 'primary'
      );
      const tier3 = eligible.filter((c) => c.session.pmoRole === 'primary');

      const tier1SummariesByKey = new Map<string, string[]>();
      const projectOutcomes = new Map<string, string[]>();

      const recordOutcome = (
        c: RecoveryCandidate,
        res: { status: string; handoffSummary?: string; error?: string }
      ) => {
        if (res.status !== 'skipped') {
          resumedSessionIds.push(c.session.id);
        }
        const summaryText =
          res.status === 'completed'
            ? (res.handoffSummary || '已完成').replace(/\s+/g, ' ').trim().slice(0, 140)
            : res.error || res.status;
        const line = `- [${c.session.title} (${c.session.id})]: ${res.status} — ${summaryText}`;
        const projList = projectOutcomes.get(c.session.projectId) ?? [];
        projList.push(line);
        projectOutcomes.set(c.session.projectId, projList);

        if (c.session.parentSessionId) {
          const pList = tier1SummariesByKey.get(`sess:${c.session.parentSessionId}`) ?? [];
          pList.push(line);
          tier1SummariesByKey.set(`sess:${c.session.parentSessionId}`, pList);
        }
        if (c.session.goalId) {
          const gList = tier1SummariesByKey.get(`goal:${c.session.goalId}`) ?? [];
          gList.push(line);
          tier1SummariesByKey.set(`goal:${c.session.goalId}`, gList);
        }
      };

      // Group non-primary recovery into per-goal/parent units so unrelated goals resume in parallel
      // without waiting on a slow leaf subagent in another goal.
      const tier2UnitKeyBySessionId = new Map<string, string>();
      const unitsMap = new Map<
        string,
        { children: RecoveryCandidate[]; parents: RecoveryCandidate[] }
      >();
      const ensureUnit = (key: string) => {
        let unit = unitsMap.get(key);
        if (!unit) {
          unit = { children: [], parents: [] };
          unitsMap.set(key, unit);
        }
        return unit;
      };

      for (const c of tier2) {
        const key = c.session.goalId ? `goal:${c.session.goalId}` : `sess:${c.session.id}`;
        tier2UnitKeyBySessionId.set(c.session.id, key);
        ensureUnit(key).parents.push(c);
      }

      for (const c of tier1) {
        const key =
          (c.session.parentSessionId && tier2UnitKeyBySessionId.get(c.session.parentSessionId)) ||
          (c.session.goalId
            ? `goal:${c.session.goalId}`
            : c.session.parentSessionId
              ? `sess:${c.session.parentSessionId}`
              : `solo:${c.session.id}`);
        ensureUnit(key).children.push(c);
      }

      await Promise.all(
        Array.from(unitsMap.values()).map(async (unit) => {
          if (unit.children.length > 0) {
            await Promise.all(
              unit.children.map((c) =>
                runWithLimit(async () => {
                  if (this.disposed) return;
                  const res = await this.resumeSessionTurn(c.session.id, {
                    interruptedRunId: c.run.id,
                    recoveryAttempt: c.nextAttempt,
                    isAutoResume: true,
                    isGracefulShutdown: c.isGraceful,
                  });
                  recordOutcome(c, res);
                })
              )
            );
          }

          if (unit.parents.length > 0 && !this.disposed) {
            await Promise.all(
              unit.parents.map((c) =>
                runWithLimit(async () => {
                  if (this.disposed) return;
                  const childNotes = [
                    ...(tier1SummariesByKey.get(`sess:${c.session.id}`) ?? []),
                    ...(c.session.goalId
                      ? tier1SummariesByKey.get(`goal:${c.session.goalId}`) ?? []
                      : []),
                  ];
                  const uniqueNotes = Array.from(new Set(childNotes));
                  const extraProgressNote =
                    uniqueNotes.length > 0
                      ? `[服务重启续跑 · 子任务最新进展]\n${uniqueNotes.join('\n')}`
                      : undefined;
                  const res = await this.resumeSessionTurn(c.session.id, {
                    interruptedRunId: c.run.id,
                    recoveryAttempt: c.nextAttempt,
                    isAutoResume: true,
                    isGracefulShutdown: c.isGraceful,
                    extraProgressNote,
                  });
                  recordOutcome(c, res);
                })
              )
            );
          }
        })
      );

      // Tier 3: Primary PMO sessions resume last with consolidated child progress
      for (const c of tier3) {
        if (this.disposed) break;
        const notes = projectOutcomes.get(c.session.projectId) ?? [];
        const extraProgressNote =
          notes.length > 0
            ? `[服务重启续跑 · 已续跑任务最新进展]\n${notes.join('\n')}`
            : undefined;
        const res = await this.resumeSessionTurn(c.session.id, {
          interruptedRunId: c.run.id,
          recoveryAttempt: c.nextAttempt,
          isAutoResume: true,
          isGracefulShutdown: c.isGraceful,
          extraProgressNote,
        });
        if (res.status !== 'skipped') {
          resumedSessionIds.push(c.session.id);
        }
      }

      return { resumedSessionIds, skippedSessionIds, exhaustedSessionIds };
    } finally {
      this.recoveryRunning = false;
      this.reconcileUnreadCompletionWakes();
    }
  }

  async rotatePrimaryPmoWithAgent(projectId: string): Promise<{
    previous: Session | null;
    current: Session;
    handoffSummary: string;
    summarySource: 'agent' | 'fallback';
  }> {
    const project = this.getProjectOrThrow(projectId);
    const previous = this.getPrimaryPmoSession(projectId);
    if (previous?.status === 'running') {
      throw new Error('当前 PMO 指挥台正在执行任务，请等待本轮完成后再换班。');
    }
    let summary: {
      text: string | null;
      source: 'agent' | 'fallback';
      engineId?: string;
      model?: string;
    } = { text: null, source: 'fallback' };
    if (previous) {
      summary = await this.generateAgentHandoverSummary({
        session: previous,
        project,
        mode: 'rotate',
      });
    }
    return this.rotatePrimaryPmo(projectId, {
      summaryBody: summary.text,
      summarySource: summary.source,
      engineId: summary.engineId,
      model: summary.model,
    });
  }

  rotatePrimaryPmo(
    projectId: string,
    options?: {
      summaryBody?: string | null;
      summarySource?: 'agent' | 'fallback';
      engineId?: string;
      model?: string;
    }
  ): {
    previous: Session | null;
    current: Session;
    handoffSummary: string;
    summarySource: 'agent' | 'fallback';
  } {
    const project = this.getProjectOrThrow(projectId);
    const previous = this.getPrimaryPmoSession(projectId);
    const now = Date.now();

    const agentBody = options?.summaryBody?.trim() || '';
    const summarySource: 'agent' | 'fallback' =
      agentBody.length > 0 ? (options?.summarySource ?? 'agent') : 'fallback';

    let recentDigest = '（上一班次暂无对话记录）';
    if (previous) {
      if (!agentBody) {
        const recentMsgs = (
          this.db
            .prepare(
              `SELECT * FROM messages WHERE session_id = ? AND sender_type != 'system' ORDER BY created_at DESC LIMIT 10`
            )
            .all(previous.id) as Record<string, unknown>[]
        )
          .map(mapMessageRow)
          .filter((m) => !m.content.trim().startsWith('【PMO 换班锚点交接'))
          .reverse();
        if (recentMsgs.length > 0) {
          recentDigest = recentMsgs
            .map((m) => {
              const text = m.content.replace(/\s+/g, ' ').trim();
              const clipped = text.length > 320 ? `${text.slice(0, 320)}…` : text;
              return `- [${m.senderType === 'user' ? '用户' : 'PMO'}] ${clipped}`;
            })
            .join('\n');
        }
      }
      this.db
        .prepare(
          `UPDATE sessions SET pmo_role = 'archived_readonly', archived = 1, updated_at = ? WHERE id = ?`
        )
        .run(now, previous.id);
      this.db
        .prepare(
          `UPDATE sessions SET archived = 1, updated_at = ? WHERE parent_session_id = ? AND goal_id IS NULL AND pmo_role = 'task_genie' AND id LIKE 'dm-%'`
        )
        .run(now, previous.id);
      this.broadcast?.({
        type: 'session:updated',
        payload: { session: this.getSessionOrThrow(previous.id) },
      });
    }

    const activeGoals = (
      this.db
        .prepare(
          `SELECT * FROM goals WHERE project_id = ? AND status != 'done' ORDER BY sort_order ASC LIMIT 10`
        )
        .all(projectId) as Record<string, unknown>[]
    ).map(mapGoalRow);
    const activeDigest =
      activeGoals.length > 0
        ? activeGoals
            .map(
              (g) =>
                `- [${g.track === 'side' ? '支线' : '主线'}/${g.status}] ${g.title} (${g.id})`
            )
            .join('\n')
        : '（当前暂无进行中目标）';

    const handoffSummary = [
      `【PMO 换班锚点交接 · ${project.name}】`,
      `项目第一性原理：\n${project.firstPrinciples || '（未设置）'}`,
      `当前活跃任务：\n${activeDigest}`,
      agentBody
        ? `上一班次 Agent 交接备忘录：\n${agentBody}`
        : `上一班次近况摘要（规则兜底）：\n${recentDigest}`,
    ].join('\n\n');

    const newId = `sess-${randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        `INSERT INTO sessions (id, project_id, title, mode, pmo_role, role_id, goal_id, status, archived, created_at, updated_at)
         VALUES (?, ?, 'PMO 指挥台', 'pmo_chat', 'primary', 'role-pmo', NULL, 'idle', 0, ?, ?)`
      )
      .run(newId, projectId, now, now);

    this.insertMessage({
      sessionId: newId,
      senderType: 'system',
      content: handoffSummary,
      metadata: {
        kind: 'pmo_rotation_anchor',
        previousSessionId: previous?.id ?? null,
        summarySource,
        ...(options?.engineId ? { engineId: options.engineId } : {}),
        ...(options?.model ? { model: options.model } : {}),
      },
    });

    const current = this.getSessionOrThrow(newId);
    this.broadcast?.({ type: 'session:updated', payload: { session: current } });
    return {
      previous: previous ? this.getSessionOrThrow(previous.id) : null,
      current,
      handoffSummary,
      summarySource,
    };
  }

  ensureTaskOverviewSession(goalId: string): Session {
    const goalRow = this.db
      .prepare('SELECT * FROM goals WHERE id = ?')
      .get(goalId) as Record<string, unknown> | undefined;
    if (!goalRow) throw new Error(`Goal not found: ${goalId}`);
    const goal = mapGoalRow(goalRow);
    const leadRoleId = goal.assignedRoleId || 'role-pmo';

    const existing = this.db
      .prepare(
        `SELECT * FROM sessions WHERE goal_id = ? AND pmo_role = 'task_overview' ORDER BY updated_at DESC LIMIT 1`
      )
      .get(goalId) as Record<string, unknown> | undefined;
    if (existing) {
      const sess = mapSessionRow(existing);
      if (goal.assignedRoleId && sess.roleId !== goal.assignedRoleId) {
        this.db
          .prepare('UPDATE sessions SET role_id = ?, updated_at = ? WHERE id = ?')
          .run(goal.assignedRoleId, Date.now(), sess.id);
        const synced = this.getSessionOrThrow(sess.id);
        this.broadcast?.({ type: 'session:updated', payload: { session: synced } });
        return synced;
      }
      return sess;
    }

    const id = `sess-${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO sessions (id, project_id, title, mode, pmo_role, role_id, goal_id, worktree_id, status, archived, created_at, updated_at)
         VALUES (?, ?, ?, 'pmo_chat', 'task_overview', ?, ?, ?, 'idle', 0, ?, ?)`
      )
      .run(id, goal.projectId, goal.title, leadRoleId, goal.id, goal.worktreeId ?? null, now, now);

    const created = this.getSessionOrThrow(id);
    this.broadcast?.({ type: 'session:updated', payload: { session: created } });
    return created;
  }

  syncGoalLeadSession(goalId: string, assignedRoleId: string): Session | null {
    const existing = this.db
      .prepare(
        `SELECT id FROM sessions WHERE goal_id = ? AND pmo_role = 'task_overview' ORDER BY updated_at DESC LIMIT 1`
      )
      .get(goalId) as { id: string } | undefined;
    if (!existing) return null;
    this.db
      .prepare('UPDATE sessions SET role_id = ?, updated_at = ? WHERE id = ?')
      .run(assignedRoleId, Date.now(), existing.id);
    const synced = this.getSessionOrThrow(existing.id);
    this.broadcast?.({ type: 'session:updated', payload: { session: synced } });
    return synced;
  }

  summonTaskGenie(goalId: string, roleId: string): Session {
    const goalRow = this.db
      .prepare('SELECT * FROM goals WHERE id = ?')
      .get(goalId) as Record<string, unknown> | undefined;
    if (!goalRow) throw new Error(`Goal not found: ${goalId}`);
    const goal = mapGoalRow(goalRow);

    const role = this.listRoles().find((r) => r.id === roleId);
    if (!role) throw new Error(`Genie not found: ${roleId}`);

    const existing = this.db
      .prepare(
        `SELECT * FROM sessions WHERE goal_id = ? AND role_id = ? AND pmo_role = 'task_genie' AND archived = 0 LIMIT 1`
      )
      .get(goalId, roleId) as Record<string, unknown> | undefined;
    if (existing) return mapSessionRow(existing);

    const id = `sess-${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO sessions (id, project_id, title, mode, pmo_role, role_id, goal_id, worktree_id, status, archived, created_at, updated_at)
         VALUES (?, ?, ?, 'pmo_chat', 'task_genie', ?, ?, ?, 'idle', 0, ?, ?)`
      )
      .run(id, goal.projectId, `${goal.title} · ${role.name}`, role.id, goal.id, goal.worktreeId ?? null, now, now);

    const created = this.getSessionOrThrow(id);
    this.broadcast?.({ type: 'session:updated', payload: { session: created } });
    return created;
  }

  private ensureDirectMentionThread(parentSession: Session, role: Role): Session {
    const existing = this.db
      .prepare(
        `SELECT * FROM sessions
         WHERE project_id = ? AND parent_session_id = ? AND goal_id IS NULL AND role_id = ? AND pmo_role = 'task_genie' AND id LIKE 'dm-%' AND archived = 0
         LIMIT 1`
      )
      .get(parentSession.projectId, parentSession.id, role.id) as Record<string, unknown> | undefined;
    if (existing) return mapSessionRow(existing);

    const id = `dm-${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO sessions (id, project_id, title, mode, pmo_role, role_id, goal_id, worktree_id, parent_session_id, spawn_depth, status, archived, created_at, updated_at)
         VALUES (?, ?, ?, 'pmo_chat', 'task_genie', ?, NULL, NULL, ?, 1, 'idle', 0, ?, ?)`
      )
      .run(
        id,
        parentSession.projectId,
        `${parentSession.title} · ${role.name}`,
        role.id,
        parentSession.id,
        now,
        now
      );

    return this.getSessionOrThrow(id);
  }

  private formatHandoffForCoordinator(runId: string, label: string, finalText: string): string {
    const clean = finalText.trim();
    if (clean.length <= 12000) return clean;
    const { artifactId } = this.contextManager.archiveTextArtifact(runId, label, clean);
    return `${clean.slice(0, 8000).trimEnd()}\n\n…（中间省略，完整回执共 ${clean.length} 字已归档至 #${artifactId}，如需细节请调用 artifact_read）…\n\n${clean.slice(-2000).trimStart()}`;
  }

  private resolveSessionRole(session: Session, roles: Role[], explicitRoleId?: string): Role {
    if (session.pmoRole === 'task_genie') {
      const exact = roles.find((r) => r.id === session.roleId);
      if (exact) return exact;
      const coordinator = roles.find((r) => r.isCoordinator) || roles[0];
      const labelName = session.title.split(' · ')[0]?.trim() || '临时专才';
      return {
        ...coordinator,
        id: session.roleId,
        slug: session.roleId.replace(/^role-/, ''),
        name: labelName,
        title: '临时派生 Subagent',
        isCoordinator: false,
        permission: 'worktree_write',
      };
    }
    if (session.pmoRole === 'task_overview') {
      const goalRow = session.goalId
        ? (this.db.prepare('SELECT assigned_role_id FROM goals WHERE id = ?').get(session.goalId) as
            | { assigned_role_id: string | null }
            | undefined)
        : undefined;
      const leadRoleId = goalRow?.assigned_role_id || session.roleId;
      return (
        roles.find((r) => r.id === leadRoleId) ||
        roles.find((r) => r.id === session.roleId) ||
        roles.find((r) => r.isCoordinator) ||
        roles[0]
      );
    }
    return (
      roles.find((r) => r.id === (explicitRoleId || session.roleId)) ||
      roles.find((r) => r.isCoordinator) ||
      roles[0]
    );
  }

  listSubagentSessions(params: {
    projectId?: string;
    parentSessionId?: string | null;
    goalId?: string | null;
    limit?: number;
  }): Array<{
    childSessionId: string;
    title: string;
    projectId: string;
    parentSessionId: string | null;
    goalId: string | null;
    roleId: string;
    roleName: string;
    status: 'running' | 'stalled' | 'completed' | 'failed' | 'cancelled' | 'idle';
    worktreeId: string | null;
    latestRunId: string | null;
    latestRunStatus: string | null;
    latestRunError: string | null;
    startedAt: number | null;
    finishedAt: number | null;
    promptPreview: string | null;
    summary: string | null;
    createdAt: number;
    updatedAt: number;
  }> {
    const clauses: string[] = [`pmo_role = 'task_genie'`, `archived = 0`];
    const values: unknown[] = [];
    if (params.projectId) {
      clauses.push('project_id = ?');
      values.push(params.projectId);
    }
    if (params.goalId && params.parentSessionId) {
      clauses.push('(goal_id = ? OR parent_session_id = ?)');
      values.push(params.goalId, params.parentSessionId);
    } else if (params.goalId) {
      clauses.push('goal_id = ?');
      values.push(params.goalId);
    } else if (params.parentSessionId) {
      clauses.push('parent_session_id = ?');
      values.push(params.parentSessionId);
    }
    const limit = Math.min(50, Math.max(1, params.limit ?? 20));
    values.push(limit);

    const rows = this.db
      .prepare(
        `SELECT * FROM sessions
         WHERE ${clauses.join(' AND ')}
         ORDER BY updated_at DESC
         LIMIT ?`
      )
      .all(...values) as Record<string, unknown>[];

    const rolesMap = new Map(this.listRoles().map((r) => [r.id, r.name]));
    const latestRunStmt = this.db.prepare(
      `SELECT id, status, error, started_at, finished_at, handoff_summary
       FROM task_runs WHERE session_id = ? ORDER BY started_at DESC LIMIT 1`
    );
    const latestPromptStmt = this.db.prepare(
      `SELECT content FROM messages WHERE session_id = ? AND sender_type = 'user' ORDER BY created_at DESC LIMIT 1`
    );
    const latestReplyStmt = this.db.prepare(
      `SELECT content FROM messages WHERE session_id = ? AND sender_type = 'role' ORDER BY created_at DESC LIMIT 1`
    );

    return rows.map((row) => {
      const sess = mapSessionRow(row);
      const run = latestRunStmt.get(sess.id) as
        | {
            id: string;
            status: string;
            error: string | null;
            started_at: number;
            finished_at: number | null;
            handoff_summary: string | null;
          }
        | undefined;
      const promptRow = latestPromptStmt.get(sess.id) as { content: string } | undefined;
      const replyRow = latestReplyStmt.get(sess.id) as { content: string } | undefined;

      let status: 'running' | 'stalled' | 'completed' | 'failed' | 'cancelled' | 'idle' = 'idle';
      if (sess.status === 'running' || run?.status === 'running' || run?.status === 'queued') {
        status = 'running';
      } else if (sess.status === 'stalled' || run?.status === 'stalled') {
        status = 'stalled';
      } else if (run?.status === 'completed') {
        status = 'completed';
      } else if (run?.status === 'failed') {
        status = 'failed';
      } else if (run?.status === 'cancelled') {
        status = 'cancelled';
      }

      const rawSummary = run?.handoff_summary || replyRow?.content || run?.error || '';
      const cleanSummary = rawSummary ? rawSummary.replace(/\s+/g, ' ').trim().slice(0, 240) : null;
      const cleanPrompt = promptRow?.content
        ? promptRow.content.replace(/\s+/g, ' ').trim().slice(0, 160)
        : null;
      const roleName = rolesMap.get(sess.roleId) || sess.title.split(' · ')[0]?.trim() || sess.roleId;

      return {
        childSessionId: sess.id,
        title: sess.title,
        projectId: sess.projectId,
        parentSessionId: sess.parentSessionId ?? null,
        goalId: sess.goalId ?? null,
        roleId: sess.roleId,
        roleName,
        status,
        worktreeId: sess.worktreeId ?? null,
        latestRunId: run?.id ?? null,
        latestRunStatus: run?.status ?? null,
        latestRunError: run?.error ?? null,
        startedAt: run?.started_at ?? null,
        finishedAt: run?.finished_at ?? null,
        promptPreview: cleanPrompt,
        summary: cleanSummary,
        createdAt: sess.createdAt,
        updatedAt: sess.updatedAt,
      };
    });
  }

  getSubagentSessionResult(childSessionId: string): {
    childSessionId: string;
    title: string;
    projectId: string;
    parentSessionId: string | null;
    goalId: string | null;
    roleId: string;
    roleName: string;
    status: 'running' | 'stalled' | 'completed' | 'failed' | 'cancelled' | 'idle';
    worktreeId: string | null;
    latestRunId: string | null;
    latestRunStatus: string | null;
    latestRunError: string | null;
    startedAt: number | null;
    finishedAt: number | null;
    prompt: string | null;
    handoffSummary: string | null;
    finalText: string | null;
    truncated?: boolean;
    totalLength?: number;
  } | null {
    const sessRow = this.db
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(childSessionId) as Record<string, unknown> | undefined;
    if (!sessRow) return null;
    const sess = mapSessionRow(sessRow);
    const rolesMap = new Map(this.listRoles().map((r) => [r.id, r.name]));
    const roleName = rolesMap.get(sess.roleId) || sess.title.split(' · ')[0]?.trim() || sess.roleId;

    const run = this.db
      .prepare(
        `SELECT id, status, error, started_at, finished_at, handoff_summary
         FROM task_runs WHERE session_id = ? ORDER BY started_at DESC LIMIT 1`
      )
      .get(sess.id) as
      | {
          id: string;
          status: string;
          error: string | null;
          started_at: number;
          finished_at: number | null;
          handoff_summary: string | null;
        }
      | undefined;

    const promptRow = this.db
      .prepare(
        `SELECT content FROM messages WHERE session_id = ? AND sender_type = 'user' ORDER BY created_at DESC LIMIT 1`
      )
      .get(sess.id) as { content: string } | undefined;
    const replyRow = this.db
      .prepare(
        `SELECT content FROM messages WHERE session_id = ? AND sender_type = 'role' ORDER BY created_at DESC LIMIT 1`
      )
      .get(sess.id) as { content: string } | undefined;

    let status: 'running' | 'stalled' | 'completed' | 'failed' | 'cancelled' | 'idle' = 'idle';
    if (sess.status === 'running' || run?.status === 'running' || run?.status === 'queued') {
      status = 'running';
    } else if (sess.status === 'stalled' || run?.status === 'stalled') {
      status = 'stalled';
    } else if (run?.status === 'completed') {
      status = 'completed';
    } else if (run?.status === 'failed') {
      status = 'failed';
    } else if (run?.status === 'cancelled') {
      status = 'cancelled';
    }

    const rawText = replyRow?.content ?? null;
    const maxLen = 24_000;
    let finalText = rawText;
    let truncated = false;
    let totalLength: number | undefined;
    if (rawText && rawText.length > maxLen) {
      truncated = true;
      totalLength = rawText.length;
      finalText = `${rawText.slice(0, 18_000).trimEnd()}\n\n…（中间省略，完整回复共 ${rawText.length} 字）…\n\n${rawText.slice(-4000).trimStart()}`;
    }

    return {
      childSessionId: sess.id,
      title: sess.title,
      projectId: sess.projectId,
      parentSessionId: sess.parentSessionId ?? null,
      goalId: sess.goalId ?? null,
      roleId: sess.roleId,
      roleName,
      status,
      worktreeId: sess.worktreeId ?? null,
      latestRunId: run?.id ?? null,
      latestRunStatus: run?.status ?? null,
      latestRunError: run?.error ?? null,
      startedAt: run?.started_at ?? null,
      finishedAt: run?.finished_at ?? null,
      prompt: promptRow?.content ?? null,
      handoffSummary: run?.handoff_summary ?? null,
      finalText,
      ...(truncated ? { truncated, totalLength } : {}),
    };
  }

  /**
   * Builds a compact per-turn factual status block for child subagents that are still running
   * or finished/failed AFTER the parent's last completed turn (e.g. after a 404/abort/restart).
   * Returns empty string on normal turns with no unseen child activity (progressive exposure).
   */
  private buildChildSubagentUpdatesSection(session: Session): string {
    const lastCompletedRow = this.db
      .prepare(
        `SELECT MAX(COALESCE(finished_at, started_at)) as ts
         FROM task_runs
         WHERE session_id = ? AND status = 'completed'`
      )
      .get(session.id) as { ts: number | null } | undefined;
    const lastParentCompletedAt = Number(lastCompletedRow?.ts ?? 0);

    const children = this.listSubagentSessions({
      projectId: session.projectId,
      parentSessionId: session.id,
      goalId: session.pmoRole === 'task_overview' ? session.goalId ?? undefined : undefined,
      limit: 20,
    });

    const relevantChildren = children.filter((c) => {
      if (c.status === 'running' || c.status === 'stalled') return true;
      const activityTs = c.finishedAt ?? c.updatedAt ?? c.createdAt;
      return activityTs > lastParentCompletedAt;
    });

    const statusLabel = (s: string) => {
      switch (s) {
        case 'completed':
          return '已完成';
        case 'running':
        case 'queued':
          return '运行中';
        case 'stalled':
          return '停滞';
        case 'failed':
          return '失败';
        case 'cancelled':
          return '已取消';
        default:
          return '空闲';
      }
    };

    const lines: string[] = relevantChildren.slice(0, 10).map((c) => {
      const scopeBits = [
        `childSessionId=${c.childSessionId}`,
        c.goalId ? `goalId=${c.goalId}` : '',
        `状态=${statusLabel(c.status)}`,
      ]
        .filter(Boolean)
        .join(', ');
      const snippet = c.summary ? `：${c.summary.slice(0, 140)}` : '';
      return `- ${c.roleName} (${scopeBits})${snippet}`;
    });

    // For Primary PMO, also include recently running/finished Task Lead (task_overview) dispatches
    if (session.pmoRole === 'primary') {
      const leadRows = this.db
        .prepare(
          `SELECT s.id as session_id, s.title, s.goal_id, s.role_id, s.status as sess_status,
                  r.status as run_status, r.handoff_summary, r.error, r.finished_at, r.started_at
           FROM sessions s
           JOIN task_runs r ON r.id = (
             SELECT r2.id FROM task_runs r2
             WHERE r2.session_id = s.id AND r2.origin_kind = 'lead_dispatch'
             ORDER BY r2.started_at DESC LIMIT 1
           )
           WHERE s.project_id = ? AND s.pmo_role = 'task_overview' AND s.archived = 0
           ORDER BY COALESCE(r.finished_at, r.started_at) DESC
           LIMIT 10`
        )
        .all(session.projectId) as Array<{
        session_id: string;
        title: string;
        goal_id: string | null;
        role_id: string;
        sess_status: string;
        run_status: string;
        handoff_summary: string | null;
        error: string | null;
        finished_at: number | null;
        started_at: number;
      }>;

      const rolesMap = new Map(this.listRoles().map((r) => [r.id, r.name]));
      for (const lr of leadRows) {
        const isActive =
          lr.sess_status === 'running' ||
          lr.run_status === 'running' ||
          lr.run_status === 'queued' ||
          lr.run_status === 'stalled';
        const activityTs = lr.finished_at ?? lr.started_at;
        if (!isActive && activityTs <= lastParentCompletedAt) continue;
        const derivedStatus = isActive ? (lr.run_status === 'stalled' ? 'stalled' : 'running') : lr.run_status;
        const roleName = rolesMap.get(lr.role_id) || 'Task Lead';
        const snippetRaw = lr.handoff_summary || lr.error || '';
        const snippet = snippetRaw ? `：${snippetRaw.replace(/\s+/g, ' ').trim().slice(0, 140)}` : '';
        lines.push(
          `- Task Lead ${roleName} 「${lr.title}」 (${lr.goal_id ? `goalId=${lr.goal_id}, ` : ''}sessionId=${lr.session_id}, 状态=${statusLabel(derivedStatus)})${snippet}`
        );
      }
    }

    if (lines.length === 0) return '';

    return `[已派子任务最新实况（上次完成回复之后仍在运行或已完结；按需调用 subagent_read(childSessionId) 或 context_read(goalId) 查看完整输出）]\n${lines.slice(0, 14).join('\n')}`;
  }

  async spawnSubagent(input: {
    projectId: string;
    parentSessionId: string;
    goalId?: string | null;
    roleSlug?: string;
    roleId?: string;
    label?: string;
    prompt: string;
    systemPrompt?: string;
    engineId?: string;
    model?: string;
    effort?: string;
    permission?: RolePermission;
    workspaceMode?: WorkspaceSpawnMode;
    contextMode?: ContextIsolationMode;
    wait?: boolean;
  }): Promise<{
    childSessionId: string;
    runId?: string;
    status: 'completed' | 'running' | 'failed';
    roleId: string;
    roleName: string;
    engineId?: string;
    model?: string;
    worktreeId?: string | null;
    finalText?: string;
    error?: string;
  }> {
    const parent = this.getSessionOrThrow(input.parentSessionId);
    const nextDepth = (parent.spawnDepth ?? 0) + 1;
    if (nextDepth > 3) {
      throw new Error('已达到最大 Subagent 嵌套深度上限 (3)，请直接向父级汇报结论。');
    }

    const project = this.getProjectOrThrow(input.projectId || parent.projectId);
    const roles = this.listRoles();
    const roleHints = roles.map((r) => `${r.slug}(${r.name})`).join(' / ');
    if (!input.roleId && !input.roleSlug && !input.label?.trim()) {
      throw new Error(
        `请指定已有 Genie 的 roleSlug 或名称（${roleHints}，可先调 genie_list 查看），或仅在均不满足时填写具体的专才 label。`
      );
    }
    const rawSlug = input.roleSlug?.trim().toLowerCase();
    const rawLabel = input.label?.trim().toLowerCase();
    const matchedPreset =
      (input.roleId ? roles.find((r) => r.id === input.roleId) : undefined) ||
      (rawSlug
        ? roles.find(
            (r) => r.slug.toLowerCase() === rawSlug || r.name.toLowerCase() === rawSlug
          )
        : undefined) ||
      (rawLabel
        ? roles.find(
            (r) => r.name.toLowerCase() === rawLabel || r.slug.toLowerCase() === rawLabel
          )
        : undefined);

    const baseRole = matchedPreset || roles.find((r) => r.isCoordinator) || roles[0];
    const cleanLabel =
      input.label?.trim() || (matchedPreset ? matchedPreset.name : input.roleSlug?.trim() || '');
    const bannedGenericLabels = new Set([
      '临时专家',
      '临时',
      '专家',
      '临时工',
      'worker',
      'subagent',
      'adhoc',
    ]);
    if (!matchedPreset && (!cleanLabel || bannedGenericLabels.has(cleanLabel.toLowerCase()))) {
      throw new Error(
        `请不要使用泛泛的「${cleanLabel || '空名称'}」作为临时工牌：已有角色请传 roleSlug（${roleHints}），调研类优先用 researcher；如确需临时派生请提供具体专才名称（如「远程组网架构顾问」）。`
      );
    }
    const customSlug =
      matchedPreset?.slug ||
      `adhoc-${cleanLabel
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'worker'}`;

    const resolvedRole: Role = {
      ...baseRole,
      id: matchedPreset ? matchedPreset.id : `role-${customSlug}`,
      slug: customSlug,
      name: cleanLabel,
      title: matchedPreset ? matchedPreset.title : '临时派生 Subagent',
      isCoordinator: false,
      permission: input.permission ?? (matchedPreset ? matchedPreset.permission : 'worktree_write'),
      primaryEngineId: input.engineId || baseRole.primaryEngineId,
      primaryModel: input.model || (input.engineId ? 'default' : baseRole.primaryModel),
      primaryEffort: input.effort || baseRole.primaryEffort,
      systemPrompt: input.systemPrompt
        ? matchedPreset
          ? `${matchedPreset.systemPrompt}\n\n[专项补充指令]\n${input.systemPrompt}`
          : input.systemPrompt
        : matchedPreset
          ? matchedPreset.systemPrompt
          : `你是临时派生的专项 Subagent「${cleanLabel}」。请聚焦父级分配的具体任务，独立核查并给出清晰可验证的结果。`,
    };

    const effectiveGoalId = input.goalId !== undefined ? input.goalId : parent.goalId ?? null;
    const workspaceMode: WorkspaceSpawnMode =
      input.workspaceMode ??
      (resolvedRole.permission === 'read_only'
        ? 'inherit'
        : effectiveGoalId
          ? 'shared_worktree'
          : 'isolated_worktree');
    const contextMode: ContextIsolationMode = input.contextMode ?? 'facts_only';

    const normalizedPrompt = input.prompt.replace(/\s+/g, ' ').trim();
    const dedupKey = `${parent.id}::${effectiveGoalId ?? ''}::${resolvedRole.id}::${normalizedPrompt}`;
    const inflight = this.inflightSubagentSpawns.get(dedupKey);
    if (inflight) {
      if (input.wait === false) {
        const existingSess = this.db
          .prepare('SELECT worktree_id FROM sessions WHERE id = ?')
          .get(inflight.childSessionId) as { worktree_id: string | null } | undefined;
        return {
          childSessionId: inflight.childSessionId,
          status: 'running',
          roleId: resolvedRole.id,
          roleName: resolvedRole.name,
          worktreeId: existingSess?.worktree_id ?? null,
        };
      }
      return inflight.promise;
    }

    const parentOriginRunRow = this.db
      .prepare(
        `SELECT id FROM task_runs WHERE session_id = ? AND status IN ('running', 'queued') ORDER BY started_at DESC LIMIT 1`
      )
      .get(parent.id) as { id: string } | undefined;
    const parentOriginRunId = parentOriginRunRow?.id ?? null;

    let inheritedWorktreeId: string | null = null;
    let preCreatedIsolatedWorktree = false;
    if (workspaceMode === 'shared_worktree' && effectiveGoalId) {
      const gRow = this.db
        .prepare('SELECT worktree_id, title FROM goals WHERE id = ?')
        .get(effectiveGoalId) as { worktree_id: string | null; title?: string } | undefined;
      inheritedWorktreeId = gRow?.worktree_id ?? parent.worktreeId ?? null;
    } else if (workspaceMode === 'inherit') {
      inheritedWorktreeId = parent.worktreeId ?? null;
    } else if (
      workspaceMode === 'isolated_worktree' &&
      resolvedRole.permission !== 'read_only' &&
      (await isGitRepo(project.repoPath)) &&
      (await hasHeadCommit(project.repoPath))
    ) {
      const wt = await this.writeLock.withLock(`git-wt:${project.id}`, () =>
        createWorktree({
          db: this.db,
          worktreeRoot: this.paths.worktreeRoot,
          projectId: project.id,
          repoPath: project.repoPath,
          goalId: effectiveGoalId,
          baseBranch: project.defaultBranch,
        })
      );
      inheritedWorktreeId = wt.id;
      preCreatedIsolatedWorktree = true;
    }

    const goalTitleRow = effectiveGoalId
      ? (this.db.prepare('SELECT title FROM goals WHERE id = ?').get(effectiveGoalId) as
          | { title: string }
          | undefined)
      : undefined;
    const childTitle = goalTitleRow
      ? `${resolvedRole.name} · ${goalTitleRow.title}`
      : `${resolvedRole.name} · Subagent`;

    const childId = `sess-${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO sessions (
          id, project_id, title, mode, pmo_role, role_id, goal_id,
          worktree_id, status, archived, parent_session_id, spawn_depth, created_at, updated_at
        ) VALUES (?, ?, ?, 'pmo_chat', 'task_genie', ?, ?, ?, 'running', 0, ?, ?, ?, ?)`
      )
      .run(
        childId,
        project.id,
        childTitle,
        resolvedRole.id,
        effectiveGoalId,
        inheritedWorktreeId,
        parent.id,
        nextDepth,
        now,
        now
      );

    const childSession = this.getSessionOrThrow(childId);
    this.broadcast?.({ type: 'session:updated', payload: { session: childSession } });

    this.insertMessage({
      sessionId: childId,
      senderType: 'user',
      content: input.prompt,
      metadata: {
        kind: 'subagent_spawn_prompt',
        parentSessionId: parent.id,
        contextMode,
        workspaceMode,
      },
    });

    const capsuleMode: 'none' | 'facts_only' | 'full' =
      contextMode === 'isolated'
        ? 'none'
        : contextMode === 'handoff'
          ? 'full'
          : 'facts_only';

    const overviewForReceipt =
      effectiveGoalId && parent.pmoRole !== 'task_overview'
        ? this.findActiveTaskOverviewSession(effectiveGoalId)
        : null;

    const executeChild = async () => {
      try {
        const res = await this.dispatchRoleTask({
          session: childSession,
          project,
          role: resolvedRole,
          prompt: input.prompt,
          goalId: effectiveGoalId,
          modelOverride: input.model,
          effortOverride: input.effort,
          permissionPreset: resolvedRole.permission === 'read_only' ? 'read_only' : 'auto',
          useWorktree: workspaceMode !== 'inherit' && resolvedRole.permission !== 'read_only',
          forceIsolatedWorktree:
            workspaceMode === 'isolated_worktree' && !preCreatedIsolatedWorktree,
          capsuleMode,
          extraContextNote: `[Subagent 隔离配置] parentSessionId=${parent.id}, spawnDepth=${nextDepth}, contextMode=${contextMode}, workspaceMode=${workspaceMode}`,
          streamToChat: true,
          originKind: 'subagent_spawn',
          parentSyncRunId: input.wait !== false ? parentOriginRunId : null,
        });

        this.saveRoleReplyMessage({
          sessionId: childId,
          roleId: resolvedRole.id,
          content: res.finalText,
          collapsedTrace: res.trace,
          metadata: {
            kind: 'subagent_reply',
            parentSessionId: parent.id,
            degradedNotice: res.degradedNotice,
          },
        });

        if (overviewForReceipt) {
          const brief = (res.handoffSummary || res.finalText).replace(/\s+/g, ' ').trim().slice(0, 260);
          this.createSessionReport({
            projectId: project.id,
            targetSessionId: overviewForReceipt.id,
            sourceSessionId: childId,
            goalId: effectiveGoalId,
            roleId: resolvedRole.id,
            roleName: resolvedRole.name,
            kind: 'completion',
            title: `${resolvedRole.name} 已完成子任务`,
            summary: brief || '已输出结论',
            detail: res.finalText.trim().slice(0, 2000) || null,
          });
        } else if (input.wait === false && parent.pmoRole === 'task_overview') {
          const brief = (res.handoffSummary || res.finalText).replace(/\s+/g, ' ').trim().slice(0, 260);
          this.createSessionReport({
            projectId: project.id,
            targetSessionId: parent.id,
            sourceSessionId: childId,
            goalId: effectiveGoalId,
            roleId: resolvedRole.id,
            roleName: resolvedRole.name,
            kind: 'completion',
            title: `${resolvedRole.name} 已完成异步子任务`,
            summary: brief || '已输出结论',
            detail: res.finalText.trim().slice(0, 2000) || null,
          });
        }

        const primary = this.getPrimaryPmoSession(project.id);
        const parentDetached =
          input.wait !== false &&
          (parentOriginRunId
            ? (() => {
                const r = this.db
                  .prepare('SELECT status FROM task_runs WHERE id = ?')
                  .get(parentOriginRunId) as { status: string } | undefined;
                return Boolean(r && r.status !== 'running' && r.status !== 'queued');
              })()
            : this.getSessionOrThrow(parent.id).status !== 'running');
        const shouldSurfaceToParent = input.wait === false || parentDetached;
        const shouldWake = input.wait === false;
        const handledInternallyBySubCoordinator =
          parent.pmoRole === 'task_genie' && input.wait !== false && !parentDetached;
        const blocker = detectGenieBlockerReport(res.finalText, res.trace);
        if (blocker.blocked) {
          if (!handledInternallyBySubCoordinator) {
            this.reportIncidentToPmo({
              projectId: project.id,
              goalId: effectiveGoalId,
              sessionId: childId,
              runId: res.run.id,
              roleId: resolvedRole.id,
              roleName: resolvedRole.name,
              severity: 'blocker',
              category: 'self_reported_blocker',
              summary: blocker.reason || 'Subagent 汇报遇到阻断，任务未完成',
              detail: res.handoffSummary,
              wakePmo: shouldWake,
            });
          }
        } else if (shouldSurfaceToParent && parent.pmoRole === 'primary' && primary) {
          const cleanAsyncText = res.finalText.trim();
          let asyncDigest = cleanAsyncText || res.handoffSummary || '已输出结论';
          if (cleanAsyncText.length > 2000) {
            const { artifactId } = this.contextManager.archiveTextArtifact(
              res.run.id,
              `subagent:${resolvedRole.slug}`,
              cleanAsyncText
            );
            asyncDigest = `${cleanAsyncText.slice(0, 1600).trimEnd()}\n…（完整结果共 ${cleanAsyncText.length} 字已归档至 #${artifactId}，如需细节请调用 artifact_read 或 subagent_read）`;
          }
          const completionHeading = parentDetached ? '已在后台完成' : '已完成异步任务';
          this.notifyPrimaryPmo(
            project.id,
            `✅ **${resolvedRole.name}**（\`${childId}\`）${completionHeading}：\n${asyncDigest}`,
            {
              goalId: effectiveGoalId,
              sourceSessionId: childId,
              event: parentDetached ? 'subagent_detached_completed' : 'subagent_async_completed',
            }
          );
          if (input.wait === false) {
            this.recordAsyncCompletionForPmo(project.id, {
              label: resolvedRole.name,
              sessionId: childId,
              goalId: effectiveGoalId,
              summary: (res.handoffSummary || res.finalText).replace(/\s+/g, ' ').trim() || '已输出结论',
            });
          }
        } else if (parentDetached && !overviewForReceipt && parent.pmoRole === 'task_overview') {
          const brief = (res.handoffSummary || res.finalText).replace(/\s+/g, ' ').trim().slice(0, 260);
          this.createSessionReport({
            projectId: project.id,
            targetSessionId: parent.id,
            sourceSessionId: childId,
            goalId: effectiveGoalId,
            roleId: resolvedRole.id,
            roleName: resolvedRole.name,
            kind: 'completion',
            title: `${resolvedRole.name} 已在后台完成`,
            summary: brief || '已输出结论',
            detail: res.finalText.trim().slice(0, 2000) || null,
          });
        }

        const latestChild = this.getSessionOrThrow(childId);
        return {
          childSessionId: childId,
          runId: res.run.id,
          status: 'completed' as const,
          roleId: resolvedRole.id,
          roleName: resolvedRole.name,
          engineId: res.run.engineId,
          model: res.run.model ?? undefined,
          worktreeId: latestChild.worktreeId ?? null,
          finalText: res.finalText,
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.insertMessage({
          sessionId: childId,
          senderType: 'system',
          content: `⚠️ Subagent 执行失败：${errMsg}`,
          metadata: { kind: 'subagent_error', parentSessionId: parent.id },
        });
        if (overviewForReceipt) {
          this.createSessionReport({
            projectId: project.id,
            targetSessionId: overviewForReceipt.id,
            sourceSessionId: childId,
            goalId: effectiveGoalId,
            roleId: resolvedRole.id,
            roleName: resolvedRole.name,
            kind: 'error',
            title: `${resolvedRole.name} 执行失败`,
            summary: errMsg.slice(0, 300),
            detail: errMsg,
          });
        } else if (input.wait === false && parent.pmoRole === 'task_overview') {
          this.createSessionReport({
            projectId: project.id,
            targetSessionId: parent.id,
            sourceSessionId: childId,
            goalId: effectiveGoalId,
            roleId: resolvedRole.id,
            roleName: resolvedRole.name,
            kind: 'error',
            title: `${resolvedRole.name} 执行失败`,
            summary: errMsg.slice(0, 300),
            detail: errMsg,
          });
        }
        const handledErrInternally =
          parent.pmoRole === 'task_genie' && input.wait !== false;
        if (!/aborted/i.test(errMsg) && !handledErrInternally) {
          this.reportIncidentToPmo({
            projectId: project.id,
            goalId: effectiveGoalId,
            sessionId: childId,
            roleId: resolvedRole.id,
            roleName: resolvedRole.name,
            severity: 'error',
            category: 'runtime_error',
            summary: `Subagent 执行失败：${errMsg.slice(0, 200)}`,
            detail: errMsg,
            wakePmo: input.wait === false,
          });
        }
        return {
          childSessionId: childId,
          status: 'failed' as const,
          roleId: resolvedRole.id,
          roleName: resolvedRole.name,
          error: errMsg,
        };
      } finally {
        try {
          this.db
            .prepare(`UPDATE sessions SET status = 'idle', updated_at = ? WHERE id = ?`)
            .run(Date.now(), childId);
          this.broadcast?.({
            type: 'session:updated',
            payload: { session: this.getSessionOrThrow(childId) },
          });
        } catch {
          // Ignore shutdown races if DB closed while background child was unwinding
        }
      }
    };

    const execPromise = executeChild().finally(() => {
      if (this.inflightSubagentSpawns.get(dedupKey)?.childSessionId === childId) {
        this.inflightSubagentSpawns.delete(dedupKey);
      }
    });
    this.inflightSubagentSpawns.set(dedupKey, { childSessionId: childId, promise: execPromise });

    if (input.wait === false) {
      void execPromise.catch(() => {
        // Guard against unhandled rejection if daemon shuts down while async child unwinds
      });
      return {
        childSessionId: childId,
        status: 'running',
        roleId: resolvedRole.id,
        roleName: resolvedRole.name,
        worktreeId: inheritedWorktreeId,
      };
    }

    return execPromise;
  }

  async sendToSubagent(
    childSessionId: string,
    input: {
      content: string;
      parentSessionId?: string;
      engineId?: string;
      model?: string;
      effort?: string;
      wait?: boolean;
    }
  ): Promise<{
    childSessionId: string;
    runId?: string;
    status: 'completed' | 'running' | 'failed';
    finalText?: string;
    error?: string;
  }> {
    const child = this.getSessionOrThrow(childSessionId);
    const project = this.getProjectOrThrow(child.projectId);
    const roles = this.listRoles();
    const baseRole = this.resolveSessionRole(child, roles);
    const role: Role =
      input.engineId || input.model || input.effort
        ? {
            ...baseRole,
            primaryEngineId: input.engineId || baseRole.primaryEngineId,
            primaryModel: input.model || (input.engineId ? 'default' : baseRole.primaryModel),
            primaryEffort: input.effort || baseRole.primaryEffort,
          }
        : baseRole;

    const effectiveParentId = input.parentSessionId ?? child.parentSessionId ?? null;
    const parentOriginRunRow = effectiveParentId
      ? (this.db
          .prepare(
            `SELECT id FROM task_runs WHERE session_id = ? AND status IN ('running', 'queued') ORDER BY started_at DESC LIMIT 1`
          )
          .get(effectiveParentId) as { id: string } | undefined)
      : undefined;
    const parentOriginRunId = parentOriginRunRow?.id ?? null;

    this.db
      .prepare(`UPDATE sessions SET status = 'running', archived = 0, updated_at = ? WHERE id = ?`)
      .run(Date.now(), childSessionId);
    this.broadcast?.({
      type: 'session:updated',
      payload: { session: this.getSessionOrThrow(childSessionId) },
    });

    this.insertMessage({
      sessionId: childSessionId,
      senderType: 'user',
      content: input.content,
      metadata: {
        kind: 'subagent_followup',
        parentSessionId: effectiveParentId,
      },
    });

    const runTurn = async () => {
      try {
        const res = await this.dispatchRoleTask({
          session: child,
          project,
          role,
          prompt: input.content,
          goalId: child.goalId ?? null,
          modelOverride: input.model,
          effortOverride: input.effort,
          permissionPreset: role.permission === 'read_only' ? 'read_only' : 'auto',
          resumeSessionId: child.externalSessionId,
          useWorktree: Boolean(child.worktreeId) && role.permission !== 'read_only',
          streamToChat: true,
          originKind: 'subagent_send',
        });

        this.saveRoleReplyMessage({
          sessionId: childSessionId,
          roleId: role.id,
          content: res.finalText,
          collapsedTrace: res.trace,
          metadata: {
            kind: 'subagent_reply',
            degradedNotice: res.degradedNotice,
          },
        });

        const primary = this.getPrimaryPmoSession(project.id);
        const parentSession = effectiveParentId
          ? (() => {
              try {
                return this.getSessionOrThrow(effectiveParentId);
              } catch {
                return null;
              }
            })()
          : null;
        const parentDetached =
          input.wait !== false &&
          Boolean(effectiveParentId) &&
          (parentOriginRunId
            ? (() => {
                const r = this.db
                  .prepare('SELECT status FROM task_runs WHERE id = ?')
                  .get(parentOriginRunId) as { status: string } | undefined;
                return Boolean(r && r.status !== 'running' && r.status !== 'queued');
              })()
            : parentSession
              ? parentSession.status !== 'running'
              : false);
        const shouldSurfaceAsync = input.wait === false || parentDetached;

        const blocker = detectGenieBlockerReport(res.finalText, res.trace);
        if (blocker.blocked) {
          this.reportIncidentToPmo({
            projectId: project.id,
            goalId: child.goalId ?? null,
            sessionId: childSessionId,
            runId: res.run.id,
            roleId: role.id,
            roleName: role.name,
            severity: 'blocker',
            category: 'self_reported_blocker',
            summary: blocker.reason || 'Subagent 汇报遇到阻断，任务未完成',
            detail: res.handoffSummary,
            wakePmo: input.wait === false,
          });
        } else if (shouldSurfaceAsync) {
          const brief = (res.handoffSummary || res.finalText)
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 260);
          if (child.goalId) {
            const activeOverview = this.findActiveTaskOverviewSession(child.goalId);
            if (activeOverview && activeOverview.id !== childSessionId) {
              this.createSessionReport({
                projectId: project.id,
                targetSessionId: activeOverview.id,
                sourceSessionId: childSessionId,
                goalId: child.goalId,
                roleId: role.id,
                roleName: role.name,
                kind: 'completion',
                title: `${role.name} 已完成续接迭代`,
                summary: brief || '已输出结论',
                detail: res.finalText.trim().slice(0, 2000) || null,
              });
            }
          }
          if (primary && (!parentSession || parentSession.pmoRole === 'primary')) {
            const cleanAsyncText = res.finalText.trim();
            let asyncDigest = cleanAsyncText || res.handoffSummary || '已输出结论';
            if (cleanAsyncText.length > 2000) {
              const { artifactId } = this.contextManager.archiveTextArtifact(
                res.run.id,
                `subagent:${role.slug}`,
                cleanAsyncText
              );
              asyncDigest = `${cleanAsyncText.slice(0, 1600).trimEnd()}\n…（完整结果共 ${cleanAsyncText.length} 字已归档至 #${artifactId}，如需细节请调用 artifact_read 或 subagent_read）`;
            }
            const completionHeading = parentDetached ? '已在后台完成续接' : '已完成异步续接';
            this.notifyPrimaryPmo(
              project.id,
              `✅ **${role.name}**（\`${childSessionId}\`）${completionHeading}：\n${asyncDigest}`,
              {
                goalId: child.goalId ?? null,
                sourceSessionId: childSessionId,
                roleId: role.id,
                roleName: role.name,
                event: parentDetached ? 'subagent_detached_completed' : 'subagent_async_completed',
              }
            );
            if (input.wait === false) {
              this.recordAsyncCompletionForPmo(project.id, {
                label: role.name,
                sessionId: childSessionId,
                goalId: child.goalId ?? null,
                summary: brief || '已输出结论',
              });
            }
          }
        }

        return {
          childSessionId,
          runId: res.run.id,
          status: 'completed' as const,
          finalText: res.finalText,
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.insertMessage({
          sessionId: childSessionId,
          senderType: 'system',
          content: `⚠️ Subagent 续接失败：${errMsg}`,
          metadata: { kind: 'subagent_error' },
        });
        if (!/aborted/i.test(errMsg)) {
          this.reportIncidentToPmo({
            projectId: project.id,
            goalId: child.goalId ?? null,
            sessionId: childSessionId,
            roleId: role.id,
            roleName: role.name,
            severity: 'error',
            category: 'runtime_error',
            summary: `Subagent 续接失败：${errMsg.slice(0, 200)}`,
            detail: errMsg,
            wakePmo: input.wait === false,
          });
        }
        return {
          childSessionId,
          status: 'failed' as const,
          error: errMsg,
        };
      } finally {
        this.db
          .prepare(`UPDATE sessions SET status = 'idle', updated_at = ? WHERE id = ?`)
          .run(Date.now(), childSessionId);
        this.broadcast?.({
          type: 'session:updated',
          payload: { session: this.getSessionOrThrow(childSessionId) },
        });
      }
    };

    if (input.wait === false) {
      void runTurn();
      return { childSessionId, status: 'running' };
    }

    return runTurn();
  }

  async leadDispatch(
    goalId: string,
    input: { prompt: string; parentSessionId?: string; wait?: boolean }
  ): Promise<{
    goalId: string;
    overviewSessionId: string;
    leadRoleId: string;
    leadRoleName: string;
    status: 'completed' | 'running' | 'failed';
    finalText?: string;
    error?: string;
  }> {
    const overview = this.ensureTaskOverviewSession(goalId);
    const project = this.getProjectOrThrow(overview.projectId);
    const roles = this.listRoles();
    const leadRole = this.resolveSessionRole(overview, roles);

    const senderLabel = input.parentSessionId
      ? this.getSessionOrThrow(input.parentSessionId).title
      : '全局 PMO';

    this.db
      .prepare(`UPDATE sessions SET status = 'running', archived = 0, updated_at = ? WHERE id = ?`)
      .run(Date.now(), overview.id);
    this.broadcast?.({
      type: 'session:updated',
      payload: { session: this.getSessionOrThrow(overview.id) },
    });

    const promptText = `【来自 ${senderLabel} 的委托】\n${input.prompt}`;
    this.insertMessage({
      sessionId: overview.id,
      senderType: 'user',
      content: promptText,
      metadata: {
        kind: 'lead_dispatch_handoff',
        parentSessionId: input.parentSessionId ?? null,
      },
    });

    const primary = this.getPrimaryPmoSession(project.id);
    const shouldWake =
      input.wait === false || Boolean(primary && input.parentSessionId !== primary.id);

    const runLead = async () => {
      try {
        const unreadLeadReports = this.listUnreadSessionReports(overview.id, 12);
        const unreadLeadSection = this.buildUnreadReportsPromptSection(unreadLeadReports);
        const leadPrompt = [unreadLeadSection, promptText].filter(Boolean).join('\n\n');
        const res = await this.dispatchRoleTask({
          session: overview,
          project,
          role: leadRole,
          prompt: leadPrompt,
          goalId,
          permissionPreset: leadRole.permission === 'read_only' ? 'read_only' : 'auto',
          resumeSessionId: overview.externalSessionId,
          useWorktree: leadRole.permission === 'worktree_write',
          streamToChat: true,
          originKind: 'lead_dispatch',
        });

        const savedLeadMsg = this.saveRoleReplyMessage({
          sessionId: overview.id,
          roleId: leadRole.id,
          content: res.finalText,
          collapsedTrace: res.trace,
          metadata: {
            kind: 'lead_dispatch_reply',
            ...(unreadLeadReports.length > 0
              ? { consumedReports: this.buildConsumedReportRefs(unreadLeadReports) }
              : {}),
            degradedNotice: res.degradedNotice,
          },
        });
        if (savedLeadMsg && unreadLeadReports.length > 0) {
          this.markSessionReportsRead(
            project.id,
            overview.id,
            unreadLeadReports.map((r) => r.id),
            savedLeadMsg.id
          );
        }

        const blocker = detectGenieBlockerReport(res.finalText, res.trace);
        if (blocker.blocked) {
          this.reportIncidentToPmo({
            projectId: project.id,
            goalId,
            sessionId: overview.id,
            runId: res.run.id,
            roleId: leadRole.id,
            roleName: leadRole.name,
            severity: 'blocker',
            category: 'self_reported_blocker',
            summary: blocker.reason || 'Task Lead 汇报遇到阻断，任务未完成',
            detail: res.handoffSummary,
            wakePmo: shouldWake,
          });
        } else if (input.wait === false) {
          const brief = (res.handoffSummary || res.finalText).replace(/\s+/g, ' ').trim().slice(0, 140);
          this.notifyPrimaryPmo(
            project.id,
            `✅ Task Lead **${leadRole.name}**（任务「${overview.title}」）已完成本轮执行：${brief || '已输出结论'}`,
            { goalId, sourceSessionId: overview.id, event: 'lead_async_completed' }
          );
          this.recordAsyncCompletionForPmo(project.id, {
            label: `Task Lead ${leadRole.name}（${overview.title}）`,
            sessionId: overview.id,
            goalId,
            summary: brief || '已输出结论',
          });
        }

        return {
          goalId,
          overviewSessionId: overview.id,
          leadRoleId: leadRole.id,
          leadRoleName: leadRole.name,
          status: 'completed' as const,
          finalText: res.finalText,
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.insertMessage({
          sessionId: overview.id,
          senderType: 'system',
          content: `⚠️ Task Lead 调度失败：${errMsg}`,
          metadata: { kind: 'chat_error', roleId: leadRole.id },
        });
        if (!/aborted/i.test(errMsg)) {
          this.reportIncidentToPmo({
            projectId: project.id,
            goalId,
            sessionId: overview.id,
            roleId: leadRole.id,
            roleName: leadRole.name,
            severity: 'error',
            category: 'runtime_error',
            summary: `Task Lead 调度失败：${errMsg.slice(0, 200)}`,
            detail: errMsg,
            wakePmo: shouldWake,
          });
        }
        return {
          goalId,
          overviewSessionId: overview.id,
          leadRoleId: leadRole.id,
          leadRoleName: leadRole.name,
          status: 'failed' as const,
          error: errMsg,
        };
      } finally {
        this.db
          .prepare(`UPDATE sessions SET status = 'idle', updated_at = ? WHERE id = ?`)
          .run(Date.now(), overview.id);
        this.broadcast?.({
          type: 'session:updated',
          payload: { session: this.getSessionOrThrow(overview.id) },
        });
      }
    };

    if (input.wait === false) {
      void runLead();
      return {
        goalId,
        overviewSessionId: overview.id,
        leadRoleId: leadRole.id,
        leadRoleName: leadRole.name,
        status: 'running',
      };
    }

    return runLead();
  }

  markDownstreamStagesStale(goalId: string, triggerLabel: string): Goal | null {
    const row = this.db
      .prepare('SELECT * FROM goals WHERE id = ?')
      .get(goalId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const goal = mapGoalRow(row);

    const nextStale = new Set<GoalStageKey>(goal.staleStages ?? []);
    if (goal.status === 'testing' || goal.status === 'awaiting_test') {
      nextStale.add('test');
    } else if (goal.status === 'awaiting_acceptance' || goal.status === 'done') {
      nextStale.add('test');
      nextStale.add('accept');
    } else {
      return goal;
    }

    const staleArr = Array.from(nextStale);
    const now = Date.now();
    this.db
      .prepare('UPDATE goals SET stale_stages = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(staleArr), now, goalId);
    const updated = mapGoalRow(
      this.db.prepare('SELECT * FROM goals WHERE id = ?').get(goalId) as Record<string, unknown>
    );
    this.broadcast?.({
      type: 'board:updated',
      payload: { projectId: goal.projectId, goal: updated },
    });

    const overview = this.ensureTaskOverviewSession(goalId);
    this.insertMessage({
      sessionId: overview.id,
      senderType: 'system',
      content: `⚠️ ${triggerLabel} 改动了代码，已将下游阶段（${staleArr.map((s) => (s === 'test' ? '测试' : '验收')).join('、')}）标为「已过期需复测」。`,
      metadata: { kind: 'stale_stages_notice', staleStages: staleArr },
    });
    return updated;
  }

  async launchTaskFromPrompt(
    projectId: string,
    input: {
      content: string;
      title?: string;
      track: GoalTrack;
      parentGoalId?: string | null;
      roleId?: string;
      modelOverride?: string;
      effortOverride?: string;
      permissionPreset?: 'auto' | 'skip_confirm' | 'read_only';
      attachments?: HandleChatInput['attachments'];
    }
  ): Promise<{ goal: Goal; session: Session; chatResult: HandleChatResult }> {
    this.getProjectOrThrow(projectId);
    const roles = this.listRoles();
    const mentioned = parseRoleMentions(input.content, roles);
    const writableMention = mentioned.find((r) => r.permission !== 'read_only');
    const selectedRole = roles.find((r) => r.id === input.roleId);

    const devRole =
      writableMention ||
      (selectedRole && selectedRole.permission !== 'read_only' ? selectedRole : undefined) ||
      roles.find((r) => r.id === 'role-backend') ||
      roles[0];

    const stageAssignments: StageAssignments = {
      plan: 'role-pmo',
      develop: devRole.id,
      test: 'role-tester',
      accept: 'role-reviewer',
    };

    const cleanTitle =
      input.title?.trim() ||
      input.content
        .replace(/@([^\s@，。！？,.:;!?]+)/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 36) ||
      '新任务';

    const goalId = `goal-${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const maxSort = (
      this.db
        .prepare('SELECT COALESCE(MAX(sort_order), 0) as m FROM goals WHERE project_id = ?')
        .get(projectId) as { m: number }
    ).m;

    this.db
      .prepare(
        `INSERT INTO goals (
          id, project_id, title, description, horizon, status, track, parent_goal_id,
          acceptance_mode, assigned_role_id, stage_assignments, stale_stages,
          runtime_health, priority, sort_order, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'near', 'not_started', ?, ?, 'ai_auto', ?, ?, '[]', 'idle', ?, ?, ?, ?)`
      )
      .run(
        goalId,
        projectId,
        cleanTitle,
        input.content.trim().slice(0, 320),
        input.track,
        input.parentGoalId ?? null,
        devRole.id,
        JSON.stringify(stageAssignments),
        input.track === 'side' ? 2 : 1,
        maxSort + 1,
        now,
        now
      );

    const goal = mapGoalRow(
      this.db.prepare('SELECT * FROM goals WHERE id = ?').get(goalId) as Record<string, unknown>
    );
    this.broadcast?.({ type: 'board:updated', payload: { projectId, goal } });

    if (input.track === 'side') {
      this.notifyPrimaryPmo(
        projectId,
        `🌿 新增支线任务「${goal.title}」（已进入独立协作舱，将在完成合并或冲突时向你短报备）`,
        { goalId: goal.id, event: 'side_created' }
      );
    }

    const session = this.ensureTaskOverviewSession(goal.id);
    const chatResult = await this.handleChat(session.id, {
      content: input.content,
      roleId: input.roleId,
      modelOverride: input.modelOverride,
      effortOverride: input.effortOverride,
      permissionPreset: input.permissionPreset,
      goalId: goal.id,
      attachments: input.attachments,
    });

    return { goal, session, chatResult };
  }

  async handoffNextStage(goalId: string): Promise<{
    goal: Goal;
    session: Session;
    message?: ChatMessage;
  }> {
    const row = this.db
      .prepare('SELECT * FROM goals WHERE id = ?')
      .get(goalId) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Goal not found: ${goalId}`);
    const goal = mapGoalRow(row);
    const project = this.getProjectOrThrow(goal.projectId);
    const roles = this.listRoles();
    const overview = this.ensureTaskOverviewSession(goalId);
    const staleSet = new Set<GoalStageKey>(goal.staleStages ?? []);

    let stage: GoalStageKey = 'develop';
    let nextStatus: GoalStatus = 'developing';
    let fallbackRoleId = goal.assignedRoleId || 'role-backend';

    if (staleSet.has('test')) {
      stage = 'test';
      nextStatus = 'testing';
      fallbackRoleId = 'role-tester';
    } else if (staleSet.has('accept')) {
      stage = 'accept';
      nextStatus = 'awaiting_acceptance';
      fallbackRoleId = 'role-reviewer';
    } else if (goal.status === 'not_started') {
      stage = 'develop';
      nextStatus = 'developing';
      fallbackRoleId = goal.assignedRoleId || 'role-backend';
    } else if (goal.status === 'developing' || goal.status === 'needs_decision') {
      stage = 'test';
      nextStatus = 'testing';
      fallbackRoleId = 'role-tester';
    } else if (goal.status === 'awaiting_test' || goal.status === 'testing') {
      stage = 'accept';
      nextStatus = 'awaiting_acceptance';
      fallbackRoleId = 'role-reviewer';
    } else if (goal.status === 'awaiting_acceptance') {
      const now = Date.now();
      this.db
        .prepare(`UPDATE goals SET status = 'done', stale_stages = '[]', updated_at = ? WHERE id = ?`)
        .run(now, goalId);
      const doneGoal = mapGoalRow(
        this.db.prepare('SELECT * FROM goals WHERE id = ?').get(goalId) as Record<string, unknown>
      );
      this.broadcast?.({
        type: 'board:updated',
        payload: { projectId: goal.projectId, goal: doneGoal },
      });
      const msg = this.insertMessage({
        sessionId: overview.id,
        senderType: 'system',
        content: `✅ 任务「${goal.title}」已完成验收闭环，状态更新为「已完成」。`,
        metadata: { kind: 'stage_handoff', stage: 'accept' },
      });
      return { goal: doneGoal, session: overview, message: msg };
    } else {
      return { goal, session: overview };
    }

    const stageRoleId = goal.stageAssignments?.[stage] || fallbackRoleId;
    const stageRole = roles.find((r) => r.id === stageRoleId) || roles[0];
    staleSet.delete(stage);
    const nextStale = Array.from(staleSet);

    this.db
      .prepare(
        `UPDATE goals SET status = ?, assigned_role_id = ?, stale_stages = ?, updated_at = ? WHERE id = ?`
      )
      .run(nextStatus, stageRole.id, JSON.stringify(nextStale), Date.now(), goalId);
    const updatedGoal = mapGoalRow(
      this.db.prepare('SELECT * FROM goals WHERE id = ?').get(goalId) as Record<string, unknown>
    );
    this.broadcast?.({
      type: 'board:updated',
      payload: { projectId: goal.projectId, goal: updatedGoal },
    });

    const stageName = stage === 'develop' ? '开发' : stage === 'test' ? '测试' : '验收';
    const prompt = [
      `【PMO 自动接棒 · ${stageName}阶段】`,
      `任务：${goal.title}`,
      `描述：${goal.description || '（无附加描述）'}`,
      `请作为「${stageRole.name}」执行当前「${stageName}」阶段检查或实现，并给出简洁明确的结构化回执。`,
    ].join('\n\n');

    const res = await this.dispatchRoleTask({
      session: overview,
      project,
      role: stageRole,
      prompt,
      goalId: goal.id,
      useWorktree: stageRole.permission !== 'read_only',
      streamToChat: true,
    });

    const msg = this.saveRoleReplyMessage({
      sessionId: overview.id,
      roleId: stageRole.id,
      content: res.finalText,
      collapsedTrace: res.trace,
      metadata: {
        kind: 'stage_handoff',
        stage,
        degradedNotice: res.degradedNotice,
      },
    });

    if (!msg) {
      throw new Error(`阶段交接未获得 ${stageRole.name} 的有效文本输出`);
    }

    return { goal: updatedGoal, session: overview, message: msg };
  }

  async handleChat(sessionId: string, input: HandleChatInput): Promise<HandleChatResult> {
    const session = this.getSessionOrThrow(sessionId);
    if (session.pmoRole === 'archived_readonly') {
      throw new Error('该 PMO 班次已换班归档为只读，请切换到当前「PMO 指挥台」继续对话。');
    }

    const project = this.getProjectOrThrow(session.projectId);
    this.clearPendingRecoveryForSession(sessionId);
    if (session.pmoRole === 'primary') {
      this.autoWakeTimestamps.delete(project.id);
      this.cancelPendingCompletionWake(project.id);
    }
    const roles = this.listRoles();
    const mentionedRoles = parseRoleMentions(input.content, roles);
    const scannedSkills = scanSkills(project.repoPath, {
      policyMap: getSkillPolicyMap(this.db),
    });
    const invokedSkills = parseSkillMentions(input.content, scannedSkills.skills);

    const userMessage = this.insertMessage({
      sessionId,
      senderType: 'user',
      content: input.content,
      mentions: mentionedRoles.map((r) => r.slug),
      metadata: input.attachments?.length ? { attachments: input.attachments } : null,
    });

    const attachmentNote = input.attachments?.length
      ? `\n\n[用户附件（本地路径，可直接读取/查看）]\n${input.attachments
          .map((a) => `- ${a.fileName} (${a.mimeType}, ${a.filePath})`)
          .join('\n')}`
      : '';
    const promptInput = attachmentNote ? { ...input, content: `${input.content}${attachmentNote}` } : input;

    // Update session title on first user prompt if still generic
    if (session.title === '新任务') {
      const nextTitle = input.content.replace(/\s+/g, ' ').trim().slice(0, 36) || '新任务';
      this.db
        .prepare('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?')
        .run(nextTitle, Date.now(), sessionId);
      this.broadcast?.({
        type: 'session:updated',
        payload: { session: this.getSessionOrThrow(sessionId) },
      });
    }

    const activeGoalId = input.goalId ?? session.goalId ?? null;
    const targetRole = this.resolveSessionRole(session, roles, input.roleId);

    this.db
      .prepare(`UPDATE sessions SET status = 'running', updated_at = ? WHERE id = ?`)
      .run(Date.now(), sessionId);
    this.broadcast?.({
      type: 'session:updated',
      payload: { session: this.getSessionOrThrow(sessionId) },
    });

    const assistantMessages: ChatMessage[] = [];
    const runs: TaskRun[] = [];
    this.activeChatSessions.add(sessionId);
    let failed = false;

    try {
      // Side-ask mode: quick isolated Q&A without altering worktrees or triggering multi-role chains
      if (session.mode === 'side_ask' || session.pmoRole === 'side_ask') {
        const prompt = session.externalSessionId
          ? `用户侧边追问（简明扼要直接作答，不打断主线任务）：\n${promptInput.content}`
          : [
              `项目：${project.name}`,
              `用户侧边问（简明扼要直接作答，不打断主线任务）：\n${promptInput.content}`,
            ].join('\n\n');

        const res = await this.dispatchRoleTask({
          session,
          project,
          role: targetRole,
          prompt,
          modelOverride: input.modelOverride,
          effortOverride: input.effortOverride,
          permissionPreset: 'read_only',
          resumeSessionId: session.externalSessionId,
          useWorktree: false,
          invokedSkills,
        });
        runs.push(res.run);
        const saved = this.saveRoleReplyMessage({
          sessionId,
          roleId: targetRole.id,
          content: res.finalText,
          collapsedTrace: res.trace,
          metadata: res.degradedNotice ? { degradedNotice: res.degradedNotice } : null,
        });
        if (saved) assistantMessages.push(saved);
        return { userMessage, assistantMessages, runs };
      }

      // Direct Genie intervention sub-tab inside a Task Cabin
      if (session.pmoRole === 'task_genie' && activeGoalId) {
        const goalRow = this.db
          .prepare('SELECT * FROM goals WHERE id = ?')
          .get(activeGoalId) as Record<string, unknown> | undefined;
        const goal = goalRow ? mapGoalRow(goalRow) : null;
        const genieWritable =
          targetRole.permission !== 'read_only' && input.permissionPreset !== 'read_only';

        const prompt = [
          `【任务舱人工直连 · ${targetRole.name}】`,
          goal ? `所属任务：${goal.title}${goal.description ? `\n任务说明：${goal.description}` : ''}` : '',
          `用户直连指令：\n${promptInput.content}`,
        ]
          .filter(Boolean)
          .join('\n\n');

        const res = await this.dispatchRoleTask({
          session,
          project,
          role: targetRole,
          prompt,
          goalId: activeGoalId,
          modelOverride: input.modelOverride,
          effortOverride: input.effortOverride,
          permissionPreset: input.permissionPreset,
          resumeSessionId: session.externalSessionId,
          useWorktree: genieWritable,
          invokedSkills,
        });
        runs.push(res.run);
        const savedDirect = this.saveRoleReplyMessage({
          sessionId,
          roleId: targetRole.id,
          content: res.finalText,
          collapsedTrace: res.trace,
          metadata: {
            kind: 'direct_genie_reply',
            degradedNotice: res.degradedNotice,
          },
        });
        if (savedDirect) {
          assistantMessages.push(savedDirect);
          const blocker = detectGenieBlockerReport(res.finalText, res.trace);
          if (blocker.blocked) {
            this.reportIncidentToPmo({
              projectId: project.id,
              goalId: activeGoalId,
              sessionId,
              runId: res.run.id,
              roleId: targetRole.id,
              roleName: targetRole.name,
              severity: 'blocker',
              category: 'self_reported_blocker',
              summary: blocker.reason || `${targetRole.name} 汇报遇到阻断，任务未完成`,
              detail: res.handoffSummary,
              wakePmo: false,
            });
          }
        } else {
          this.reportIncidentToPmo({
            projectId: project.id,
            goalId: activeGoalId,
            sessionId,
            runId: res.run.id,
            roleId: targetRole.id,
            roleName: targetRole.name,
            severity: 'error',
            category: 'empty_reply',
            summary: '本轮调用未返回有效文本输出',
            wakePmo: false,
          });
        }

        // Append 1-line receipt back into the task's PMO Overview stream so PMO never loses sync
        const overview = this.ensureTaskOverviewSession(activeGoalId);
        const brief = res.handoffSummary.replace(/\s+/g, ' ').trim().slice(0, 120);
        this.insertMessage({
          sessionId: overview.id,
          senderType: 'system',
          roleId: targetRole.id,
          content: `⚡ 人工直连 **${targetRole.name}** 完成微调：${brief}`,
          metadata: {
            kind: 'human_intervention_receipt',
            genieSessionId: sessionId,
            roleId: targetRole.id,
          },
        });

        if (genieWritable) {
          this.markDownstreamStagesStale(activeGoalId, `人工直连 ${targetRole.name}`);
        }
        return { userMessage, assistantMessages, runs };
      }

      const externalMentions = mentionedRoles.filter((r) => r.id !== targetRole.id);
      const routePrimaryMentionsViaPmo =
        session.pmoRole === 'primary' && !activeGoalId && externalMentions.length > 0;
      const wantsExplicitTask =
        routePrimaryMentionsViaPmo && hasExplicitTaskCreationIntent(input.content);

      // Pure direct chat (or Primary PMO console routing all @mentions through PMO first)
      if (externalMentions.length === 0 || routePrimaryMentionsViaPmo) {
        const isPrimaryPmo = session.pmoRole === 'primary';
        const isCoordinatorSession = isPrimaryPmo || session.pmoRole === 'task_overview';
        const shownOpenIncidents = isPrimaryPmo ? this.listOpenIncidents(project.id).slice(0, 8) : [];
        const unreadReports = isCoordinatorSession
          ? this.listUnreadSessionReports(session.id, 15)
          : [];
        const incidentSection = isPrimaryPmo
          ? this.buildOpenIncidentsPromptSection(project.id, shownOpenIncidents)
          : '';
        // Progressive disclosure: never push full board snapshot or unrelated incidents into every turn;
        // primary PMO gets a 1-line active count hint on turn 1, and agents call board_read on demand.
        const boardHintLine =
          isPrimaryPmo && !session.externalSessionId ? this.buildBoardHintLine(project.id) : '';
        const mentionedSummary = externalMentions
          .map((r) => `${r.name}(slug=${r.slug}, id=${r.id})`)
          .join('、');
        const explicitTaskHint = routePrimaryMentionsViaPmo
          ? wantsExplicitTask
            ? `[调度指引] 用户明确要求立项/新建支线任务，并点名了角色：${mentionedSummary}。请先调用 goal_upsert 创建对应支线 Goal，再使用 subagent_spawn(roleSlug=..., goalId=...) 派发任务；若涉及审阅主工作区未提交/未跟踪文件，请使用 workspaceMode="inherit" 或 permission="read_only"。`
            : `[调度指引] 用户在主指挥台点名了角色：${mentionedSummary}。请你作为项目经理自主判断并统一调度：① 若单次调用即可解决（如审阅/挑战方案、问答调研），直接调用 subagent_spawn(roleSlug=..., workspaceMode="inherit") 派出即可，无需新建支线 Goal（若花名册中已有该专才的活跃子会话且属于延续追问，优先用 subagent_send 复用上下文）；② 若涉及多步研发/需跟踪验收，则先调 goal_upsert 建支线再派发。若涉及审阅主工作区未提交/未跟踪文件，务必用 workspaceMode="inherit" 或 permission="read_only"。`
          : '';
        const childUpdatesSection = this.buildChildSubagentUpdatesSection(session);
        const extraUnreadSection = this.buildUnreadReportsPromptSection(unreadReports, {
          excludeIncidentIds: new Set(shownOpenIncidents.map((i) => i.id)),
        });
        const prompt = session.externalSessionId
          ? [incidentSection, childUpdatesSection, extraUnreadSection, explicitTaskHint, promptInput.content]
              .filter(Boolean)
              .join('\n\n')
          : [
              `项目：${project.name} (${project.repoPath})`,
              boardHintLine,
              incidentSection,
              childUpdatesSection,
              extraUnreadSection,
              explicitTaskHint,
              promptInput.content,
            ]
              .filter(Boolean)
              .join('\n\n');

        const forceTaskWorktree =
          Boolean(activeGoalId) &&
          targetRole.permission === 'worktree_write' &&
          input.permissionPreset !== 'read_only';

        const res = await this.dispatchRoleTask({
          session,
          project,
          role: targetRole,
          prompt,
          goalId: activeGoalId,
          modelOverride: input.modelOverride,
          effortOverride: input.effortOverride,
          permissionPreset: input.permissionPreset,
          resumeSessionId: session.externalSessionId,
          useWorktree: forceTaskWorktree,
          invokedSkills,
        });
        runs.push(res.run);
        const replyMeta: Record<string, unknown> = {};
        if (res.degradedNotice) replyMeta.degradedNotice = res.degradedNotice;
        if (unreadReports.length > 0) {
          replyMeta.consumedReports = this.buildConsumedReportRefs(unreadReports);
        }
        const saved = this.saveRoleReplyMessage({
          sessionId,
          roleId: targetRole.id,
          content: res.finalText,
          collapsedTrace: res.trace,
          metadata: Object.keys(replyMeta).length > 0 ? replyMeta : null,
        });
        if (saved) {
          assistantMessages.push(saved);
          if (session.pmoRole === 'primary' && shownOpenIncidents.length > 0) {
            this.acknowledgeShownIncidents(project.id, shownOpenIncidents);
          }
          if (unreadReports.length > 0) {
            this.markSessionReportsRead(
              project.id,
              session.id,
              unreadReports.map((r) => r.id),
              saved.id
            );
          }
          if (session.pmoRole !== 'primary') {
            const blocker = detectGenieBlockerReport(res.finalText, res.trace);
            if (blocker.blocked) {
              this.reportIncidentToPmo({
                projectId: project.id,
                goalId: activeGoalId,
                sessionId,
                runId: res.run.id,
                roleId: targetRole.id,
                roleName: targetRole.name,
                severity: 'blocker',
                category: 'self_reported_blocker',
                summary: blocker.reason || `${targetRole.name} 汇报遇到阻断，任务未完成`,
                detail: res.handoffSummary,
                wakePmo: false,
              });
            }
          }
        } else if (session.pmoRole !== 'primary') {
          this.reportIncidentToPmo({
            projectId: project.id,
            goalId: activeGoalId,
            sessionId,
            runId: res.run.id,
            roleId: targetRole.id,
            roleName: targetRole.name,
            severity: 'error',
            category: 'empty_reply',
            summary: '本轮调用未返回有效文本输出',
            wakePmo: false,
          });
        }
        return { userMessage, assistantMessages, runs };
      }

      // Multi-role orchestration:
      // 1) Blind-review read-only advisors run in parallel WITHOUT seeing any coordinator draft
      const advisors = externalMentions.filter((r) => r.permission === 'read_only');
      const specialists = externalMentions.filter((r) => r.permission !== 'read_only');

      const handoffNotes: string[] = [];

      if (advisors.length > 0) {
        const advisorPromises = advisors.map(async (adv) => {
          const childSess =
            activeGoalId && !adv.isCoordinator
              ? this.summonTaskGenie(activeGoalId, adv.id)
              : !adv.isCoordinator
                ? this.ensureDirectMentionThread(session, adv)
                : null;
          if (childSess) {
            this.insertMessage({
              sessionId: childSess.id,
              senderType: 'user',
              content: promptInput.content,
              mentions: [adv.slug],
            });
          }
          const blindPrompt = buildBlindAdvisorPrompt(project, promptInput.content);
          const res = await this.dispatchRoleTask({
            session,
            project,
            role: adv,
            prompt: blindPrompt,
            goalId: activeGoalId,
            resumeSessionId: childSess?.externalSessionId,
            externalSessionTargetId: childSess?.id,
            useWorktree: false,
            streamToChat: false,
            invokedSkills,
          });
          runs.push(res.run);
          if (childSess) {
            this.saveRoleReplyMessage({
              sessionId: childSess.id,
              roleId: adv.id,
              content: res.finalText,
              collapsedTrace: res.trace,
              metadata: {
                kind: 'blind_review_handoff',
                degradedNotice: res.degradedNotice,
              },
            });
          }
          const savedAdv = this.saveRoleReplyMessage({
            sessionId,
            roleId: adv.id,
            content: res.finalText,
            collapsedTrace: res.trace,
            metadata: {
              kind: 'blind_review_handoff',
              degradedNotice: res.degradedNotice,
            },
          });
          if (savedAdv) assistantMessages.push(savedAdv);
          const formattedAdvice = this.formatHandoffForCoordinator(
            res.run.id,
            `handoff:${adv.slug}`,
            res.finalText
          );
          handoffNotes.push(`【${adv.name} 独立意见】\n${formattedAdvice}`);
        });
        await Promise.all(advisorPromises);
      }

      // 2) Dispatch writable specialists in parallel across their isolated Git Worktrees / write locks
      if (specialists.length > 0) {
        if (activeGoalId) {
          this.db
            .prepare(
              `UPDATE goals SET status = 'developing', assigned_role_id = COALESCE(assigned_role_id, ?), updated_at = ? WHERE id = ? AND status = 'not_started'`
            )
            .run(specialists[0].id, Date.now(), activeGoalId);
        }
        const advisorHandoffContext =
          handoffNotes.length > 0 ? `前置独立建议：\n${handoffNotes.join('\n\n')}` : '';

        const specialistOutcomes = await Promise.all(
          specialists.map(async (specRole) => {
            const childSess =
              activeGoalId && !specRole.isCoordinator
                ? this.summonTaskGenie(activeGoalId, specRole.id)
                : !specRole.isCoordinator
                  ? this.ensureDirectMentionThread(session, specRole)
                  : null;
            if (childSess) {
              this.insertMessage({
                sessionId: childSess.id,
                senderType: 'user',
                content: promptInput.content,
                mentions: [specRole.slug],
              });
            }

            const specPrompt = [
              `项目：${project.name}`,
              advisorHandoffContext,
              `由 ${targetRole.name} 转派的明确任务：\n${promptInput.content}`,
              '完成后请给出结构化短回执（做了什么、边界或风险、是否需要测试/审查）。',
            ]
              .filter(Boolean)
              .join('\n\n');

            const shouldUseWorktree =
              Boolean(activeGoalId) ||
              (specRole.permission === 'worktree_write' && !isReadOnlyReviewIntent(input.content));

            const res = await this.dispatchRoleTask({
              session,
              project,
              role: specRole,
              prompt: specPrompt,
              goalId: activeGoalId,
              permissionPreset: input.permissionPreset,
              resumeSessionId: childSess?.externalSessionId,
              externalSessionTargetId: childSess?.id,
              useWorktree: shouldUseWorktree,
              streamToChat: false,
              invokedSkills,
            });
            return { specRole, childSess, shouldUseWorktree, res };
          })
        );

        for (const { specRole, childSess, shouldUseWorktree, res } of specialistOutcomes) {
          runs.push(res.run);
          if (childSess) {
            this.saveRoleReplyMessage({
              sessionId: childSess.id,
              roleId: specRole.id,
              content: res.finalText,
              collapsedTrace: res.trace,
              metadata: {
                kind: 'specialist_handoff',
                degradedNotice: res.degradedNotice,
              },
            });
          }
          const savedSpec = this.saveRoleReplyMessage({
            sessionId,
            roleId: specRole.id,
            content: res.finalText,
            collapsedTrace: res.trace,
            metadata: {
              kind: 'specialist_handoff',
              degradedNotice: res.degradedNotice,
            },
          });
          if (savedSpec) assistantMessages.push(savedSpec);
          const formattedSpec = this.formatHandoffForCoordinator(
            res.run.id,
            `handoff:${specRole.slug}`,
            res.finalText
          );
          handoffNotes.push(
            `【${specRole.name} ${shouldUseWorktree ? '隔离工作树回执' : '主工作区回执'}】\n${formattedSpec}`
          );
        }
      }

      // 3) Coordinator synthesizes blind opinions + specialist handoffs into human-readable summary
      const coordinator = roles.find((r) => r.isCoordinator) || targetRole;
      const synthesisPrompt = [
        `项目：${project.name}`,
        `用户原始请求：\n${promptInput.content}`,
        `各专才结构化回执：\n${handoffNotes.join('\n\n')}`,
        '请你作为 PMO 项目经理做最终整合汇报：标明采纳了谁的意见、没采纳的理由、是否需要用户拍板，用简明自然的人话总结。',
      ].join('\n\n');

      const synthRes = await this.dispatchRoleTask({
        session,
        project,
        role: coordinator,
        prompt: synthesisPrompt,
        goalId: activeGoalId,
        modelOverride: input.modelOverride,
        effortOverride: input.effortOverride,
        resumeSessionId: session.externalSessionId,
        useWorktree: false,
        invokedSkills,
      });
      runs.push(synthRes.run);
      const savedSynth = this.saveRoleReplyMessage({
        sessionId,
        roleId: coordinator.id,
        content: synthRes.finalText,
        collapsedTrace: synthRes.trace,
        metadata: {
          kind: 'pmo_synthesis',
          degradedNotice: synthRes.degradedNotice,
        },
      });
      if (savedSynth) assistantMessages.push(savedSynth);

      return { userMessage, assistantMessages, runs };
    } catch (err) {
      failed = true;
      const errMsg = err instanceof Error ? err.message : String(err);
      if (!/aborted/i.test(errMsg)) {
        this.insertMessage({
          sessionId,
          senderType: 'system',
          content: `⚠️ 本轮执行失败：${errMsg}`,
          metadata: { kind: 'chat_error', roleId: targetRole.id },
        });
        if (
          session.pmoRole !== 'primary' &&
          session.mode !== 'side_ask' &&
          session.pmoRole !== 'side_ask'
        ) {
          this.reportIncidentToPmo({
            projectId: project.id,
            goalId: activeGoalId,
            sessionId,
            roleId: targetRole.id,
            roleName: targetRole.name,
            severity: 'error',
            category: 'runtime_error',
            summary: `专才对话执行失败：${errMsg.slice(0, 200)}`,
            detail: errMsg,
            wakePmo: false,
          });
        }
      }
      throw err;
    } finally {
      this.activeChatSessions.delete(sessionId);
      this.db
        .prepare(`UPDATE sessions SET status = 'idle', updated_at = ? WHERE id = ?`)
        .run(Date.now(), sessionId);
      const idleSession = this.getSessionOrThrow(sessionId);
      this.broadcast?.({
        type: 'session:updated',
        payload: { session: idleSession },
      });
      const rawAutoThreshold = process.env.COVE_AUTO_COMPACT_TOKENS;
      const autoCompactThreshold =
        rawAutoThreshold !== undefined ? Number(rawAutoThreshold) : 120_000;
      if (
        !this.disposed &&
        Number.isFinite(autoCompactThreshold) &&
        autoCompactThreshold > 0 &&
        idleSession.tokenUsed >= autoCompactThreshold &&
        idleSession.pmoRole !== 'archived_readonly' &&
        idleSession.mode !== 'side_ask' &&
        idleSession.pmoRole !== 'side_ask' &&
        !this.compactingSessions.has(sessionId)
      ) {
        void this.compactSessionWithAgent(sessionId, { trigger: 'auto' }).catch((err) => {
          console.warn('[CoveWorker PMO] Auto-compaction failed:', err);
        });
      }
      const drainedUserTurn = this.drainNextQueuedOrSteered(sessionId, !failed);
      if (!drainedUserTurn && session.pmoRole === 'primary') {
        if (this.pendingWakeProjects.delete(project.id)) {
          this.schedulePrimaryPmoWake(project.id);
        } else if (this.pendingCompletionProjects.delete(project.id)) {
          this.schedulePrimaryCompletionWake(project.id);
        }
      }
    }
  }

  /**
   * PMO evaluates inbox ideas against Project First Principles & current Goals:
   * classifies each idea as scheduled (linked to new/existing goal), merged, or conflict.
   */
  async triageIdeasWithPmo(projectId: string): Promise<{
    updatedIdeas: Idea[];
    createdGoals: Goal[];
  }> {
    const project = this.getProjectOrThrow(projectId);
    const inboxRows = this.db
      .prepare(`SELECT * FROM ideas WHERE project_id = ? AND status = 'inbox' ORDER BY created_at ASC`)
      .all(projectId) as Record<string, unknown>[];
    const inbox = inboxRows.map(mapIdeaRow);
    if (inbox.length === 0) {
      return { updatedIdeas: [], createdGoals: [] };
    }

    const existingGoals = (
      this.db
        .prepare('SELECT * FROM goals WHERE project_id = ? ORDER BY sort_order ASC')
        .all(projectId) as Record<string, unknown>[]
    ).map(mapGoalRow);

    const now = Date.now();
    const updatedIdeas: Idea[] = [];
    const createdGoals: Goal[] = [];

    for (const idea of inbox) {
      const lower = idea.content.toLowerCase();
      // Check potential conflict against First Principles (e.g. building custom LLM runtime vs pure CLI)
      const conflictsLightweightPrinciple =
        /(自建.*runtime|重做.*推理引擎|内嵌.*模型权重|替代.*cli)/i.test(lower);

      if (conflictsLightweightPrinciple) {
        this.db
          .prepare(
            `UPDATE ideas SET status = 'conflict', conflict_reason = ?, pmo_note = ?, updated_at = ? WHERE id = ?`
          )
          .run(
            '与第一性原理「绝不自建重型模型运行时，专注本地 CLI 调度」存在冲突，需你确认是否修改原则。',
            'PMO 建议保持无头 CLI 编排边界，暂不排期。',
            now,
            idea.id
          );
      } else {
        // Match existing goal by keyword overlap, otherwise schedule a fresh near/mid goal
        const matchedGoal = existingGoals.find((g) => {
          const keywords = g.title
            .split(/[\s、，。/+]+/)
            .filter((w) => w.length >= 2);
          return keywords.some((kw) => idea.content.includes(kw));
        });

        if (matchedGoal) {
          this.db
            .prepare(
              `UPDATE ideas SET status = 'merged', linked_goal_id = ?, pmo_note = ?, updated_at = ? WHERE id = ?`
            )
            .run(
              matchedGoal.id,
              `已合并进现有目标「${matchedGoal.title}」，将在该目标迭代中一并落地。`,
              now,
              idea.id
            );
        } else {
          const newGoalId = `goal-${randomUUID().slice(0, 8)}`;
          const title = idea.content.replace(/\s+/g, ' ').trim().slice(0, 32);
          const horizon = /(远期|以后|远程|团队|飞书|telegram)/i.test(idea.content) ? 'mid' : 'near';

          this.db
            .prepare(
              `INSERT INTO goals (
                id, project_id, title, description, horizon, status, acceptance_mode,
                runtime_health, priority, sort_order, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, 'not_started', 'ai_auto', 'idle', 2, ?, ?, ?)`
            )
            .run(
              newGoalId,
              projectId,
              title,
              idea.content,
              horizon,
              existingGoals.length + createdGoals.length + 1,
              now,
              now
            );

          const goalRow = this.db
            .prepare('SELECT * FROM goals WHERE id = ?')
            .get(newGoalId) as Record<string, unknown>;
          const newGoal = mapGoalRow(goalRow);
          createdGoals.push(newGoal);
          existingGoals.push(newGoal);

          this.db
            .prepare(
              `UPDATE ideas SET status = 'scheduled', linked_goal_id = ?, pmo_note = ?, updated_at = ? WHERE id = ?`
            )
            .run(
              newGoalId,
              `结合第一性原理「${project.name}」评估一致，已排入「${horizon === 'near' ? '近期' : '中期'}目标」。`,
              now,
              idea.id
            );

          this.broadcast?.({
            type: 'board:updated',
            payload: { projectId, goal: newGoal },
          });
        }
      }

      const updatedRow = this.db
        .prepare('SELECT * FROM ideas WHERE id = ?')
        .get(idea.id) as Record<string, unknown>;
      const updatedIdea = mapIdeaRow(updatedRow);
      updatedIdeas.push(updatedIdea);
      this.broadcast?.({
        type: 'idea:updated',
        payload: { projectId, idea: updatedIdea },
      });
    }

    return { updatedIdeas, createdGoals };
  }
}
