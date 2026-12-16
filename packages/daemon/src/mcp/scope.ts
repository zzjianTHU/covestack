import { randomBytes } from 'node:crypto';
import type { RolePermission } from '@coveworker/shared';

export interface RunScope {
  projectId: string;
  sessionId: string;
  goalId?: string | null;
  permission: RolePermission;
  spawnDepth?: number;
  allowedTools?: string[];
  approvalRequiredTools?: string[];
  callerLabel?: string;
  parentWriteLockKey?: string | null;
  isLoopTick?: boolean;
}

/**
 * Issues single-run MCP scope tokens bound to a project/session/permission boundary.
 */
export class RunTokens {
  readonly active = new Map<string, RunScope>();

  issue(scope: RunScope): string {
    const token = `cove_run_${randomBytes(32).toString('base64url')}`;
    this.active.set(token, scope);
    return token;
  }

  revoke(token: string): void {
    this.active.delete(token);
  }
}

export const readTools = new Set<string>([
  'board_read',
  'genie_list',
  'subagent_read',
  'pmo_report',
  'context_read',
  'artifact_read',
  'ask_question',
  'plan_update',
  'worktree_diff',
  'tabbit_diagnose',
  'tabbit_open',
  'tabbit_run',
  'tabbit_finish',
  'desktop_status',
  'desktop_screenshot',
]);

const CORE_READ_TOOLS = [
  'board_read',
  'context_read',
  'artifact_read',
  'genie_list',
  'subagent_read',
  'ask_question',
  'plan_update',
  'pmo_report',
  'worktree_diff',
] as const;

const TASK_WRITE_TOOLS = [
  'goal_upsert',
  'context_publish',
  'decision_create',
  'subagent_spawn',
  'subagent_send',
  'subagent_close',
  'worktree_merge',
  'delivery_trigger',
] as const;

const COORDINATOR_TOOLS = [
  'board_update_principles',
  'goal_dependency',
  'goal_delete',
  'goals_clear',
  'idea_triage',
  'role_dispatch',
] as const;

const TABBIT_TOOLS = [
  'tabbit_diagnose',
  'tabbit_open',
  'tabbit_run',
  'tabbit_finish',
] as const;

const DESKTOP_TOOLS = [
  'desktop_status',
  'desktop_screenshot',
  'desktop_click',
  'desktop_scroll',
  'desktop_type',
  'desktop_key',
  'desktop_open_app',
] as const;

const TABBIT_ROLE_SLUGS = new Set(['tester', 'checker', 'fact-checker', 'frontend', 'researcher']);
const TABBIT_INTENT_RE =
  /\b(?:tabbit|playwright|browser|localhost|127\.0\.0\.1|https?:\/\/)\b|浏览器|网页|打开页面|页面验收|前端预览|端到端验收|实站|生产站|页面检查/i;
const DESKTOP_INTENT_RE =
  /\b(?:desktop|screenshot|computer[\s_-]?use|gui)\b|桌面|截屏|截图|点击窗口|打开应用|接管窗口/i;
const LOOP_INTENT_RE =
  /(?:^|\s)\/loop\b|\bcron\b|每隔\s*\d+|每\s*\d+\s*(?:秒|分钟?|小时)|定时(?:巡检|检查|监控|执行|拉取|触发)|取消(?:巡检|定时|循环)|停(?:止|掉)(?:巡检|定时)/i;
const LOOP_TICK_PREFIX = '[定时巡检 #';

/**
 * Progressive-disclosure MCP tool scoping: expose only the tools relevant to the
 * current role, session mode, explicit role skills, or user turn intent so cold-start
 * token overhead stays lean.
 */
export function resolveAllowedMcpTools(params: {
  permission: RolePermission;
  isCoordinator: boolean;
  pmoRole?: string | null;
  roleSlug?: string;
  explicitSkillNames?: string[];
  invokedSkillNames?: string[];
  prompt?: string;
  originKind?: string;
}): string[] {
  const allowed = new Set<string>(CORE_READ_TOOLS);
  const explicitSkills = new Set(params.explicitSkillNames ?? []);
  const invokedSkills = new Set(params.invokedSkillNames ?? []);
  const prompt = params.prompt ?? '';
  const isCoordinatorSession = params.isCoordinator || params.pmoRole === 'primary';
  const isSideAsk = params.pmoRole === 'side_ask';
  const isLoopTick = prompt.trimStart().startsWith(LOOP_TICK_PREFIX);
  const isSystemAutoTurn =
    params.originKind === 'pmo_wake' || params.originKind === 'auto_resume';

  if (params.permission !== 'read_only' && !isSideAsk) {
    for (const t of TASK_WRITE_TOOLS) allowed.add(t);
    if (isCoordinatorSession) {
      for (const t of COORDINATOR_TOOLS) allowed.add(t);
    }
    if (
      explicitSkills.has('cove-loop') ||
      invokedSkills.has('cove-loop') ||
      isLoopTick ||
      (!isSystemAutoTurn && LOOP_INTENT_RE.test(prompt))
    ) {
      allowed.add('loop_schedule');
    }
  }

  const wantsTabbit =
    explicitSkills.has('cove-tabbit') ||
    invokedSkills.has('cove-tabbit') ||
    (params.roleSlug ? TABBIT_ROLE_SLUGS.has(params.roleSlug) : false) ||
    TABBIT_INTENT_RE.test(prompt);
  if (wantsTabbit && !isSideAsk) {
    for (const t of TABBIT_TOOLS) allowed.add(t);
  }

  const wantsDesktop =
    explicitSkills.has('cove-computer-use') ||
    invokedSkills.has('cove-computer-use') ||
    DESKTOP_INTENT_RE.test(prompt);
  if (wantsDesktop) {
    for (const t of DESKTOP_TOOLS) {
      if (params.permission !== 'read_only' || readTools.has(t)) {
        allowed.add(t);
      }
    }
  }

  if (params.permission === 'read_only') {
    for (const t of Array.from(allowed)) {
      if (!readTools.has(t)) allowed.delete(t);
    }
  }

  return Array.from(allowed);
}
