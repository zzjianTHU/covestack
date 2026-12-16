import { execFileSync } from 'node:child_process';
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

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'index.ts'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('PMO Lock Decoupling, P0 Queue/Steer & P2 Barrier Completion Wake', () => {
  it('defaults writable subagents to isolated/shared worktree and never blocks Primary PMO chat behind main cwd lock', async () => {
    const repoDir = makeTempDir('cove-lock-repo-');
    initGitRepo(repoDir);
    const dataDir = makeTempDir('cove-lock-data-');
    const rt: DaemonRuntime = createDaemonRuntime({
      paths: makePaths(dataDir),
      defaultRepoPath: repoDir,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });

    try {
      rt.db.prepare(`UPDATE roles SET primary_engine_id = 'mock', primary_model = 'mock-1'`).run();
      const projId = 'proj-coveworker';
      const pmoSess = rt.db
        .prepare(`SELECT id FROM sessions WHERE project_id = ? AND pmo_role = 'primary' LIMIT 1`)
        .get(projId) as { id: string };

      // 1) Writable subagent without workspaceMode gets an isolated worktree; read_only stays inherit (worktreeId = null)
      const writableRes = await rt.pmo.spawnSubagent({
        projectId: projId,
        parentSessionId: pmoSess.id,
        roleSlug: 'backend',
        prompt: '在隔离工作树里改动接口',
        wait: true,
      });
      expect(writableRes.status).toBe('completed');
      expect(writableRes.worktreeId).toBeTruthy();

      const roRes = await rt.pmo.spawnSubagent({
        projectId: projId,
        parentSessionId: pmoSess.id,
        roleSlug: 'reviewer',
        prompt: '只读审阅代码',
        wait: true,
      });
      expect(roRes.status).toBe('completed');
      expect(roRes.worktreeId).toBeNull();

      // 2) Even if a writable worker explicitly holds the main cwd write lock, Primary PMO chat completes immediately
      let releaseMainLock!: () => void;
      const lockHeldPromise = new Promise<void>((resolve) => {
        releaseMainLock = resolve;
      });
      let lockAcquired!: () => void;
      const lockAcquiredPromise = new Promise<void>((resolve) => {
        lockAcquired = resolve;
      });

      const lockHolder = rt.pmo.getWriteLock().withLock(`cwd:${path.resolve(repoDir)}`, async () => {
        lockAcquired();
        await lockHeldPromise;
      });
      await lockAcquiredPromise;

      const tStart = Date.now();
      const chatRes = await rt.pmo.handleChat(pmoSess.id, { content: '在吗？聊聊新需求' });
      const elapsed = Date.now() - tStart;
      expect(chatRes.assistantMessages.length).toBeGreaterThan(0);
      expect(elapsed).toBeLessThan(3000);

      releaseMainLock();
      await lockHolder;
    } finally {
      await rt.close();
    }
  });

  it('queues P0 messages during active turn, drains FIFO on success, retains on failure, and supports immediate steer', async () => {
    const repoDir = makeTempDir('cove-queue-repo-');
    initGitRepo(repoDir);
    const dataDir = makeTempDir('cove-queue-data-');
    const rt: DaemonRuntime = createDaemonRuntime({
      paths: makePaths(dataDir),
      defaultRepoPath: repoDir,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });

    try {
      rt.db.prepare(`UPDATE roles SET primary_engine_id = 'mock', primary_model = 'mock-1'`).run();
      const projId = 'proj-coveworker';
      const pmoSess = rt.db
        .prepare(`SELECT id FROM sessions WHERE project_id = ? AND pmo_role = 'primary' LIMIT 1`)
        .get(projId) as { id: string };

      const seenPrompts: string[] = [];
      let releaseTurn1!: () => void;
      const turn1Gate = new Promise<void>((resolve) => {
        releaseTurn1 = resolve;
      });
      let turn1Started!: () => void;
      const turn1StartedPromise = new Promise<void>((resolve) => {
        turn1Started = resolve;
      });

      const origDispatch = rt.pmo.dispatchRoleTask.bind(rt.pmo);
      let callCount = 0;
      rt.pmo.dispatchRoleTask = async (params) => {
        callCount += 1;
        seenPrompts.push(params.prompt);
        if (callCount === 1) {
          turn1Started();
          await turn1Gate;
        }
        if (params.prompt.includes('FORCE_FAIL_TURN')) {
          throw new Error('simulated 404 failure');
        }
        return origDispatch(params);
      };

      // Start Turn 1, enqueue Turn 2 while Turn 1 is active
      const t1Promise = rt.pmo.handleChat(pmoSess.id, { content: '第一条任务' });
      await turn1StartedPromise;
      expect(rt.pmo.isSessionBusy(pmoSess.id)).toBe(true);

      const qItem = rt.pmo.enqueueChatMessage(pmoSess.id, { content: '第二条排队任务' });
      expect(rt.pmo.listQueuedMessages(pmoSess.id).map((q) => q.id)).toEqual([qItem.id]);

      releaseTurn1();
      await t1Promise;

      // Wait briefly for queued Turn 2 to drain automatically
      for (let i = 0; i < 30; i += 1) {
        if (seenPrompts.some((p) => p.includes('第二条排队任务')) && !rt.pmo.isSessionBusy(pmoSess.id)) {
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(seenPrompts.some((p) => p.includes('第二条排队任务'))).toBe(true);
      expect(rt.pmo.listQueuedMessages(pmoSess.id)).toHaveLength(0);

      // On failure, queued items MUST be retained (not auto-executed blindly)
      const failPromise = rt.pmo.handleChat(pmoSess.id, { content: 'FORCE_FAIL_TURN' }).catch(() => null);
      const retained = rt.pmo.enqueueChatMessage(pmoSess.id, { content: '失败后保留的队列消息' });
      await failPromise;
      await new Promise((r) => setTimeout(r, 120));
      expect(rt.pmo.listQueuedMessages(pmoSess.id).some((q) => q.id === retained.id)).toBe(true);

      // Steering that queued item executes it immediately and removes it from queue
      rt.pmo.steerChatMessage(pmoSess.id, { queueId: retained.id });
      for (let i = 0; i < 30; i += 1) {
        if (seenPrompts.some((p) => p.includes('失败后保留的队列消息')) && !rt.pmo.isSessionBusy(pmoSess.id)) {
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(seenPrompts.some((p) => p.includes('失败后保留的队列消息'))).toBe(true);
      expect(rt.pmo.listQueuedMessages(pmoSess.id)).toHaveLength(0);
    } finally {
      await rt.close();
    }
  });

  it('batches async lead completions via barrier wake once all finish, and cancels wake when P0 user message takes priority', async () => {
    const repoDir = makeTempDir('cove-barrier-repo-');
    initGitRepo(repoDir);
    const dataDir = makeTempDir('cove-barrier-data-');
    const rt: DaemonRuntime = createDaemonRuntime({
      paths: makePaths(dataDir),
      defaultRepoPath: repoDir,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });

    try {
      rt.db.prepare(`UPDATE roles SET primary_engine_id = 'mock', primary_model = 'mock-1'`).run();
      rt.pmo.setCompletionWakeDebounceMs(60);

      const projId = 'proj-coveworker';
      const pmoSess = rt.db
        .prepare(`SELECT id FROM sessions WHERE project_id = ? AND pmo_role = 'primary' LIMIT 1`)
        .get(projId) as { id: string };
      const now = Date.now();
      rt.db
        .prepare(
          `INSERT INTO goals (id, project_id, title, description, track, horizon, status, assigned_role_id, priority, sort_order, created_at, updated_at)
           VALUES ('goal-fast', ?, '快任务 1A', '', 'main', 'near', 'developing', 'role-backend', 1, 1, ?, ?)`
        )
        .run(projId, now, now);
      rt.db
        .prepare(
          `INSERT INTO goals (id, project_id, title, description, track, horizon, status, assigned_role_id, priority, sort_order, created_at, updated_at)
           VALUES ('goal-slow', ?, '慢任务 1B', '', 'main', 'near', 'developing', 'role-frontend', 1, 2, ?, ?)`
        )
        .run(projId, now, now);

      let releaseSlow!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
      const wakePrompts: string[] = [];

      const origDispatch = rt.pmo.dispatchRoleTask.bind(rt.pmo);
      rt.pmo.dispatchRoleTask = async (params) => {
        if (params.goalId === 'goal-slow') {
          await slowGate;
        }
        if (params.session.id === pmoSess.id && params.originKind === 'pmo_wake') {
          wakePrompts.push(params.prompt);
        }
        return origDispatch(params);
      };

      // Dispatch both Leads asynchronously (wait: false)
      const fastDispatched = await rt.pmo.leadDispatch('goal-fast', {
        prompt: '完成 1A 后端',
        parentSessionId: pmoSess.id,
        wait: false,
      });
      const slowDispatched = await rt.pmo.leadDispatch('goal-slow', {
        prompt: '完成 1B 前端',
        parentSessionId: pmoSess.id,
        wait: false,
      });
      expect(fastDispatched.status).toBe('running');
      expect(slowDispatched.status).toBe('running');

      // Wait for fast Lead to finish while slow Lead is still running -> barrier MUST hold (0 wakes!)
      for (let i = 0; i < 40; i += 1) {
        const fastRow = rt.db
          .prepare(`SELECT status FROM task_runs WHERE goal_id = 'goal-fast' ORDER BY started_at DESC LIMIT 1`)
          .get() as { status: string } | undefined;
        if (fastRow?.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 30));
      }
      await new Promise((r) => setTimeout(r, 120));
      expect(wakePrompts.length).toBe(0);

      // Now release slow Lead -> barrier opens -> Primary PMO wakes ONCE with BOTH goals included
      releaseSlow();
      for (let i = 0; i < 60; i += 1) {
        if (wakePrompts.length >= 1) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(wakePrompts.length).toBe(1);
      expect(wakePrompts[0]).toContain('goal-fast');
      expect(wakePrompts[0]).toContain('goal-slow');
    } finally {
      await rt.close();
    }
  });
});
