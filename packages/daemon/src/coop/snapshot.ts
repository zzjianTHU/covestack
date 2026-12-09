import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { EngineType, WorktreeDiff, WorktreeRecord } from '@coveworker/shared';
import { buildEnrichedEnv } from '../config.js';
import type { DbHandle } from '../db/database.js';
import {
  commitWorktreeChangesIfDirty,
  createWorktree,
  getGitRemoteUrl,
  getWorktreeDiff,
  hasHeadCommit,
  isGitRepo,
} from '../workers/worktree.js';

const execFileAsync = promisify(execFile);

const MAX_SINGLE_FILE_BYTES = 1024 * 1024; // 1 MB per source file
const MAX_TOTAL_SNAPSHOT_BYTES = 9 * 1024 * 1024; // 9 MB total archive

const SKIP_DIR_NAMES = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'target',
  '.next',
  '.turbo',
  '.cove-worktrees',
  '.secrets',
  '__pycache__',
  '.venv',
  'venv',
]);

function isSensitiveEnvFile(relPath: string): boolean {
  const base = path.posix.basename(relPath);
  if (!base.startsWith('.env')) return false;
  return !/^\.env\.(?:example|sample|template)$/i.test(base);
}

function toSafeRelativePosix(rawPath: string): string | null {
  const normalized = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('\0')) return null;
  const parts = normalized.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return null;
    if (SKIP_DIR_NAMES.has(part)) return null;
  }
  const joined = parts.join('/');
  if (isSensitiveEnvFile(joined)) return null;
  return joined;
}

async function runGitCmd(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', args, {
    cwd,
    env: buildEnrichedEnv(),
    maxBuffer: 12 * 1024 * 1024,
  });
}

export interface SnapshotFileEntry {
  path: string;
  contentBase64: string;
  mode: number;
}

export interface WorkspaceSnapshotArchive {
  baseCommitSha: string | null;
  remoteUrl: string | null;
  files: SnapshotFileEntry[];
  totalBytes: number;
}

export async function packWorkspaceSnapshot(repoPath: string): Promise<WorkspaceSnapshotArchive> {
  const root = fs.realpathSync(repoPath);
  let baseCommitSha: string | null = null;
  let remoteUrl: string | null = null;
  let candidateRelPaths: string[] = [];

  const gitAvailable = await isGitRepo(root);
  if (gitAvailable) {
    if (await hasHeadCommit(root)) {
      try {
        const { stdout } = await runGitCmd(root, ['rev-parse', 'HEAD']);
        baseCommitSha = stdout.trim() || null;
      } catch {
        baseCommitSha = null;
      }
    }
    const remote = await getGitRemoteUrl(root);
    remoteUrl = remote?.remoteUrl ?? null;

    try {
      const { stdout } = await runGitCmd(root, [
        'ls-files',
        '--cached',
        '--others',
        '--exclude-standard',
        '-z',
      ]);
      candidateRelPaths = stdout.split('\0').filter(Boolean);
    } catch {
      candidateRelPaths = [];
    }
  }

  if (candidateRelPaths.length === 0) {
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (SKIP_DIR_NAMES.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          candidateRelPaths.push(path.relative(root, full).split(path.sep).join('/'));
        }
      }
    };
    walk(root);
  }

  const files: SnapshotFileEntry[] = [];
  let totalBytes = 0;

  for (const rawRel of candidateRelPaths) {
    const safeRel = toSafeRelativePosix(rawRel);
    if (!safeRel) continue;
    const abs = path.join(root, ...safeRel.split('/'));
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(abs);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    if (stat.size > MAX_SINGLE_FILE_BYTES) continue;
    if (totalBytes + stat.size > MAX_TOTAL_SNAPSHOT_BYTES) break;

    let buf: Buffer;
    try {
      buf = fs.readFileSync(abs);
    } catch {
      continue;
    }
    files.push({
      path: safeRel,
      contentBase64: buf.toString('base64'),
      mode: stat.mode & 0o111 ? 0o755 : 0o644,
    });
    totalBytes += buf.length;
  }

  return {
    baseCommitSha,
    remoteUrl,
    files,
    totalBytes,
  };
}

export function resolveSafeSandboxChild(sandboxDir: string, relPosixPath: string): string {
  const safeRel = toSafeRelativePosix(relPosixPath);
  if (!safeRel) {
    throw new Error(`Rejected unsafe snapshot path: ${relPosixPath}`);
  }
  const root = fs.realpathSync(sandboxDir);
  const dest = path.resolve(root, ...safeRel.split('/'));
  if (dest !== root && !dest.startsWith(root + path.sep)) {
    throw new Error(`Snapshot path escapes sandbox root: ${relPosixPath}`);
  }
  return dest;
}

export interface UnpackedSandboxHandle {
  sandboxDir: string;
  isLinkedWorktree: boolean;
  linkedRepoPath?: string;
}

export async function unpackToSandbox(options: {
  sandboxRoot: string;
  runId: string;
  archive: WorkspaceSnapshotArchive;
  localRepoPath?: string | null;
}): Promise<UnpackedSandboxHandle> {
  const safeRunId = options.runId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || randomUUID();
  const sandboxDir = path.join(options.sandboxRoot, safeRunId);
  fs.rmSync(sandboxDir, { recursive: true, force: true });
  fs.mkdirSync(options.sandboxRoot, { recursive: true, mode: 0o700 });

  // Fast path: if localRepoPath already has the exact baseCommitSha AND archive skipped files
  if (
    options.localRepoPath &&
    options.archive.baseCommitSha &&
    options.archive.files.length === 0 &&
    (await isGitRepo(options.localRepoPath))
  ) {
    try {
      await runGitCmd(options.localRepoPath, [
        'rev-parse',
        '--verify',
        `${options.archive.baseCommitSha}^{commit}`,
      ]);
      await runGitCmd(options.localRepoPath, [
        'worktree',
        'add',
        '--detach',
        '--quiet',
        sandboxDir,
        options.archive.baseCommitSha,
      ]);
      return {
        sandboxDir,
        isLinkedWorktree: true,
        linkedRepoPath: options.localRepoPath,
      };
    } catch {
      // Fall back to standalone sandbox directory
    }
  }

  fs.mkdirSync(sandboxDir, { recursive: true, mode: 0o700 });

  for (const entry of options.archive.files) {
    const dest = resolveSafeSandboxChild(sandboxDir, entry.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    fs.writeFileSync(dest, Buffer.from(entry.contentBase64, 'base64'), {
      mode: entry.mode === 0o755 ? 0o755 : 0o644,
    });
  }

  await runGitCmd(sandboxDir, ['init', '-b', 'main']);
  await runGitCmd(sandboxDir, ['config', 'user.name', 'CoveStack Sandbox']);
  await runGitCmd(sandboxDir, ['config', 'user.email', 'sandbox@covestack.local']);
  await runGitCmd(sandboxDir, ['add', '-A']);
  await runGitCmd(sandboxDir, ['commit', '--allow-empty', '-m', 'cove-sandbox-baseline']);

  return {
    sandboxDir,
    isLinkedWorktree: false,
  };
}

export async function listSandboxTouchedFiles(sandboxDir: string): Promise<string[]> {
  if (!fs.existsSync(sandboxDir)) return [];
  try {
    const { stdout } = await runGitCmd(sandboxDir, ['status', '--porcelain']);
    const files: string[] = [];
    for (const line of stdout.split('\n')) {
      if (line.length < 4) continue;
      const raw = line.slice(3).trim();
      const arrowIdx = raw.indexOf(' -> ');
      const cleaned = (arrowIdx >= 0 ? raw.slice(arrowIdx + 4) : raw).replace(/^"+|"+$/g, '');
      if (cleaned && !files.includes(cleaned)) {
        files.push(cleaned);
      }
    }
    return files;
  } catch {
    return [];
  }
}

export interface ExtractedSandboxPatch {
  patchText: string;
  filesChanged: string[];
}

export async function extractSandboxPatch(sandboxDir: string): Promise<ExtractedSandboxPatch> {
  if (!fs.existsSync(sandboxDir)) {
    return { patchText: '', filesChanged: [] };
  }
  await runGitCmd(sandboxDir, ['add', '-A']);
  const { stdout: nameOut } = await runGitCmd(sandboxDir, [
    'diff',
    '--cached',
    '--name-only',
    'HEAD',
  ]);
  const filesChanged = nameOut
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean);
  if (filesChanged.length === 0) {
    return { patchText: '', filesChanged: [] };
  }
  const { stdout: patchText } = await runGitCmd(sandboxDir, [
    'diff',
    '--cached',
    '--binary',
    '--no-ext-diff',
    'HEAD',
  ]);
  return {
    patchText,
    filesChanged,
  };
}

export async function cleanupSandbox(options: {
  handle: UnpackedSandboxHandle;
  engineType?: EngineType;
  claudeBinary?: string | null;
}): Promise<void> {
  const { handle } = options;

  // Best-effort zero-trace transcript cleanup for Claude Code (`claude purge <sandboxDir>`)
  if (options.engineType === 'claude' && options.claudeBinary && fs.existsSync(handle.sandboxDir)) {
    try {
      await execFileAsync(options.claudeBinary, ['purge', handle.sandboxDir], {
        env: buildEnrichedEnv(),
        timeout: 3500,
      });
    } catch {
      // Ignore if binary is a custom wrapper or older version without `purge`
    }
  }

  if (handle.isLinkedWorktree && handle.linkedRepoPath) {
    try {
      await runGitCmd(handle.linkedRepoPath, [
        'worktree',
        'remove',
        '--force',
        handle.sandboxDir,
      ]);
    } catch {
      // Fall through to rmSync
    }
  }

  fs.rmSync(handle.sandboxDir, { recursive: true, force: true });
}

export async function applyPatchToHostWorktree(options: {
  db: DbHandle;
  worktreeRoot: string;
  projectId: string;
  repoPath: string;
  goalId: string;
  assigneeName: string;
  patchText: string;
}): Promise<{ worktree: WorktreeRecord; diff: WorktreeDiff }> {
  const wt = await createWorktree({
    db: options.db,
    worktreeRoot: options.worktreeRoot,
    projectId: options.projectId,
    repoPath: options.repoPath,
    goalId: options.goalId,
  });

  if (options.patchText.trim()) {
    const patchFile = path.join(wt.path, `.cove-incoming-${randomUUID().slice(0, 8)}.patch`);
    fs.writeFileSync(patchFile, options.patchText, 'utf8');
    try {
      try {
        await runGitCmd(wt.path, ['apply', '--3way', '--whitespace=nowarn', patchFile]);
      } catch {
        await runGitCmd(wt.path, ['apply', '--whitespace=nowarn', patchFile]);
      }
    } finally {
      fs.rmSync(patchFile, { force: true });
    }

    await commitWorktreeChangesIfDirty(
      wt.path,
      `feat(coop): patch from ${options.assigneeName} for ${options.goalId}`
    );

    const { stdout: headSha } = await runGitCmd(wt.path, ['rev-parse', 'HEAD']);
    options.db
      .prepare('UPDATE worktrees SET head_commit_sha = ? WHERE id = ?')
      .run(headSha.trim(), wt.id);
  }

  const diff = await getWorktreeDiff(wt);
  return { worktree: wt, diff };
}
