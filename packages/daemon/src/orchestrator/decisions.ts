import { randomUUID } from 'node:crypto';
import type { Decision, DecisionOption, DecisionRisk, ServerWsEvent } from '@coveworker/shared';
import { mapDecisionRow, type DbHandle } from '../db/database.js';

export interface CreateDecisionInput {
  projectId: string;
  goalId?: string | null;
  sessionId?: string | null;
  title: string;
  summary: string;
  recommendation: string;
  options: DecisionOption[];
  riskType: DecisionRisk;
  diffPreview?: string | null;
  previewUrl?: string | null;
}

export function createDecisionRecord(
  db: DbHandle,
  broadcast: (event: ServerWsEvent) => void,
  input: CreateDecisionInput,
  onCreated?: (decision: Decision) => void
): Decision {
  const id = `dec-${randomUUID().slice(0, 8)}`;
  const now = Date.now();
  db.prepare(
    `INSERT INTO decisions (
      id, project_id, goal_id, session_id, title, summary, recommendation, options,
      risk_type, diff_preview, preview_url, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
  ).run(
    id,
    input.projectId,
    input.goalId ?? null,
    input.sessionId ?? null,
    input.title,
    input.summary,
    input.recommendation,
    JSON.stringify(input.options),
    input.riskType,
    input.diffPreview ?? null,
    input.previewUrl ?? null,
    now
  );

  if (input.goalId) {
    db.prepare(`UPDATE goals SET status = 'needs_decision', updated_at = ? WHERE id = ?`).run(
      now,
      input.goalId
    );
    broadcast({ type: 'board:updated', payload: { projectId: input.projectId } });
  }

  const decision = mapDecisionRow(
    db.prepare('SELECT * FROM decisions WHERE id = ?').get(id) as Record<string, unknown>
  );
  broadcast({ type: 'decision:created', payload: { decision } });
  onCreated?.(decision);
  return decision;
}

export interface ResolveDecisionInput {
  status: 'approved' | 'rejected' | 'revised' | 'dismissed';
  resolvedOptionId?: string;
  resolutionNote?: string;
}

export function resolveDecisionRecord(
  db: DbHandle,
  broadcast: (event: ServerWsEvent) => void,
  decisionId: string,
  input: ResolveDecisionInput
): Decision | null {
  const row = db
    .prepare('SELECT * FROM decisions WHERE id = ?')
    .get(decisionId) as Record<string, unknown> | undefined;
  if (!row) return null;

  const prev = mapDecisionRow(row);
  const now = Date.now();
  db.prepare(
    `UPDATE decisions SET status = ?, resolved_option_id = ?, resolution_note = ?, resolved_at = ?
     WHERE id = ?`
  ).run(
    input.status,
    input.resolvedOptionId ?? null,
    input.resolutionNote ?? null,
    now,
    decisionId
  );

  if (prev.goalId && input.status !== 'dismissed') {
    const nextGoalStatus =
      input.status === 'approved'
        ? 'done'
        : input.status === 'revised'
          ? 'developing'
          : 'awaiting_acceptance';
    db.prepare(`UPDATE goals SET status = ?, updated_at = ? WHERE id = ?`).run(
      nextGoalStatus,
      now,
      prev.goalId
    );
    broadcast({ type: 'board:updated', payload: { projectId: prev.projectId } });
  }

  const decision = mapDecisionRow(
    db.prepare('SELECT * FROM decisions WHERE id = ?').get(decisionId) as Record<string, unknown>
  );
  broadcast({ type: 'decision:resolved', payload: { decision } });
  return decision;
}
