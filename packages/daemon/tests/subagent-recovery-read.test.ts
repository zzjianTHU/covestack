import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createDaemonRuntime, type DaemonRuntime } from '../src/api/server.js';
import type { DaemonPaths } from '../src/config.js';
import { resolveAllowedMcpTools } from '../src/mcp/scope.js';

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

function parseMcpToolJson(bodyText: string): Record<string, unknown> {
  const trimmed = bodyText.trim();
  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).trim());
  const payload = dataLines.length > 0 ? dataLines[dataLines.length - 1] : trimmed;
  const rpc = JSON.parse(payload) as {
    result?: { content?: Array<{ text?: string }> };
    error?: unknown;
  };
  if (rpc.error) {
    throw new Error(`MCP error: ${JSON.stringify(rpc.error)}`);
  }
  const text = rpc.result?.content?.[0]?.text || '{}';
  return JSON.parse(text) as Record<string, unknown>;
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Subagent Readability, In-Flight Exact Dedup & Post-Interruption Recovery Visibility', () => {
  it('exposes subagent_read in MCP read scope, lists & reads completed subagents, and blocks cross-project access', async () => {
    const allowedReadOnly = resolveAllowedMcpTools({
      permission: 'read_only',
      isCoordinator: false,
      pmoRole: 'task_genie',
    });
    expect(allowedReadOnly).toContain('subagent_read');

    const repoDir = makeTempDir('cove-subread-repo-');
    initGitRepo(repoDir);
    const dataDir = makeTempDir('cove-subread-data-');
    const rt: DaemonRuntime = createDaemonRuntime({
      paths: makePaths(dataDir),
      defaultRepoPath: repoDir,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });
    await new Promise<void>((resolve) => rt.server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = rt.server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;

    try {
      // Force mock engine so spawnSubagent runs fast and deterministically
      rt.db.prepare(`UPDATE roles SET primary_engine_id = 'mock', primary_model = 'mock-1'`).run();

      const projId = 'proj-coveworker';
      const pmoSess = rt.db
        .prepare(`SELECT id FROM sessions WHERE project_id = ? AND pmo_role = 'primary' LIMIT 1`)
        .get(projId) as { id: string };

      const now = Date.now();
      const goalId = 'goal-audit-01';
      rt.db
        .prepare(
          `INSERT INTO goals (id, project_id, title, description, track, horizon, status, priority, sort_order, created_at, updated_at)
           VALUES (?, ?, '架构体检', '只读审阅', 'main', 'near', 'developing', 1, 1, ?, ?)`
        )
        .run(goalId, projId, now, now);

      const spawned = await rt.pmo.spawnSubagent({
        projectId: projId,
        parentSessionId: pmoSess.id,
        goalId,
        roleSlug: 'reviewer',
        prompt: '审查架构防屎山边界',
        workspaceMode: 'inherit',
        permission: 'read_only',
        wait: true,
      });
      expect(spawned.status).toBe('completed');
      expect(spawned.childSessionId).toBeTruthy();

      const token = rt.pmo.runTokens.issue({
        projectId: projId,
        sessionId: pmoSess.id,
        permission: 'full_write',
        spawnDepth: 0,
        allowedTools: ['board_read', 'subagent_read'],
      });

      // 0) board_read includes compact subagents index (including completed ones)
      const boardRes = await fetch(`${base}/mcp?mcpToken=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 0,
          method: 'tools/call',
          params: {
            name: 'board_read',
            arguments: {},
          },
        }),
      });
      expect(boardRes.status).toBe(200);
      const boardJson = parseMcpToolJson(await boardRes.text()) as {
        subagents: Array<{ childSessionId: string; status: string; goalId: string }>;
      };
      expect(
        boardJson.subagents.some(
          (s) => s.childSessionId === spawned.childSessionId && s.status === 'completed'
        )
      ).toBe(true);

      // 1) List subagents under goalId via MCP subagent_read
      const listRes = await fetch(`${base}/mcp?mcpToken=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'subagent_read',
            arguments: { goalId },
          },
        }),
      });
      expect(listRes.status).toBe(200);
      const listJson = parseMcpToolJson(await listRes.text()) as {
        subagents: Array<{ childSessionId: string; status: string; goalId: string }>;
      };
      expect(listJson.subagents.some((s) => s.childSessionId === spawned.childSessionId && s.status === 'completed')).toBe(true);

      // 2) Read specific childSessionId full result via MCP subagent_read
      const detailRes = await fetch(`${base}/mcp?mcpToken=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'subagent_read',
            arguments: { childSessionId: spawned.childSessionId },
          },
        }),
      });
      expect(detailRes.status).toBe(200);
      const detailJson = parseMcpToolJson(await detailRes.text()) as {
        childSessionId: string;
        status: string;
        finalText: string | null;
      };
      expect(detailJson.childSessionId).toBe(spawned.childSessionId);
      expect(detailJson.status).toBe('completed');
      expect(detailJson.finalText).toBeTruthy();

      // 3) Cross-project childSessionId is rejected with 403
      rt.db
        .prepare(
          `INSERT INTO projects (id, name, repo_path, default_branch, first_principles, created_at, updated_at)
           VALUES ('proj-other', 'Other', ?, 'main', '', ?, ?)`
        )
        .run(repoDir, now, now);
      rt.db
        .prepare(
          `INSERT INTO sessions (id, project_id, title, mode, pmo_role, role_id, status, archived, created_at, updated_at)
           VALUES ('sess-other-child', 'proj-other', 'Other Child', 'pmo_chat', 'task_genie', 'role-reviewer', 'idle', 0, ?, ?)`
        )
        .run(now, now);
      const forbiddenRes = await fetch(`${base}/mcp?mcpToken=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'subagent_read',
            arguments: { childSessionId: 'sess-other-child' },
          },
        }),
      });
      expect(forbiddenRes.status).toBe(403);
    } finally {
      await rt.close();
    }
  });

  it('deduplicates concurrent exact-retry spawnSubagent while allowing parallel same-role workers with distinct prompts', async () => {
    const repoDir = makeTempDir('cove-dedup-repo-');
    initGitRepo(repoDir);
    const dataDir = makeTempDir('cove-dedup-data-');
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
      const now = Date.now();
      const goalId = 'goal-dedup-01';
      rt.db
        .prepare(
          `INSERT INTO goals (id, project_id, title, description, track, horizon, status, priority, sort_order, created_at, updated_at)
           VALUES (?, ?, '并发测试', '', 'main', 'near', 'developing', 1, 1, ?, ?)`
        )
        .run(goalId, projId, now, now);

      // Slow down worker slightly so concurrent calls overlap in-flight
      const origExecute = rt.pmo.dispatchRoleTask.bind(rt.pmo);
      rt.pmo.dispatchRoleTask = async (params) => {
        await new Promise((r) => setTimeout(r, 80));
        return origExecute(params);
      };

      // Same role + identical prompt -> deduplicated to 1 child session
      const [dupA, dupB] = await Promise.all([
        rt.pmo.spawnSubagent({
          projectId: projId,
          parentSessionId: pmoSess.id,
          goalId,
          roleSlug: 'reviewer',
          prompt: '审计后端主循环改动',
          workspaceMode: 'inherit',
          permission: 'read_only',
          wait: true,
        }),
        rt.pmo.spawnSubagent({
          projectId: projId,
          parentSessionId: pmoSess.id,
          goalId,
          roleSlug: 'reviewer',
          prompt: '审计后端主循环改动',
          workspaceMode: 'inherit',
          permission: 'read_only',
          wait: true,
        }),
      ]);
      expect(dupA.childSessionId).toBe(dupB.childSessionId);
      expect(dupA.status).toBe('completed');

      // Same role + DIFFERENT prompts -> both allowed to run in parallel as 2 distinct child sessions
      const [diffA, diffB] = await Promise.all([
        rt.pmo.spawnSubagent({
          projectId: projId,
          parentSessionId: pmoSess.id,
          goalId,
          roleSlug: 'reviewer',
          prompt: '专项审计 A：数据库迁移',
          workspaceMode: 'inherit',
          permission: 'read_only',
          wait: true,
        }),
        rt.pmo.spawnSubagent({
          projectId: projId,
          parentSessionId: pmoSess.id,
          goalId,
          roleSlug: 'reviewer',
          prompt: '专项审计 B：前端状态同步',
          workspaceMode: 'inherit',
          permission: 'read_only',
          wait: true,
        }),
      ]);
      expect(diffA.childSessionId).not.toBe(diffB.childSessionId);
    } finally {
      await rt.close();
    }
  });

  it('surfaces detached wait:true child completion and informs parent on recovery/next turn (then goes silent once seen)', async () => {
    const repoDir = makeTempDir('cove-recover-child-repo-');
    initGitRepo(repoDir);
    const dataDir = makeTempDir('cove-recover-child-data-');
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
      const t0 = Date.now() - 10_000;
      const goalId = 'goal-recover-01';
      rt.db
        .prepare(
          `INSERT INTO goals (id, project_id, title, description, track, horizon, status, priority, sort_order, created_at, updated_at)
           VALUES (?, ?, '恢复可见性测试', '', 'main', 'near', 'developing', 1, 1, ?, ?)`
        )
        .run(goalId, projId, t0, t0);

      // Pretend Primary PMO completed an earlier turn at t0 and has a resumed externalSessionId
      rt.db
        .prepare(`UPDATE sessions SET external_session_id = 'ext-pmo-1', status = 'running' WHERE id = ?`)
        .run(pmoSess.id);
      rt.db
        .prepare(
          `INSERT INTO task_runs (id, session_id, project_id, role_id, worker_node_id, engine_id, model, status, origin_kind, started_at, finished_at, last_heartbeat_at)
           VALUES ('run-pmo-prev', ?, ?, 'role-pmo', 'local-main', 'mock', 'mock-1', 'completed', 'chat', ?, ?, ?)`
        )
        .run(pmoSess.id, projId, t0 - 1000, t0, t0);

      // Parent's current turn starts, spawns a wait:true subagent, then parent fails with 404 before child finishes
      const parentFailRunId = 'run-pmo-404';
      rt.db
        .prepare(
          `INSERT INTO task_runs (id, session_id, project_id, role_id, worker_node_id, engine_id, model, status, origin_kind, started_at, last_heartbeat_at)
           VALUES (?, ?, ?, 'role-pmo', 'local-main', 'mock', 'mock-1', 'running', 'chat', ?, ?)`
        )
        .run(parentFailRunId, pmoSess.id, projId, t0 + 1000, t0 + 1000);

      const capturedParentPrompts: string[] = [];
      const origDispatch = rt.pmo.dispatchRoleTask.bind(rt.pmo);
      rt.pmo.dispatchRoleTask = async (params) => {
        if (params.session.id === pmoSess.id) {
          capturedParentPrompts.push(params.prompt);
          return origDispatch(params);
        }
        // Delay child slightly so parent fails mid-flight
        await new Promise((r) => setTimeout(r, 80));
        return origDispatch(params);
      };

      const childPromise = rt.pmo.spawnSubagent({
        projectId: projId,
        parentSessionId: pmoSess.id,
        goalId,
        roleSlug: 'reviewer',
        prompt: '在父级断线后继续完成审查',
        workspaceMode: 'inherit',
        permission: 'read_only',
        wait: true,
      });

      // Simulate parent failing with 404 while child is still running
      await new Promise((r) => setTimeout(r, 20));
      rt.db
        .prepare(`UPDATE task_runs SET status = 'failed', error = 'NOT_FOUND (code 404)', finished_at = ? WHERE id = ?`)
        .run(Date.now(), parentFailRunId);
      rt.db.prepare(`UPDATE sessions SET status = 'idle' WHERE id = ?`).run(pmoSess.id);

      const childRes = await childPromise;
      expect(childRes.status).toBe('completed');

      // Detached completion receipt should have been written to Primary PMO
      const pmoMsgs = rt.db
        .prepare(`SELECT content, metadata FROM messages WHERE session_id = ? ORDER BY created_at DESC LIMIT 5`)
        .all(pmoSess.id) as Array<{ content: string; metadata: string | null }>;
      expect(
        pmoMsgs.some(
          (m) =>
            m.content.includes(childRes.childSessionId) &&
            (m.metadata || '').includes('subagent_detached_completed')
        )
      ).toBe(true);

      // Now Primary PMO recovers via resumeSessionTurn -> prompt MUST inform it that child already completed
      rt.db
        .prepare(
          `INSERT INTO messages (id, session_id, sender_type, content, mentions, created_at)
           VALUES ('msg-u1', ?, 'user', '请派出审查官检查架构', '[]', ?)`
        )
        .run(pmoSess.id, t0 + 500);

      const resumeRes = await rt.pmo.resumeSessionTurn(pmoSess.id, {
        reason: '上一轮因 404 中断',
        isAutoResume: false,
      });
      expect(resumeRes.status).toBe('completed');
      expect(capturedParentPrompts.length).toBe(1);
      expect(capturedParentPrompts[0]).toContain('[已派子任务最新实况');
      expect(capturedParentPrompts[0]).toContain(childRes.childSessionId);
      expect(capturedParentPrompts[0]).toContain('状态=已完成');
      expect(capturedParentPrompts[0]).toContain('subagent_read');

      // On the NEXT normal turn after parent completed, progressive exposure -> NO stale child block injected
      await rt.pmo.handleChat(pmoSess.id, { content: '好的，接下来聊下一个话题' });
      expect(capturedParentPrompts.length).toBe(2);
      expect(capturedParentPrompts[1]).not.toContain('[已派子任务最新实况');
    } finally {
      await rt.close();
    }
  });
});
