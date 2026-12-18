import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { detectRateLimitMessage } from '../src/adapters/base.js';
import { checkAllEngines } from '../src/adapters/registry.js';
import { createDaemonRuntime } from '../src/api/server.js';
import type { DaemonPaths } from '../src/config.js';
import { mapProjectRow, mapSessionRow } from '../src/db/database.js';
import { QuotaTracker } from '../src/orchestrator/quota.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePaths(root: string): DaemonPaths {
  return {
    dataDir: root,
    dbPath: path.join(root, 'test.db'),
    worktreeRoot: path.join(root, 'worktrees'),
    snapshotRoot: path.join(root, 'snapshots'),
    mcpConfigRoot: path.join(root, 'mcp'),
    port: 0,
    stallThresholdMs: 90_000,
    heartbeatIntervalMs: 30_000,
  };
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Engine fallback chain & resume resilience', () => {
  it('assigns 60min cooldown to hard billing/quota errors and 5min to transient 429s', () => {
    const hard = detectRateLimitMessage(
      'Reading additional input from stdin.\nQuota exceeded. Check your plan and billing details.'
    );
    expect(hard.matched).toBe(true);
    expect(hard.hardQuota).toBe(true);
    expect(hard.cooldownMs).toBe(60 * 60 * 1000);

    const transient = detectRateLimitMessage('HTTP 429 Too Many Requests');
    expect(transient.matched).toBe(true);
    expect(transient.hardQuota).toBe(false);
    expect(transient.cooldownMs).toBe(5 * 60 * 1000);

    const normal = detectRateLimitMessage('SyntaxError: unexpected token');
    expect(normal.matched).toBe(false);
  });

  it('traverses multi-hop fallback chains (eng1 quota -> eng2 quota -> eng3 ok) without aborting after 1 hop', async () => {
    const repoDir = makeTempDir('cove-fb-repo-');
    const dataDir = makeTempDir('cove-fb-data-');
    const rt = createDaemonRuntime({
      paths: makePaths(dataDir),
      defaultRepoPath: repoDir,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });

    try {
      const now = Date.now();
      rt.db
        .prepare(
          `INSERT INTO engines (id, name, type, binary_path, default_model, default_effort, available_models, available_efforts, health_status, health_message, last_checked_at)
           VALUES
             ('eng-q1', 'Codex2', 'mock', 'builtin://mock', 'm1', 'medium', '["m1"]', '["medium"]', 'ok', 'ok', ?),
             ('eng-q2', 'Codex3', 'mock', 'builtin://mock', 'm1', 'medium', '["m1"]', '["medium"]', 'ok', 'ok', ?),
             ('eng-ok', 'CodexMain', 'mock', 'builtin://mock', 'm1', 'medium', '["m1"]', '["medium"]', 'ok', 'ok', ?)`
        )
        .run(now, now, now);

      rt.db
        .prepare(
          `UPDATE roles
           SET primary_engine_id = 'eng-q1',
               primary_model = 'm1',
               fallback_chain = ?
           WHERE slug = 'backend'`
        )
        .run(
          JSON.stringify([
            { engineId: 'eng-q2', model: 'm1', effort: 'medium' },
            { engineId: 'eng-ok', model: 'm1', effort: 'medium' },
          ])
        );

      const attempts: string[] = [];
      const worker = rt.workerRegistry.pickWorker('mock', 'local-main');
      const origExecute = worker.execute.bind(worker);
      worker.execute = async (spec, hooks) => {
        attempts.push(spec.engine.id);
        if (spec.engine.id === 'eng-q1' || spec.engine.id === 'eng-q2') {
          const msg = 'Quota exceeded. Check your plan and billing details.';
          hooks.onRateLimit(spec.engine.id, msg, 60 * 60 * 1000);
          throw new Error(msg);
        }
        return origExecute(spec, hooks);
      };

      const project = mapProjectRow(
        rt.db.prepare('SELECT * FROM projects WHERE id = ?').get('proj-coveworker') as Record<
          string,
          unknown
        >
      );
      const backendRole = rt.pmo.listRoles().find((r) => r.slug === 'backend')!;
      const primary = rt.pmo.getPrimaryPmoSession('proj-coveworker')!;

      const res = await rt.pmo.dispatchRoleTask({
        session: primary,
        project,
        role: backendRole,
        prompt: 'test multi-hop fallback',
        useWorktree: false,
      });

      expect(attempts).toEqual(['eng-q1', 'eng-q2', 'eng-ok']);
      expect(res.finalText.length).toBeGreaterThan(0);

      // Both exhausted engines should be cooled down for ~60 minutes
      const cooled = rt.db
        .prepare(`SELECT id, health_status, cooldown_until FROM engines WHERE id IN ('eng-q1', 'eng-q2')`)
        .all() as Array<{ id: string; health_status: string; cooldown_until: number }>;
      for (const eng of cooled) {
        expect(eng.health_status).toBe('rate_limited');
        expect(eng.cooldown_until - Date.now()).toBeGreaterThan(55 * 60 * 1000);
      }
    } finally {
      await rt.close();
    }
  });

  it('auto-recovers on a fresh thread when resume fails with Codex "no rollout found"', async () => {
    const repoDir = makeTempDir('cove-resume-repo-');
    const dataDir = makeTempDir('cove-resume-data-');
    const rt = createDaemonRuntime({
      paths: makePaths(dataDir),
      defaultRepoPath: repoDir,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });

    try {
      rt.db.prepare(`UPDATE roles SET primary_engine_id = 'mock', primary_model = 'mock-1'`).run();
      const project = mapProjectRow(
        rt.db.prepare('SELECT * FROM projects WHERE id = ?').get('proj-coveworker') as Record<
          string,
          unknown
        >
      );
      const backendRole = rt.pmo.listRoles().find((r) => r.slug === 'backend')!;
      const primary = rt.pmo.getPrimaryPmoSession('proj-coveworker')!;
      rt.db
        .prepare(`UPDATE sessions SET external_session_id = '01a281fe-dead-thread' WHERE id = ?`)
        .run(primary.id);

      const seenResumeIds: Array<string | null | undefined> = [];
      const worker = rt.workerRegistry.pickWorker('mock', 'local-main');
      const origExecute = worker.execute.bind(worker);
      worker.execute = async (spec, hooks) => {
        seenResumeIds.push(spec.resumeSessionId);
        if (spec.resumeSessionId) {
          throw new Error(
            'Error: thread/resume: thread/resume failed: no rollout found for thread id 01a281fe-dead-thread (code -32600)'
          );
        }
        return origExecute(spec, hooks);
      };

      const updatedSession = mapSessionRow(
        rt.db.prepare('SELECT * FROM sessions WHERE id = ?').get(primary.id) as Record<
          string,
          unknown
        >
      );
      const res = await rt.pmo.dispatchRoleTask({
        session: updatedSession,
        project,
        role: backendRole,
        prompt: 'continue backend work',
        resumeSessionId: '01a281fe-dead-thread',
        useWorktree: false,
      });

      expect(seenResumeIds).toEqual(['01a281fe-dead-thread', null]);
      expect(res.finalText.length).toBeGreaterThan(0);
    } finally {
      await rt.close();
    }
  });

  it('applies exponential backoff (1h -> 4h -> 12h -> 24h) on repeated hard-quota errors and resets on success or manual probe', async () => {
    const repoDir = makeTempDir('cove-backoff-repo-');
    const dataDir = makeTempDir('cove-backoff-data-');
    const rt = createDaemonRuntime({
      paths: makePaths(dataDir),
      defaultRepoPath: repoDir,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });

    try {
      const now = Date.now();
      rt.db
        .prepare(
          `INSERT INTO engines (id, name, type, binary_path, default_model, default_effort, available_models, available_efforts, health_status, health_message, last_checked_at)
           VALUES ('eng-bo', 'BackoffMock', 'mock', 'builtin://mock', 'm1', 'medium', '["m1"]', '["medium"]', 'ok', 'ok', ?)`
        )
        .run(now);

      const tracker = new QuotaTracker(rt.db);
      const msg = 'Quota exceeded. Check your plan and billing details.';

      // 1st hit: 1h, 2nd: 4h, 3rd: 12h, 4th: 24h, 5th: capped at 24h
      expect(tracker.markRateLimited('eng-bo', 60 * 60 * 1000, msg)).toBe(1 * 60 * 60 * 1000);
      expect(tracker.markRateLimited('eng-bo', 60 * 60 * 1000, msg)).toBe(4 * 60 * 60 * 1000);
      expect(tracker.markRateLimited('eng-bo', 60 * 60 * 1000, msg)).toBe(12 * 60 * 60 * 1000);
      expect(tracker.markRateLimited('eng-bo', 60 * 60 * 1000, msg)).toBe(24 * 60 * 60 * 1000);
      expect(tracker.markRateLimited('eng-bo', 60 * 60 * 1000, msg)).toBe(24 * 60 * 60 * 1000);

      // Transient 429 does not increment hard-quota streak
      const streakBefore = (
        rt.db.prepare('SELECT quota_streak FROM engines WHERE id = ?').get('eng-bo') as {
          quota_streak: number;
        }
      ).quota_streak;
      expect(streakBefore).toBe(5);
      expect(
        tracker.markRateLimited('eng-bo', 5 * 60 * 1000, 'HTTP 429 Too Many Requests')
      ).toBe(5 * 60 * 1000);
      const streakAfterTransient = (
        rt.db.prepare('SELECT quota_streak FROM engines WHERE id = ?').get('eng-bo') as {
          quota_streak: number;
        }
      ).quota_streak;
      expect(streakAfterTransient).toBe(5);

      // Manual engine check with resetCooldown clears cooldown & streak back to 0
      await checkAllEngines(rt.db, undefined, { resetCooldown: true });
      const resetRow = rt.db
        .prepare('SELECT health_status, cooldown_until, quota_streak FROM engines WHERE id = ?')
        .get('eng-bo') as { health_status: string; cooldown_until: number | null; quota_streak: number };
      expect(resetRow.health_status).toBe('ok');
      expect(resetRow.cooldown_until).toBeNull();
      expect(resetRow.quota_streak).toBe(0);

      // Next hard-quota hit restarts at 1h; clearQuotaStreak resets it directly
      expect(tracker.markRateLimited('eng-bo', 60 * 60 * 1000, msg)).toBe(1 * 60 * 60 * 1000);
      tracker.clearQuotaStreak('eng-bo');
      expect(tracker.markRateLimited('eng-bo', 60 * 60 * 1000, msg)).toBe(1 * 60 * 60 * 1000);
    } finally {
      await rt.close();
    }
  });
});
