import { randomUUID } from 'node:crypto';
import type {
  EngineConfig,
  QuotaWindowSummary,
  Role,
  ServerWsEvent,
} from '@coveworker/shared';
import { sanitizeEnginesForClient } from '../adapters/api-to-cli.js';
import { detectRateLimitMessage } from '../adapters/base.js';
import { getEngineById, listEngines } from '../adapters/registry.js';
import type { DbHandle } from '../db/database.js';

const THREE_HOURS_MS = 3 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_WARN_PERCENT = 80;
const HARD_QUOTA_BACKOFF_MS = [
  1 * 60 * 60 * 1000,
  4 * 60 * 60 * 1000,
  12 * 60 * 60 * 1000,
  24 * 60 * 60 * 1000,
] as const;

export interface EngineResolution {
  engine: EngineConfig;
  model: string;
  effort: string;
  degraded: boolean;
  reason?: string;
}

export class QuotaTracker {
  constructor(
    private readonly db: DbHandle,
    private readonly broadcast?: (event: ServerWsEvent) => void
  ) {}

  recordUsage(
    engineId: string,
    runId: string | null,
    roleId: string | null,
    model: string | null,
    inputTokens: number,
    outputTokens: number
  ): void {
    const safeIn = Math.max(0, Math.round(inputTokens));
    const safeOut = Math.max(0, Math.round(outputTokens));
    if (safeIn === 0 && safeOut === 0) return;

    this.db
      .prepare(
        `INSERT INTO usage_events (id, engine_id, run_id, role_id, model, token_input, token_output, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        `use-${randomUUID().slice(0, 10)}`,
        engineId,
        runId,
        roleId,
        model,
        safeIn,
        safeOut,
        Date.now()
      );

    this.broadcast?.({ type: 'quota:updated', payload: { quotas: this.getQuotaSummaries() } });
  }

  markRateLimited(
    engineId: string,
    cooldownMs: number,
    message: string,
    options?: { hardQuota?: boolean }
  ): number {
    const isHardQuota = options?.hardQuota ?? detectRateLimitMessage(message).hardQuota;
    let appliedCooldownMs = Math.max(10_000, cooldownMs);
    let healthMessage = `触发限流冷却中：${message.slice(0, 120)}`;
    let nextStreak: number | null = null;

    if (isHardQuota) {
      const row = this.db
        .prepare('SELECT quota_streak FROM engines WHERE id = ?')
        .get(engineId) as { quota_streak?: number } | undefined;
      const prevStreak = Math.max(0, Number(row?.quota_streak ?? 0));
      nextStreak = prevStreak + 1;
      const idx = Math.min(nextStreak - 1, HARD_QUOTA_BACKOFF_MS.length - 1);
      appliedCooldownMs = Math.max(appliedCooldownMs, HARD_QUOTA_BACKOFF_MS[idx]!);
      const hours = Math.max(1, Math.round(appliedCooldownMs / (60 * 60 * 1000)));
      healthMessage = `额度耗尽冷却中（连续第 ${nextStreak} 次，退避 ${hours}h）：${message.slice(0, 100)}`;
    }

    const until = Date.now() + appliedCooldownMs;
    if (nextStreak !== null) {
      this.db
        .prepare(
          `UPDATE engines
           SET health_status = 'rate_limited',
               health_message = ?,
               cooldown_until = ?,
               quota_streak = ?,
               last_checked_at = ?
           WHERE id = ?`
        )
        .run(healthMessage, until, nextStreak, Date.now(), engineId);
    } else {
      this.db
        .prepare(
          `UPDATE engines
           SET health_status = 'rate_limited',
               health_message = ?,
               cooldown_until = ?,
               last_checked_at = ?
           WHERE id = ?`
        )
        .run(healthMessage, until, Date.now(), engineId);
    }

    this.broadcast?.({
      type: 'engine:health',
      payload: { engines: sanitizeEnginesForClient(listEngines(this.db)) },
    });
    this.broadcast?.({ type: 'quota:updated', payload: { quotas: this.getQuotaSummaries() } });
    return appliedCooldownMs;
  }

  clearQuotaStreak(engineId: string): void {
    this.db
      .prepare('UPDATE engines SET quota_streak = 0 WHERE id = ? AND quota_streak > 0')
      .run(engineId);
  }

  getQuotaSummaries(): QuotaWindowSummary[] {
    const now = Date.now();
    const engines = listEngines(this.db);

    const sumWindow = this.db.prepare(`
      SELECT COALESCE(SUM(token_input + token_output), 0) AS total
      FROM usage_events
      WHERE engine_id = ? AND created_at >= ?
    `);

    const clearCooldownStmt = this.db.prepare(`
      UPDATE engines SET health_status = 'ok', cooldown_until = NULL, health_message = '冷却结束，已恢复可用'
      WHERE id = ? AND health_status = 'rate_limited'
    `);

    return engines.map((eng) => {
      let effectiveStatus = eng.healthStatus;
      let effectiveCooldown = eng.cooldownUntil ?? null;
      if (eng.healthStatus === 'rate_limited' && eng.cooldownUntil && eng.cooldownUntil <= now) {
        clearCooldownStmt.run(eng.id);
        effectiveStatus = 'ok';
        effectiveCooldown = null;
      }

      const row3h = sumWindow.get(eng.id, now - THREE_HOURS_MS) as { total: number };
      const row7d = sumWindow.get(eng.id, now - SEVEN_DAYS_MS) as { total: number };
      const used3h = Number(row3h.total || 0);
      const used7d = Number(row7d.total || 0);
      const limit3h = Math.max(1, eng.window3hLimitTokens);
      const limit7d = Math.max(1, eng.window7dLimitTokens);

      return {
        engineId: eng.id,
        engineName: eng.name,
        engineType: eng.type,
        status: effectiveStatus,
        window3hUsedTokens: used3h,
        window3hLimitTokens: limit3h,
        window3hPercent: Math.min(100, Math.round((used3h / limit3h) * 100)),
        window7dUsedTokens: used7d,
        window7dLimitTokens: limit7d,
        window7dPercent: Math.min(100, Math.round((used7d / limit7d) * 100)),
        cooldownUntil: effectiveCooldown,
      };
    });
  }

  /**
   * Resolve best execution engine for a role using role-level fallback chain.
   * Coordinator (PMO) preserves primary quality unless primary is hard-unavailable or rate-limited.
   * Specialist workers also fall back proactively once 3h window >= 80%.
   */
  resolveEngineForRole(
    role: Role,
    overrides?: { modelOverride?: string; effortOverride?: string }
  ): EngineResolution {
    const summaries = new Map(this.getQuotaSummaries().map((s) => [s.engineId, s]));

    const isUsable = (
      engine: EngineConfig | null,
      allowOverSoftLimit = false
    ): { ok: boolean; reason?: string } => {
      if (!engine) return { ok: false, reason: '引擎未注册' };
      const summary = summaries.get(engine.id);
      const status = summary?.status ?? engine.healthStatus;
      if (status !== 'ok') {
        return { ok: false, reason: `${engine.name} 当前不可用 (${status})` };
      }
      if (
        !allowOverSoftLimit &&
        !role.isCoordinator &&
        (summary?.window3hPercent ?? 0) >= DEFAULT_WARN_PERCENT
      ) {
        return {
          ok: false,
          reason: `${engine.name} 3h 窗口配额已达 ${summary?.window3hPercent}%（≥${DEFAULT_WARN_PERCENT}%）`,
        };
      }
      return { ok: true };
    };

    const primary = getEngineById(this.db, role.primaryEngineId);
    const primaryCheck = isUsable(primary);
    if (primary && primaryCheck.ok) {
      return {
        engine: primary,
        model: overrides?.modelOverride || role.primaryModel || primary.defaultModel,
        effort: overrides?.effortOverride || role.primaryEffort || primary.defaultEffort,
        degraded: false,
      };
    }

    const firstReason = primaryCheck.reason || '主选引擎不可用';
    for (const fb of role.fallbackChain) {
      if (fb.engineId === 'mock') continue;
      const candidate = getEngineById(this.db, fb.engineId);
      const check = isUsable(candidate, true);
      if (candidate && check.ok) {
        return {
          engine: candidate,
          model: fb.model || candidate.defaultModel,
          effort: fb.effort || candidate.defaultEffort,
          degraded: true,
          reason: `${firstReason} → 已自动接力至 ${candidate.name} (${fb.model || candidate.defaultModel})`,
        };
      }
    }

    // Prefer any online real LOCAL CLI engine before falling back to mock (never silently spill onto a friend's/remote CLI)
    const priorityOrder: EngineConfig['type'][] = ['codex', 'claude', 'gemini', 'generic'];
    const allRealEngines = listEngines(this.db)
      .filter((e) => e.type !== 'mock' && !e.envVars?.COVE_REMOTE_WORKER_ID)
      .sort((a, b) => {
        const ia = priorityOrder.indexOf(a.type);
        const ib = priorityOrder.indexOf(b.type);
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      });

    for (const candidate of allRealEngines) {
      const check = isUsable(candidate, role.isCoordinator);
      if (check.ok) {
        return {
          engine: candidate,
          model: candidate.defaultModel,
          effort: role.primaryEffort || candidate.defaultEffort,
          degraded: true,
          reason: `${firstReason} → 已自动路由至本机就绪的 ${candidate.name} (${candidate.defaultModel})`,
        };
      }
    }

    const mockFallback = getEngineById(this.db, 'mock');
    if (mockFallback) {
      return {
        engine: mockFallback,
        model: mockFallback.defaultModel,
        effort: mockFallback.defaultEffort,
        degraded: true,
        reason: `${firstReason} → 暂无其他可用 CLI，已降级至 Cove Demo 引擎保证闭环演示`,
      };
    }

    throw new Error(`角色「${role.name}」没有可用的 CLI 引擎：${firstReason}`);
  }
}
