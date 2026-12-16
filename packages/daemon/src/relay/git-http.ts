import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { buildEnrichedEnv } from '../config.js';

const execFileAsync = promisify(execFile);
const stagingPrefix = 'refs/cove-remote/';
const baseSnapPrefix = 'refs/cove-base/';

async function runGit(cwd: string, args: string[], env?: Record<string, string>): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: buildEnrichedEnv(env),
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout.trim();
}

async function runGitBuffer(cwd: string, args: string[], env?: Record<string, string>): Promise<Buffer> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: buildEnrichedEnv(env),
    encoding: 'buffer',
    maxBuffer: 25 * 1024 * 1024,
  });
  return stdout;
}

async function applyPatchToWorktree(cwd: string, patch: Buffer): Promise<void> {
  if (patch.length === 0) return;
  const runApply = (args: string[]) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn('git', args, {
        cwd,
        env: buildEnrichedEnv(),
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      const stderr: Buffer[] = [];
      child.stderr.on('data', (c: Buffer) => stderr.push(c));
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(Buffer.concat(stderr).toString('utf8') || `git apply failed (${code})`));
      });
      child.stdin.end(patch);
    });
  // Pre-check without --index so the user's real Git Index and HEAD are strictly preserved.
  await runApply(['apply', '--check', '-']);
  await runApply(['apply', '-']);
}

async function computeWorktreeSnapshotTree(cwd: string): Promise<string> {
  const tmpIdx = path.join(os.tmpdir(), `cove-idx-${randomUUID().slice(0, 8)}`);
  try {
    await runGit(cwd, ['read-tree', 'HEAD'], { GIT_INDEX_FILE: tmpIdx });
    await runGit(cwd, ['add', '-A'], { GIT_INDEX_FILE: tmpIdx });
    return await runGit(cwd, ['write-tree'], { GIT_INDEX_FILE: tmpIdx });
  } finally {
    try {
      fs.unlinkSync(tmpIdx);
    } catch {
      // ignore
    }
  }
}

async function createWorktreeSnapshotRef(
  cwd: string,
  baseRef: string,
  message: string,
  name: string,
  email: string
): Promise<{ createdWipCommit: boolean; treeSha: string; commitSha: string }> {
  const isDirty = Boolean(await runGit(cwd, ['status', '--porcelain', '--untracked-files=normal']));
  if (!isDirty) {
    const headSha = await runGit(cwd, ['rev-parse', 'HEAD']);
    const treeSha = await runGit(cwd, ['rev-parse', 'HEAD^{tree}']);
    await runGit(cwd, ['update-ref', '--no-deref', baseRef, headSha]);
    return { createdWipCommit: false, treeSha, commitSha: headSha };
  }
  const treeSha = await computeWorktreeSnapshotTree(cwd);
  const commitSha = await runGit(
    cwd,
    ['commit-tree', treeSha, '-p', 'HEAD', '-m', message],
    {
      GIT_AUTHOR_NAME: name,
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: name,
      GIT_COMMITTER_EMAIL: email,
    }
  );
  await runGit(cwd, ['update-ref', '--no-deref', baseRef, commitSha]);
  return { createdWipCommit: true, treeSha, commitSha };
}

function parseNulPaths(raw: Buffer): string[] {
  return raw
    .toString('utf8')
    .split('\0')
    .filter((entry) => entry.length > 0);
}

// Git uses exit code 1 for a missing ref/config entry or a negative ancestry test.
async function gitQuery(cwd: string, args: string[]): Promise<string | null> {
  try {
    return await runGit(cwd, args);
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 1) return null;
    throw err;
  }
}

async function commitIfDirty(
  cwd: string,
  message: string,
  name: string,
  email: string
): Promise<boolean> {
  if (!(await runGit(cwd, ['status', '--porcelain', '--untracked-files=normal']))) return false;
  await runGit(cwd, ['add', '-A']);
  await runGit(cwd, ['commit', '--no-gpg-sign', '-m', message], {
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: name,
    GIT_COMMITTER_EMAIL: email,
  });
  return true;
}

async function checkStagingRef(cwd: string, ref: string): Promise<void> {
  if (!ref.startsWith(stagingPrefix)) throw new Error(`Invalid staging ref: ${ref}`);
  await runGit(cwd, ['check-ref-format', ref]);
}

export interface PreparedRemoteWorktree {
  repoDir: string;
  branchName: string;
  headSha: string;
  stagingRef: string;
  createdWipCommit: boolean;
}

export async function prepareLocalWorktreeForRemote(
  cwd: string,
  runId: string
): Promise<PreparedRemoteWorktree> {
  if ((await runGit(cwd, ['rev-parse', '--is-inside-work-tree'])) !== 'true') {
    throw new Error(`Not a Git worktree: ${cwd}`);
  }
  if (!(await gitQuery(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']))) {
    throw new Error('Target repository must have at least one commit before remote dispatch');
  }
  const stagingRef = stagingPrefix + runId;
  await checkStagingRef(cwd, stagingRef);
  const headBranch = (await runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])) || 'HEAD';
  const headSha = await runGit(cwd, ['rev-parse', 'HEAD']);

  // Always freeze an immutable base snapshot ref (pointing to HEAD when clean, or a hidden snapshot commit when dirty)
  // so remote diffs never drift and A's real HEAD/Index remain untouched.
  const baseRef = baseSnapPrefix + runId;
  const snap = await createWorktreeSnapshotRef(
    cwd,
    baseRef,
    `[cove-wip:${runId}] Snapshot before remote execution`,
    'CoveStack',
    'local@covestack.local'
  );

  const baseKey = `coveRemote.${stagingRef}.base`;
  await runGit(
    cwd,
    [
      'config',
      '--local',
      baseKey,
      JSON.stringify({
        headSha,
        branch: headBranch,
        baseRef,
        baseTreeSha: snap.treeSha,
        baseCommitSha: snap.commitSha,
      }),
    ]
  );
  return {
    repoDir: cwd,
    branchName: baseRef,
    headSha,
    stagingRef,
    createdWipCommit: snap.createdWipCommit,
  };
}

export async function applyRemotePushToWorktree(
  cwd: string,
  stagingRef: string
): Promise<{ updated: boolean; newHeadSha: string; changedFiles: string[] }> {
  await checkStagingRef(cwd, stagingRef);
  const baseKey = `coveRemote.${stagingRef}.base`;
  const baseRaw = await gitQuery(cwd, ['config', '--local', '--get', baseKey]);
  let expectedHead: string | null = null;
  let expectedBranch: string | null = null;
  let baseRef: string | null = null;
  let baseTreeSha: string | null = null;
  if (baseRaw) {
    try {
      const parsed = JSON.parse(baseRaw) as {
        headSha?: string;
        branch?: string;
        baseRef?: string | null;
        baseTreeSha?: string | null;
      };
      expectedHead = parsed.headSha ?? null;
      expectedBranch = parsed.branch ?? null;
      baseRef = parsed.baseRef ?? null;
      baseTreeSha = parsed.baseTreeSha ?? null;
    } catch {
      const parts = baseRaw.split(' ');
      expectedHead = parts[0] || null;
      expectedBranch = parts[1] || null;
    }
  }

  const headSha = await runGit(cwd, ['rev-parse', 'HEAD']);
  let target: string | undefined;
  let baseRefSha: string | null = null;
  let appliedCleanly = false;
  try {
    if (baseRef) {
      baseRefSha = await gitQuery(cwd, ['show-ref', '--verify', '--hash', baseRef]);
    }
    if ((await gitQuery(cwd, ['show-ref', '--verify', '--quiet', stagingRef])) === null) {
      appliedCleanly = true;
      return { updated: false, newHeadSha: headSha, changedFiles: [] };
    }
    target = await runGit(cwd, ['show-ref', '--verify', '--hash', stagingRef]);
    const branch = await runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (
      expectedHead !== null &&
      expectedBranch !== null &&
      (headSha !== expectedHead || branch !== expectedBranch)
    ) {
      throw new Error(
        `Local branch or HEAD changed since remote dispatch; remote edits kept in ${stagingRef}`
      );
    }

    const diffBase = baseRefSha || expectedHead || headSha;
    const remoteChangedRaw = await runGitBuffer(cwd, [
      'diff',
      '--name-only',
      '-z',
      diffBase,
      target,
      '--',
    ]);
    const changedFiles = parseNulPaths(remoteChangedRaw);
    if (changedFiles.length === 0) {
      appliedCleanly = true;
      return { updated: false, newHeadSha: headSha, changedFiles: [] };
    }

    // Conservative drift check: detect whether any path modified by B was also modified locally in A
    // since the immutable dispatch snapshot. If so, preserve stagingRef & baseRef and fail cleanly.
    const effectiveBaseTree = baseTreeSha || (await gitQuery(cwd, ['rev-parse', `${diffBase}^{tree}`]));
    if (effectiveBaseTree) {
      const currentTreeSha = await computeWorktreeSnapshotTree(cwd);
      if (currentTreeSha !== effectiveBaseTree) {
        const localDriftRaw = await runGitBuffer(cwd, [
          'diff',
          '--name-only',
          '-z',
          effectiveBaseTree,
          currentTreeSha,
          '--',
        ]);
        const localDrifted = new Set(parseNulPaths(localDriftRaw));
        const overlapping = changedFiles.filter((p) => localDrifted.has(p));
        if (overlapping.length > 0) {
          throw new Error(
            `Local files drifted while remote task was running (${overlapping.slice(0, 5).join(', ')}); remote edits preserved in ${stagingRef}`
          );
        }
      }
    }

    const patch = await runGitBuffer(cwd, ['diff', '--binary', diffBase, target, '--']);
    await applyPatchToWorktree(cwd, patch);
    appliedCleanly = true;
    return { updated: true, newHeadSha: headSha, changedFiles };
  } finally {
    // Only discard stagingRef and base snapshot once changes are safely applied (or none existed).
    if (appliedCleanly) {
      if (target) await runGit(cwd, ['update-ref', '--no-deref', '-d', stagingRef, target]).catch(() => {});
      if (baseRef && baseRefSha) {
        await runGit(cwd, ['update-ref', '--no-deref', '-d', baseRef, baseRefSha]).catch(() => {});
      }
      if (baseRaw !== null) await runGit(cwd, ['config', '--local', '--unset', baseKey]).catch(() => {});
    }
  }
}

export async function cleanupRemoteDispatchRefs(cwd: string, stagingRef: string): Promise<void> {
  try {
    await checkStagingRef(cwd, stagingRef);
    const baseKey = `coveRemote.${stagingRef}.base`;
    const baseRaw = await gitQuery(cwd, ['config', '--local', '--get', baseKey]);
    const hasStaging = (await gitQuery(cwd, ['show-ref', '--verify', '--quiet', stagingRef])) !== null;
    if (hasStaging) return; // Preserve baseRef if stagingRef holds unapplied remote edits
    if (baseRaw) {
      try {
        const parsed = JSON.parse(baseRaw) as { baseRef?: string | null };
        if (parsed.baseRef) {
          const sha = await gitQuery(cwd, ['show-ref', '--verify', '--hash', parsed.baseRef]);
          if (sha) {
            await runGit(cwd, ['update-ref', '--no-deref', '-d', parsed.baseRef, sha]).catch(() => {});
          }
        }
      } catch {
        // ignore
      }
      await runGit(cwd, ['config', '--local', '--unset', baseKey]).catch(() => {});
    }
  } catch {
    // best-effort cleanup
  }
}

type GitService = 'git-upload-pack' | 'git-receive-pack';

interface GitHttpResponse {
  status: number;
  contentType: string;
  body: Buffer;
}

function isGzip(body: Buffer): boolean {
  return body[0] === 0x1f && body[1] === 0x8b;
}

export function parseGitReceiveCommandRefs(body: Buffer): string[] {
  if (isGzip(body)) {
    try {
      body = gunzipSync(body);
    } catch {
      return [];
    }
  }
  const refs: string[] = [];
  let offset = 0;
  while (offset + 4 <= body.length) {
    const header = body.toString('latin1', offset, offset + 4);
    if (!/^[0-9a-f]{4}$/i.test(header)) return [];
    const length = Number.parseInt(header, 16);
    if (length === 0) return refs; // The packfile after the flush is binary.
    if (length < 4 || offset + length > body.length) return [];
    const line = body.toString('utf8', offset + 4, offset + length);
    offset += length;
    // Shallow clones announce their boundary commits before the first command.
    if (/^shallow (?:[a-f0-9]{40}|[a-f0-9]{64})\n?$/i.test(line)) continue;
    const command = line.split('\0', 1)[0].replace(/\n$/, '');
    const match = command.match(
      /^([a-f0-9]{40}|[a-f0-9]{64}) ([a-f0-9]{40}|[a-f0-9]{64}) (refs\/[^\s]+)$/i
    );
    if (!match || match[1].length !== match[2].length) return [];
    refs.push(match[3]);
  }
  return []; // Never authorize a partial command list.
}

function runStatelessGit(repoDir: string, service: GitService, input?: Buffer): Promise<Buffer> {
  if (service !== 'git-upload-pack' && service !== 'git-receive-pack') {
    throw new Error('Unsupported Git service');
  }
  const command = service.slice(4);
  const args = [command, '--stateless-rpc'];
  if (!input) args.push('--advertise-refs');
  args.push('.');
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd: repoDir, env: buildEnrichedEnv() });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', reject);
    child.stdin.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code !== 'EPIPE') reject(err);
    });
    child.on('close', (code) => {
      if (code === 0) {
        resolve(Buffer.concat(stdout));
      } else {
        const message = Buffer.concat(stderr).toString().trim();
        reject(new Error(message || `${service} exited with ${code}`));
      }
    });
    child.stdin.end(input);
  });
}

export async function handleGitInfoRefs(
  repoDir: string,
  service: GitService
): Promise<GitHttpResponse> {
  const advertisement = await runStatelessGit(repoDir, service);
  const line = `# service=${service}\n`;
  const length = (Buffer.byteLength(line) + 4).toString(16).padStart(4, '0');
  return {
    status: 200,
    contentType: `application/x-${service}-advertisement`,
    body: Buffer.concat([Buffer.from(`${length}${line}0000`), advertisement]),
  };
}

export async function handleGitRpc(
  repoDir: string,
  service: GitService,
  requestBody: Buffer,
  allowedStagingRef?: string,
  contentEncoding?: string
): Promise<GitHttpResponse> {
  let rawBody = requestBody;
  if (contentEncoding === 'gzip' || isGzip(requestBody)) {
    try {
      rawBody = gunzipSync(requestBody);
    } catch {
      return {
        status: 400,
        contentType: 'application/json',
        body: Buffer.from(JSON.stringify({ error: 'Invalid gzip body' })),
      };
    }
  }
  if (service === 'git-receive-pack' && allowedStagingRef !== undefined) {
    const refs = parseGitReceiveCommandRefs(rawBody);
    if (!refs.length || refs.some((ref) => ref !== allowedStagingRef)) {
      return {
        status: 403,
        contentType: 'application/json',
        body: Buffer.from(JSON.stringify({ error: 'Push restricted to the assigned staging ref' })),
      };
    }
  }
  return {
    status: 200,
    contentType: `application/x-${service}-result`,
    body: await runStatelessGit(repoDir, service, rawBody),
  };
}

export async function syncRepoFromRemoteProxy(options: {
  proxyUrl: string;
  targetDir: string;
  branchName: string;
  gitEnv?: Record<string, string>;
}): Promise<void> {
  const { proxyUrl, targetDir, branchName, gitEnv } = options;
  const safeGitArgs = ['-c', 'core.autocrlf=false', '-c', 'core.longpaths=true'];
  if (!fs.existsSync(path.join(targetDir, '.git'))) {
    fs.mkdirSync(targetDir, { recursive: true });
    await runGit(targetDir, [...safeGitArgs, 'init'], gitEnv);
    await runGit(targetDir, [...safeGitArgs, 'remote', 'add', 'origin', proxyUrl], gitEnv);
  } else {
    await runGit(targetDir, [...safeGitArgs, 'remote', 'set-url', 'origin', proxyUrl], gitEnv);
  }
  await runGit(targetDir, [...safeGitArgs, 'fetch', '--depth=1', '--', 'origin', branchName || 'HEAD'], gitEnv);
  const workBranch =
    !branchName || branchName === 'HEAD' || branchName.startsWith('refs/') ? 'cove-work' : branchName;
  await runGit(targetDir, [...safeGitArgs, 'checkout', '-f', '-B', workBranch, 'FETCH_HEAD'], gitEnv);
  await runGit(targetDir, [...safeGitArgs, 'clean', '-fd', '-e', 'node_modules'], gitEnv);
  // A detached clone may have no upstream. ORIG_HEAD can also change during the run.
  const head = await runGit(targetDir, [...safeGitArgs, 'rev-parse', 'HEAD'], gitEnv);
  await runGit(targetDir, [...safeGitArgs, 'config', '--local', 'coveRemote.syncBase', head], gitEnv);
}

export async function pushChangesToRemoteStagingRef(options: {
  targetDir: string;
  stagingRef: string;
  commitMessage: string;
}): Promise<{ pushed: boolean; commitSha: string | null }> {
  const { targetDir, stagingRef, commitMessage } = options;
  await checkStagingRef(targetDir, stagingRef);
  const committed = await commitIfDirty(
    targetDir,
    commitMessage,
    'CoveStack Remote',
    'remote@covestack.local'
  );
  const commitSha = await runGit(targetDir, ['rev-parse', 'HEAD']);
  if (!committed) {
    let base = await gitQuery(targetDir, ['config', '--local', '--get', 'coveRemote.syncBase']);
    if (!base) {
      const branch = await runGit(targetDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
      const verify = ['rev-parse', '--verify', '--quiet'];
      base =
        (await gitQuery(targetDir, [...verify, `refs/remotes/origin/${branch}`])) ??
        (await gitQuery(targetDir, [...verify, 'ORIG_HEAD']));
    }
    if (!base || base === commitSha) return { pushed: false, commitSha: null };
  }
  await runGit(targetDir, ['push', 'origin', `HEAD:${stagingRef}`]);
  await runGit(targetDir, ['config', '--local', 'coveRemote.syncBase', commitSha]);
  return { pushed: true, commitSha };
}
