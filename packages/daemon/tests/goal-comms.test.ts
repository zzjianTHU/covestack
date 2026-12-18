import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../src/db/database.js';
import { buildGoalCommsGraph } from '../src/orchestrator/goalComms.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('buildGoalCommsGraph', () => {
  it('aggregates PMO <-> specialist and peer-to-peer communications, normalizes rotated PMO shifts, and deduplicates replies against formal reports', () => {
    const dir = makeTempDir('cove-goal-comms-');
    const db = createDatabase(path.join(dir, 'test.db'));
    try {
      const now = Date.now();
      db.prepare(
        `INSERT INTO projects (id, name, repo_path, default_branch, first_principles, delivery_profile, created_at, updated_at)
         VALUES ('proj-1', 'AI workshop', '/tmp', 'main', '', '{}', ?, ?)`
      ).run(now, now);

      db.prepare(
        `INSERT INTO roles (id, slug, name, title, avatar_key, accent_color, permission, description, system_prompt, primary_engine_id, primary_model, primary_effort, fallback_chain, is_coordinator, sort_order)
         VALUES
           ('role-pmo', 'pmo', '项目经理', 'PMO', 'pmo', '#f59e0b', 'full_write', '', '', 'mock', 'mock-1', 'medium', '[]', 1, 0),
           ('role-backend', 'backend', '后端大师', 'Backend', 'backend', '#38bdf8', 'worktree_write', '', '', 'mock', 'mock-1', 'medium', '[]', 0, 1),
           ('role-reviewer', 'reviewer', '审查官', 'Reviewer', 'reviewer', '#34d399', 'read_only', '', '', 'mock', 'mock-1', 'medium', '[]', 0, 2)`
      ).run();

      db.prepare(
        `INSERT INTO goals (id, project_id, title, description, status, track, created_at, updated_at)
         VALUES ('goal-1d', 'proj-1', '阶段一·1D 终验', 'desc', 'developing', 'main', ?, ?)`
      ).run(now, now);

      // Rotated old PMO shift + current primary PMO + backend genie + 2 reviewer rounds (1 archived + 1 latest)
      db.prepare(
        `INSERT INTO sessions (id, project_id, title, mode, pmo_role, role_id, goal_id, parent_session_id, spawn_depth, status, archived, created_at, updated_at)
         VALUES
           ('sess-pmo-old', 'proj-1', '旧班次 PMO', 'pmo_chat', 'archived_readonly', 'role-pmo', NULL, NULL, 0, 'idle', 0, ?, ?),
           ('sess-pmo', 'proj-1', 'PMO 指挥台', 'pmo_chat', 'primary', 'role-pmo', NULL, NULL, 0, 'idle', 0, ?, ?),
           ('sess-backend', 'proj-1', '后端大师 · 阶段一', 'worker', 'task_genie', 'role-backend', 'goal-1d', 'sess-pmo-old', 1, 'running', 0, ?, ?),
           ('sess-reviewer-r1', 'proj-1', '审查官 · 第1轮', 'worker', 'task_genie', 'role-reviewer', 'goal-1d', 'sess-backend', 2, 'idle', 1, ?, ?),
           ('sess-reviewer', 'proj-1', '审查官 · 终审', 'worker', 'task_genie', 'role-reviewer', 'goal-1d', 'sess-backend', 2, 'idle', 0, ?, ?)`
      ).run(now - 5000, now, now - 4000, now, now - 3000, now, now - 2500, now - 2200, now - 2000, now);

      // 1. Old PMO spawned backend genie (should normalize to sess-pmo)
      db.prepare(
        `INSERT INTO messages (id, session_id, sender_type, content, metadata, created_at)
         VALUES ('m1', 'sess-backend', 'user', '请排查并修复 3 个阻断项', ?, ?)`
      ).run(
        JSON.stringify({ kind: 'subagent_spawn_prompt', parentSessionId: 'sess-pmo-old' }),
        now - 3000
      );

      // 2. Backend genie spawned reviewer round 1 & final review (should merge into 1 reviewer node!)
      db.prepare(
        `INSERT INTO messages (id, session_id, sender_type, content, metadata, created_at)
         VALUES ('m2a', 'sess-reviewer-r1', 'user', '第一轮红队初审', ?, ?)`
      ).run(
        JSON.stringify({ kind: 'subagent_spawn_prompt', parentSessionId: 'sess-backend' }),
        now - 2400
      );

      db.prepare(
        `INSERT INTO messages (id, session_id, sender_type, content, metadata, created_at)
         VALUES ('m2', 'sess-reviewer', 'user', '请做独立红队审查', ?, ?)`
      ).run(
        JSON.stringify({ kind: 'subagent_spawn_prompt', parentSessionId: 'sess-backend' }),
        now - 2000
      );

      // 3. Reviewer replied back to backend genie
      db.prepare(
        `INSERT INTO messages (id, session_id, sender_type, content, metadata, created_at)
         VALUES ('m3', 'sess-reviewer', 'agent', '审查通过，无高危问题', ?, ?)`
      ).run(JSON.stringify({ kind: 'subagent_reply' }), now - 1500);

      // 4. Backend genie replied + filed a formal completion report within 2s (should deduplicate to report)
      db.prepare(
        `INSERT INTO messages (id, session_id, sender_type, content, metadata, created_at)
         VALUES ('m4', 'sess-backend', 'agent', '3 个阻断项全部修完', ?, ?)`
      ).run(JSON.stringify({ kind: 'subagent_reply' }), now - 1000);

      db.prepare(
        `INSERT INTO session_reports (id, project_id, target_session_id, source_session_id, goal_id, role_id, role_name, kind, title, summary, detail, status, created_at)
         VALUES ('rep-1', 'proj-1', 'sess-pmo', 'sess-backend', 'goal-1d', 'role-backend', '后端大师', 'completion', '已完成', '后端大师 (sess-backend) 已完成异步任务：', '3 个阻断项全部修好并全绿通过', 'read', ?)`
      ).run(now - 500);

      // Add overlapping task_runs to verify real parallelism & token retrospect
      db.prepare(
        `INSERT INTO task_runs (id, session_id, project_id, goal_id, role_id, worker_node_id, engine_id, status, started_at, last_heartbeat_at, finished_at, token_input, token_output)
         VALUES
           ('run-1', 'sess-backend', 'proj-1', 'goal-1d', 'role-backend', 'local', 'mock', 'completed', ?, ?, ?, 30000, 5000),
           ('run-2', 'sess-reviewer', 'proj-1', 'goal-1d', 'role-reviewer', 'local', 'mock', 'completed', ?, ?, ?, 15000, 3000)`
      ).run(now - 120_000, now - 60_000, now - 60_000, now - 90_000, now - 30_000, now - 30_000);

      const graph = buildGoalCommsGraph(db, 'goal-1d');
      expect(graph).not.toBeNull();
      // Multiple reviewer rounds merge into 1 crisp reviewer node (representative = active sess-reviewer)
      expect(graph!.nodes.map((n) => n.sessionId)).toEqual([
        'sess-pmo',
        'sess-backend',
        'sess-reviewer',
      ]);
      expect(graph!.nodes.find((n) => n.sessionId === 'sess-reviewer')?.sessionCount).toBe(2);

      // Verify rotated PMO shift normalized cleanly to sess-pmo
      expect(graph!.events).toHaveLength(5);
      expect(graph!.events[0]).toMatchObject({
        fromSessionId: 'sess-pmo',
        toSessionId: 'sess-backend',
        kind: 'spawn',
      });
      // Both reviewer rounds remap to the merged reviewer node
      expect(graph!.events[1]).toMatchObject({
        fromSessionId: 'sess-backend',
        toSessionId: 'sess-reviewer',
        kind: 'spawn',
      });
      expect(graph!.events[2]).toMatchObject({
        fromSessionId: 'sess-backend',
        toSessionId: 'sess-reviewer',
        kind: 'spawn',
      });
      expect(graph!.events[3]).toMatchObject({
        fromSessionId: 'sess-reviewer',
        toSessionId: 'sess-backend',
        kind: 'reply',
      });
      // Deduplicated formal completion report pulls substantive detail when summary is boilerplate ending with '：'
      expect(graph!.events[4]).toMatchObject({
        fromSessionId: 'sess-backend',
        toSessionId: 'sess-pmo',
        kind: 'completion',
        summary: '3 个阻断项全部修好并全绿通过',
      });

      // Verify efficiency retrospect metrics
      expect(graph!.retrospect).toBeDefined();
      expect(graph!.retrospect!.totalRuns).toBe(2);
      expect(graph!.retrospect!.totalTokens).toBe(53_000);
      expect(graph!.retrospect!.parallelismRatio).toBeCloseTo(1.33, 1);
      expect(graph!.retrospect!.busiestChannel?.count).toBe(3);
      expect(graph!.retrospect!.insights.length).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });
});
