import { randomUUID } from 'node:crypto';
import type { LoopJob, LoopJobStatus, ServerWsEvent } from '@coveworker/shared';
import { mapLoopJobRow, type DbHandle } from '../db/database.js';
import { createDecisionRecord } from './decisions.js';
import { computeRepoTreeHash, ProgressCircuitBreaker } from './progress-circuit.js';
import type { PmoOrchestrator } from './pmo.js';

export class LoopScheduler {
  private timer: NodeJS.Timeout | null = null;
  private readonly runningJobIds = new Set<string>();

  constructor(
    private readonly db: DbHandle,
    private readonly pmo: PmoOrchestrator,
    private readonly broadcast?: (event: ServerWsEvent) => void,
    private readonly pollIntervalMs = 5_000,
    private readonly progressCircuit = new ProgressCircuitBreaker()
  ) {}

  getProgressCircuit(): ProgressCircuitBreaker {
    return this.progressCircuit;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.pollIntervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  listLoops(sessionId?: string): LoopJob[] {
    const rows = sessionId
      ? (this.db
          .prepare('SELECT * FROM loop_jobs WHERE session_id = ? ORDER BY created_at DESC')
          .all(sessionId) as Record<string, unknown>[])
      : (this.db
          .prepare('SELECT * FROM loop_jobs ORDER BY created_at DESC')
          .all() as Record<string, unknown>[]);
    return rows.map(mapLoopJobRow);
  }

  createLoop(input: {
    projectId: string;
    sessionId: string;
    goalId?: string | null;
    prompt: string;
    intervalSec: number;
    maxRuns?: number;
  }): LoopJob {
    const id = `loop-${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const nextRunAt = now + input.intervalSec * 1000;
    const maxRuns = input.maxRuns ?? 10;

    this.db
      .prepare(
        `INSERT INTO loop_jobs (
          id, project_id, session_id, goal_id, prompt, interval_sec, max_runs,
          run_count, status, next_run_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'active', ?, ?, ?)`
      )
      .run(
        id,
        input.projectId,
        input.sessionId,
        input.goalId ?? null,
        input.prompt,
        input.intervalSec,
        maxRuns,
        nextRunAt,
        now,
        now
      );

    const job = mapLoopJobRow(
      this.db.prepare('SELECT * FROM loop_jobs WHERE id = ?').get(id) as Record<string, unknown>
    );
    this.broadcast?.({
      type: 'loop:updated',
      payload: { projectId: job.projectId, sessionId: job.sessionId, loopJob: job },
    });
    return job;
  }

  setLoopStatus(id: string, status: LoopJobStatus): LoopJob | null {
    const row = this.db
      .prepare('SELECT * FROM loop_jobs WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    const prev = mapLoopJobRow(row);
    const now = Date.now();
    const nextRunAt = status === 'active' ? now + prev.intervalSec * 1000 : prev.nextRunAt;

    this.db
      .prepare('UPDATE loop_jobs SET status = ?, next_run_at = ?, updated_at = ? WHERE id = ?')
      .run(status, nextRunAt, now, id);
    const updated = mapLoopJobRow(
      this.db.prepare('SELECT * FROM loop_jobs WHERE id = ?').get(id) as Record<string, unknown>
    );
    this.broadcast?.({
      type: 'loop:updated',
      payload: { projectId: updated.projectId, sessionId: updated.sessionId, loopJob: updated },
    });
    return updated;
  }

  deleteLoop(id: string): boolean {
    const row = this.db
      .prepare('SELECT project_id, session_id FROM loop_jobs WHERE id = ?')
      .get(id) as { project_id: string; session_id: string } | undefined;
    if (!row) return false;
    this.db.prepare('DELETE FROM loop_jobs WHERE id = ?').run(id);
    this.broadcast?.({
      type: 'loop:updated',
      payload: { projectId: row.project_id, sessionId: row.session_id },
    });
    return true;
  }

  async tick(now = Date.now()): Promise<void> {
    const dueRows = this.db
      .prepare(`SELECT * FROM loop_jobs WHERE status = 'active' AND next_run_at <= ?`)
      .all(now) as Record<string, unknown>[];

    for (const row of dueRows) {
      const job = mapLoopJobRow(row);
      if (this.runningJobIds.has(job.id)) continue;

      const sessRow = this.db
        .prepare('SELECT status FROM sessions WHERE id = ?')
        .get(job.sessionId) as { status: string } | undefined;
      if (!sessRow || sessRow.status === 'running') continue;

      this.runningJobIds.add(job.id);
      const nextCount = job.runCount + 1;
      let nextStatus: LoopJobStatus = nextCount >= job.maxRuns ? 'completed' : 'active';
      const nextRunAt = Date.now() + job.intervalSec * 1000;
      let roundErrMsg: string | null = null;

      try {
        await this.pmo.handleChat(job.sessionId, {
          content: `[定时巡检 #${nextCount}/${job.maxRuns}] ${job.prompt}`,
        });
      } catch (err) {
        roundErrMsg = err instanceof Error ? err.message : String(err);
      }

      try {
        const projRow = this.db
          .prepare('SELECT repo_path FROM projects WHERE id = ?')
          .get(job.projectId) as { repo_path?: string } | undefined;
        const treeHash = projRow?.repo_path ? await computeRepoTreeHash(projRow.repo_path) : null;
        const circuit = this.progressCircuit.recordRound({
          key: `loop:${job.id}`,
          treeHash,
          failedTests: roundErrMsg ? 1 : 0,
        });
        if (circuit.tripped) {
          nextStatus = 'paused';
          roundErrMsg = circuit.reason || 'Progress circuit tripped; waiting for human confirmation';
          createDecisionRecord(this.db, this.broadcast ?? (() => {}), {
            projectId: job.projectId,
            goalId: job.goalId ?? null,
            sessionId: job.sessionId ?? null,
            title: '24×7 无人巡检触发进展熔断',
            summary: `${roundErrMsg}（巡检任务：${job.prompt.slice(0, 120)}）`,
            recommendation: '请查看当前进度并确认是否继续自动巡检',
            options: [
              { id: 'resume', label: '确认并恢复巡检', consequence: '重置进展熔断计数并恢复定时巡检' },
              { id: 'pause', label: '保持暂停，稍后人工处理', consequence: '暂停定时巡检直到人工继续指令' },
            ],
            riskType: 'normal',
          });
        }
        this.db
          .prepare(
            `UPDATE loop_jobs SET run_count = ?, status = ?, next_run_at = ?, last_run_at = ?, last_error = ?, updated_at = ? WHERE id = ?`
          )
          .run(nextCount, nextStatus, nextRunAt, Date.now(), roundErrMsg, Date.now(), job.id);
      } finally {
        this.runningJobIds.delete(job.id);
        const updatedRow = this.db
          .prepare('SELECT * FROM loop_jobs WHERE id = ?')
          .get(job.id) as Record<string, unknown> | undefined;
        if (updatedRow) {
          const updated = mapLoopJobRow(updatedRow);
          this.broadcast?.({
            type: 'loop:updated',
            payload: { projectId: updated.projectId, sessionId: updated.sessionId, loopJob: updated },
          });
        }
      }
    }
  }
}
