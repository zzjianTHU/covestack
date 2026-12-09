import type { DbHandle } from '../db/database.js';

// The same predicate is evaluated again when the CLI slot becomes available.
// A queued wave remains not_started and can be rediscovered after a restart.
const openGate = (goal: string) => `
  CASE WHEN json_valid(${goal}.checkpoints) THEN json_type(${goal}.checkpoints) = 'array' ELSE 0 END
  AND NOT EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(${goal}.checkpoints) THEN ${goal}.checkpoints ELSE '[]' END) cp
    WHERE CASE WHEN cp.type = 'object' THEN json_extract(cp.value, '$.status') = 'blocked' OR
      (json_extract(cp.value, '$.gateType') = 'human_decision'
        AND json_extract(cp.value, '$.status') IS NOT 'passed') ELSE 1 END)
  AND NOT EXISTS (SELECT 1 FROM decisions d WHERE d.goal_id = ${goal}.id AND d.status = 'pending')`;

const parentsAccepted = `NOT EXISTS (
    SELECT 1 FROM goal_dependencies e JOIN goals parent ON parent.id = e.from_goal_id
    WHERE e.to_goal_id = g.id AND e.kind = 'blocks'
      AND (parent.status != 'done' OR CASE WHEN json_valid(parent.stale_stages) THEN json_type(parent.stale_stages) != 'array' OR json_array_length(parent.stale_stages) > 0 ELSE 1 END
        OR NOT (${openGate('parent')})))`;

export function assertWaveParentsAccepted(db: DbHandle, id: string): void {
  if (db.prepare(`SELECT 1 FROM goals g WHERE g.id = ? AND NOT (${parentsAccepted})`).get(id)) {
    throw new Error('前置任务尚未完成验收');
  }
}

const eligible = `g.status = 'not_started' AND ${openGate('g')} AND ${parentsAccepted}
  AND EXISTS (SELECT 1 FROM goal_dependencies e WHERE e.to_goal_id = g.id AND e.kind = 'blocks')`;

type Candidate = { id: string; project_id: string; title: string; description: string };

export class WaveRunner {
  private timer?: NodeJS.Timeout;
  private readonly pending = new Map<string, Promise<void>>();
  private stopped = false;
  private wake?: NodeJS.Immediate;

  constructor(
    private readonly db: DbHandle,
    private readonly dispatch: (id: string, prompt: string, admit: () => void) => Promise<{
      status: string; error?: string;
    }>,
    private readonly changed: (projectId: string) => void,
    private readonly report: (projectId: string, message: string) => void,
    private readonly maxPending = 6
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), 5000);
    this.timer.unref();
    this.tick();
  }

  requestTick(): void {
    if (this.stopped || this.wake) return;
    this.wake = setImmediate(() => {
      this.wake = undefined;
      this.tick();
    });
    this.wake.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    if (this.wake) clearImmediate(this.wake);
    await Promise.all(this.pending.values());
  }

  tick(): void {
    if (this.stopped || this.pending.size >= this.maxPending) return;
    const ready = this.db.prepare(`SELECT g.id, g.project_id, g.title, g.description FROM goals g
      WHERE ${eligible} AND g.active_run_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.goal_id = g.id AND s.status IN ('running', 'stalled'))
      ORDER BY g.priority, g.sort_order, g.created_at, g.id LIMIT ?`).all(this.maxPending - this.pending.size) as Candidate[];
    for (const goal of ready) {
      if (this.pending.has(goal.id)) continue;
      this.pending.set(goal.id, this.launch(goal).finally(() => {
        this.pending.delete(goal.id);
        this.requestTick();
      }));
    }
  }

  private async launch(goal: Candidate): Promise<void> {
    let deferred = false;
    const admit = () => {
      if (this.stopped || !this.db.prepare(`UPDATE goals AS g SET status = 'developing', updated_at = ?
        WHERE g.id = ? AND ${eligible}`).run(Date.now(), goal.id).changes) {
        deferred = true;
        throw new Error('Aborted: wave dependencies or approval changed');
      }
      this.changed(goal.project_id);
    };
    try {
      const result = await this.dispatch(goal.id, `前置任务已验收，请开始「${goal.title}」。\n${goal.description}`, admit);
      if (result.status === 'failed') throw new Error(result.error || '派发失败');
    } catch (error) {
      if (this.stopped || deferred) return;
      const updated = this.db.prepare(`UPDATE goals SET status = 'needs_decision', updated_at = ?
        WHERE id = ? AND status IN ('not_started', 'developing')`).run(Date.now(), goal.id);
      if (updated.changes) {
        this.report(goal.project_id, `「${goal.title}」自动派发中断：${String(error).slice(0, 240)}`);
        this.changed(goal.project_id);
      }
    }
  }
}
