import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { getProjectDomainMemory } from '../src/orchestrator/domainMemory.js';
import { buildGoalCommsGraph } from '../src/orchestrator/goalComms.js';
import {
  applyRsiProposal,
  buildRsiPromptBlock,
  classifyFailureText,
  deleteProjectRsiRule,
  setProjectRsiRuleEnabled,
} from '../src/orchestrator/rsi.js';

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

describe('Smart Efficiency Retrospect & Platform Scheduling RSI', () => {
  it('classifies infra failures cleanly and separates them from genuine collaboration blockers', () => {
    expect(classifyFailureText('Quota exceeded. Check your plan and billing details.')).toBe('quota');
    expect(
      classifyFailureText('Error: thread/resume failed: no rollout found for thread id abc')
    ).toBe('resume_broken');
    expect(classifyFailureText('connect ETIMEDOUT 1.2.3.4:443')).toBe('timeout');
    expect(classifyFailureText('AssertionError: expected 2 to equal 3')).toBe('task_error');
  });

  it('attributes 2-branch high-value red-team catches and quota failures accurately, and applies all 3 RSI proposal types', () => {
    const dir = makeTempDir('cove-rsi-');
    const db = createDatabase(path.join(dir, 'test.db'));
    try {
      seedDatabase(db, { defaultRepoPath: dir });
      const now = Date.now();
      const projId = 'proj-coveworker';
      const pmoSess = db
        .prepare("SELECT id FROM sessions WHERE project_id = ? AND pmo_role = 'primary' LIMIT 1")
        .get(projId) as { id: string };

      // Add a failing quota engine and a healthy fallback engine
      db.prepare(
        `INSERT INTO engines (id, name, type, binary_path, default_model, default_effort, available_models, available_efforts, health_status, health_message, last_checked_at)
         VALUES
           ('eng-bad', 'Codex2', 'mock', 'builtin://mock', 'm1', 'high', '["m1"]', '["high"]', 'ok', 'ok', ?),
           ('eng-good', 'CodexMain', 'mock', 'builtin://mock', 'm1', 'high', '["m1"]', '["high"]', 'ok', 'ok', ?)`
      ).run(now, now);

      db.prepare(
        `UPDATE roles
         SET primary_engine_id = 'eng-bad',
             primary_model = 'm1',
             fallback_chain = ?
         WHERE id IN ('role-backend', 'role-reviewer')`
      ).run(JSON.stringify([{ engineId: 'eng-good', model: 'm1', effort: 'high' }]));

      // Create goal
      db.prepare(
        `INSERT INTO goals (id, project_id, title, description, horizon, status, track, acceptance_mode, priority, sort_order, created_at, updated_at)
         VALUES ('goal-rsi-1', ?, '[阶段二 · 2B] 技能与截断修复', '', 'near', 'testing', 'main', 'ai_auto', 1, 1, ?, ?)`
      ).run(projId, now - 600_000, now);

      // 6 reviewer sessions across 2 tracks, all catching real VERDICT: BLOCK + sandbox Vitest temp-dir issue
      const revConfigs = [
        { id: 'sess-rev-a1', title: '2B 批 1 超时与截断红队盲审官 · goal', wt: 'wt-a', ts: now - 500_000 },
        { id: 'sess-rev-b1', title: '2B 技能前置红队盲审官 · goal', wt: 'wt-b', ts: now - 499_000 },
        { id: 'sess-rev-a2', title: '2B 批 1 超时与截断二轮复审官 · goal', wt: 'wt-a', ts: now - 350_000 },
        { id: 'sess-rev-b2', title: '2B 技能前置二轮复审官 · goal', wt: 'wt-b', ts: now - 340_000 },
        { id: 'sess-rev-a3', title: '2B 批 1 超时与截断终审红队官 · goal', wt: 'wt-a', ts: now - 200_000 },
        { id: 'sess-rev-b3', title: '2B 技能前置终审红队官 · goal', wt: 'wt-b', ts: now - 190_000 },
      ];

      for (const rc of revConfigs) {
        db.prepare(
          `INSERT INTO sessions (id, project_id, goal_id, role_id, title, status, pmo_role, parent_session_id, worktree_id, archived, token_used, created_at, updated_at)
           VALUES (?, ?, 'goal-rsi-1', 'role-reviewer', ?, 'idle', 'task_genie', ?, ?, 1, 80000, ?, ?)`
        ).run(rc.id, projId, rc.title, pmoSess.id, rc.wt, rc.ts, rc.ts + 60_000);

        // 1 spawn message + 1 assistant BLOCK verdict + 1 completion report
        db.prepare(
          `INSERT INTO messages (id, session_id, sender_type, content, metadata, created_at)
           VALUES (?, ?, 'user', '独立红队审查', ?, ?)`
        ).run(
          `m-in-${rc.id}`,
          rc.id,
          JSON.stringify({ subagentEvent: 'subagent_spawn', fromSessionId: pmoSess.id }),
          rc.ts
        );
        db.prepare(
          `INSERT INTO messages (id, session_id, sender_type, content, metadata, created_at)
           VALUES (?, ?, 'role', '**VERDICT: BLOCK**\n### 阻断项\nB1 存在真实漏口', '{}', ?)`
        ).run(`m-out-${rc.id}`, rc.id, rc.ts + 50_000);
        db.prepare(
          `INSERT INTO session_reports (id, project_id, target_session_id, source_session_id, goal_id, role_id, role_name, kind, title, summary, detail, status, created_at)
           VALUES (?, ?, ?, ?, 'goal-rsi-1', 'role-reviewer', '审查官', 'completion', '审查完成', '审查官已完成异步任务：', '首次 Vitest 运行因只读环境禁止创建临时目录，改用线程模式后 VERDICT: BLOCK', 'read', ?)`
        ).run(`rep-${rc.id}`, projId, pmoSess.id, rc.id, rc.ts + 55_000);

        // Completed run on healthy engine
        db.prepare(
          `INSERT INTO task_runs (id, project_id, goal_id, session_id, role_id, engine_id, model, worker_node_id, status, token_input, token_output, started_at, finished_at, last_heartbeat_at)
           VALUES (?, ?, 'goal-rsi-1', ?, 'role-reviewer', 'eng-good', 'm1', 'local-main', 'completed', 70000, 10000, ?, ?, ?)`
        ).run(`run-ok-${rc.id}`, projId, rc.id, rc.ts + 5_000, rc.ts + 55_000, rc.ts + 55_000);
      }

      // Add 3 quota failures on eng-bad + 1 quota error echo report
      for (let i = 0; i < 3; i += 1) {
        db.prepare(
          `INSERT INTO task_runs (id, project_id, goal_id, session_id, role_id, engine_id, model, worker_node_id, status, error, started_at, finished_at, last_heartbeat_at)
           VALUES (?, ?, 'goal-rsi-1', 'sess-rev-a1', 'role-reviewer', 'eng-bad', 'm1', 'local-main', 'failed', 'Quota exceeded. Check your plan and billing details.', ?, ?, ?)`
        ).run(`run-q-${i}`, projId, now - 480_000 + i * 2000, now - 479_000 + i * 2000, now - 479_000 + i * 2000);
      }
      db.prepare(
        `INSERT INTO session_reports (id, project_id, target_session_id, source_session_id, goal_id, role_id, role_name, kind, title, summary, detail, status, created_at)
         VALUES ('rep-q-echo', ?, ?, 'sess-rev-a1', 'goal-rsi-1', 'role-reviewer', '审查官', 'error', '遇阻', 'Subagent 续接失败：Quota exceeded. Check your plan and billing details.', 'Quota exceeded. Check your plan and billing details.', 'read', ?)`
      ).run(projId, pmoSess.id, now - 470_000);

      const graph = buildGoalCommsGraph(db, 'goal-rsi-1');
      expect(graph?.retrospect).toBeTruthy();
      const retro = graph!.retrospect!;

      // 1. Smart attribution: 3 infra failures, 0 real collab blockers, rating is infra_degraded (NOT needs_tuning!)
      expect(retro.infraFailureCount).toBe(3);
      expect(retro.collabBlockerCount).toBe(0);
      expect(retro.reviewSessionCount).toBe(6);
      expect(retro.reviewCatchCount).toBe(6);
      expect(retro.rating).toBe('infra_degraded');
      expect(retro.ratingLabel).toBe('渠道故障拖累');

      // 2. High-value red-team catches should be recognized as 'good', NOT scolded as wasteful churn
      const reviewInsight = retro.insights.find((i) => i.category === 'review');
      expect(reviewInsight?.level).toBe('good');
      expect(reviewInsight?.title).toContain('红队高密度拦截');

      // 3. Clean 6 spawn + 6 report (0 followup) channel should be 'info', NOT 'warn'
      const commsInsight = retro.insights.find((i) => i.category === 'comms');
      expect(commsInsight?.level).toBe('info');
      expect(commsInsight?.detail).toContain('0 次同会话拉扯');

      // 4. All 3 concrete RSI proposals should be generated and not yet applied
      const proposals = retro.rsiProposals ?? [];
      const routingProp = proposals.find((p) => p.kind === 'engine_routing');
      const memoryProp = proposals.find((p) => p.kind === 'domain_memory');
      const policyProp = proposals.find((p) => p.kind === 'scheduling_policy');
      expect(routingProp?.alreadyApplied).toBe(false);
      expect(memoryProp?.alreadyApplied).toBe(false);
      expect(policyProp?.alreadyApplied).toBe(false);

      // Apply 1: engine_routing -> promotes eng-good to primary & demotes eng-bad to fallback
      const r1 = applyRsiProposal(db, projId, routingProp!, 'goal-rsi-1');
      expect(r1.applied).toBe(true);
      const revRole = db
        .prepare("SELECT primary_engine_id, fallback_chain FROM roles WHERE id = 'role-reviewer'")
        .get() as { primary_engine_id: string; fallback_chain: string };
      expect(revRole.primary_engine_id).toBe('eng-good');
      expect(JSON.parse(revRole.fallback_chain)[0].engineId).toBe('eng-bad');

      // Apply 2: domain_memory -> seeds Vitest read-only pitfall into QA domain memory card
      const r2 = applyRsiProposal(db, projId, memoryProp!, 'goal-rsi-1');
      expect(r2.applied).toBe(true);
      const qaMem = getProjectDomainMemory(db, projId, 'qa');
      expect(qaMem?.pitfalls.some((p) => p.includes('Vitest'))).toBe(true);

      // Apply 3: scheduling_policy -> persists rule and injects into PMO prompt block
      const r3 = applyRsiProposal(db, projId, policyProp!, 'goal-rsi-1');
      expect(r3.applied).toBe(true);
      expect(r3.rule?.enabled).toBe(true);
      const pmoBlock = buildRsiPromptBlock(db, projId);
      expect(pmoBlock).toContain('平台调度自进化规则（RSI');
      expect(pmoBlock).toContain('红队分级复审');

      // Re-building graph marks all 3 proposals as alreadyApplied = true
      const afterGraph = buildGoalCommsGraph(db, 'goal-rsi-1');
      for (const p of afterGraph!.retrospect!.rsiProposals ?? []) {
        expect(p.alreadyApplied).toBe(true);
      }

      // Toggle off & delete rule works cleanly
      setProjectRsiRuleEnabled(db, projId, r3.rule!.id, false);
      expect(buildRsiPromptBlock(db, projId)).toBe('');
      expect(deleteProjectRsiRule(db, projId, r3.rule!.id)).toBe(true);
    } finally {
      db.close();
    }
  });
});
