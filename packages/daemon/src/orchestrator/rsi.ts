import { randomUUID } from 'node:crypto';
import type {
  FallbackTarget,
  MemoryDomain,
  ProjectRsiRule,
  RsiProposal,
  RsiProposalKind,
} from '@coveworker/shared';
import { getEngineById } from '../adapters/registry.js';
import type { DbHandle } from '../db/database.js';
import {
  DOMAIN_MEMORY_LABELS,
  getProjectDomainMemory,
  upsertProjectDomainMemory,
} from './domainMemory.js';

export type FailureClass = 'quota' | 'resume_broken' | 'timeout' | 'task_error';

const QUOTA_ERROR_RE =
  /quota\s+exceeded|insufficient[_\s-]?quota|check\s+your\s+plan\s+and\s+billing|billing\s+(?:limit|details)|credit\s+balance\s+is\s+too\s+low|out\s+of\s+(?:credits|quota)|rate\s*limit|too\s+many\s+requests|\b429\b|overloaded_error/i;

const RESUME_BROKEN_RE =
  /no\s+rollout\s+found|thread\/resume\s+failed|thread[-_\s]?store\s+conflict|failed\s+to\s+acquire.*lock|session.*not\s+found|thread.*not\s+found|conversation[^\n]*not\s+found|no\s+recorded\s+session|could\s+not\s+resume/i;

const NETWORK_TIMEOUT_RE =
  /etimedout|econnreset|econnrefused|socket\s+hang\s+up|network\s+error|fetch\s+failed|timed\s+out/i;

export function classifyFailureText(raw: string | null | undefined): FailureClass {
  const text = String(raw || '');
  if (!text.trim()) return 'task_error';
  if (QUOTA_ERROR_RE.test(text)) return 'quota';
  if (RESUME_BROKEN_RE.test(text)) return 'resume_broken';
  if (NETWORK_TIMEOUT_RE.test(text)) return 'timeout';
  return 'task_error';
}

export function isInfraFailureText(raw: string | null | undefined): boolean {
  const cls = classifyFailureText(raw);
  return cls === 'quota' || cls === 'resume_broken' || cls === 'timeout';
}

export interface DetectedSandboxPitfall {
  key: string;
  domain: MemoryDomain;
  pitfall: string;
  matchCount: number;
}

const SANDBOX_FRICTION_PATTERNS: Array<{
  key: string;
  domain: MemoryDomain;
  regex: RegExp;
  pitfall: string;
}> = [
  {
    key: 'vitest-readonly-tmpdir',
    domain: 'qa',
    regex:
      /只读.{0,18}(?:禁止创建|无法创建|写).{0,12}临时目录|vitest.{0,40}(?:临时目录|只读|EPERM|EROFS)|只读沙箱.{0,24}临时目录/i,
    pitfall:
      '只读沙箱环境下跑 Vitest 禁止创建临时目录，请切换线程模式并关闭缓存（或用内存替身），避免首跑失败浪费轮次',
  },
  {
    key: 'rg-blocked-sandbox',
    domain: 'general',
    regex: /operation not permitted:\s*rg|\brg\b.{0,20}(?:不可用|被禁|EPERM)/i,
    pitfall: '当前沙箱禁用 rg（ripgrep），全仓搜索请直接使用 grep -rn',
  },
  {
    key: 'sandbox-http-listen-eperm',
    domain: 'qa',
    regex: /(?:本地\s*HTTP\s*监听|listen.{0,20}127\.0\.0\.1).{0,24}EPERM|沙箱\s*EPERM/i,
    pitfall: '沙箱内禁止监听本地 HTTP 端口（EPERM），涉及本地服务的测试请使用内存桩/Mock',
  },
  {
    key: 'offline-git-proxy',
    domain: 'infra',
    regex: /远端代理连接失败|unable to access.*git|Could not resolve host/i,
    pitfall: '离线/受限环境远端代理不可达，请基于本地基线分支直接施工与验证，勿阻塞等待联网',
  },
];

export function detectRecurringSandboxPitfalls(texts: string[]): DetectedSandboxPitfall[] {
  const found: DetectedSandboxPitfall[] = [];
  for (const pat of SANDBOX_FRICTION_PATTERNS) {
    let matchCount = 0;
    for (const t of texts) {
      if (pat.regex.test(t)) matchCount += 1;
    }
    if (matchCount >= 1) {
      found.push({
        key: pat.key,
        domain: pat.domain,
        pitfall: pat.pitfall,
        matchCount,
      });
    }
  }
  return found.sort((a, b) => b.matchCount - a.matchCount);
}

function mapRsiRuleRow(row: Record<string, unknown>): ProjectRsiRule {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    ruleKey: String(row.rule_key),
    category: String(row.category) as RsiProposalKind,
    title: String(row.title),
    instruction: String(row.instruction),
    evidence: String(row.evidence ?? ''),
    sourceGoalId: (row.source_goal_id as string | null) ?? null,
    enabled: Number(row.enabled ?? 1) !== 0,
    appliedCount: Number(row.applied_count ?? 1),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

export function listProjectRsiRules(db: DbHandle, projectId: string): ProjectRsiRule[] {
  const rows = db
    .prepare(
      `SELECT * FROM project_rsi_rules
       WHERE project_id = ?
       ORDER BY enabled DESC, updated_at DESC`
    )
    .all(projectId) as Record<string, unknown>[];
  return rows.map(mapRsiRuleRow);
}

export function upsertProjectRsiRule(
  db: DbHandle,
  input: {
    projectId: string;
    ruleKey: string;
    category: RsiProposalKind;
    title: string;
    instruction: string;
    evidence?: string;
    sourceGoalId?: string | null;
    enabled?: boolean;
  }
): ProjectRsiRule {
  const now = Date.now();
  const existing = db
    .prepare('SELECT id, applied_count FROM project_rsi_rules WHERE project_id = ? AND rule_key = ?')
    .get(input.projectId, input.ruleKey) as { id: string; applied_count: number } | undefined;

  if (existing) {
    db.prepare(
      `UPDATE project_rsi_rules
       SET category = ?, title = ?, instruction = ?, evidence = ?,
           source_goal_id = COALESCE(?, source_goal_id),
           enabled = ?, applied_count = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      input.category,
      input.title.trim().slice(0, 120),
      input.instruction.trim().slice(0, 400),
      (input.evidence || '').trim().slice(0, 240),
      input.sourceGoalId ?? null,
      input.enabled === false ? 0 : 1,
      Number(existing.applied_count || 0) + 1,
      now,
      existing.id
    );
    const updated = db
      .prepare('SELECT * FROM project_rsi_rules WHERE id = ?')
      .get(existing.id) as Record<string, unknown>;
    return mapRsiRuleRow(updated);
  }

  const id = `rsi-${randomUUID().slice(0, 10)}`;
  db.prepare(
    `INSERT INTO project_rsi_rules (
       id, project_id, rule_key, category, title, instruction, evidence,
       source_goal_id, enabled, applied_count, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
  ).run(
    id,
    input.projectId,
    input.ruleKey,
    input.category,
    input.title.trim().slice(0, 120),
    input.instruction.trim().slice(0, 400),
    (input.evidence || '').trim().slice(0, 240),
    input.sourceGoalId ?? null,
    input.enabled === false ? 0 : 1,
    now,
    now
  );
  const created = db
    .prepare('SELECT * FROM project_rsi_rules WHERE id = ?')
    .get(id) as Record<string, unknown>;
  return mapRsiRuleRow(created);
}

export function setProjectRsiRuleEnabled(
  db: DbHandle,
  projectId: string,
  ruleId: string,
  enabled: boolean
): ProjectRsiRule | null {
  const res = db
    .prepare(
      `UPDATE project_rsi_rules
       SET enabled = ?, updated_at = ?
       WHERE id = ? AND project_id = ?`
    )
    .run(enabled ? 1 : 0, Date.now(), ruleId, projectId);
  if (Number(res.changes) === 0) return null;
  const row = db
    .prepare('SELECT * FROM project_rsi_rules WHERE id = ?')
    .get(ruleId) as Record<string, unknown> | undefined;
  return row ? mapRsiRuleRow(row) : null;
}

export function deleteProjectRsiRule(db: DbHandle, projectId: string, ruleId: string): boolean {
  const res = db
    .prepare('DELETE FROM project_rsi_rules WHERE id = ? AND project_id = ?')
    .run(ruleId, projectId);
  return Number(res.changes) > 0;
}

const MAX_ACTIVE_RSI_PROMPT_RULES = 6;
const MAX_RSI_PROMPT_CHARS = 1200;

/**
 * Compact prompt block injected into PMO (coordinator) turns so confirmed RSI rules
 * directly steer future dispatches, worktree parallelism, and review cadence.
 */
export function buildRsiPromptBlock(db: DbHandle, projectId: string): string {
  const rules = listProjectRsiRules(db, projectId)
    .filter((r) => r.enabled && r.category === 'scheduling_policy')
    .slice(0, MAX_ACTIVE_RSI_PROMPT_RULES);
  if (rules.length === 0) return '';

  const lines = [
    `[平台调度自进化规则（RSI · 已生效 ${rules.length} 条）]`,
    '（以下策略由本项目历史任务的真实遥测复盘自动提炼并经确认生效，派单与编排时请优先遵循）',
    ...rules.map((r) => `- ${r.title}：${r.instruction}`),
  ];
  const rendered = lines.join('\n');
  if (rendered.length <= MAX_RSI_PROMPT_CHARS) return rendered;
  return `${rendered.slice(0, MAX_RSI_PROMPT_CHARS - 1).trimEnd()}…`;
}

export interface ApplyRsiProposalResult {
  applied: boolean;
  kind: RsiProposalKind;
  message: string;
  updatedRoleIds?: string[];
  updatedDomain?: MemoryDomain;
  rule?: ProjectRsiRule;
  activeRules: ProjectRsiRule[];
}

function parseFallbackChain(raw: unknown): FallbackTarget[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter(
          (x): x is FallbackTarget =>
            Boolean(x && typeof x === 'object' && typeof (x as FallbackTarget).engineId === 'string')
        )
      : [];
  } catch {
    return [];
  }
}

/**
 * Check whether every affected role already has all `demoteEngineIds` moved out of primary
 * and behind healthy engines in `fallback_chain`.
 */
export function isEngineRoutingAlreadyDemoted(
  db: DbHandle,
  demoteEngineIds: string[],
  affectedRoleIds?: string[]
): boolean {
  const demoteSet = new Set(demoteEngineIds.filter(Boolean));
  if (demoteSet.size === 0) return true;

  const roles = (
    affectedRoleIds && affectedRoleIds.length > 0
      ? db
          .prepare(
            `SELECT id, primary_engine_id, fallback_chain FROM roles WHERE id IN (${affectedRoleIds.map(() => '?').join(',')})`
          )
          .all(...affectedRoleIds)
      : db.prepare('SELECT id, primary_engine_id, fallback_chain FROM roles').all()
  ) as Array<{ id: string; primary_engine_id: string; fallback_chain: string }>;

  for (const r of roles) {
    const chain = parseFallbackChain(r.fallback_chain);
    const hasHealthyCandidate =
      (!demoteSet.has(r.primary_engine_id) && r.primary_engine_id !== 'mock') ||
      chain.some((c) => !demoteSet.has(c.engineId) && c.engineId !== 'mock');
    if (!hasHealthyCandidate) continue;

    if (demoteSet.has(r.primary_engine_id)) return false;

    // Any demoted engine appearing before a healthy non-mock fallback is not yet demoted
    let seenDemoted = false;
    for (const c of chain) {
      if (c.engineId === 'mock') continue;
      if (demoteSet.has(c.engineId)) {
        seenDemoted = true;
      } else if (seenDemoted) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Execute a concrete RSI self-improvement proposal against the live platform state.
 */
export function applyRsiProposal(
  db: DbHandle,
  projectId: string,
  proposal: RsiProposal,
  sourceGoalId?: string | null
): ApplyRsiProposalResult {
  if (proposal.kind === 'engine_routing') {
    const demoteIds = (proposal.payload.demoteEngineIds ?? []).filter(Boolean);
    const demoteSet = new Set(demoteIds);
    const targetRoleIds = (proposal.payload.affectedRoleIds ?? []).filter(Boolean);

    const roleRows = (
      targetRoleIds.length > 0
        ? db
            .prepare(
              `SELECT id, name, primary_engine_id, primary_model, primary_effort, fallback_chain
               FROM roles
               WHERE id IN (${targetRoleIds.map(() => '?').join(',')})`
            )
            .all(...targetRoleIds)
        : db
            .prepare(
              'SELECT id, name, primary_engine_id, primary_model, primary_effort, fallback_chain FROM roles'
            )
            .all()
    ) as Array<{
      id: string;
      name: string;
      primary_engine_id: string;
      primary_model: string;
      primary_effort: string;
      fallback_chain: string;
    }>;

    const updatedRoleIds: string[] = [];
    const updateRoleStmt = db.prepare(
      `UPDATE roles
       SET primary_engine_id = ?, primary_model = ?, primary_effort = ?, fallback_chain = ?
       WHERE id = ?`
    );

    for (const r of roleRows) {
      const origPrimary: FallbackTarget = {
        engineId: r.primary_engine_id,
        model: r.primary_model,
        effort: r.primary_effort,
      };
      const origChain = parseFallbackChain(r.fallback_chain);
      const combined: FallbackTarget[] = [];
      const seen = new Set<string>();
      for (const item of [origPrimary, ...origChain]) {
        if (!item.engineId || seen.has(item.engineId)) continue;
        seen.add(item.engineId);
        combined.push(item);
      }

      const healthy = combined.filter(
        (item) => !demoteSet.has(item.engineId) && item.engineId !== 'mock'
      );
      const demoted = combined.filter((item) => demoteSet.has(item.engineId));
      const mocks = combined.filter((item) => item.engineId === 'mock');

      if (demoted.length === 0 || healthy.length === 0) continue;

      const reordered = [...healthy, ...demoted, ...mocks];
      const nextPrimary = reordered[0]!;
      const nextChain = reordered.slice(1);

      const changed =
        nextPrimary.engineId !== r.primary_engine_id ||
        JSON.stringify(nextChain) !== JSON.stringify(origChain);

      if (changed) {
        const eng = getEngineById(db, nextPrimary.engineId);
        updateRoleStmt.run(
          nextPrimary.engineId,
          nextPrimary.model || eng?.defaultModel || r.primary_model,
          nextPrimary.effort || eng?.defaultEffort || r.primary_effort,
          JSON.stringify(nextChain),
          r.id
        );
        updatedRoleIds.push(r.id);
      }
    }

    const demoteNames = demoteIds
      .map((id) => getEngineById(db, id)?.name || id)
      .join('、');

    return {
      applied: updatedRoleIds.length > 0,
      kind: 'engine_routing',
      updatedRoleIds,
      message:
        updatedRoleIds.length > 0
          ? `已自愈重排 ${updatedRoleIds.length} 个 Genie 的渠道顺序：将高频故障渠道（${demoteNames}）降权至降级链末尾，并自动提升健康渠道为首选`
          : `相关 Genie 的渠道顺序已处于最优状态，无需重复调整`,
      activeRules: listProjectRsiRules(db, projectId),
    };
  }

  if (proposal.kind === 'domain_memory') {
    const domain: MemoryDomain = proposal.payload.domain ?? 'qa';
    const existing = getProjectDomainMemory(db, projectId, domain);
    const mergedPitfalls = [
      ...(existing?.pitfalls ?? []),
      ...(proposal.payload.pitfalls ?? []),
    ];
    const mergedCommands = [
      ...(existing?.verifiedCommands ?? []),
      ...(proposal.payload.verifiedCommands ?? []),
    ];
    upsertProjectDomainMemory(db, projectId, domain, {
      pitfalls: mergedPitfalls,
      verifiedCommands: mergedCommands,
      updatedByRole: 'RSI 自进化引擎',
    });

    return {
      applied: true,
      kind: 'domain_memory',
      updatedDomain: domain,
      message: `已将 ${proposal.payload.pitfalls?.length ?? 0} 条实测高频坑点沉淀至「${DOMAIN_MEMORY_LABELS[domain]}」，后续冷启动专才将自动避坑`,
      activeRules: listProjectRsiRules(db, projectId),
    };
  }

  // scheduling_policy
  const ruleKey = proposal.payload.ruleKey || proposal.id;
  const rule = upsertProjectRsiRule(db, {
    projectId,
    ruleKey,
    category: 'scheduling_policy',
    title: proposal.payload.ruleTitle || proposal.title,
    instruction: proposal.payload.instruction || proposal.summary,
    evidence: proposal.evidence,
    sourceGoalId: sourceGoalId ?? null,
    enabled: true,
  });

  return {
    applied: true,
    kind: 'scheduling_policy',
    rule,
    message: `已激活项目级调度进化规则「${rule.title}」，PMO 后续派单与编排将自动生效`,
    activeRules: listProjectRsiRules(db, projectId),
  };
}
