import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  formatDecisionTargetLabel,
  resolveDecisionTargetSession,
  type Session,
} from '@coveworker/shared';
import { createDatabase, mapDecisionRow } from '../src/db/database.js';
import { createDecisionRecord } from '../src/orchestrator/decisions.js';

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

function makeSession(overrides: Partial<Session> & Pick<Session, 'id' | 'pmoRole'>): Session {
  const now = Date.now();
  return {
    projectId: 'proj-1',
    title: overrides.id,
    mode: overrides.pmoRole === 'primary' ? 'pmo_chat' : 'worker',
    roleId: 'role-pmo',
    goalId: null,
    parentSessionId: null,
    spawnDepth: 0,
    externalSessionId: null,
    worktreeId: null,
    tokenUsed: 0,
    tokenBudget: 100_000,
    compactionCount: 0,
    status: 'idle',
    archived: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('Decision target routing (no cross-session drift)', () => {
  const pmo = makeSession({ id: 'sess-pmo', pmoRole: 'primary', title: 'PMO 指挥台' });
  const oldPmo = makeSession({
    id: 'sess-pmo-old',
    pmoRole: 'archived_readonly',
    title: '旧班次 PMO',
  });
  const sideAsk = makeSession({ id: 'sess-side', pmoRole: 'side_ask', title: '快捷问答' });
  const goalAOverview = makeSession({
    id: 'sess-goal-a',
    pmoRole: 'task_overview',
    goalId: 'goal-a',
    title: '前端改版任务舱',
  });
  const backendGenie = makeSession({
    id: 'sess-backend',
    pmoRole: 'task_genie',
    goalId: 'goal-b',
    parentSessionId: pmo.id,
    title: '后端大师',
  });
  const frontendGenie = makeSession({
    id: 'sess-frontend',
    pmoRole: 'task_genie',
    goalId: 'goal-a',
    parentSessionId: goalAOverview.id,
    title: '前端设计师',
  });
  const archivedFrontendGenie = makeSession({
    id: 'sess-frontend-archived',
    pmoRole: 'task_genie',
    goalId: 'goal-a',
    parentSessionId: goalAOverview.id,
    archived: true,
    title: '已归档前端设计师',
  });

  const sessions: Session[] = [
    oldPmo,
    pmo,
    sideAsk,
    goalAOverview,
    backendGenie,
    frontendGenie,
    archivedFrontendGenie,
  ];

  it('routes a PMO decision back to primary PMO even when user is viewing a task_genie window', () => {
    const target = resolveDecisionTargetSession(
      { projectId: 'proj-1', goalId: null, sessionId: pmo.id },
      sessions,
      { activeSessionId: backendGenie.id, resolvedStatus: 'approved' }
    );
    expect(target?.id).toBe(pmo.id);
    expect(formatDecisionTargetLabel(target!)).toBe('PMO 指挥台');
  });

  it('never drifts a legacy decision (without sessionId) into an active task_genie or side_ask', () => {
    const fromGenie = resolveDecisionTargetSession(
      { projectId: 'proj-1', goalId: null, sessionId: null },
      sessions,
      { activeSessionId: backendGenie.id, resolvedStatus: 'approved' }
    );
    expect(fromGenie?.id).toBe(pmo.id);

    const fromSideAsk = resolveDecisionTargetSession(
      { projectId: 'proj-1', goalId: null, sessionId: null },
      sessions,
      { activeSessionId: sideAsk.id, resolvedStatus: 'approved' }
    );
    expect(fromSideAsk?.id).toBe(pmo.id);
  });

  it('routes rotated PMO shift (archived_readonly) decisions to the current primary PMO', () => {
    const target = resolveDecisionTargetSession(
      { projectId: 'proj-1', goalId: null, sessionId: oldPmo.id },
      sessions,
      { activeSessionId: backendGenie.id, resolvedStatus: 'approved' }
    );
    expect(target?.id).toBe(pmo.id);
  });

  it('routes a goal-scoped decision to its task_overview on revision, and to primary PMO on approval when goal sessions archive', () => {
    const revisedTarget = resolveDecisionTargetSession(
      { projectId: 'proj-1', goalId: 'goal-a', sessionId: null },
      sessions,
      { activeSessionId: backendGenie.id, resolvedStatus: 'revised' }
    );
    expect(revisedTarget?.id).toBe(goalAOverview.id);

    const approvedTarget = resolveDecisionTargetSession(
      { projectId: 'proj-1', goalId: 'goal-a', sessionId: goalAOverview.id },
      sessions,
      { activeSessionId: backendGenie.id, resolvedStatus: 'approved' }
    );
    expect(approvedTarget?.id).toBe(pmo.id);
  });

  it('routes a decision explicitly created by an active task_genie back to that genie (not another active genie)', () => {
    const target = resolveDecisionTargetSession(
      { projectId: 'proj-1', goalId: null, sessionId: frontendGenie.id },
      sessions,
      { activeSessionId: backendGenie.id, resolvedStatus: 'approved' }
    );
    expect(target?.id).toBe(frontendGenie.id);
  });

  it('escalates to parent coordinator when the originating task_genie is archived', () => {
    const target = resolveDecisionTargetSession(
      { projectId: 'proj-1', goalId: 'goal-a', sessionId: archivedFrontendGenie.id },
      sessions,
      { activeSessionId: backendGenie.id, resolvedStatus: 'revised' }
    );
    expect(target?.id).toBe(goalAOverview.id);
  });

  it('persists decision.sessionId in SQLite and migrates existing DBs without session_id', () => {
    const dir = makeTempDir('cove-dec-routing-');
    const dbPath = path.join(dir, 'test.db');
    const db = createDatabase(dbPath);
    try {
      const now = Date.now();
      db.prepare(
        `INSERT INTO projects (id, name, repo_path, default_branch, first_principles, delivery_profile, created_at, updated_at)
         VALUES ('proj-1', 'Test', '/tmp', 'main', '', '{}', ?, ?)`
      ).run(now, now);

      const created = createDecisionRecord(db, () => {}, {
        projectId: 'proj-1',
        goalId: null,
        sessionId: 'sess-pmo',
        title: '前端全站体验体检完成',
        summary: '请拍板改造范围',
        recommendation: 'opt-1',
        options: [{ id: 'opt-1', label: '先修 3 处破版', consequence: '最快止血' }],
        riskType: 'frontend_ux',
      });

      expect(created.sessionId).toBe('sess-pmo');

      const row = db
        .prepare('SELECT * FROM decisions WHERE id = ?')
        .get(created.id) as Record<string, unknown>;
      expect(mapDecisionRow(row).sessionId).toBe('sess-pmo');
    } finally {
      db.close();
    }
  });
});
