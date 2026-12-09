import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { WorktreeDiff, WorktreeRecord } from '@coveworker/shared';
import { buildEnrichedEnv } from '../config.js';
import { mapWorktreeRow, type DbHandle } from '../db/database.js';

import { findWorktreeCollisions } from './worktree-maintenance.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', args, {
    cwd,
    env: buildEnrichedEnv(),
    maxBuffer: 10 * 1024 * 1024,
  });
}

export async function isGitRepo(repoPath: string): Promise<boolean> {
  if (!fs.existsSync(repoPath)) return false;
  try {
    const { stdout } = await runGit(repoPath, ['rev-parse', '--is-inside-work-tree']);
    return stdout.trim() === 'true';
  } catch {
    return false;
  }
}

export async function hasHeadCommit(repoPath: string): Promise<boolean> {
  try {
    await runGit(repoPath, ['rev-parse', '--verify', 'HEAD']);
    return true;
  } catch {
    return false;
  }
}

export async function getCurrentBranch(repoPath: string): Promise<string> {
  try {
    const { stdout } = await runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    return stdout.trim() || 'main';
  } catch {
    return 'main';
  }
}

export async function getGitRemoteUrl(
  repoPath: string,
  preferredRemote = 'origin'
): Promise<{ remoteName: string; remoteUrl: string } | null> {
  if (!(await isGitRepo(repoPath))) return null;
  try {
    const { stdout } = await runGit(repoPath, ['remote', 'get-url', preferredRemote]);
    const url = stdout.trim();
    if (url) return { remoteName: preferredRemote, remoteUrl: url };
  } catch {
    // fallback to first available remote
  }
  try {
    const { stdout } = await runGit(repoPath, ['remote']);
    const first = stdout
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean);
    if (!first) return null;
    const { stdout: urlOut } = await runGit(repoPath, ['remote', 'get-url', first]);
    const url = urlOut.trim();
    return url ? { remoteName: first, remoteUrl: url } : null;
  } catch {
    return null;
  }
}

export async function commitWorktreeChangesIfDirty(
  worktreePath: string,
  commitMessage: string
): Promise<boolean> {
  const { stdout: wtStatus } = await runGit(worktreePath, ['status', '--porcelain']);
  if (!wtStatus.trim()) return false;
  await runGit(worktreePath, ['add', '-A']);
  await runGit(worktreePath, [
    '-c',
    'user.name=CoveWorker',
    '-c',
    'user.email=cove@local',
    'commit',
    '-m',
    commitMessage,
  ]);
  return true;
}

const MAX_WORKSPACE_DIFF_CHARS = 48_000;

function formatUntrackedFilesDiff(rootDir: string, untrackedFiles: string[]): string {
  if (untrackedFiles.length === 0) return '';
  let out = `\n# 未跟踪新文件:\n`;
  for (const rel of untrackedFiles) {
    out += `+++ b/${rel}\n`;
    try {
      const abs = path.join(rootDir, rel);
      const stat = fs.statSync(abs);
      if (stat.isFile() && stat.size <= 32_768) {
        const buf = fs.readFileSync(abs);
        // Skip binary files containing NUL bytes
        if (!buf.includes(0)) {
          const lines = buf.toString('utf8').split('\n');
          for (const line of lines) {
            out += `+${line}\n`;
          }
          continue;
        }
      }
    } catch {
      // Fallback to filename entry if unreadable
    }
    out += `+ ${rel}\n`;
  }
  return out;
}

export async function collectRepoWorkspaceDiff(repoPath: string): Promise<string> {
  if (!(await isGitRepo(repoPath))) return '';
  let diffOut = '';
  try {
    if (await hasHeadCommit(repoPath)) {
      const res = await runGit(repoPath, ['diff', 'HEAD']);
      diffOut = res.stdout;
    } else {
      const res = await runGit(repoPath, ['diff', '--cached']);
      diffOut = res.stdout;
    }
  } catch {
    diffOut = '';
  }

  let untrackedFiles: string[] = [];
  try {
    const { stdout: untrackedOut } = await runGit(repoPath, [
      'ls-files',
      '--others',
      '--exclude-standard',
    ]);
    untrackedFiles = untrackedOut.split('\n').filter((f) => f.trim().length > 0);
  } catch {
    untrackedFiles = [];
  }

  const fullDiff = diffOut + formatUntrackedFilesDiff(repoPath, untrackedFiles);
  return fullDiff.length > MAX_WORKSPACE_DIFF_CHARS
    ? fullDiff.slice(0, MAX_WORKSPACE_DIFF_CHARS) + '\n\n... [Diff 已截断]'
    : fullDiff;
}

export async function listGitWorktreePaths(repoPath: string): Promise<string[]> {
  try {
    const { stdout } = await runGit(repoPath, ['worktree', 'list', '--porcelain']);
    const paths: string[] = [];
    for (const line of stdout.split('\n')) {
      if (line.startsWith('worktree ')) {
        paths.push(line.slice('worktree '.length).trim());
      }
    }
    return paths;
  } catch {
    return [];
  }
}

function sanitizeSegment(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'task';
}

export interface CreateWorktreeInput {
  db: DbHandle;
  worktreeRoot: string;
  projectId: string;
  repoPath: string;
  goalId?: string | null;
  branchName?: string;
  baseBranch?: string;
}

export async function createWorktree(input: CreateWorktreeInput): Promise<WorktreeRecord> {
  const { db, worktreeRoot, projectId, repoPath, goalId } = input;
  if (!(await isGitRepo(repoPath))) {
    throw new Error(`目录不是有效的 Git 仓库: ${repoPath}`);
  }
  if (!(await hasHeadCommit(repoPath))) {
    throw new Error(`Git 仓库尚无初始提交（HEAD），请先完成首次 commit 后再派发隔离工作树`);
  }

  const baseBranch = input.baseBranch || (await getCurrentBranch(repoPath));
  const id = `wt-${randomUUID().slice(0, 8)}`;
  const rawBranch = input.branchName || `cove/${sanitizeSegment(goalId || id)}-${id.slice(3, 7)}`;
  const destDir = path.join(worktreeRoot, projectId, sanitizeSegment(rawBranch));

  fs.mkdirSync(path.dirname(destDir), { recursive: true });

  await runGit(repoPath, ['worktree', 'add', '-b', rawBranch, destDir, baseBranch]);

  // Bootstrap gitignored local environment files (Crystal / Vibe Kanban pattern) so isolated
  // worktree tests/scripts inherit .env* / .secrets without dirtying git status or diffs.
  for (const envEntry of ['.env', '.env.local', '.env.development.local', '.env.test.local', '.secrets']) {
    const srcEnv = path.join(repoPath, envEntry);
    const dstEnv = path.join(destDir, envEntry);
    if (!fs.existsSync(srcEnv) || fs.existsSync(dstEnv)) continue;
    try {
      await runGit(repoPath, ['check-ignore', '-q', envEntry]);
      fs.symlinkSync(srcEnv, dstEnv);
    } catch {
      // Only link when explicitly gitignored in repoPath so worktree git status stays clean
    }
  }

  const now = Date.now();
  db.prepare(`
    INSERT INTO worktrees (id, project_id, goal_id, branch_name, path, base_branch, status, created_at, base_commit_sha)
    VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
  `).run(id, projectId, goalId ?? null, rawBranch, destDir, baseBranch, now, (await runGit(destDir, ['rev-parse', 'HEAD'])).stdout.trim());

  if (goalId) {
    db.prepare('UPDATE goals SET worktree_id = ?, updated_at = ? WHERE id = ?').run(id, now, goalId);
  }

  const row = db.prepare('SELECT * FROM worktrees WHERE id = ?').get(id) as Record<string, unknown>;
  return mapWorktreeRow(row);
}

export async function getWorktreeDiff(worktree: WorktreeRecord): Promise<WorktreeDiff> {
  if (!fs.existsSync(worktree.path)) {
    return {
      worktreeId: worktree.id,
      branchName: worktree.branchName,
      filesChanged: 0,
      insertions: 0,
      deletions: 0,
      statusText: '工作树目录已清理',
      diffText: '',
      truncated: false,
    };
  }

  const { stdout: statusOut } = await runGit(worktree.path, ['status', '--short']);
  let diffBase = 'HEAD';
  if (worktree.baseBranch) {
    try {
      await runGit(worktree.path, ['rev-parse', '--verify', worktree.baseBranch]);
      diffBase = worktree.baseBranch;
    } catch {
      diffBase = 'HEAD';
    }
  }
  const { stdout: numstatOut } = await runGit(worktree.path, ['diff', diffBase, '--numstat']);
  const { stdout: diffOut } = await runGit(worktree.path, ['diff', diffBase]);
  const { stdout: untrackedOut } = await runGit(worktree.path, [
    'ls-files',
    '--others',
    '--exclude-standard',
  ]);

  let insertions = 0;
  let deletions = 0;
  let filesChanged = 0;
  for (const line of numstatOut.split('\n')) {
    if (!line.trim()) continue;
    const [ins, del] = line.split('\t');
    filesChanged += 1;
    insertions += Number(ins) || 0;
    deletions += Number(del) || 0;
  }

  const untrackedFiles = untrackedOut.split('\n').filter((f) => f.trim().length > 0);
  filesChanged += untrackedFiles.length;

  const fullDiff = diffOut + formatUntrackedFilesDiff(worktree.path, untrackedFiles);
  const truncated = fullDiff.length > MAX_WORKSPACE_DIFF_CHARS;

  return {
    worktreeId: worktree.id,
    branchName: worktree.branchName,
    filesChanged,
    insertions,
    deletions,
    statusText: statusOut.trim() || '工作区干净（暂无未提交变更）',
    diffText: truncated ? fullDiff.slice(0, MAX_WORKSPACE_DIFF_CHARS) + '\n\n... [Diff 已截断]' : fullDiff,
    truncated,
  };
}

export interface CleanupWorktreeOptions {
  db: DbHandle;
  snapshotRoot: string;
  worktreeId: string;
  repoPath: string;
  deleteBranch?: boolean;
  reason?: string;
}

export async function archiveAndRemoveWorktree(
  opts: CleanupWorktreeOptions
): Promise<WorktreeRecord> {
  const row = opts.db
    .prepare('SELECT * FROM worktrees WHERE id = ?')
    .get(opts.worktreeId) as Record<string, unknown> | undefined;
  if (!row) {
    throw new Error(`Worktree not found: ${opts.worktreeId}`);
  }
  const wt = mapWorktreeRow(row);

  let snapshotPath = wt.snapshotPath ?? null;
  if (fs.existsSync(wt.path)) {
    const diff = await getWorktreeDiff(wt);
    fs.mkdirSync(opts.snapshotRoot, { recursive: true });
    snapshotPath = path.join(opts.snapshotRoot, `${wt.id}.diff`);
    const header = [
      `# CoveWorker Worktree Snapshot`,
      `# Branch: ${wt.branchName} (base: ${wt.baseBranch})`,
      `# Reason: ${opts.reason || 'cleanup'}`,
      `# Timestamp: ${new Date().toISOString()}`,
      '',
      diff.statusText,
      '',
      diff.diffText,
    ].join('\n');
    fs.writeFileSync(snapshotPath, header, 'utf8');

    try {
      await runGit(opts.repoPath, ['worktree', 'remove', '--force', wt.path]);
    } catch {
      fs.rmSync(wt.path, { recursive: true, force: true });
    }
  }

  try {
    await runGit(opts.repoPath, ['worktree', 'prune']);
  } catch {
    // ignore prune failures if repo was moved
  }

  if (opts.deleteBranch) {
    try {
      await runGit(opts.repoPath, ['branch', '-D', wt.branchName]);
    } catch {
      // branch may already be merged/deleted
    }
  }

  const now = Date.now();
  opts.db
    .prepare(
      `UPDATE worktrees SET status = 'removed', snapshot_path = ?, cleaned_at = ? WHERE id = ?`
    )
    .run(snapshotPath, now, wt.id);

  const updated = opts.db
    .prepare('SELECT * FROM worktrees WHERE id = ?')
    .get(wt.id) as Record<string, unknown>;
  return mapWorktreeRow(updated);
}

export async function pruneOrphanWorktrees(repoPath: string): Promise<void> {
  if (await isGitRepo(repoPath)) {
    await runGit(repoPath, ['worktree', 'prune']);
  }
}

export interface MergeWorktreeOptions {
  db: DbHandle;
  snapshotRoot: string;
  worktreeId: string;
  repoPath: string;
  commitMessage?: string;
  autoStash?: boolean;
}

export interface MergeWorktreeResult {
  worktree: WorktreeRecord;
  mergedBranch: string;
  targetBranch: string;
  commitSha: string;
  autoStashed?: boolean;
  stashRestored?: boolean;
}

export async function mergeWorktreeToLocal(
  opts: MergeWorktreeOptions
): Promise<MergeWorktreeResult> {
  const row = opts.db
    .prepare('SELECT * FROM worktrees WHERE id = ?')
    .get(opts.worktreeId) as Record<string, unknown> | undefined;
  if (!row) {
    throw new Error(`Worktree not found: ${opts.worktreeId}`);
  }
  const wt = mapWorktreeRow(row);
  if (wt.status !== 'active' || !fs.existsSync(wt.path)) {
    throw new Error('工作树已归档或目录不存在，无法合并');
  }

  const collisions = await findWorktreeCollisions(opts.db, wt.projectId, wt.id);
  if (collisions.length) {
    throw new Error('工作树文件重叠，请先协调改动：' + collisions.slice(0, 10).map(c => c.file).join('、'));
  }


  // Fast-path: if the isolated worktree itself is 100% clean AND at the exact same commit as target HEAD
  // (e.g. a pure MCP / Genie configuration task with zero repository file edits), archive it cleanly
  // without blocking on unrelated uncommitted changes in the host checkout.
  const wtDirty = await runGit(wt.path, ['status', '--porcelain']);
  if (!wtDirty.stdout.trim()) {
    const [wtHead, hostHead, targetBranch] = await Promise.all([
      runGit(wt.path, ['rev-parse', 'HEAD']),
      runGit(opts.repoPath, ['rev-parse', 'HEAD']),
      getCurrentBranch(opts.repoPath),
    ]);
    if (wtHead.stdout.trim() === hostHead.stdout.trim()) {
      const shortSha = hostHead.stdout.trim().slice(0, 7);
      const cleaned = await archiveAndRemoveWorktree({
        db: opts.db,
        snapshotRoot: opts.snapshotRoot,
        worktreeId: wt.id,
        repoPath: opts.repoPath,
        deleteBranch: true,
        reason: 'no-op-clean-worktree',
      });
      const now = Date.now();
      opts.db
        .prepare('UPDATE goals SET worktree_id = NULL, updated_at = ? WHERE worktree_id = ?')
        .run(now, wt.id);
      opts.db
        .prepare('UPDATE sessions SET worktree_id = NULL, updated_at = ? WHERE worktree_id = ?')
        .run(now, wt.id);
      return {
        worktree: cleaned,
        mergedBranch: wt.branchName,
        targetBranch,
        commitSha: shortSha,
      };
    }
  }

  const hostStatus = await runGit(opts.repoPath, ['status', '--porcelain', '--untracked-files=no']);
  const hostDirty = Boolean(hostStatus.stdout.trim());
  if (hostDirty && !opts.autoStash) {
    throw new Error('主工作区存在未提交改动，为防止污染本地现场已拒绝直接合并，请先提交/暂存主目录改动或改用创建 PR');
  }

  let stashed = false;
  if (hostDirty && opts.autoStash) {
    const stashMsg = `cove-merge-autostash-${wt.id}-${Date.now()}`;
    const beforeRef = (await runGit(opts.repoPath, ['rev-parse', '-q', '--verify', 'refs/stash']).catch(() => ({ stdout: '' }))).stdout.trim();
    await runGit(opts.repoPath, ['stash', 'push', '-m', stashMsg]);
    const afterRef = (await runGit(opts.repoPath, ['rev-parse', '-q', '--verify', 'refs/stash']).catch(() => ({ stdout: '' }))).stdout.trim();
    stashed = Boolean(afterRef && afterRef !== beforeRef);
  }

  // Commit any dirty changes inside the isolated worktree first
  await commitWorktreeChangesIfDirty(
    wt.path,
    opts.commitMessage || `chore(cove): checkpoint ${wt.branchName}`
  );

  const targetBranch = await getCurrentBranch(opts.repoPath);
  try {
    await runGit(opts.repoPath, [
      '-c',
      'user.name=CoveWorker',
      '-c',
      'user.email=cove@local',
      'merge',
      '--no-ff',
      wt.branchName,
      '-m',
      opts.commitMessage || `Merge ${wt.branchName} into ${targetBranch}`,
    ]);
  } catch (err) {
    try {
      await runGit(opts.repoPath, ['merge', '--abort']);
    } catch {
      // ignore if merge hadn't started
    }
    if (stashed) {
      await runGit(opts.repoPath, ['stash', 'pop']).catch(() => {});
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Worktree 合并至本地分支「${targetBranch}」失败或存在冲突，已安全回滚：${detail}`);
  }

  let stashRestored = false;
  if (stashed) {
    try {
      await runGit(opts.repoPath, ['stash', 'pop']);
      stashRestored = true;
    } catch {
      // Keep stash entry safe in git stash list if pop conflicts with newly merged code
      await runGit(opts.repoPath, ['checkout', '--', '.']).catch(() => {});
      stashRestored = false;
    }
  }

  const { stdout: shaOut } = await runGit(opts.repoPath, ['rev-parse', '--short', 'HEAD']);
  const cleaned = await archiveAndRemoveWorktree({
    db: opts.db,
    snapshotRoot: opts.snapshotRoot,
    worktreeId: wt.id,
    repoPath: opts.repoPath,
    deleteBranch: true,
    reason: 'merged-to-local',
  });

  const now = Date.now();
  opts.db
    .prepare('UPDATE goals SET worktree_id = NULL, updated_at = ? WHERE worktree_id = ?')
    .run(now, wt.id);
  opts.db
    .prepare('UPDATE sessions SET worktree_id = NULL, updated_at = ? WHERE worktree_id = ?')
    .run(now, wt.id);

  return {
    worktree: cleaned,
    mergedBranch: wt.branchName,
    targetBranch,
    commitSha: shaOut.trim(),
    ...(stashed ? { autoStashed: true, stashRestored } : {}),
  };
}
