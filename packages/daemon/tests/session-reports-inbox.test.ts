import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createDaemonRuntime, type DaemonRuntime } from '../src/api/server.js';
import type { DaemonPaths } from '../src/config.js';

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

describe('Session Reports Inbox (Primary PMO & Task Lead)', () => {
  it('routes subagent completions and blockers to unread report inbox without polluting chat messages, then marks read on coordinator turn', async () => {
    const repoDir = makeTempDir('cove-reports-repo-');
    const dataDir = makeTempDir('cove-reports-data-');
    const rt: DaemonRuntime = createDaemonRuntime({
      paths: makePaths(dataDir),
      defaultRepoPath: repoDir,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });

    try {
      rt.db.prepare(`UPDATE roles SET primary_engine_id = 'mock', primary_model = 'mock-1'`).run();
      const projectId = 'proj-coveworker';
      const primary = rt.pmo.getPrimaryPmoSession(projectId)!;

      const now = Date.now();
      rt.db
        .prepare(
          `INSERT INTO goals (id, project_id, title, description, status, track, created_at, updated_at)
           VALUES ('goal-r1', ?, '后端核查任务', 'desc', 'in_progress', 'main', ?, ?)`
        )
        .run(projectId, now, now);
      const leadSession = rt.pmo.ensureTaskOverviewSession('goal-r1');
      // Mark leadSession as actively used (has at least 1 user message) so reports route to it
      rt.db
        .prepare(
          `INSERT INTO messages (id, session_id, sender_type, content, created_at)
           VALUES ('msg-lead-init', ?, 'user', '启动任务舱', ?)`
        )
        .run(leadSession.id, now);

      // 1. Primary PMO spawns an async subagent under goal-r1
      await rt.pmo.spawnSubagent({
        projectId,
        parentSessionId: primary.id,
        goalId: 'goal-r1',
        roleSlug: 'reviewer',
        prompt: '检查后端回归',
        wait: false,
      });

      // Wait briefly for mock subagent run to complete
      for (let i = 0; i < 40; i += 1) {
        const pmoReps = rt.pmo.listSessionReports(primary.id);
        const leadReps = rt.pmo.listSessionReports(leadSession.id);
        if (pmoReps.length >= 1 && leadReps.length >= 1) break;
        await new Promise((r) => setTimeout(r, 80));
      }

      // Also report a blocker incident for goal-r1 (wakePmo: false so we can inspect unread state before PMO consumes it)
      rt.pmo.reportIncidentToPmo({
        projectId,
        goalId: 'goal-r1',
        sessionId: 'sess-fake-child',
        roleId: 'role-reviewer',
        roleName: '审查官',
        severity: 'blocker',
        category: 'self_reported_blocker',
        summary: '合流门禁阻断：既有绿测变红',
        detail: '详情日志',
        wakePmo: false,
      });

      // Neither Primary PMO nor Task Lead chat streams should contain raw escalation/side_brief/visibility cards
      const readMsgs = (sid: string) =>
        (
          rt.db
            .prepare('SELECT metadata FROM messages WHERE session_id = ?')
            .all(sid) as Array<{ metadata: string | null }>
        ).map((r) => (r.metadata ? (JSON.parse(r.metadata) as Record<string, unknown>) : {}));
      const pmoMessagesBefore = readMsgs(primary.id);
      const leadMessagesBefore = readMsgs(leadSession.id);
      expect(
        pmoMessagesBefore.some(
          (meta) => meta.kind === 'pmo_escalation' || meta.kind === 'pmo_side_brief'
        )
      ).toBe(false);
      expect(
        leadMessagesBefore.some((meta) => meta.kind === 'subagent_visibility_receipt')
      ).toBe(false);

      // Both Primary PMO and Task Lead should have unread reports in their dedicated inboxes!
      const pmoReportsBefore = rt.pmo.listSessionReports(primary.id);
      const leadReportsBefore = rt.pmo.listSessionReports(leadSession.id);
      expect(pmoReportsBefore.filter((r) => r.status === 'unread').length).toBeGreaterThanOrEqual(2);
      expect(leadReportsBefore.filter((r) => r.status === 'unread').length).toBeGreaterThanOrEqual(2);

      const unreadCounts = rt.pmo.getUnreadReportCountsByProject(projectId);
      expect(unreadCounts[primary.id]).toBeGreaterThanOrEqual(2);
      expect(unreadCounts[leadSession.id]).toBeGreaterThanOrEqual(2);

      // 2. When PMO handles a chat turn, unread reports are consumed, marked read, and attached as consumedReports
      const pmoTurn = await rt.pmo.handleChat(primary.id, { content: '汇报一下当前情况' });
      const pmoReply = pmoTurn.assistantMessages[0];
      expect(pmoReply).toBeDefined();
      expect(Array.isArray(pmoReply.metadata?.consumedReports)).toBe(true);
      expect((pmoReply.metadata?.consumedReports as unknown[]).length).toBeGreaterThanOrEqual(2);

      const pmoReportsAfter = rt.pmo.listSessionReports(primary.id);
      expect(pmoReportsAfter.every((r) => r.status === 'read')).toBe(true);
      expect(pmoReportsAfter.every((r) => r.consumedByMessageId === pmoReply.id)).toBe(true);

      // Task Lead's reports remain unread until Task Lead itself runs a turn!
      expect(rt.pmo.listUnreadSessionReports(leadSession.id).length).toBeGreaterThanOrEqual(2);

      // 3. When Task Lead handles a turn, its unread reports transition to read and attach to its reply
      const leadTurn = await rt.pmo.handleChat(leadSession.id, { content: '总结一下专才汇报' });
      const leadReply = leadTurn.assistantMessages[0];
      expect(leadReply).toBeDefined();
      expect(Array.isArray(leadReply.metadata?.consumedReports)).toBe(true);
      expect(rt.pmo.listUnreadSessionReports(leadSession.id).length).toBe(0);
      const leadReportsAfter = rt.pmo.listSessionReports(leadSession.id);
      expect(leadReportsAfter.every((r) => r.consumedByMessageId === leadReply.id)).toBe(true);
    } finally {
      await rt.close();
    }
  });

  it('triggers completion reports and barrier wake for async subagent_send and self-heals thread-store conflict in place', async () => {
    const repoDir = makeTempDir('cove-subsend-repo-');
    const dataDir = makeTempDir('cove-subsend-data-');
    const rt: DaemonRuntime = createDaemonRuntime({
      paths: makePaths(dataDir),
      defaultRepoPath: repoDir,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });

    try {
      rt.db.prepare(`UPDATE roles SET primary_engine_id = 'mock', primary_model = 'mock-1'`).run();
      (rt.pmo as unknown as { completionWakeDebounceMs: number }).completionWakeDebounceMs = 80;
      const projectId = 'proj-coveworker';
      const primary = rt.pmo.getPrimaryPmoSession(projectId)!;

      const now = Date.now();
      rt.db
        .prepare(
          `INSERT INTO goals (id, project_id, title, description, status, track, created_at, updated_at)
           VALUES ('goal-s1', ?, '续接自愈测试', 'desc', 'in_progress', 'main', ?, ?)`
        )
        .run(projectId, now, now);
      const leadSession = rt.pmo.ensureTaskOverviewSession('goal-s1');
      rt.db
        .prepare(
          `INSERT INTO messages (id, session_id, sender_type, content, created_at)
           VALUES ('msg-lead-s1', ?, 'user', '启动续接测试任务舱', ?)`
        )
        .run(leadSession.id, now);

      // 1. Spawn a subagent synchronously first so we have an existing childSessionId
      const spawned = await rt.pmo.spawnSubagent({
        projectId,
        parentSessionId: primary.id,
        goalId: 'goal-s1',
        roleSlug: 'reviewer',
        prompt: '第一轮检查',
        wait: true,
      });
      expect(spawned.status).toBe('completed');

      // Simulate a stale Codex external_session_id that fails once with thread-store conflict
      rt.db
        .prepare(`UPDATE sessions SET external_session_id = 'codex-thread-locked' WHERE id = ?`)
        .run(spawned.childSessionId);

      const localWorker = rt.workerRegistry.getNode('local-main')!;
      const origExecute = localWorker.execute.bind(localWorker);
      let conflictInjected = false;
      localWorker.execute = async (req, hooks) => {
        if (
          req.sessionId === spawned.childSessionId &&
          req.resumeSessionId === 'codex-thread-locked' &&
          !conflictInjected
        ) {
          conflictInjected = true;
          throw new Error('Codex thread-store conflict: failed to acquire thread lock');
        }
        return origExecute(req, hooks);
      };

      // 2. Async subagent_send on the SAME childSessionId should self-heal the conflict AND trigger report + barrier wake!
      const sendRes = await rt.pmo.sendToSubagent(spawned.childSessionId, {
        content: '第二轮补充检查',
        parentSessionId: primary.id,
        wait: false,
      });
      expect(sendRes.status).toBe('running');

      // Wait for self-healed run + 80ms barrier wake to complete on Primary PMO
      let wakeSaved = false;
      for (let i = 0; i < 60; i += 1) {
        const msgs = rt.db
          .prepare(`SELECT metadata FROM messages WHERE session_id = ? AND sender_type = 'role'`)
          .all(primary.id) as Array<{ metadata: string | null }>;
        if (
          msgs.some((m) => {
            const meta = m.metadata ? (JSON.parse(m.metadata) as Record<string, unknown>) : {};
            return meta.kind === 'pmo_completion_response';
          })
        ) {
          wakeSaved = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 80));
      }

      expect(conflictInjected).toBe(true);
      expect(wakeSaved).toBe(true);
      // Primary PMO's completion report from subagent_send was created AND automatically read by the barrier wake!
      const pmoReports = rt.pmo.listSessionReports(primary.id);
      expect(
        pmoReports.some(
          (r) => r.sourceSessionId === spawned.childSessionId && r.status === 'read'
        )
      ).toBe(true);
      // Task Lead also received the completion report in its inbox!
      const leadReports = rt.pmo.listSessionReports(leadSession.id);
      expect(
        leadReports.some(
          (r) =>
            r.sourceSessionId === spawned.childSessionId && r.title.includes('已完成续接迭代')
        )
      ).toBe(true);

      // 3. subagent_close soft-archives idle child sessions cleanly
      const closeRes = rt.pmo.closeSubagentSessions([spawned.childSessionId]);
      expect(closeRes.closedIds).toContain(spawned.childSessionId);
      expect(closeRes.skippedRunningIds).toEqual([]);
      const archivedRow = rt.db
        .prepare('SELECT archived FROM sessions WHERE id = ?')
        .get(spawned.childSessionId) as { archived: number };
      expect(archivedRow.archived).toBe(1);
    } finally {
      await rt.close();
    }
  });

  it('wakes PMO via partial coalescing window while another task is still running and avoids creating empty Task Lead shells', async () => {
    const repoDir = makeTempDir('cove-partial-wake-repo-');
    const dataDir = makeTempDir('cove-partial-wake-data-');
    // Create two distinct manual .pmo-worktrees dirs to verify lock narrowing
    const wt1 = path.join(repoDir, '.pmo-worktrees', 'S1-1B');
    const wt2 = path.join(repoDir, '.pmo-worktrees', 'S1-1C');
    fs.mkdirSync(wt1, { recursive: true });
    fs.mkdirSync(wt2, { recursive: true });

    const rt: DaemonRuntime = createDaemonRuntime({
      paths: makePaths(dataDir),
      defaultRepoPath: repoDir,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });

    let releaseSlow: (() => void) | undefined;
    try {
      rt.db.prepare(`UPDATE roles SET primary_engine_id = 'mock', primary_model = 'mock-1'`).run();
      rt.pmo.setCompletionWakeDebounceMs(40);
      rt.pmo.setPartialCompletionWakeDelayMs(160);

      const projectId = 'proj-coveworker';
      const primary = rt.pmo.getPrimaryPmoSession(projectId)!;
      const now = Date.now();
      rt.db
        .prepare(
          `INSERT INTO goals (id, project_id, title, description, status, track, created_at, updated_at)
           VALUES ('goal-lazy-1', ?, '纯 2 层 Goal', 'desc', 'developing', 'main', ?, ?)`
        )
        .run(projectId, now, now);

      // Hold a slow background session running while another finishes
      const slowGate = new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
      const localWorker = rt.workerRegistry.getNode('local-main')!;
      const origExecute = localWorker.execute.bind(localWorker);
      let slowStarted = false;
      let fastRanConcurrentlyWithSlow = false;
      localWorker.execute = async (req, hooks) => {
        if (req.prompt.includes('.pmo-worktrees/S1-1C')) {
          slowStarted = true;
          await slowGate;
        } else if (req.prompt.includes('.pmo-worktrees/S1-1B') && slowStarted) {
          fastRanConcurrentlyWithSlow = true;
        }
        return origExecute(req, hooks);
      };

      // Spawn slow 1C first, then fast 1B — both inherit with distinct .pmo-worktrees dirs!
      await rt.pmo.spawnSubagent({
        projectId,
        parentSessionId: primary.id,
        goalId: 'goal-lazy-1',
        roleSlug: 'backend',
        workspaceMode: 'inherit',
        prompt: `在 ${wt2} 执行慢任务`,
        wait: false,
      });
      await new Promise((r) => setTimeout(r, 60));
      await rt.pmo.spawnSubagent({
        projectId,
        parentSessionId: primary.id,
        goalId: 'goal-lazy-1',
        roleSlug: 'frontend',
        workspaceMode: 'inherit',
        prompt: `在 ${wt1} 执行快任务`,
        wait: false,
      });

      // Wait for partial wake to fire EVEN THOUGH slow 1C is still running!
      let partialWakeFired = false;
      for (let i = 0; i < 40; i += 1) {
        const msgs = rt.db
          .prepare(`SELECT metadata FROM messages WHERE session_id = ? AND sender_type = 'role'`)
          .all(primary.id) as Array<{ metadata: string | null }>;
        if (
          msgs.some((m) => {
            const meta = m.metadata ? (JSON.parse(m.metadata) as Record<string, unknown>) : {};
            return meta.kind === 'pmo_completion_response';
          })
        ) {
          partialWakeFired = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 60));
      }

      releaseSlow?.();

      // 1B did NOT block behind 1C's main-repo lock!
      expect(fastRanConcurrentlyWithSlow).toBe(true);
      // PMO automatically woke via the partial coalescing window while 1C was still running!
      expect(partialWakeFired).toBe(true);
      // No empty Task Lead shell was auto-created for goal-lazy-1!
      const overviewCount = (
        rt.db
          .prepare(
            `SELECT COUNT(*) as c FROM sessions WHERE goal_id = 'goal-lazy-1' AND pmo_role = 'task_overview'`
          )
          .get() as { c: number }
      ).c;
      expect(overviewCount).toBe(0);
    } finally {
      releaseSlow?.();
      for (let i = 0; i < 30; i += 1) {
        const running = rt.db
          .prepare(`SELECT COUNT(*) as c FROM task_runs WHERE status IN ('running', 'queued')`)
          .get() as { c: number };
        if (running.c === 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      await rt.close();
    }
  });

  it('keeps depth-2 synchronous blockers internal to a depth-1 sub-coordinator and serializes same-worktree child writes without deadlocking', async () => {
    const repoDir = makeTempDir('cove-nested-repo-');
    const dataDir = makeTempDir('cove-nested-data-');
    const rt: DaemonRuntime = createDaemonRuntime({
      paths: makePaths(dataDir),
      defaultRepoPath: repoDir,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });

    try {
      rt.db.prepare(`UPDATE roles SET primary_engine_id = 'mock', primary_model = 'mock-1'`).run();
      const projectId = 'proj-coveworker';
      const primary = rt.pmo.getPrimaryPmoSession(projectId)!;
      const now = Date.now();
      rt.db
        .prepare(
          `INSERT INTO goals (id, project_id, title, description, status, track, created_at, updated_at)
           VALUES ('goal-nested-1', ?, '嵌套分包协同测试', 'desc', 'developing', 'main', ?, ?)`
        )
        .run(projectId, now, now);

      const localWorker = rt.workerRegistry.getNode('local-main')!;
      const origExecute = localWorker.execute.bind(localWorker);

      let depth1SessionId = '';
      let activeChildWrites = 0;
      let maxConcurrentChildWrites = 0;
      let childBResult: Awaited<ReturnType<typeof rt.pmo.spawnSubagent>> | undefined;
      let childCResult: Awaited<ReturnType<typeof rt.pmo.spawnSubagent>> | undefined;
      let childBlockerResult: Awaited<ReturnType<typeof rt.pmo.spawnSubagent>> | undefined;

      localWorker.execute = async (req, hooks) => {
        if (req.prompt.includes('__DEPTH1_COORDINATOR__')) {
          depth1SessionId = req.sessionId;
          // While depth-1 holds the same physical lock, spawn two concurrent writable depth-2 helpers
          // plus a synchronous helper that reports a blocker.
          [childBResult, childCResult] = await Promise.all([
            rt.pmo.spawnSubagent({
              projectId,
              parentSessionId: req.sessionId,
              goalId: 'goal-nested-1',
              roleSlug: 'backend',
              workspaceMode: 'inherit',
              prompt: '__DEPTH2_WRITE_B__',
              wait: true,
            }),
            rt.pmo.spawnSubagent({
              projectId,
              parentSessionId: req.sessionId,
              goalId: 'goal-nested-1',
              roleSlug: 'frontend',
              workspaceMode: 'inherit',
              prompt: '__DEPTH2_WRITE_C__',
              wait: true,
            }),
          ]);
          childBlockerResult = await rt.pmo.spawnSubagent({
            projectId,
            parentSessionId: req.sessionId,
            goalId: 'goal-nested-1',
            roleSlug: 'reviewer',
            workspaceMode: 'inherit',
            prompt: '__DEPTH2_BLOCKER__',
            wait: true,
          });
          return {
            finalText: '子总控已完成全部协同并内部消化阻断',
            handoffSummary: '子总控已完成全部协同并内部消化阻断',
            inputTokens: 60,
            outputTokens: 60,
            externalSessionId: `mock-ext-${req.runId}`,
            artifactIds: [],
            steps: [],
          };
        }

        if (req.prompt.includes('__DEPTH2_WRITE_B__') || req.prompt.includes('__DEPTH2_WRITE_C__')) {
          activeChildWrites += 1;
          maxConcurrentChildWrites = Math.max(maxConcurrentChildWrites, activeChildWrites);
          await new Promise((r) => setTimeout(r, 80));
          activeChildWrites -= 1;
          const label = `完成写入 ${req.prompt.includes('_B_') ? 'B' : 'C'}`;
          return {
            finalText: label,
            handoffSummary: label,
            inputTokens: 25,
            outputTokens: 25,
            externalSessionId: `mock-ext-${req.runId}`,
            artifactIds: [],
            steps: [],
          };
        }

        if (req.prompt.includes('__DEPTH2_BLOCKER__')) {
          const msg = '阻断：发现 1 项内部合约不匹配，请子总控先调整后再复审';
          return {
            finalText: msg,
            handoffSummary: msg,
            inputTokens: 20,
            outputTokens: 20,
            externalSessionId: `mock-ext-${req.runId}`,
            artifactIds: [],
            steps: [],
          };
        }

        return origExecute(req, hooks);
      };

      const depth1Res = await rt.pmo.spawnSubagent({
        projectId,
        parentSessionId: primary.id,
        goalId: 'goal-nested-1',
        roleSlug: 'backend',
        workspaceMode: 'inherit',
        prompt: '__DEPTH1_COORDINATOR__',
        wait: true,
      });

      // 1. No deadlock when depth-1 spawns writable depth-2 helpers in the same workspace!
      expect(depth1Res.status).toBe('completed');
      expect(childBResult?.status).toBe('completed');
      expect(childCResult?.status).toBe('completed');
      expect(childBlockerResult?.status).toBe('completed');
      // 2. Concurrent depth-2 writes serialized cleanly under sub:<parentRunId>:<lockKey>
      expect(maxConcurrentChildWrites).toBe(1);

      // 3. Depth-2 synchronous blocker stayed internal to depth-1 — NOT escalated to Primary PMO!
      const incidents = rt.db
        .prepare(`SELECT id, session_id, summary FROM pmo_incidents WHERE goal_id = 'goal-nested-1'`)
        .all() as Array<{ id: string; session_id: string; summary: string }>;
      expect(incidents).toEqual([]);

      const pmoReports = rt.pmo.listSessionReports(primary.id);
      expect(
        pmoReports.some(
          (r) => r.kind === 'blocker' || r.sourceSessionId === childBlockerResult?.childSessionId
        )
      ).toBe(false);

      // 4. Child sessions have parentSessionId pointing to depth-1 sub-coordinator for UI nesting
      const nestedRows = rt.db
        .prepare(`SELECT id, parent_session_id, spawn_depth FROM sessions WHERE parent_session_id = ?`)
        .all(depth1SessionId) as Array<{
        id: string;
        parent_session_id: string;
        spawn_depth: number;
      }>;
      expect(nestedRows.length).toBe(3);
      expect(nestedRows.every((r) => r.spawn_depth === 2)).toBe(true);
    } finally {
      await rt.close();
    }
  });
});
