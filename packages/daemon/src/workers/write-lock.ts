import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { WorktreeLeaseInfo } from '@coveworker/shared';
import type { DbHandle } from '../db/database.js';

interface LeaseOptions {
  ttlMs?: number;
  renewIntervalMs?: number;
}

interface LeaseHolder {
  holderRunId?: string;
  holderPeerId?: string;
}

export class PersistentWorktreeLeaseManager {
  readonly ttlMs: number;
  readonly renewIntervalMs: number;

  constructor(private readonly db: DbHandle, options: LeaseOptions = {}) {
    this.ttlMs = options.ttlMs ?? 60_000;
    this.renewIntervalMs = options.renewIntervalMs ?? 15_000;
  }

  acquireLease(
    worktreeId: string,
    holderRunId: string,
    holderPeerId = 'local'
  ): WorktreeLeaseInfo | null {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const now = Date.now();
      const current = this.getLease(worktreeId, now);
      if (current && current.holderRunId !== holderRunId) {
        this.db.exec('COMMIT');
        return null;
      }

      // Keep the sequence across releases so a stale token can never be reused.
      this.db
        .prepare(
          `INSERT INTO worktree_lease_seq (worktree_id, last_token) VALUES (?, 1)
           ON CONFLICT(worktree_id) DO UPDATE SET last_token = worktree_lease_seq.last_token + 1`
        )
        .run(worktreeId);
      const sequence = this.db
        .prepare('SELECT last_token FROM worktree_lease_seq WHERE worktree_id = ?')
        .get(worktreeId) as { last_token: number };
      const fencingToken = Number(sequence.last_token);
      const expiresAt = now + this.ttlMs;
      this.db
        .prepare(
          `INSERT INTO worktree_leases
             (worktree_id, holder_run_id, holder_peer_id, fencing_token, expires_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(worktree_id) DO UPDATE SET
             holder_run_id = excluded.holder_run_id, holder_peer_id = excluded.holder_peer_id,
             fencing_token = excluded.fencing_token, expires_at = excluded.expires_at,
             updated_at = excluded.updated_at`
        )
        .run(worktreeId, holderRunId, holderPeerId, fencingToken, expiresAt, now);
      this.db.exec('COMMIT');
      return { worktreeId, holderRunId, holderPeerId, fencingToken, expiresAt, updatedAt: now };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  renewLease(worktreeId: string, holderRunId: string, fencingToken: number): boolean {
    const now = Date.now();
    const res = this.db
      .prepare(
        `UPDATE worktree_leases SET expires_at = ?, updated_at = ?
         WHERE worktree_id = ? AND holder_run_id = ? AND fencing_token = ? AND expires_at > ?`
      )
      .run(now + this.ttlMs, now, worktreeId, holderRunId, fencingToken, now);
    return Number(res.changes) === 1;
  }

  releaseLease(worktreeId: string, fencingToken?: number): boolean {
    const sql = 'DELETE FROM worktree_leases WHERE worktree_id = ?';
    const res = fencingToken === undefined
      ? this.db.prepare(sql).run(worktreeId)
      : this.db.prepare(sql + ' AND fencing_token = ?').run(worktreeId, fencingToken);
    return Number(res.changes) === 1;
  }

  verifyFencingToken(worktreeId: string, fencingToken: number, now = Date.now()): boolean {
    return !!this.db
      .prepare(
        'SELECT 1 FROM worktree_leases WHERE worktree_id = ? AND fencing_token = ? AND expires_at > ?'
      )
      .get(worktreeId, fencingToken, now);
  }

  getLease(worktreeId: string, now = Date.now()): WorktreeLeaseInfo | null {
    const row = this.db
      .prepare(
        `SELECT worktree_id AS worktreeId, holder_run_id AS holderRunId, holder_peer_id AS holderPeerId,
                fencing_token AS fencingToken, expires_at AS expiresAt, updated_at AS updatedAt
         FROM worktree_leases WHERE worktree_id = ? AND expires_at > ?`
      )
      .get(worktreeId, now) as WorktreeLeaseInfo | undefined;
    return row ? { ...row } : null;
  }

  isLocked(worktreeId: string, now = Date.now()): boolean {
    return this.getLease(worktreeId, now) !== null;
  }
}

// better-sqlite3 exposes a symbolic code, node:sqlite exposes the SQLite error number.
function isSqliteBusy(error: unknown): boolean {
  return error instanceof Error &&
    (('code' in error && error.code === 'SQLITE_BUSY') || ('errcode' in error && error.errcode === 5));
}

/** Per-worktree FIFO queue, optionally backed by a cross-process SQLite lease. */
export class WorktreeWriteLock {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly leases: PersistentWorktreeLeaseManager | null;

  constructor(db?: DbHandle, options?: LeaseOptions) {
    this.leases = db ? new PersistentWorktreeLeaseManager(db, options) : null;
  }

  getLeaseManager(): PersistentWorktreeLeaseManager | null {
    return this.leases;
  }

  isLocked(key: string): boolean {
    return this.tails.has(key) || (this.leases?.isLocked(key) ?? false);
  }

  private async waitForLease(
    manager: PersistentWorktreeLeaseManager,
    key: string,
    meta: LeaseHolder
  ): Promise<WorktreeLeaseInfo> {
    const runId = meta.holderRunId ?? randomUUID();
    const deadline = Date.now() + manager.ttlMs + 5_000;
    for (;;) {
      let pollMs = 50;
      try {
        // Poll with reads while another writer holds the lease. Acquisition rechecks atomically.
        const current = manager.getLease(key);
        if (current && current.holderRunId !== runId) {
          pollMs = Math.min(pollMs, current.expiresAt - Date.now());
        } else {
          const lease = manager.acquireLease(key, runId, meta.holderPeerId);
          if (lease) return lease;
        }
      } catch (error) {
        if (!isSqliteBusy(error)) throw error;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Timed out waiting for worktree lease: ${key}`);
      await delay(Math.min(pollMs, remaining));
    }
  }

  async acquireWithContext(
    key: string,
    meta: LeaseHolder = {}
  ): Promise<{ release: () => void; context: { key: string; holderRunId: string; fencingToken: number; signal: AbortSignal } | null }> {
    const prev = this.tails.get(key);
    let releaseCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    this.tails.set(key, current);
    await prev;

    const manager = this.leases;
    let token: number | undefined;
    let heartbeat: NodeJS.Timeout | undefined;
    let released = false;
    const leaseAbort = new AbortController();
    const release = () => {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      try {
        if (token !== undefined) manager?.releaseLease(key, token);
      } finally {
        if (this.tails.get(key) === current) this.tails.delete(key);
        releaseCurrent();
      }
    };

    if (manager) {
      try {
        const lease = await this.waitForLease(manager, key, meta);
        token = lease.fencingToken;
        heartbeat = setInterval(() => {
          try {
            if (manager.renewLease(key, lease.holderRunId, lease.fencingToken)) return;
            clearInterval(heartbeat);
            console.warn(`Lost worktree lease: ${key}`);
            leaseAbort.abort(new Error(`Lost worktree lease: ${key}`));
          } catch (error) {
            // Transient contention can be retried on the next heartbeat.
            if (!isSqliteBusy(error)) console.warn(`Failed to renew worktree lease: ${key}`, error);
          }
        }, manager.renewIntervalMs).unref();
        return {
          release,
          context: {
            key,
            holderRunId: lease.holderRunId,
            fencingToken: lease.fencingToken,
            signal: leaseAbort.signal,
          },
        };
      } catch (error) {
        release();
        throw error;
      }
    }
    return { release, context: null };
  }

  async acquire(key: string, meta: LeaseHolder = {}): Promise<() => void> {
    const { release } = await this.acquireWithContext(key, meta);
    return release;
  }

  async withLock<T>(
    key: string,
    fn: (lease: { key: string; holderRunId: string; fencingToken: number; signal: AbortSignal } | null) => Promise<T>,
    meta: LeaseHolder = {}
  ): Promise<T> {
    const { release, context } = await this.acquireWithContext(key, meta);
    try {
      return await fn(context);
    } finally {
      release();
    }
  }
}
