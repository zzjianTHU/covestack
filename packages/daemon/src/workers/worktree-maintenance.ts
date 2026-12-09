import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { WorktreeCollision, WorktreeRecord } from '@coveworker/shared';
import { mapWorktreeRow, type DbHandle } from '../db/database.js';
import type { WorktreeWriteLock } from './write-lock.js';

const exec = promisify(execFile);
const git = async (cwd: string, args: string[]) =>
  (await exec('git', args, { cwd, maxBuffer: 16 * 1024 * 1024, timeout: 15_000 })).stdout;

async function changedPaths(wt: WorktreeRecord): Promise<Set<string>> {
  // Use a merge base so unrelated upstream commits do not appear as local edits.
  const base = (await git(wt.path, ['merge-base', 'HEAD', 'refs/heads/' + wt.baseBranch])).trim();
  const outputs = await Promise.all([
    git(wt.path, ['diff', '--no-renames', '--name-only', '-z', base, 'HEAD', '--']),
    git(wt.path, ['diff', '--no-renames', '--name-only', '-z', '--cached', 'HEAD', '--']),
    git(wt.path, ['diff', '--no-renames', '--name-only', '-z', '--']),
    git(wt.path, ['ls-files', '-z', '--others', '--exclude-standard']),
  ]);
  return new Set(outputs.flatMap(output => output.split('\0').filter(Boolean)));
}

export async function findWorktreeCollisions(db: DbHandle, projectId: string, targetId?: string) {
  const trees = (db.prepare("SELECT * FROM worktrees WHERE project_id = ? AND exec_node_id IS NULL AND status = 'active' ORDER BY id")
    .all(projectId) as Record<string, unknown>[]).map(mapWorktreeRow).filter(wt => fs.existsSync(wt.path));
  const collisions: WorktreeCollision[] = [];
  if (trees.length < 2) return collisions;
  const files = new Map<string, string[]>();
  for (const wt of trees) {
    for (const file of await changedPaths(wt)) {
      const owners = files.get(file) ?? [];
      owners.push(wt.id);
      files.set(file, owners);
    }
  }
  for (const [file, worktreeIds] of files) {
    if (worktreeIds.length > 1 && (!targetId || worktreeIds.includes(targetId))) {
      collisions.push({ file, worktreeIds });
    }
  }
  return collisions.sort((a, b) => a.file.localeCompare(b.file));
}

// Anonymous sandboxes are eligible only if their commits are reachable from the base.
const unused = `w.exec_node_id IS NULL AND w.status IN ('active','archived')
  AND (w.status = 'archived' OR NOT EXISTS
    (SELECT 1 FROM goals g WHERE g.id = w.goal_id AND g.status != 'done'))
  AND NOT EXISTS (SELECT 1 FROM goals g WHERE g.worktree_id = w.id AND g.status != 'done')
  AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.worktree_id = w.id
    AND (s.archived = 0 OR s.status IN ('running','stalled')))
  AND NOT EXISTS (SELECT 1 FROM task_runs r WHERE r.worktree_id = w.id AND
    (r.status IN ('running','queued','stalled') OR r.finished_at > ?))`;

export async function collectUnusedTrees(db: DbHandle, projectId: string, repo: string,
  root: string, lock: WorktreeWriteLock, now = Date.now()): Promise<number> {
  const cutoff = now - 24 * 60 * 60 * 1000;
  const select = `SELECT w.* FROM worktrees w WHERE w.project_id = ? AND w.created_at < ? AND ${unused}`;
  const candidates = db.prepare(select).all(projectId, cutoff, cutoff) as Record<string, unknown>[];
  let count = 0;
  for (const row of candidates) {
    const wt = mapWorktreeRow(row);
    if (lock.isLocked('wt:' + wt.id)) continue;
    await lock.withLock('git-wt:' + projectId, async () => {
      if (!fs.existsSync(root)) return;
      const managed = path.join(fs.realpathSync(root), projectId);
      // Only ENOENT proves absence. Permission and mount errors must leave ownership intact.
      let actual: string;
      try { actual = fs.realpathSync(wt.path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        const missing = path.join(fs.realpathSync(path.dirname(wt.path)), path.basename(wt.path));
        if (path.dirname(missing) !== managed || path.dirname(managed) !== fs.realpathSync(root)) return;
        const registrations = await git(repo, ['worktree', 'list', '--porcelain', '-z']);
        if (!registrations.split('\0').includes('worktree ' + missing)
            && db.prepare(select + ' AND w.id = ?').get(projectId, cutoff, cutoff, wt.id)) {
          finishCollection(db, wt.id, now);
          count++;
        }
        return;
      }
      if (path.dirname(actual) !== managed || path.dirname(managed) !== fs.realpathSync(root)
        || actual === fs.realpathSync(repo) || !wt.branchName.startsWith('cove/')) return;
      if ((await git(actual, ['symbolic-ref', '-q', 'HEAD'])).trim() !== 'refs/heads/' + wt.branchName) return;
      const registrations = await git(repo, ['worktree', 'list', '--porcelain', '-z']);
      if (!registrations.split('\0').includes('worktree ' + actual)) return;
      // Preserve ignored local files too. Git's ordinary remove protects dirty/locked trees.
      if (await git(actual, ['status', '--porcelain', '--ignored', '--untracked-files=all'])) return;
      const owner = wt.goalId && db.prepare('SELECT status FROM goals WHERE id = ?').get(wt.goalId);
      if ((owner || !wt.goalId) && wt.status !== 'archived') {
        try { await git(actual, ['merge-base', '--is-ancestor', 'HEAD', 'refs/heads/' + wt.baseBranch]); }
        catch { return; }
      }
      if (lock.isLocked('wt:' + wt.id) || !db.prepare(select + ' AND w.id = ?').get(projectId, cutoff, cutoff, wt.id)) return;
      // Remove it from the reusable set before yielding to Git, and restore on failure.
      db.prepare("UPDATE worktrees SET status = 'archived' WHERE id = ?").run(wt.id);
      try { await git(repo, ['worktree', 'remove', actual]); }
      catch (error) {
        db.prepare("UPDATE worktrees SET status = ? WHERE id = ? AND status = 'archived'").run(wt.status, wt.id);
        throw error;
      }
      // Keep the branch, including all unique commits from abandoned tasks.
      finishCollection(db, wt.id, now);
      count++;
    }).catch(error => { console.warn('Worktree GC skipped', wt.id, String(error).slice(0, 200)); });
  }
  return count;
}

function finishCollection(db: DbHandle, id: string, now: number): void {
  db.exec('SAVEPOINT collect_worktree');
  try {
    db.prepare("UPDATE worktrees SET status = 'removed', cleaned_at = ? WHERE id = ?").run(now, id);
    db.prepare('UPDATE goals SET worktree_id = NULL WHERE worktree_id = ?').run(id);
    db.prepare('UPDATE sessions SET worktree_id = NULL WHERE worktree_id = ?').run(id);
    db.exec('RELEASE collect_worktree');
  } catch (error) {
    db.exec('ROLLBACK TO collect_worktree; RELEASE collect_worktree');
    throw error;
  }
}

export class WorktreeMaintenance {
  private timer?: NodeJS.Timeout;
  private current?: Promise<void>;
  private lastGc = 0;
  readonly collisions = new Map<string, WorktreeCollision[]>();

  constructor(private readonly db: DbHandle, private readonly root: string,
    private readonly lock: WorktreeWriteLock, private readonly changed: (project: string) => void) {}

  start(): void {
    this.timer = setInterval(() => this.refresh(), 30_000);
    this.timer.unref();
    void this.refresh();
  }

  async stop(): Promise<void> { clearInterval(this.timer); await this.current; }

  refresh(): Promise<void> {
    return this.current ??= this.scan().finally(() => { this.current = undefined; });
  }

  private async scan(): Promise<void> {
    const projects = this.db.prepare(`SELECT id, repo_path, json_extract(delivery_profile, '$.autoCleanupWorktree') AS cleanup FROM projects`).all() as Array<{id: string; repo_path: string; cleanup: number | null}>;
    const gc = Date.now() - this.lastGc >= 60 * 60 * 1000;
    if (gc) this.lastGc = Date.now();
    for (const project of projects) {
      try {
        const removed = gc && project.cleanup !== 0 && await collectUnusedTrees(this.db, project.id, project.repo_path, this.root, this.lock);
        const warnings = await findWorktreeCollisions(this.db, project.id);
        const changed = JSON.stringify(warnings) !== JSON.stringify(this.collisions.get(project.id) ?? []);
        this.collisions.set(project.id, warnings);
        if (removed || changed) this.changed(project.id);
      } catch (error) {
        console.warn('Worktree preflight unavailable', project.id, String(error).slice(0, 200));
      }
    }
  }
}
