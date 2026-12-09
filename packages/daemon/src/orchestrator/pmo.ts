import { resolveModelProfile } from '../adapters/model-capabilities.js';
import { RunTokens } from '../mcp/scope.js';
import { assertWaveParentsAccepted } from './wave-runner.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ChatMessage,
  CliInjectionPreview,
  CollapsedTrace,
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
  Role,
  RolePermission,
  ServerWsEvent,
  Session,
  SkillDescriptor,
  StageAssignments,
  TaskContextCapsule,
  TaskRun,
  TaskRunOriginKind,
  TraceStep,
  WorkspaceSpawnMode,
} from '@coveworker/shared';
import type { DaemonPaths } from '../config.js';
import {
  getSkillPolicyMap,
  mapGoalRow,
  mapIdeaRow,
  mapMessageRow,
  mapPmoIncidentRow,
  mapProjectRow,
  mapRoleRow,
  mapSessionRow,
  mapTaskContextCapsuleRow,
  mapTaskRunRow,
  mapWorktreeRow,
  type DbHandle,
} from '../db/database.js';
import { resolveEffectiveSkillsForRole, scanSkills } from '../skills/scanner.js';
import type { WorkerRegistry } from '../workers/registry.js';
import { createWorktree, hasHeadCommit, isGitRepo } from '../workers/worktree.js';
import { WorktreeWriteLock } from '../workers/write-lock.js';
import type { ContextManager } from './context.js';
import { createDecisionRecord } from './decisions.js';
import type { HeartbeatWatchdog } from './heartbeat.js';
import type { QuotaTracker } from './quota.js';

export interface HandleChatInput {
  metadata?: Record<string, unknown>;
  content: string;
  roleId?: string;
  engineOverride?: string;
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

const LEGACY_ROLE_ALIASES: Array<[string, string]> = [
  ['项目经理', 'role-pmo'],
  ['总控', 'role-pmo'],
  ['点子王', 'role-idea-king'],
  ['军师', 'role-idea-king'],
  ['方案顾问', 'role-idea-king'],
  ['前端设计师', 'role-frontend'],
  ['前端大师', 'role-frontend'],
  ['界面工程', 'role-frontend'],
  ['后端大师', 'role-backend'],
  ['后端工程', 'role-backend'],
  ['审查官', 'role-reviewer'],
  ['代码审查', 'role-reviewer'],
  ['审查', 'role-reviewer'],
  ['测试工程师', 'role-tester'],
  ['测试官', 'role-tester'],
  ['测试验证', 'role-tester'],
  ['文案高手', 'role-copywriter'],
  ['文案官', 'role-copywriter'],
  ['文档与表达', 'role-copywriter'],
  ['调研员', 'role-researcher'],
  ['技术调研', 'role-researcher'],
  ['核查员', 'role-checker'],
  ['核查官', 'role-checker'],
  ['事实核查', 'role-checker'],
];

export function parseRoleMentions(content: string, roles: Role[]): Role[] {
  if (!content.includes('@') || roles.length === 0) return [];

  const hits: Array<{ pos: number; role: Role }> = [];
  const seen = new Set<string>();
  const consumedSpans: Array<[number, number]> = [];

  // Pass 1: exact multi-word & slug match longest-first (supports spaced names like "@Launch 拆片官" vs "@Launch Video 制片老师")
  const rolesLongestFirst = [...roles].sort(
    (a, b) => Math.max(b.name.length, b.slug.length) - Math.max(a.name.length, a.slug.length)
  );
  const lowerContent = content.toLowerCase();

  for (let idx = 0; idx < content.length; idx++) {
    if (content[idx] !== '@') continue;
    // Skip email-like ASCII alphanumeric prefix right before '@'
    if (idx > 0 && /[a-zA-Z0-9._-]/.test(content[idx - 1])) continue;
    if (consumedSpans.some(([s, e]) => idx >= s && idx < e)) continue;

    const afterAt = lowerContent.slice(idx + 1);
    let matchedRole: Role | undefined;
    let matchedLen = 0;

    for (const r of rolesLongestFirst) {
      const candidates = [r.name.toLowerCase().trim(), r.slug.toLowerCase().trim()].filter(Boolean);
      for (const cand of candidates) {
        if (!afterAt.startsWith(cand)) continue;
        const lastChar = cand[cand.length - 1] || '';
        const nextChar = afterAt[cand.length] || '';
        // Prevent partial ASCII token collision (e.g. "@codex" inside "@codex-pro"), while allowing CJK suffix right after name
        if (/[a-z0-9_-]/i.test(lastChar) && /[a-z0-9_-]/i.test(nextChar)) {
          continue;
        }
        if (cand.length > matchedLen) {
          matchedRole = r;
          matchedLen = cand.length;
        }
      }
    }

    if (matchedRole && matchedLen > 0) {
      consumedSpans.push([idx, idx + 1 + matchedLen]);
      if (!seen.has(matchedRole.id)) {
        seen.add(matchedRole.id);
        hits.push({ pos: idx, role: matchedRole });
      }
    }
  }

  // Pass 2: single-token shorthand & legacy alias fallback on any remaining unconsumed @tokens
  let masked = content;
  for (const [s, e] of consumedSpans) {
    masked = masked.slice(0, s) + ' '.repeat(e - s) + masked.slice(e);
  }

  const tokenRegex = /@([^\s@，。！？,.:;!?]+)/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(masked)) !== null) {
    const pos = match.index;
    if (pos > 0 && /[a-zA-Z0-9._-]/.test(masked[pos - 1])) continue;
    const clean = match[1].toLowerCase();
    let role =
      roles.find((r) => r.slug.toLowerCase() === clean || r.name.toLowerCase() === clean) ||
      roles.find((r) => clean.startsWith(r.name.toLowerCase()) || clean.startsWith(r.slug.toLowerCase())) ||
      roles.find((r) => r.name.toLowerCase().startsWith(clean) || r.slug.toLowerCase().startsWith(clean));

    if (!role) {
      const aliasHit = LEGACY_ROLE_ALIASES.find(
        ([alias]) => clean === alias || clean.startsWith(alias) || (clean.length >= 1 && alias.startsWith(clean))
      );
      if (aliasHit) {
        role = roles.find((r) => r.id === aliasHit[1]);
      }
    }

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
        const aliasCandidates = Array.from(
          new Set(
            LEGACY_ROLE_ALIASES.filter(([alias]) => alias.startsWith(prefix)).map(([, roleId]) => roleId)
          )
        );
        if (aliasCandidates.length === 1 && (len >= 2 || prefix.length === 1)) {
          role = roles.find((r) => r.id === aliasCandidates[0]);
          if (role) break;
        }
      }
    }

    if (role && !seen.has(role.id)) {
      seen.add(role.id);
      hits.push({ pos, role });
    }
  }

  return hits.sort((a, b) => a.pos - b.pos).map((h) => h.role);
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

export function buildEffectiveSystemPrompt(params: {
  role: Role;
  project: Project;
  pmoRole?: Session['pmoRole'];
  boundSkills?: SkillDescriptor[];
  invokedSkills?: SkillDescriptor[];
  ruleFiles?: ProjectRuleFile[];
  extraContextNote?: string;
}): string {
  const sections: string[] = [params.role.systemPrompt.trim()];

  sections.push(
    [
      '[第一性原理与协作护栏]',
      params.project.firstPrinciples?.trim() || '（当前项目尚未配置第一性原理）',
      '【冲突护栏】当任何 Skill、项目规则文件或子指令与上述项目第一性原理或权限边界（read_only / worktree_write / full_write）冲突时，以第一性原理与权限边界为准。最佳实践推荐写在内置 Skill 中，按需采用而非死板套用。',
    ].join('\n')
  );

  if (params.role.isCoordinator) {
    sections.push(
      [
        '[主工作台 · 轻量弹性分流（小改直办 · 多任务拉分支 · 绝不卡壳）]',
        '1. 按体量弹性分流（拒绝一刀切死板流程）：',
        '   - 纯问答 / 查进度 / 聊架构：5～10 秒只读核查直接给人话结论，不碰文件。',
        '   - 轻量小改 / 单点快修（改配置、打标记、修文案、单脚本微调 ≤ 2 个文件且预计 30 秒内可完结，或用户点名“直接改”）：直接在当前会话高效改完并自检（若主目录已有未提交杂项改动，可随手切独立分支/worktree），不要为几行改动强行走建单派人流程。',
        '   - 多任务并行 / 跨模块功能 / 耗时构建与测试（≥ 2 项独立子任务、跨前后端模块或预计 > 1 分钟）：调 goal_upsert + lead_dispatch(goalId, prompt, wait=false) 异步派往独立 Git Worktree 分支交给对应强项专才（如后端/测试派 Codex、前端派 role-frontend、盲审派 role-reviewer），保持主目录干净且主对话框秒回不堵车；完成后用 worktree_diff 审阅或 worktree_merge(autoStash=true) 合流。',
        '2. 兜底自愈（严禁因分工教条二次弹窗反问）：当用户已明确要求执行或刚点击过决策卡「批准执行」时，必须立即落地推进；若派单工具或目标专才引擎暂不可用，自动切独立 git worktree 分支亲自完成任务并汇报 Diff，严禁拿“违反主台不写代码分工”当借口停工或再弹决策卡反问用户。',
      ].join('\n')
    );
    sections.push(
      [
        '[原生决策卡弹窗协议]',
        '当涉及删数据、停服务、花钱、对外发消息、重大架构取舍或需要用户拍板确认时，严禁只用纯文本让用户回复 1/2/3。必须在回复末尾输出如下 JSON 代码块，前端会自动弹出可点击的原生决策卡并在用户拍板后回传结果：',
        '```cove-decision',
        '{"title":"决策标题","summary":"用 1-2 句人话说明影响范围与风险","riskType":"high_risk_guard","recommendation":"opt_1","options":[{"id":"opt_1","label":"方案一名称","consequence":"简述后果"},{"id":"opt_2","label":"方案二名称","consequence":"简述后果"}]}',
        '```',
        'riskType 可选值：normal | frontend_ux | high_risk_guard | review_limit | db_destructive。',
      ].join('\n')
    );
  }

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
      return `- ${badge}${skill.name}: ${skill.description} (SKILL.md: ${skill.filePath})`;
    });
    sections.push(
      [
        '[可用 Skills 渐进式索引（仅在命中当前任务时按文件路径按需读取 SKILL.md，避免提前全量加载浪费上下文）]',
        ...lines,
      ].join('\n')
    );
  }

  if ((params.ruleFiles ?? []).length > 0) {
    const ruleLines = (params.ruleFiles ?? []).map(
      (r) => `- ${r.name} (${r.filePath}, ${r.sizeBytes} bytes)`
    );
    sections.push(['[项目根规范文件（工作目录已自动覆盖，必要时可参阅）]', ...ruleLines].join('\n'));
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
    const mode = isReadOnly ? 'plan' : 'acceptEdits';
    permissionFlags = ['--permission-mode', mode];
    if (params.role.isCoordinator) {
      permissionFlags.push('--mcp-config', '<project>.mcp.json');
    }
    cliCommandPreview = `${bin} -p "<task_prompt>" --output-format stream-json --verbose --include-partial-messages --model ${model} --effort ${effort} ${permissionFlags.join(' ')} --append-system-prompt "<effectiveSystemPrompt>"`;
  } else if (params.engine.type === 'codex') {
    const sandbox = isReadOnly ? 'read-only' : 'workspace-write';
    permissionFlags = ['--sandbox', sandbox, "-c 'notify=[]'"];
    cliCommandPreview = `${bin} exec --json --cd "${params.project.repoPath}" --sandbox ${sandbox} --skip-git-repo-check -c 'notify=[]' -m ${model} -c model_reasoning_effort="${effort}" "[角色规范]\\n<effectiveSystemPrompt>\\n\\n[任务]\\n<task_prompt>"`;
  } else if (params.engine.type === 'gemini') {
    const hasEffortSuffix = /-(low|medium|high|xhigh|max)$/i.test(model);
    permissionFlags = isReadOnly
      ? ['--mode', 'auto', '--settings:deny-writes']
      : ['--mode', 'auto', '--dangerously-skip-permissions'];
    cliCommandPreview = `${bin} -p "[角色规范]\\n<effectiveSystemPrompt>\\n\\n[任务]\\n<task_prompt>" --output-format stream-json --model ${model}${hasEffortSuffix ? '' : ` --effort ${effort}`} ${permissionFlags.join(' ')}`;
  } else if (params.engine.type === 'api') {
    const fmt = params.engine.envVars?.COVE_API_FORMAT || 'openai';
    const toolsList = isReadOnly
      ? 'list_files, read_file, search_files'
      : 'list_files, read_file, search_files, write_file, edit_file, run_command';
    permissionFlags = [`protocol:${fmt}`, `permission:${params.role.permission}`];
    cliCommandPreview = `POST ${params.engine.envVars?.COVE_API_BASE_URL || bin} (model=${model}, tools=[${toolsList}])`;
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
  private readonly writeLock = new WorktreeWriteLock();
  private readonly pendingDecisionsBySession = new Map<string, string[]>();
  private readonly latestPlansBySession = new Map<string, Array<{ id: string; label: string; status: 'pending' | 'in_progress' | 'completed' }>>();
  private readonly wakeTimers = new Map<string, NodeJS.Timeout>();
  private readonly activeWakeProjects = new Set<string>();
  private readonly pendingWakeProjects = new Set<string>();
  private readonly autoWakeTimestamps = new Map<string, number[]>();
  private autoWakeDebounceMs = 2500;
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
  ) {}

  setSessionPlanSnapshot(
    sessionId: string,
    items: Array<{ id: string; label: string; status: 'pending' | 'in_progress' | 'completed' }>
  ): void {
    if (items.length > 0) {
      this.latestPlansBySession.set(sessionId, items);
    } else {
      this.latestPlansBySession.delete(sessionId);
    }
  }

  setAutoWakeDebounceMs(ms: number): void {
    this.autoWakeDebounceMs = Math.max(0, ms);
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.wakeTimers.values()) {
      clearTimeout(timer);
    }
    this.wakeTimers.clear();
    this.pendingWakeProjects.clear();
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

  private buildCompactBoardSummary(
    projectId: string,
    options?: { includeIncidents?: boolean }
  ): string {
    const goals = (
      this.db
        .prepare('SELECT * FROM goals WHERE project_id = ? ORDER BY sort_order ASC LIMIT 12')
        .all(projectId) as Record<string, unknown>[]
    ).map(mapGoalRow);
    const goalPart =
      goals.length === 0
        ? '（当前暂无看板目标）'
        : goals
            .map(
              (g) =>
                `- [${g.horizon}/${g.status}${g.runtimeHealth === 'stalled' ? '/已停滞' : ''}] ${g.title}`
            )
            .join('\n');

    if (options?.includeIncidents === false) return goalPart;

    const openIncidents = this.listOpenIncidents(projectId).slice(0, 5);
    if (openIncidents.length === 0) return goalPart;
    const incLines = openIncidents.map(
      (inc) => `- [${inc.severity}/${inc.category}] ${inc.roleName}：${inc.summary}`
    );
    return `${goalPart}\n\n未处理专才异常/阻断：\n${incLines.join('\n')}`;
  }

  private ensureMcpConfigIfBuilt(projectId: string): string | null {
    const mcpServerEntry = path.resolve(process.cwd(), 'packages/daemon/dist/mcp/server.js');
    const altEntry = path.resolve(process.cwd(), 'dist/mcp/server.js');
    const resolvedEntry = fs.existsSync(mcpServerEntry)
      ? mcpServerEntry
      : fs.existsSync(altEntry)
        ? altEntry
        : null;
    if (!resolvedEntry) return null;

    fs.mkdirSync(this.paths.mcpConfigRoot, { recursive: true });
    const cfgPath = path.join(this.paths.mcpConfigRoot, `${projectId}.mcp.json`);
    const cfg = {
      mcpServers: {
        coveworker: {
          command: process.execPath,
          args: [resolvedEntry],
          env: {
            COVE_DAEMON_URL: `http://127.0.0.1:${this.paths.port}`,
            COVE_PROJECT_ID: projectId,
          },
        },
      },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    return cfgPath;
  }

  private buildCrossEngineSessionHistory(sessionId: string): string {
    const anchor = this.db.prepare(
      `SELECT rowid, content FROM messages WHERE session_id = ? AND sender_type = 'system'
       AND json_extract(metadata, '$.kind') = 'compaction_anchor' ORDER BY rowid DESC LIMIT 1`
    ).get(sessionId) as { rowid: number; content: string } | undefined;
    const firstUser = anchor ? undefined : this.db.prepare(
      "SELECT rowid FROM messages WHERE session_id = ? AND sender_type = 'user' ORDER BY rowid LIMIT 1"
    ).get(sessionId) as { rowid: number } | undefined;
    if (!anchor && !firstUser) return '';
    const afterRow = anchor?.rowid ?? (firstUser!.rowid - 1);
    const rows = this.db.prepare(
      `SELECT sender_type, role_id, content FROM messages WHERE session_id = ? AND rowid > ?
       ORDER BY rowid DESC LIMIT 17`
    ).all(sessionId, afterRow) as Array<{ sender_type: string; role_id: string | null; content: string }>;
    const prior = rows.reverse();
    if (prior.at(-1)?.sender_type === 'user') prior.pop();

    const rolesMap = new Map(this.listRoles().map((r) => [r.id, r.name]));
    const formatted: string[] = [];
    for (const msg of prior.slice(-16)) {
      const text = (msg.content || '').trim();
      if (!text) continue;
      const clipped = text.length > 2600 ? `${text.slice(0, 2600)}\n...(前文节选)...` : text;
      if (msg.sender_type === 'user') {
        formatted.push(`[用户]:\n${clipped}`);
      } else if (msg.sender_type === 'role') {
        const rName = (msg.role_id && rolesMap.get(msg.role_id)) || 'Genie';
        formatted.push(`[${rName}]:\n${clipped}`);
      } else {
        formatted.push(`[系统记录]: ${clipped.slice(0, 500)}`);
      }
    }
    if (!anchor && formatted.length === 0) return '';

    // Bound total history budget to ~15,000 chars while preserving the most recent turns
    let totalChars = 0;
    const keptRev: string[] = [];
    for (let i = formatted.length - 1; i >= 0; i--) {
      if (totalChars + formatted[i].length > 15_000 && keptRev.length >= 2) break;
      keptRev.push(formatted[i]);
      totalChars += formatted[i].length;
    }
    keptRev.reverse();

    return [
      '[本会话前序跨模型完整上下文（你可能由用户在当前轮次切换了新的模型或账号，请无缝承接上方已讨论的架构方案、规则约定与代码进展，严禁要求用户重复背景）]',
      ...(anchor ? [anchor.content] : []),
      ...keptRev,
    ].join('\n\n');
  }

  private releaseGoalRun(goalId: string, runId: string, now: number): void {
    const next = this.db.prepare(`SELECT id, status, last_heartbeat_at FROM task_runs
      WHERE goal_id = ? AND status IN ('running','queued','stalled')
      ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'stalled' THEN 1 ELSE 2 END,
        started_at, id LIMIT 1`).get(goalId) as
      { id: string; status: string; last_heartbeat_at: number } | undefined;
    const health = !next ? 'idle' : next.status === 'stalled' ? 'stalled' : 'active';
    this.db.prepare(`UPDATE goals SET active_run_id = ?, runtime_health = ?, last_heartbeat_at = ?, updated_at = ?
      WHERE id = ? AND active_run_id = ?`).run(next?.id ?? null, health, next?.last_heartbeat_at ?? now, now, goalId, runId);
  }

  async dispatchRoleTask(params: {
    session: Session;
    project: Project;
    role: Role;
    prompt: string;
    goalId?: string | null;
    engineOverride?: string;
    modelOverride?: string;
    effortOverride?: string;
    permissionPreset?: 'auto' | 'skip_confirm' | 'read_only';
    resumeSessionId?: string | null;
    externalSessionTargetId?: string | null;
    useWorktree?: boolean;
    pinSessionWorkspace?: boolean;
    forceIsolatedWorktree?: boolean;
    capsuleMode?: 'none' | 'facts_only' | 'full';
    extraContextNote?: string;
    requireWorktree?: boolean;
    beforeCliStart?: () => void;
    onQueued?: () => void;
    streamToChat?: boolean;
    invokedSkills?: SkillDescriptor[];
    originKind?: TaskRunOriginKind;
    recoveryAttempt?: number;
  }): Promise<{
    run: TaskRun;
    finalText: string;
    handoffSummary: string;
    trace: CollapsedTrace;
    degradedNotice?: string;
  }> {
    const resolution = this.quotaTracker.resolveEngineForRole(params.role, {
      engineOverride: params.engineOverride,
      modelOverride: params.modelOverride,
      effortOverride: params.effortOverride,
    });

    const isExplicitReadOnly =
      params.role.permission === 'read_only' || params.permissionPreset === 'read_only';
    const effectiveRolePermission: RolePermission = isExplicitReadOnly
      ? 'read_only'
      : params.role.permission;
    const effectivePermissionPreset = params.permissionPreset;
    const allowMcpOrchestration = Boolean(
      params.role.isCoordinator && params.permissionPreset !== 'read_only'
    );

    const isWritable =
      effectiveRolePermission !== 'read_only' && effectivePermissionPreset !== 'read_only';
    const forceNewWorktree = Boolean(params.forceIsolatedWorktree && isWritable);
    const wantsWorktree =
      forceNewWorktree ||
      (isWritable &&
        (params.useWorktree === true ||
          (params.useWorktree !== false && effectiveRolePermission === 'worktree_write')));

    let cwd = params.project.repoPath;
    let worktreeId: string | null = forceNewWorktree ? null : params.session.worktreeId ?? null;

    if (!params.pinSessionWorkspace && !forceNewWorktree && !worktreeId && params.goalId) {
      const goalRow = this.db
        .prepare('SELECT worktree_id FROM goals WHERE id = ?')
        .get(params.goalId) as { worktree_id: string | null } | undefined;
      if (goalRow?.worktree_id) {
        worktreeId = goalRow.worktree_id;
      }
    }

    if (params.pinSessionWorkspace && worktreeId) {
      const tree=this.db.prepare("SELECT path FROM worktrees WHERE id=? AND status='active'").get(worktreeId) as {path:string}|undefined;
      if (!tree || !fs.existsSync(tree.path)) throw new Error('Annotated worktree is unavailable');
      cwd=tree.path;
    } else if (!params.pinSessionWorkspace && wantsWorktree) {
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
      }

      if (worktreeId) {
        this.db
          .prepare('UPDATE sessions SET worktree_id = ?, updated_at = ? WHERE id = ?')
          .run(worktreeId, Date.now(), params.session.id);
        if (params.goalId && !forceNewWorktree) {
          this.db
            .prepare('UPDATE sessions SET worktree_id = ? WHERE goal_id = ? AND worktree_id IS NULL')
            .run(worktreeId, params.goalId);
        }
      }
    } else if (worktreeId && params.role.permission === 'read_only') {
      const wtRow = this.db
        .prepare(`SELECT * FROM worktrees WHERE id = ? AND status = 'active'`)
        .get(worktreeId) as Record<string, unknown> | undefined;
      if (wtRow) {
        const wt = mapWorktreeRow(wtRow);
        if (fs.existsSync(wt.path)) cwd = wt.path;
      }
    }

    if (params.requireWorktree && (!worktreeId || cwd === params.project.repoPath)) {
      throw new Error('自动派发需要可用的隔离 Git 工作树');
    }

    const physicalLockKey = !isWritable
      ? null
      : worktreeId
        ? `wt:${worktreeId}`
        : `cwd:${cwd}`;

    const executeLockedOrParallel = async (): Promise<{
      run: TaskRun;
      finalText: string;
      handoffSummary: string;
      trace: CollapsedTrace;
      degradedNotice?: string;
    }> => {

    const worker = this.workerRegistry.pickWorker(resolution.engine.type);
    const runId = `run-${randomUUID().slice(0, 10)}`;
    const now = Date.now();

    this.db
      .prepare(
        `INSERT INTO task_runs (
          id, session_id, project_id, goal_id, role_id, worker_node_id,
          engine_id, model, worktree_id, status, origin_kind, recovery_attempt, started_at, last_heartbeat_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`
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

    const mcpConfigPath =
      resolution.engine.type === 'claude' ? this.ensureMcpConfigIfBuilt(params.project.id) : null;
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
          `[当前任务进程与协作编排（你是本任务 Task Lead）]`,
          `任务：「${g.title}」(${g.id}) | 状态：${g.status} | 赛道：${g.track} | 验收：${g.acceptanceMode}`,
          g.staleStages?.length ? `⚠️ 待复测过期阶段：${g.staleStages.join(', ')}` : '',
          `各环节预设协同 Genie：${stageSummary}`,
          `推进权限：你可根据实际需要跨阶段跳跃协同任意 Genie（用 subagent_spawn 派出、subagent_send 多轮沟通），完成后用 context_publish 沉淀事实并调用 goal_upsert(goalId="${g.id}", status=...) 更新任务进程。如遇到环境/权限/依赖阻断无法继续，请立即调用 pmo_report(severity="blocker", ...) 上报 PMO，勿静默停滞。`,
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
    }

    const targetSessIdForResume = params.externalSessionTargetId || params.session.id;
    const lastCompletedRun = this.db
      .prepare(
        `SELECT engine_id, role_id FROM task_runs
         WHERE session_id = ? AND status = 'completed'
         ORDER BY started_at DESC LIMIT 1`
      )
      .get(targetSessIdForResume) as { engine_id: string; role_id: string } | undefined;
    const switchedContextMidSession = Boolean(
      lastCompletedRun &&
        (lastCompletedRun.engine_id !== resolution.engine.id ||
          lastCompletedRun.role_id !== params.role.id)
    );

    const liveSession = this.getSessionOrThrow(targetSessIdForResume);
    const capabilities = resolveModelProfile(resolution.engine, resolution.model, resolution.effort);
    const effectiveResumeAllowed = capabilities.resume && params.resumeSessionId === liveSession.externalSessionId;
    let effectiveResumeSessionId = effectiveResumeAllowed ? params.resumeSessionId ?? null : null;
    if (effectiveResumeSessionId && switchedContextMidSession) {
      effectiveResumeSessionId = null;
    }

    const crossEngineHistoryNote =
      !effectiveResumeSessionId || switchedContextMidSession
        ? this.buildCrossEngineSessionHistory(targetSessIdForResume)
        : '';

    const controlContextLine = `[CoveWorker 调度上下文] projectId=${params.project.id}, sessionId=${params.session.id}${params.goalId ? `, goalId=${params.goalId}` : ''}, spawnDepth=${params.session.spawnDepth ?? 0}`;
    const extraContextNote = [
      controlContextLine,
      leadProgressNote,
      ...capsuleParts,
      subagentRosterNote,
      crossEngineHistoryNote,
      params.extraContextNote || '',
    ]
      .filter(Boolean)
      .join('\n\n');

    const effectiveSystemPrompt = buildEffectiveSystemPrompt({
      role: params.role,
      project: params.project,
      pmoRole: params.session.pmoRole,
      boundSkills,
      invokedSkills: params.invokedSkills,
      ruleFiles: skillScan.ruleFiles,
      extraContextNote,
    });

    const token = this.runTokens.issue({
      projectId: params.project.id,
      sessionId: params.session.id,
      goalId: params.goalId,
      permission: isWritable ? effectiveRolePermission : 'read_only',
      allowOrchestration: allowMcpOrchestration,
      spawnDepth: params.session.spawnDepth,
    });
    try {
      const result = await worker.execute(
        {
          runId,
          sessionId: params.session.id,
          projectId: params.project.id,
          goalId: params.goalId,
          roleId: params.role.id,
          roleSlug: params.role.slug,
          engine: resolution.engine,
          model: resolution.model,
          effort: resolution.effort,
          permission: effectiveRolePermission,
          permissionPreset: effectivePermissionPreset,
          allowMcpOrchestration,
          cwd,
          prompt: params.prompt,
          systemPrompt: effectiveSystemPrompt,
          resumeSessionId: effectiveResumeSessionId,
          mcpConfigPath,
          mcpHttpUrl: mcpHttpUrl + '&mcpToken=' + token,
          mcpEnv,
          lane:
            params.session.pmoRole === 'primary' && !params.goalId ? 'interactive' : 'background',
        },
        {
          onQueued: params.onQueued,
          onStart: () => {
            params.beforeCliStart?.();
            const started = Date.now();
            this.db.prepare("UPDATE task_runs SET status = 'running', started_at = ?, last_heartbeat_at = ? WHERE id = ?")
              .run(started, started, runId);
            this.broadcast?.({ type: 'run:status', payload: {
              run: { ...mapTaskRunRow(runRowInitial), status: 'running', startedAt: started, lastHeartbeatAt: started },
            } });
          },
          onHeartbeat: () => this.heartbeatWatchdog.recordHeartbeat(runId),
          onTextDelta: (delta) => {
            if (params.streamToChat !== false) {
              this.broadcast?.({
                type: 'run:delta',
                payload: {
                  runId,
                  sessionId: params.session.id,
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
                goalId: params.goalId,
                roleId: params.role.id,
                step,
              },
            });
          },
          onPlanUpdate: (items) => {
            this.setSessionPlanSnapshot(params.session.id, items);
            this.broadcast?.({
              type: 'run:plan',
              payload: {
                runId,
                sessionId: params.session.id,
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
                .prepare('UPDATE sessions SET external_session_id = ?, updated_at = ? WHERE id = ? AND compaction_count = ?')
                .run(extId, Date.now(), targetSessId, liveSession.compactionCount);
            }
          },
          onRateLimit: (engineId, message, cooldownMs) => {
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

      this.quotaTracker.recordUsage(
        resolution.engine.id,
        runId,
        params.role.id,
        resolution.model,
        result.inputTokens,
        result.outputTokens
      );
      const reportedTokens = result.inputTokens + result.outputTokens;
      // Some CLI versions omit usage entirely; keep billing counters separate from the window estimate.
      const windowDelta = reportedTokens || Math.ceil((params.prompt.length + result.finalText.length
        + (effectiveResumeSessionId ? 0 : effectiveSystemPrompt.length)) / 3);
      this.contextManager.addSessionTokens(
        targetSessIdForResume,
        windowDelta,
        liveSession.compactionCount
      );

      if (params.goalId) {
        this.releaseGoalRun(params.goalId, runId, finishedAt);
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

      const seenStepIds = new Set(traceSteps.map((s) => s.id));
      const mergedTraceSteps = [
        ...traceSteps,
        ...result.steps.filter((s) => !seenStepIds.has(s.id)),
      ];

      return {
        run: doneRun,
        finalText: result.finalText,
        handoffSummary: result.handoffSummary,
        trace: {
          durationMs: finishedAt - now,
          steps: mergedTraceSteps,
          artifactIds: result.artifactIds,
        },
        degradedNotice: resolution.degraded ? resolution.reason : undefined,
      };
    } catch (err) {
      const finishedAt = Date.now();
      const errMsg = err instanceof Error ? err.message : String(err);
      const isCancelled = /aborted|interrupted/i.test(errMsg);
      this.db
        .prepare(
          `UPDATE task_runs SET status = ?, finished_at = ?, error = ? WHERE id = ?`
        )
        .run(isCancelled ? 'cancelled' : 'failed', finishedAt, errMsg, runId);
      if (isCancelled && targetSessIdForResume) {
        this.db
          .prepare('UPDATE sessions SET external_session_id = NULL WHERE id = ?')
          .run(targetSessIdForResume);
      }

      if (params.goalId) {
        this.releaseGoalRun(params.goalId, runId, finishedAt);
      }

      const failRow = this.db
        .prepare('SELECT * FROM task_runs WHERE id = ?')
        .get(runId) as Record<string, unknown>;
      this.broadcast?.({ type: 'run:status', payload: { run: mapTaskRunRow(failRow) } });
      throw err;
    } finally { this.runTokens.active.delete(token); }
    };

    if (physicalLockKey && this.writeLock.isLocked(physicalLockKey)) params.onQueued?.();
    return physicalLockKey
      ? this.writeLock.withLock(physicalLockKey, executeLockedOrParallel)
      : executeLockedOrParallel();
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
    const planSnapshot = this.latestPlansBySession.get(params.sessionId);
    if (planSnapshot && planSnapshot.length > 0) {
      this.latestPlansBySession.delete(params.sessionId);
      // Clear live floating checklist on the client now that the turn is finished (snapshot is preserved in message metadata)
      this.broadcast?.({
        type: 'run:plan',
        payload: {
          sessionId: params.sessionId,
          items: [],
        },
      });
    }

    const trimmed = params.content.trim();
    const firstDecisionId =
      (params.metadata?.decisionId as string | undefined) || pendingDecisionIds[0];
    const mergedMeta: Record<string, unknown> = {
      ...(params.metadata || {}),
      ...(firstDecisionId ? { decisionId: firstDecisionId } : {}),
      ...(pendingDecisionIds.length > 0 ? { decisionIds: pendingDecisionIds } : {}),
      ...(planSnapshot && planSnapshot.length > 0 ? { planItems: planSnapshot } : {}),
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

  private extractAndCreateDecision(
    sessionId: string,
    rawContent: string
  ): { content: string; decision: Decision | null } {
    const match = rawContent.match(/```cove-decision\s*([\s\S]*?)```/);
    if (!match) return { content: rawContent, decision: null };

    try {
      const parsed = JSON.parse(match[1].trim()) as Record<string, unknown>;
      const title = typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : '';
      const summary =
        typeof parsed.summary === 'string' && parsed.summary.trim() ? parsed.summary.trim() : '';
      const rawOptions = Array.isArray(parsed.options) ? parsed.options : [];
      const options: DecisionOption[] = rawOptions
        .map((o, idx) => {
          if (!o || typeof o !== 'object') return null;
          const rec = o as Record<string, unknown>;
          const label = typeof rec.label === 'string' ? rec.label.trim() : '';
          if (!label) return null;
          return {
            id: typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `opt_${idx + 1}`,
            label,
            consequence: typeof rec.consequence === 'string' ? rec.consequence.trim() : '',
          };
        })
        .filter((x): x is DecisionOption => Boolean(x));

      if (!title || options.length === 0) {
        return { content: rawContent, decision: null };
      }

      const sess = this.getSessionOrThrow(sessionId);
      const validRisks: DecisionRisk[] = [
        'normal',
        'frontend_ux',
        'high_risk_guard',
        'review_limit',
        'db_destructive',
      ];
      const riskType: DecisionRisk = validRisks.includes(parsed.riskType as DecisionRisk)
        ? (parsed.riskType as DecisionRisk)
        : 'high_risk_guard';
      const recommendation =
        typeof parsed.recommendation === 'string' && options.some((o) => o.id === parsed.recommendation)
          ? parsed.recommendation
          : options[0].id;

      const decision = createDecisionRecord(
        this.db,
        this.broadcast ?? (() => {}),
        {
          projectId: sess.projectId,
          goalId: sess.goalId ?? null,
          title,
          summary: summary || title,
          recommendation,
          options,
          riskType,
        }
      );

      const stripped = rawContent.replace(match[0], '').trim();
      return {
        content: stripped || `已为你弹出决策卡「${decision.title}」，请在弹窗中拍板。`,
        decision,
      };
    } catch {
      return { content: rawContent, decision: null };
    }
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
    let finalContent = params.content;
    let finalMetadata = params.metadata ? { ...params.metadata } : null;

    if (params.senderType === 'role' && finalContent.includes('```cove-decision')) {
      const extracted = this.extractAndCreateDecision(params.sessionId, finalContent);
      finalContent = extracted.content;
      if (extracted.decision) {
        finalMetadata = { ...(finalMetadata || {}), decisionId: extracted.decision.id };
      }
    }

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

  notifyPrimaryPmo(
    projectId: string,
    text: string,
    metadata?: Record<string, unknown>
  ): ChatMessage | null {
    const primary = this.getPrimaryPmoSession(projectId);
    if (!primary) return null;
    const lastRow = this.db
      .prepare(
        `SELECT id, sender_type, content, created_at FROM messages WHERE session_id = ? ORDER BY created_at DESC LIMIT 1`
      )
      .get(primary.id) as
      | { id: string; sender_type: string; content: string; created_at: number }
      | undefined;
    if (
      lastRow &&
      lastRow.sender_type === 'system' &&
      lastRow.content === text &&
      Date.now() - Number(lastRow.created_at) < 90_000
    ) {
      const existing = this.db
        .prepare('SELECT * FROM messages WHERE id = ?')
        .get(lastRow.id) as Record<string, unknown>;
      return mapMessageRow(existing);
    }
    return this.insertMessage({
      sessionId: primary.id,
      senderType: 'system',
      content: text,
      metadata: { kind: 'pmo_side_brief', ...(metadata || {}) },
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
          input.category === 'stalled'
            ? `SELECT * FROM pmo_incidents WHERE run_id = ? AND category = ? LIMIT 1`
            : `SELECT * FROM pmo_incidents WHERE run_id = ? AND category = ? AND status = 'open' LIMIT 1`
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
      const detailSnippet = cleanDetail
        ? `\n> ${cleanDetail.replace(/\s+/g, ' ').trim().slice(0, 260)}`
        : '';
      this.insertMessage({
        sessionId: primary.id,
        senderType: 'system',
        roleId: input.roleId ?? null,
        content: `**${input.roleName}**${goalRow ? `（任务「${goalRow.title}」）` : ''}遇到问题：${cleanSummary}${detailSnippet}`,
        metadata: {
          kind: 'pmo_escalation',
          incidentId: incident.id,
          severity: input.severity,
          category: input.category,
          goalId: input.goalId ?? null,
          sourceSessionId: input.sessionId ?? null,
          roleId: input.roleId ?? null,
          roleName: input.roleName,
          goalTitle: goalRow?.title ?? null,
          summary: cleanSummary,
          detail: cleanDetail ? cleanDetail.slice(0, 800) : null,
        },
      });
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

      const wakePrompt = [
        `【PMO 异常自动唤醒 · 专才问题同步】`,
        `项目：${project.name} (${project.repoPath})`,
        `以下专才或 Task Lead 在执行中遇到阻断/异常，请你作为 PMO 立即知悉并决策处置：`,
        incidentDigest,
        `请按第一性原理快速判断：\n1. 若可通过调整派工、切换策略/角色或调用 lead_dispatch / subagent_send 自主解决，可直接协调推进；\n2. 若涉及环境/登录/外部依赖/方向风险需人类确认，请用 decision_create 生成决策卡或用简洁人话向用户说明卡点与恢复建议；\n3. 切勿假装成功，也不要对同一卡点无脑死循环重试。`,
      ].join('\n\n');

      const lastUserChatRun = this.db
        .prepare(
          `SELECT engine_id, model FROM task_runs
           WHERE session_id = ? AND origin_kind = 'chat'
           ORDER BY started_at DESC LIMIT 1`
        )
        .get(primary.id) as { engine_id: string; model: string } | undefined;

      const res = await this.dispatchRoleTask({
        session: primary,
        project,
        role: pmoRole,
        prompt: wakePrompt,
        engineOverride: lastUserChatRun?.engine_id || undefined,
        modelOverride: lastUserChatRun?.model || undefined,
        resumeSessionId: primary.externalSessionId,
        useWorktree: false,
        streamToChat: true,
        originKind: 'pmo_wake',
      });

      this.saveRoleReplyMessage({
        sessionId: primary.id,
        roleId: pmoRole.id,
        content: res.finalText,
        collapsedTrace: res.trace,
        metadata: {
          kind: 'pmo_escalation_response',
          incidentIds: openUnwoken.map((i) => i.id),
          degradedNotice: res.degradedNotice,
        },
      });

      this.acknowledgeShownIncidents(projectId, openUnwoken);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (!this.disposed && !/aborted|interrupted|cancelled/i.test(errMsg)) {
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
        if (this.pendingWakeProjects.delete(projectId)) {
          this.schedulePrimaryPmoWake(projectId);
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
             recovery_status = CASE WHEN origin_kind = 'dependency_wave' AND status = 'queued' THEN 'skipped' ELSE 'pending' END
         WHERE status IN ('running', 'queued', 'stalled')
           AND published_agent_id IS NULL
           AND NOT EXISTS (SELECT 1 FROM exec_nodes n WHERE n.id = task_runs.worker_node_id)`
      )
      .run(now);
    this.db
      .prepare(
        `UPDATE sessions SET status = 'idle', updated_at = ?
         WHERE status IN ('running', 'stalled')
           AND exec_node_id IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM task_runs r JOIN exec_nodes n ON n.id = r.worker_node_id
             WHERE r.session_id = sessions.id AND r.status IN ('running', 'queued', 'stalled')
           )`
      )
      .run(now);
    this.db
      .prepare(
        `UPDATE goals SET active_run_id = NULL, runtime_health = 'idle', updated_at = ?
         WHERE (active_run_id IS NOT NULL OR runtime_health != 'idle')
           AND NOT EXISTS (
             SELECT 1 FROM task_runs r JOIN exec_nodes n ON n.id = r.worker_node_id
             WHERE r.goal_id = goals.id AND r.status IN ('running', 'queued', 'stalled')
           )`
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
               recovery_status = CASE WHEN origin_kind = 'dependency_wave' AND status = 'queued' THEN 'skipped' ELSE 'pending' END
           WHERE status IN ('running', 'queued', 'stalled')
             AND published_agent_id IS NULL
             AND NOT EXISTS (SELECT 1 FROM exec_nodes n WHERE n.id = task_runs.worker_node_id)`
        )
        .run(now, GRACEFUL_SHUTDOWN_ERROR);
      this.db
        .prepare(
          `UPDATE sessions SET status = 'idle', updated_at = ?
           WHERE status IN ('running', 'stalled')
             AND exec_node_id IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM task_runs r JOIN exec_nodes n ON n.id = r.worker_node_id
               WHERE r.session_id = sessions.id AND r.status IN ('running', 'queued', 'stalled')
             )`
        )
        .run(now);
      this.db
        .prepare(
          `UPDATE goals SET active_run_id = NULL, runtime_health = 'idle', updated_at = ?
           WHERE (active_run_id IS NOT NULL OR runtime_health != 'idle')
             AND NOT EXISTS (
               SELECT 1 FROM task_runs r JOIN exec_nodes n ON n.id = r.worker_node_id
               WHERE r.goal_id = goals.id AND r.status IN ('running', 'queued', 'stalled')
             )`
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
    const resumePrompt = [
      `【系统通知 · ${promptHeader}】`,
      options?.reason || '上一轮执行因 Daemon 重启意外中断。',
      '请先快速核查当前工作区状态（如 git status、已有文件改动、context_read 上下文胶囊或看板状态），确认上一轮已完成的部分，避免重复改动或重复创建资源，然后接着完成原任务直到收口。',
      incidentSection,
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
          degradedNotice: res.degradedNotice,
        },
      });

      if (saved && session.pmoRole === 'primary' && shownOpenIncidents.length > 0) {
        this.acknowledgeShownIncidents(project.id, shownOpenIncidents);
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
            const overview = this.ensureTaskOverviewSession(session.goalId);
            this.insertMessage({
              sessionId: overview.id,
              senderType: 'system',
              roleId: role.id,
              content: `✅ **${role.name}**（\`${sessionId}\`）重启续跑已完成：${brief || '已输出结论'}`,
              metadata: {
                kind: 'subagent_visibility_receipt',
                childSessionId: sessionId,
                parentSessionId: session.parentSessionId ?? overview.id,
              },
            });
          }
          this.notifyPrimaryPmo(
            project.id,
            `✅ **${role.name}**（任务「${session.title}」）重启续跑已完成：${brief || '已输出结论'}`,
            {
              goalId: session.goalId ?? null,
              sourceSessionId: sessionId,
              event: 'auto_resume_completed',
            }
          );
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
    }
  }

  rotatePrimaryPmo(projectId: string): {
    previous: Session | null;
    current: Session;
    handoffSummary: string;
  } {
    const project = this.getProjectOrThrow(projectId);
    const previous = this.getPrimaryPmoSession(projectId);
    const now = Date.now();

    let recentDigest = '（上一班次暂无对话记录）';
    if (previous) {
      const recentMsgs = (
        this.db
          .prepare(
            `SELECT * FROM messages WHERE session_id = ? AND sender_type != 'system' ORDER BY created_at DESC LIMIT 6`
          )
          .all(previous.id) as Record<string, unknown>[]
      )
        .map(mapMessageRow)
        .filter((m) => !m.content.trim().startsWith('【PMO 换班锚点交接'))
        .reverse();
      if (recentMsgs.length > 0) {
        recentDigest = recentMsgs
          .map(
            (m) =>
              `- [${m.senderType}] ${m.content.replace(/\s+/g, ' ').trim().slice(0, 140)}`
          )
          .join('\n');
      }
      this.db
        .prepare(
          `UPDATE sessions SET pmo_role = 'archived_readonly', archived = 1, updated_at = ? WHERE id = ?`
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
                `- [${g.track === 'side' ? '支线' : '主线'}/${g.status}] ${g.title}`
            )
            .join('\n')
        : '（当前暂无进行中目标）';

    const handoffSummary = [
      `【PMO 换班锚点交接 · ${project.name}】`,
      `项目第一性原理：\n${project.firstPrinciples || '（未设置）'}`,
      `当前活跃任务：\n${activeDigest}`,
      `上一班次近况摘要：\n${recentDigest}`,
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
      metadata: { kind: 'pmo_rotation_anchor', previousSessionId: previous?.id ?? null },
    });

    const current = this.getSessionOrThrow(newId);
    this.broadcast?.({ type: 'session:updated', payload: { session: current } });
    return {
      previous: previous ? this.getSessionOrThrow(previous.id) : null,
      current,
      handoffSummary,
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

  summonTaskGenie(goalId: string, roleId: string, parentSessionId?: string): Session {
    const goalRow = this.db
      .prepare('SELECT * FROM goals WHERE id = ?')
      .get(goalId) as Record<string, unknown> | undefined;
    if (!goalRow) throw new Error(`Goal not found: ${goalId}`);
    const goal = mapGoalRow(goalRow);

    const role = this.listRoles().find((r) => r.id === roleId);
    if (!role) throw new Error(`Genie not found: ${roleId}`);

    const overviewRow = this.db
      .prepare(
        `SELECT id, spawn_depth FROM sessions WHERE goal_id = ? AND pmo_role = 'task_overview' ORDER BY updated_at DESC LIMIT 1`
      )
      .get(goalId) as { id: string; spawn_depth: number | null } | undefined;
    const resolvedParentId = parentSessionId || overviewRow?.id || null;
    const resolvedDepth = (overviewRow?.spawn_depth ?? 0) + 1;

    const existing = this.db
      .prepare(
        `SELECT * FROM sessions WHERE goal_id = ? AND role_id = ? AND pmo_role = 'task_genie' AND archived = 0 LIMIT 1`
      )
      .get(goalId, roleId) as Record<string, unknown> | undefined;
    if (existing) {
      const mapped = mapSessionRow(existing);
      if (!mapped.parentSessionId && resolvedParentId) {
        this.db
          .prepare('UPDATE sessions SET parent_session_id = ?, spawn_depth = ?, updated_at = ? WHERE id = ?')
          .run(resolvedParentId, resolvedDepth, Date.now(), mapped.id);
        return this.getSessionOrThrow(mapped.id);
      }
      return mapped;
    }

    const id = `sess-${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO sessions (id, project_id, title, mode, pmo_role, role_id, goal_id, worktree_id, parent_session_id, spawn_depth, status, archived, created_at, updated_at)
         VALUES (?, ?, ?, 'pmo_chat', 'task_genie', ?, ?, ?, ?, ?, 'idle', 0, ?, ?)`
      )
      .run(
        id,
        goal.projectId,
        `${goal.title} · ${role.name}`,
        role.id,
        goal.id,
        goal.worktreeId ?? null,
        resolvedParentId,
        resolvedDepth,
        now,
        now
      );

    const created = this.getSessionOrThrow(id);
    this.broadcast?.({ type: 'session:updated', payload: { session: created } });
    return created;
  }

  private resolveSessionRole(session: Session, roles: Role[], explicitRoleId?: string): Role {
    if (explicitRoleId) {
      const explicit = roles.find((r) => r.id === explicitRoleId);
      if (explicit) return explicit;
    }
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

  // Return a background receipt only when a nested CLI would wait behind a lock
  // or occupied slot. Available capacity preserves the synchronous call contract.
  private async dispatchWithReceipt<T, R>(
    parentId: string | undefined, wait: boolean | undefined,
    run: (onQueued?: () => void) => Promise<T>, receipt: R
  ): Promise<T | R> {
    if (wait === false) {
      void run();
      return receipt;
    }
    const parentActive = parentId && this.db.prepare(`SELECT 1 FROM task_runs WHERE session_id = ?
      AND worker_node_id = 'local-main' AND status IN ('running','stalled') LIMIT 1`).get(parentId);
    if (!parentActive) return run();
    let notifyQueued!: () => void;
    const queued = new Promise<R>(resolve => { notifyQueued = () => resolve(receipt); });
    return Promise.race([run(notifyQueued), queued]);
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
    if (!input.roleId && !input.roleSlug && !input.label?.trim()) {
      throw new Error(
        '请指定预设角色 roleSlug（如 researcher/frontend/backend/reviewer/tester/idea-king/copywriter/fact-checker/pmo），或仅在预设均不满足时填写具体的专才 label。'
      );
    }
    const matchedPreset =
      (input.roleId ? roles.find((r) => r.id === input.roleId) : undefined) ||
      (input.roleSlug ? roles.find((r) => r.slug === input.roleSlug) : undefined) ||
      (input.label ? roles.find((r) => r.name === input.label || r.slug === input.label) : undefined);

    const baseRole = matchedPreset || roles.find((r) => r.isCoordinator) || roles[0];
    const cleanLabel = input.label?.trim() || (matchedPreset ? matchedPreset.name : '');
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
        `请不要使用泛泛的「${cleanLabel || '空名称'}」作为临时工牌：调研类优先用 roleSlug: "researcher"，如确需临时派生请提供具体专才名称（如「远程组网架构顾问」）。`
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
    const workspaceMode: WorkspaceSpawnMode = input.workspaceMode ?? 'inherit';
    const contextMode: ContextIsolationMode = input.contextMode ?? 'facts_only';

    let inheritedWorktreeId: string | null = null;
    if (workspaceMode === 'shared_worktree' && effectiveGoalId) {
      const gRow = this.db
        .prepare('SELECT worktree_id, title FROM goals WHERE id = ?')
        .get(effectiveGoalId) as { worktree_id: string | null; title?: string } | undefined;
      inheritedWorktreeId = gRow?.worktree_id ?? parent.worktreeId ?? null;
    } else if (workspaceMode === 'inherit') {
      inheritedWorktreeId = parent.worktreeId ?? null;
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
        ? this.ensureTaskOverviewSession(effectiveGoalId)
        : null;
    if (overviewForReceipt) {
      this.insertMessage({
        sessionId: overviewForReceipt.id,
        senderType: 'system',
        roleId: resolvedRole.id,
        content: `📋 **${parent.title}** 同步派出 **${resolvedRole.name}**（\`${childId}\`，${contextMode} / ${workspaceMode}）协助本任务。`,
        metadata: {
          kind: 'subagent_visibility_receipt',
          childSessionId: childId,
          parentSessionId: parent.id,
        },
      });
    }

    const executeChild = async (onQueued?: () => void) => {
      try {
        const res = await this.dispatchRoleTask({
          onQueued,
          session: childSession,
          project,
          role: resolvedRole,
          prompt: input.prompt,
          goalId: effectiveGoalId,
          modelOverride: input.model,
          effortOverride: input.effort,
          permissionPreset: resolvedRole.permission === 'read_only' ? 'read_only' : 'auto',
          useWorktree: workspaceMode !== 'inherit' && resolvedRole.permission !== 'read_only',
          forceIsolatedWorktree: workspaceMode === 'isolated_worktree',
          capsuleMode,
          extraContextNote: `[Subagent 隔离配置] parentSessionId=${parent.id}, spawnDepth=${nextDepth}, contextMode=${contextMode}, workspaceMode=${workspaceMode}`,
          streamToChat: true,
          originKind: 'subagent_spawn',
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
          const brief = (res.handoffSummary || res.finalText).replace(/\s+/g, ' ').trim().slice(0, 140);
          this.insertMessage({
            sessionId: overviewForReceipt.id,
            senderType: 'system',
            roleId: resolvedRole.id,
            content: `✅ **${resolvedRole.name}**（\`${childId}\`）已完成：${brief || '已输出结论'}`,
            metadata: {
              kind: 'subagent_visibility_receipt',
              childSessionId: childId,
              parentSessionId: parent.id,
            },
          });
        } else if (input.wait === false && parent.pmoRole === 'task_overview') {
          const brief = (res.handoffSummary || res.finalText).replace(/\s+/g, ' ').trim().slice(0, 140);
          this.insertMessage({
            sessionId: parent.id,
            senderType: 'system',
            roleId: resolvedRole.id,
            content: `✅ **${resolvedRole.name}**（\`${childId}\`）已完成：${brief || '已输出结论'}`,
            metadata: {
              kind: 'subagent_visibility_receipt',
              childSessionId: childId,
              parentSessionId: parent.id,
            },
          });
        }

        const primary = this.getPrimaryPmoSession(project.id);
        const shouldWake = input.wait === false;
        const blocker = detectGenieBlockerReport(res.finalText, res.trace);
        if (blocker.blocked) {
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
        } else if (input.wait === false && parent.pmoRole === 'primary' && primary) {
          const brief = (res.handoffSummary || res.finalText).replace(/\s+/g, ' ').trim().slice(0, 140);
          this.notifyPrimaryPmo(
            project.id,
            `✅ **${resolvedRole.name}**（\`${childId}\`）已完成异步任务：${brief || '已输出结论'}`,
            { goalId: effectiveGoalId, sourceSessionId: childId, event: 'subagent_async_completed' }
          );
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
        const isCancelled = /aborted|interrupted|cancelled/i.test(errMsg);
        if (!isCancelled) {
          this.insertMessage({
            sessionId: childId,
            senderType: 'system',
            content: `⚠️ Subagent 执行失败：${errMsg}`,
            metadata: { kind: 'subagent_error', parentSessionId: parent.id },
          });
          if (overviewForReceipt) {
            this.insertMessage({
              sessionId: overviewForReceipt.id,
              senderType: 'system',
              roleId: resolvedRole.id,
              content: `⚠️ **${resolvedRole.name}**（\`${childId}\`）执行失败：${errMsg}`,
              metadata: {
                kind: 'subagent_visibility_receipt',
                childSessionId: childId,
                parentSessionId: parent.id,
              },
            });
          } else if (input.wait === false && parent.pmoRole === 'task_overview') {
            this.insertMessage({
              sessionId: parent.id,
              senderType: 'system',
              roleId: resolvedRole.id,
              content: `⚠️ **${resolvedRole.name}**（\`${childId}\`）执行失败：${errMsg}`,
              metadata: {
                kind: 'subagent_visibility_receipt',
                childSessionId: childId,
                parentSessionId: parent.id,
              },
            });
          }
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
        this.db
          .prepare(`UPDATE sessions SET status = 'idle', updated_at = ? WHERE id = ?`)
          .run(Date.now(), childId);
        this.broadcast?.({
          type: 'session:updated',
          payload: { session: this.getSessionOrThrow(childId) },
        });
      }
    };

    return this.dispatchWithReceipt(parent.id, input.wait, executeChild, {
      childSessionId: childId, status: 'running' as const, roleId: resolvedRole.id,
      roleName: resolvedRole.name, worktreeId: inheritedWorktreeId,
    });
  }

  async sendToSubagent(
    childSessionId: string,
    input: { content: string; parentSessionId?: string; wait?: boolean }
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
    const role = this.resolveSessionRole(child, roles);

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
        parentSessionId: input.parentSessionId ?? child.parentSessionId ?? null,
      },
    });

    const runTurn = async (onQueued?: () => void) => {
      try {
        const res = await this.dispatchRoleTask({
          onQueued,
          session: child,
          project,
          role,
          prompt: input.content,
          goalId: child.goalId ?? null,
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
        }

        return {
          childSessionId,
          runId: res.run.id,
          status: 'completed' as const,
          finalText: res.finalText,
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (!/aborted|interrupted|cancelled/i.test(errMsg)) {
          this.insertMessage({
            sessionId: childSessionId,
            senderType: 'system',
            content: `⚠️ Subagent 续接失败：${errMsg}`,
            metadata: { kind: 'subagent_error' },
          });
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

    return this.dispatchWithReceipt(input.parentSessionId, input.wait, runTurn, {
      childSessionId, status: 'running' as const,
    });
  }

  async leadDispatch(
    goalId: string,
    input: { prompt: string; parentSessionId?: string; wait?: boolean; beforeCliStart?: () => void }
  ): Promise<{
    goalId: string;
    overviewSessionId: string;
    leadRoleId: string;
    leadRoleName: string;
    status: 'completed' | 'running' | 'failed';
    finalText?: string;
    error?: string;
  }> {
    assertWaveParentsAccepted(this.db, goalId);
    const overview = this.ensureTaskOverviewSession(goalId);
    const project = this.getProjectOrThrow(overview.projectId);
    const roles = this.listRoles();
    const leadRole = this.resolveSessionRole(overview, roles);
    const isolateWave = Boolean(input.beforeCliStart) && leadRole.permission !== 'read_only';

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

    const runLead = async (onQueued?: () => void) => {
      try {
        const res = await this.dispatchRoleTask({
          onQueued,
          session: overview,
          beforeCliStart: input.beforeCliStart ?? (() => assertWaveParentsAccepted(this.db, goalId)),
          project,
          role: isolateWave ? { ...leadRole, permission: 'worktree_write' } : leadRole,
          requireWorktree: isolateWave,
          prompt: promptText,
          goalId,
          permissionPreset: leadRole.permission === 'read_only' ? 'read_only' : 'auto',
          resumeSessionId: overview.externalSessionId,
          useWorktree: isolateWave || leadRole.permission === 'worktree_write',
          streamToChat: true,
          originKind: input.beforeCliStart ? 'dependency_wave' : 'lead_dispatch',
        });

        this.saveRoleReplyMessage({
          sessionId: overview.id,
          roleId: leadRole.id,
          content: res.finalText,
          collapsedTrace: res.trace,
          metadata: {
            kind: 'lead_dispatch_reply',
            degradedNotice: res.degradedNotice,
          },
        });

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
        if (!/aborted|interrupted|cancelled/i.test(errMsg)) {
          this.insertMessage({
            sessionId: overview.id,
            senderType: 'system',
            content: `⚠️ Task Lead 调度失败：${errMsg}`,
            metadata: { kind: 'chat_error', roleId: leadRole.id },
          });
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

    return this.dispatchWithReceipt(input.parentSessionId, input.wait, runLead, {
      goalId, overviewSessionId: overview.id, leadRoleId: leadRole.id,
      leadRoleName: leadRole.name, status: 'running' as const,
    });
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
      engineOverride?: string;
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
      engineOverride: input.engineOverride,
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
      `第一性原理：\n${project.firstPrinciples}`,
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
    }
    const roles = this.listRoles();
    const feedback = input.metadata?.kind === 'diff_annotations';
    const mentionedRoles = feedback ? [] : parseRoleMentions(input.content, roles);
    const scannedSkills = scanSkills(project.repoPath, {
      policyMap: getSkillPolicyMap(this.db),
    });
    const invokedSkills = parseSkillMentions(input.content, scannedSkills.skills);

    const userMessage = this.insertMessage({
      sessionId,
      senderType: 'user',
      content: input.content,
      mentions: mentionedRoles.map((r) => r.slug),
      metadata: input.metadata ?? (input.attachments?.length ? { attachments: input.attachments } : null),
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
    if (
      input.roleId &&
      targetRole.id !== session.roleId &&
      (session.pmoRole === 'task_overview' || session.pmoRole === 'task_genie')
    ) {
      const now = Date.now();
      this.db
        .prepare('UPDATE sessions SET role_id = ?, updated_at = ? WHERE id = ?')
        .run(targetRole.id, now, sessionId);
      session.roleId = targetRole.id;
      if (session.pmoRole === 'task_overview' && activeGoalId) {
        this.db
          .prepare('UPDATE goals SET assigned_role_id = ?, updated_at = ? WHERE id = ?')
          .run(targetRole.id, now, activeGoalId);
        const gRow = this.db
          .prepare('SELECT * FROM goals WHERE id = ?')
          .get(activeGoalId) as Record<string, unknown> | undefined;
        if (gRow) {
          this.broadcast?.({
            type: 'board:updated',
            payload: { projectId: project.id, goal: mapGoalRow(gRow) },
          });
        }
      }
    }

    this.db
      .prepare(`UPDATE sessions SET status = 'running', updated_at = ? WHERE id = ?`)
      .run(Date.now(), sessionId);
    this.broadcast?.({
      type: 'session:updated',
      payload: { session: this.getSessionOrThrow(sessionId) },
    });

    const assistantMessages: ChatMessage[] = [];
    const runs: TaskRun[] = [];

    try {
      // Side-ask mode: quick isolated Q&A without altering worktrees or triggering multi-role chains
      if (session.mode === 'side_ask' || session.pmoRole === 'side_ask') {
        const prompt = session.externalSessionId
          ? `用户侧边追问（请简明扼要直接作答，不打断主线任务）：\n${promptInput.content}`
          : [
              `项目：${project.name}`,
              `第一性原理：\n${project.firstPrinciples}`,
              `用户侧边问（请简明扼要直接作答，不打断主线任务）：\n${promptInput.content}`,
            ].join('\n\n');

        const res = await this.dispatchRoleTask({
          session,
          project,
          role: targetRole,
          prompt,
          engineOverride: input.engineOverride,
          modelOverride: input.modelOverride,
          effortOverride: input.effortOverride,
          permissionPreset: 'read_only',
          resumeSessionId: session.externalSessionId,
          useWorktree: false,
          pinSessionWorkspace: feedback,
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
          goal ? `所属任务：${goal.title}\n任务说明：${goal.description}` : '',
          `第一性原理：\n${project.firstPrinciples}`,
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
          engineOverride: input.engineOverride,
          modelOverride: input.modelOverride,
          effortOverride: input.effortOverride,
          permissionPreset: input.permissionPreset,
          resumeSessionId: session.externalSessionId,
          pinSessionWorkspace: feedback,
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

      // Pure direct chat (force worktree isolation whenever a writable Genie operates inside a task)
      if (externalMentions.length === 0) {
        const shownOpenIncidents =
          session.pmoRole === 'primary' ? this.listOpenIncidents(project.id).slice(0, 8) : [];
        const incidentSection =
          session.pmoRole === 'primary'
            ? this.buildOpenIncidentsPromptSection(project.id, shownOpenIncidents)
            : '';
        const boardSummary = this.buildCompactBoardSummary(project.id, {
          includeIncidents: session.pmoRole !== 'primary',
        });
        const prompt = session.externalSessionId
          ? [
              incidentSection,
              `当前看板快照：\n${boardSummary}`,
              `用户消息：\n${promptInput.content}`,
            ]
              .filter(Boolean)
              .join('\n\n')
          : [
              `项目：${project.name} (${project.repoPath})`,
              `第一性原理：\n${project.firstPrinciples}`,
              incidentSection,
              `当前看板快照：\n${boardSummary}`,
              `用户消息：\n${promptInput.content}`,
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
          engineOverride: input.engineOverride,
          modelOverride: input.modelOverride,
          effortOverride: input.effortOverride,
          permissionPreset: input.permissionPreset,
          resumeSessionId: session.externalSessionId,
          pinSessionWorkspace: feedback,
          useWorktree: forceTaskWorktree,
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
        if (saved) {
          assistantMessages.push(saved);
          if (session.pmoRole === 'primary' && shownOpenIncidents.length > 0) {
            this.acknowledgeShownIncidents(project.id, shownOpenIncidents);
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

      // Multi-role orchestration & Hierarchical Parent -> Child @Genie Delegation:
      const advisors = externalMentions.filter((r) => r.permission === 'read_only');
      const specialists = externalMentions.filter((r) => r.permission !== 'read_only');

      // Direct hierarchical task delegation (@WritableSpecialist without blind-advisor synthesis):
      // Sending "@某专才 任务..." in an upper level (Primary Workbench -> Level 2 Branch Task;
      // Branch Task -> Level 3 Genie Sub-Session) immediately delegates down to the next level,
      // streams & answers directly inside the child session, and releases the upper level at once.
      if (advisors.length === 0 && specialists.length > 0) {
        const parentContextDigest = this.buildCrossEngineSessionHistory(sessionId);
        for (const specRole of specialists) {
          let targetGoalId = activeGoalId;
          let childSess: Session;

          if (targetGoalId) {
            childSess = this.summonTaskGenie(targetGoalId, specRole.id, session.id);
            this.db
              .prepare(
                `UPDATE goals SET status = 'developing', assigned_role_id = COALESCE(assigned_role_id, ?), updated_at = ? WHERE id = ? AND status = 'not_started'`
              )
              .run(specRole.id, Date.now(), targetGoalId);
            const gRow = this.db
              .prepare('SELECT * FROM goals WHERE id = ?')
              .get(targetGoalId) as Record<string, unknown> | undefined;
            if (gRow) {
              this.broadcast?.({
                type: 'board:updated',
                payload: { projectId: project.id, goal: mapGoalRow(gRow) },
              });
            }
          } else {
            const strippedTitle =
              input.content
                .replace(new RegExp(`@${specRole.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'gi'), '')
                .replace(new RegExp(`@${specRole.slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'gi'), '')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 44) || `${specRole.name} 专项任务`;
            targetGoalId = `goal-${randomUUID().slice(0, 8)}`;
            const nowTs = Date.now();
            this.db
              .prepare(
                `INSERT INTO goals (
                  id, project_id, title, description, horizon, status, track, acceptance_mode,
                  assigned_role_id, sort_order, created_at, updated_at
                ) VALUES (?, ?, ?, ?, 'near', 'developing', 'side', 'human', ?, 0, ?, ?)`
              )
              .run(targetGoalId, project.id, strippedTitle, input.content, specRole.id, nowTs, nowTs);
            const gRow = this.db
              .prepare('SELECT * FROM goals WHERE id = ?')
              .get(targetGoalId) as Record<string, unknown>;
            this.broadcast?.({
              type: 'board:updated',
              payload: { projectId: project.id, goal: mapGoalRow(gRow) },
            });
            childSess = this.ensureTaskOverviewSession(targetGoalId);
            this.db
              .prepare('UPDATE sessions SET parent_session_id = ?, spawn_depth = 1, updated_at = ? WHERE id = ?')
              .run(session.id, nowTs, childSess.id);
            childSess = this.getSessionOrThrow(childSess.id);
          }

          this.insertMessage({
            sessionId: childSess.id,
            senderType: 'user',
            content: input.content,
            mentions: [specRole.slug],
            metadata: input.attachments?.length ? { attachments: input.attachments } : null,
          });

          this.db
            .prepare(`UPDATE sessions SET status = 'running', archived = 0, updated_at = ? WHERE id = ?`)
            .run(Date.now(), childSess.id);
          childSess = this.getSessionOrThrow(childSess.id);
          this.broadcast?.({
            type: 'session:updated',
            payload: { session: childSess },
          });

          this.insertMessage({
            sessionId,
            senderType: 'system',
            content: `↳ 已转交下一层级 **@${specRole.name}** 在子会话中处理并回复`,
            metadata: {
              kind: 'child_delegation',
              childSessionId: childSess.id,
              roleId: specRole.id,
              roleName: specRole.name,
              goalId: targetGoalId,
            },
          });

          const specPrompt = [
            `项目：${project.name} (${project.repoPath})`,
            `第一性原理：\n${project.firstPrinciples}`,
            parentContextDigest ? `[上一层级（${session.title}）上下文背景摘要]\n${parentContextDigest}` : '',
            `由上一层级指派给你的明确任务：\n${promptInput.content}`,
            '请直接在当前子会话中完成执行并给出清晰完整的回复。',
          ]
            .filter(Boolean)
            .join('\n\n');

          const targetChild = childSess;
          const childGoalId = targetGoalId;
          void (async () => {
            try {
              const liveChild = this.getSessionOrThrow(targetChild.id);
              const res = await this.dispatchRoleTask({
                session: liveChild,
                project,
                role: specRole,
                prompt: specPrompt,
                goalId: childGoalId,
                permissionPreset: input.permissionPreset,
                resumeSessionId: liveChild.externalSessionId,
                useWorktree: specRole.permission === 'worktree_write',
                streamToChat: true,
                invokedSkills,
              });
              if (this.disposed) return;
              this.saveRoleReplyMessage({
                sessionId: targetChild.id,
                roleId: specRole.id,
                content: res.finalText,
                collapsedTrace: res.trace,
                metadata: {
                  kind: 'specialist_handoff',
                  parentSessionId: sessionId,
                  degradedNotice: res.degradedNotice,
                },
              });
            } catch (err) {
              if (this.disposed) return;
              const errMsg = err instanceof Error ? err.message : String(err);
              if (!/aborted|interrupted/i.test(errMsg)) {
                this.insertMessage({
                  sessionId: targetChild.id,
                  senderType: 'system',
                  content: `⚠️ 本轮执行失败：${errMsg}`,
                  metadata: { kind: 'chat_error', roleId: specRole.id },
                });
              }
            } finally {
              if (!this.disposed) {
                this.db
                  .prepare(`UPDATE sessions SET status = 'idle', updated_at = ? WHERE id = ?`)
                  .run(Date.now(), targetChild.id);
                this.broadcast?.({
                  type: 'session:updated',
                  payload: { session: this.getSessionOrThrow(targetChild.id) },
                });
              }
            }
          })();
        }

        return { userMessage, assistantMessages, runs };
      }

      // 1) Blind-review read-only advisors run in parallel WITHOUT seeing any coordinator draft
      const handoffNotes: string[] = [];

      if (advisors.length > 0) {
        const advisorPromises = advisors.map(async (adv) => {
          const childSess =
            activeGoalId && !adv.isCoordinator
              ? this.summonTaskGenie(activeGoalId, adv.id, session.id)
              : null;
          if (childSess) {
            this.insertMessage({
              sessionId: childSess.id,
              senderType: 'user',
              content: promptInput.content,
              mentions: [adv.slug],
            });
            this.db
              .prepare(`UPDATE sessions SET status = 'running', updated_at = ? WHERE id = ?`)
              .run(Date.now(), childSess.id);
            this.broadcast?.({
              type: 'session:updated',
              payload: { session: this.getSessionOrThrow(childSess.id) },
            });
          }
          const blindPrompt = buildBlindAdvisorPrompt(project, promptInput.content);
          try {
            const execSession = childSess ? this.getSessionOrThrow(childSess.id) : session;
            const res = await this.dispatchRoleTask({
              session: execSession,
              project,
              role: adv,
              prompt: blindPrompt,
              goalId: activeGoalId,
              resumeSessionId: childSess?.externalSessionId,
              externalSessionTargetId: childSess?.id,
              useWorktree: false,
              streamToChat: Boolean(childSess),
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
            handoffNotes.push(`【${adv.name} 独立意见】\n${res.handoffSummary}`);
          } finally {
            if (childSess && !this.disposed) {
              this.db
                .prepare(`UPDATE sessions SET status = 'idle', updated_at = ? WHERE id = ?`)
                .run(Date.now(), childSess.id);
              this.broadcast?.({
                type: 'session:updated',
                payload: { session: this.getSessionOrThrow(childSess.id) },
              });
            }
          }
        });
        await Promise.all(advisorPromises);
      }

      // 2) Dispatch writable specialists sequentially in isolated Git Worktree (when paired with advisors)
      for (const specRole of specialists) {
        const childSess =
          activeGoalId && !specRole.isCoordinator
            ? this.summonTaskGenie(activeGoalId, specRole.id, session.id)
            : null;
        if (childSess) {
          this.insertMessage({
            sessionId: childSess.id,
            senderType: 'user',
            content: promptInput.content,
            mentions: [specRole.slug],
          });
          this.db
            .prepare(`UPDATE sessions SET status = 'running', updated_at = ? WHERE id = ?`)
            .run(Date.now(), childSess.id);
          this.broadcast?.({
            type: 'session:updated',
            payload: { session: this.getSessionOrThrow(childSess.id) },
          });
        }
        if (activeGoalId) {
          this.db
            .prepare(
              `UPDATE goals SET status = 'developing', assigned_role_id = COALESCE(assigned_role_id, ?), updated_at = ? WHERE id = ? AND status = 'not_started'`
            )
            .run(specRole.id, Date.now(), activeGoalId);
        }

        const specPrompt = [
          `项目：${project.name}`,
          `第一性原理：\n${project.firstPrinciples}`,
          handoffNotes.length > 0 ? `前置独立建议：\n${handoffNotes.join('\n\n')}` : '',
          `由 ${targetRole.name} 转派的明确任务：\n${promptInput.content}`,
          '完成后请给出结构化短回执（做了什么、边界或风险、是否需要测试/审查）。',
        ]
          .filter(Boolean)
          .join('\n\n');

        try {
          const execSession = childSess ? this.getSessionOrThrow(childSess.id) : session;
          const res = await this.dispatchRoleTask({
            session: execSession,
            project,
            role: specRole,
            prompt: specPrompt,
            goalId: activeGoalId,
            permissionPreset: input.permissionPreset,
            resumeSessionId: childSess?.externalSessionId,
            externalSessionTargetId: childSess?.id,
            useWorktree: true,
            streamToChat: Boolean(childSess),
            invokedSkills,
          });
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
          handoffNotes.push(`【${specRole.name} 隔离工作树回执】\n${res.handoffSummary}`);
        } finally {
          if (childSess && !this.disposed) {
            this.db
              .prepare(`UPDATE sessions SET status = 'idle', updated_at = ? WHERE id = ?`)
              .run(Date.now(), childSess.id);
            this.broadcast?.({
              type: 'session:updated',
              payload: { session: this.getSessionOrThrow(childSess.id) },
            });
          }
        }
      }

      // 3) Coordinator synthesizes blind opinions + specialist handoffs into human-readable summary
      const coordinator = roles.find((r) => r.isCoordinator) || targetRole;
      const synthesisPrompt = [
        `项目：${project.name}`,
        `第一性原理：\n${project.firstPrinciples}`,
        `当前看板快照：\n${this.buildCompactBoardSummary(project.id)}`,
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
        engineOverride: input.engineOverride,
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
      const errMsg = err instanceof Error ? err.message : String(err);
      if (!/aborted|interrupted/i.test(errMsg)) {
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
      this.db
        .prepare(`UPDATE sessions SET status = 'idle', updated_at = ? WHERE id = ?`)
        .run(Date.now(), sessionId);
      this.broadcast?.({
        type: 'session:updated',
        payload: { session: this.getSessionOrThrow(sessionId) },
      });
      if (session.pmoRole === 'primary' && this.pendingWakeProjects.delete(project.id)) {
        this.schedulePrimaryPmoWake(project.id);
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
