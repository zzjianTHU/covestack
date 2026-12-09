import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDaemonRuntime } from '../src/api/server.js';
import { getDaemonPaths } from '../src/config.js';
import { createDatabase, type DbHandle } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { createGoalDependency } from '../src/orchestrator/dependencies.js';
import { WaveRunner } from '../src/orchestrator/wave-runner.js';
import { CliPool } from '../src/workers/cli-pool.js';
import { createWorktree, mergeWorktreeToLocal } from '../src/workers/worktree.js';
import { collectUnusedTrees, findWorktreeCollisions } from '../src/workers/worktree-maintenance.js';
import { WorktreeWriteLock } from '../src/workers/write-lock.js';

const project = 'proj-coveworker';
const dirs: string[] = [];
function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-wave-'));
  dirs.push(dir);
  return fs.realpathSync(dir);
}
function insertGoal(db: DbHandle, id: string, status = 'not_started') {
  db.prepare(`INSERT INTO goals(id,project_id,title,status,assigned_role_id,created_at,updated_at)
    VALUES (?,?,?,?, 'role-reviewer',0,0)`).run(id, project, id, status);
}
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('local CLI admission', () => {
  it('maintains FIFO across releases, cancellation and engine cooldown', async () => {
    vi.useFakeTimers();
    const pool = new CliPool(1);
    const signal = new AbortController().signal;
    const first = await pool.acquire('A', signal);
    const next = pool.acquire('A', signal);
    const controller = new AbortController();
    const rejected = expect(pool.acquire('B', controller.signal)).rejects.toThrow('Aborted');
    controller.abort();
    await rejected;
    const other = pool.acquire('B', signal);
    const last = pool.acquire('A', signal);
    pool.defer('A', 12_000);
    first();
    first();
    const releaseOther = await other;
    expect(pool.activeCount).toBe(1);
    releaseOther();
    await vi.advanceTimersByTimeAsync(11_999);
    expect(pool.activeCount).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    (await next)();
    (await last)();
    expect(pool.activeCount).toBe(0);
    expect(() => new CliPool(0)).toThrow();
  });
});

describe('wave dispatch through the daemon', () => {
  it('reconciles persisted dependencies on startup and pauses a failed dispatch without retrying', async () => {
    const filename = path.join(temp(), 'state.db');
    const seed = createDatabase(filename);
    seedDatabase(seed, { defaultRepoPath: '/unused' });
    insertGoal(seed, 'upstream', 'done');
    insertGoal(seed, 'downstream');
    createGoalDependency(seed, { projectId: project, fromGoalId: 'upstream', toGoalId: 'downstream' });
    seed.close();
    const db = createDatabase(filename);
    const report = vi.fn();
    const launch = vi.fn(async (_id: string, _prompt: string, admit: () => void) => {
      admit();
      return { status: 'failed', error: 'engine unavailable' };
    });
    const runner = new WaveRunner(db, launch, () => {}, report);
    try {
      runner.start();
      await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
      runner.tick();
      expect(launch).toHaveBeenCalledOnce();
      expect(db.prepare("SELECT status FROM goals WHERE id='downstream'").get()).toMatchObject({status:'needs_decision'});
    } finally { await runner.stop(); db.close(); }
  });

  it('returns a receipt to a running parent waiting for the last local slot', async () => {
    const root = temp();
    const runtime = createDaemonRuntime({
      paths: { ...getDaemonPaths(), dataDir: root, dbPath: ':memory:', worktreeRoot: root,
        snapshotRoot: root, mcpConfigRoot: root, localCliSlots: 1 },
      defaultRepoPath: root, skipInitialHealthCheck: true, seedDemoData: false,
    });
    const { db, pmo } = runtime;
    try {
      db.prepare("UPDATE roles SET primary_engine_id='mock', permission='read_only'").run();
      insertGoal(db, 'parent');
      insertGoal(db, 'child');
      const parent = await pmo.leadDispatch('parent', { prompt: 'parent', wait: false });
      await vi.waitFor(() => expect(db.prepare("SELECT id FROM task_runs WHERE goal_id='parent' AND status='running'").get()).toBeTruthy());
      const child = await pmo.leadDispatch('child', { prompt: 'child', parentSessionId: parent.overviewSessionId, wait: true });
      expect(child.status).toBe('running');
      expect(db.prepare("SELECT status FROM task_runs WHERE goal_id='child'").get()).toMatchObject({status: 'queued'});
      await vi.waitFor(() => expect(db.prepare("SELECT COUNT(*) AS n FROM task_runs WHERE goal_id IN ('parent','child') AND status='completed'").get())
        .toMatchObject({n:2}), {timeout:5000});
    } finally { await runtime.close(); }
  });

  it('joins accepted parents, rechecks human gates at admission, and dispatches once', async () => {
    const root = temp();
    const runtime = createDaemonRuntime({
      paths: { ...getDaemonPaths(), dataDir: root, dbPath: ':memory:', worktreeRoot: root,
        snapshotRoot: root, mcpConfigRoot: root, localCliSlots: 1 },
      defaultRepoPath: root, skipInitialHealthCheck: true, seedDemoData: false,
    });
    const { db, waveRunner, pmo } = runtime;
    const status = (id: string) => (db.prepare('SELECT status FROM goals WHERE id=?').get(id) as {status: string}).status;
    const count = (id: string, state: string) => (db.prepare(
      'SELECT count(*) AS n FROM task_runs WHERE goal_id=? AND status=?').get(id, state) as {n: number}).n;
    try {
      db.prepare("UPDATE roles SET primary_engine_id='mock', permission='read_only'").run();
      for (const id of ['A', 'B', 'C', 'D', 'E', 'root', 'related']) insertGoal(db, id);
      for (const [from, to] of [['A','C'], ['B','C'], ['A','D'], ['C','E']]) {
        createGoalDependency(db, { projectId: project, fromGoalId: from, toGoalId: to });
      }
      createGoalDependency(db, { projectId: project, fromGoalId: 'A', toGoalId: 'related', kind: 'relates' });
      await expect(pmo.leadDispatch('C', { prompt: 'start' })).rejects.toThrow('前置任务');
      db.prepare("UPDATE goals SET status='done' WHERE id='A'").run();
      waveRunner.tick();
      await vi.waitFor(() => expect(count('D', 'running')).toBe(1));
      expect(status('C')).toBe('not_started');
      db.prepare("UPDATE goals SET status='done' WHERE id='B'").run();
      waveRunner.tick();
      waveRunner.tick();
      await vi.waitFor(() => expect(count('C', 'queued')).toBe(1));
      db.prepare('UPDATE goals SET checkpoints=? WHERE id=?')
        .run(JSON.stringify([{ id: 'human', gateType: 'human_decision', status: 'pending' }]), 'C');
      await vi.waitFor(() => expect(count('C', 'cancelled')).toBe(1), { timeout: 5000 });
      expect(status('C')).toBe('not_started');
      db.prepare("UPDATE goals SET checkpoints='[]' WHERE id='C'").run();
      waveRunner.tick();
      await vi.waitFor(() => expect(count('C', 'completed')).toBe(1), { timeout: 5000 });
      expect(status('C')).toBe('developing');
      expect(status('E')).toBe('not_started');
      db.prepare("UPDATE goals SET status='done', stale_stages='[\"accept\"]' WHERE id='C'").run();
      waveRunner.tick();
      expect(status('E')).toBe('not_started');
      db.prepare("UPDATE goals SET stale_stages='[]' WHERE id='C'").run();
      waveRunner.tick();
      await vi.waitFor(() => expect(count('E', 'completed')).toBe(1), { timeout: 5000 });
      expect(status('related')).toBe('not_started');
      expect(status('root')).toBe('not_started');
      expect(count('D','completed')).toBe(1);
    } finally {
      await runtime.close();
    }
  });
});

describe('worktree preflight and collection', () => {
  it('warns on committed, staged and untracked overlaps before changing Git; collects only unused clean trees', async () => {
    const root = temp();
    const repo = path.join(root, 'repo');
    const worktreeRoot = path.join(root, 'worktrees');
    fs.mkdirSync(repo);
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'user.email', 'test@example.test');
    fs.writeFileSync(path.join(repo,'tracked'), 'initial');
    fs.writeFileSync(path.join(repo,'.gitignore'), 'ignored\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'base');
    const db = createDatabase(':memory:');
    seedDatabase(db, { defaultRepoPath: repo });
    try {
      insertGoal(db, 'one');
      insertGoal(db, 'two');
      const make = (goalId: string) => createWorktree({ db, worktreeRoot, projectId: project, repoPath: repo, goalId });
      const a = await make('one');
      const b = await make('two');
      for (const tree of [a,b]) {
        fs.writeFileSync(path.join(tree.path, 'tracked'), tree.id);
        fs.writeFileSync(path.join(tree.path, 'new\nfile'), tree.id);
      }
      git(a.path, 'commit', '-qam', 'change');
      git(b.path, 'add', 'tracked');
      const head = git(b.path, 'rev-parse', 'HEAD');
      expect((await findWorktreeCollisions(db, project)).map(c => c.file)).toEqual(['new\nfile','tracked']);
      await expect(mergeWorktreeToLocal({ db, worktreeId: b.id, repoPath: repo, snapshotRoot: root })).rejects.toThrow('重叠');
      expect(git(b.path, 'rev-parse', 'HEAD')).toBe(head);
      const lock = new WorktreeWriteLock();
      const gc = () => collectUnusedTrees(db, project, repo, worktreeRoot, lock);
      db.prepare('UPDATE worktrees SET created_at=0').run();
      db.prepare("UPDATE goals SET status='done'").run();
      expect(await gc()).toBe(0);
      git(b.path, 'restore', '--staged', '--worktree', 'tracked');
      fs.unlinkSync(path.join(b.path, 'new\nfile'));
      fs.writeFileSync(path.join(b.path, 'ignored'), 'keep local file');
      expect(await gc()).toBe(0);
      fs.unlinkSync(path.join(b.path, 'ignored'));
      const unlock = await lock.acquire('wt:' + b.id);
      expect(await gc()).toBe(0);
      unlock();
      expect(await gc()).toBe(1);
      expect(await gc()).toBe(0);
      expect(fs.existsSync(b.path)).toBe(false);
      expect(git(repo, 'rev-parse', 'refs/heads/' + b.branchName)).toBe(head);
      fs.unlinkSync(path.join(a.path, 'new\nfile'));
      expect(await gc()).toBe(0); // accepted but unmerged
      db.prepare("DELETE FROM goals WHERE id='one'").run();
      expect(await gc()).toBe(1);
      expect(git(repo, 'show', a.branchName + ':tracked')).toBe(a.id);
    } finally { db.close(); }
  });
});
