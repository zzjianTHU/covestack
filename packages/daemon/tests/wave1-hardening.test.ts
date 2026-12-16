import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineConfig, ServerWsEvent } from '@coveworker/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { createDaemonRuntime } from '../src/api/server.js';
import { buildEnrichedEnv, type DaemonPaths } from '../src/config.js';
import { QuotaTracker } from '../src/orchestrator/quota.js';
import {
  applyRemotePushToWorktree,
  prepareLocalWorktreeForRemote,
} from '../src/relay/git-http.js';
import {
  getApprovalRequiredRemoteMcpTools,
  resolveEffectiveTrustTier,
} from '../src/relay/remote-protocol.js';
import {
  assessEngineSandboxCompatibility,
  generateMacOsSeatbeltProfile,
  getEngineSandboxRuntimeOptions,
} from '../src/relay/sandbox.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  tempDirs.push(`${dir}-runtime`);
  return dir;
}

function makePaths(root: string): DaemonPaths {
  return {
    dataDir: root,
    dbPath: path.join(root, 'test.db'),
    worktreeRoot: path.join(root, 'worktrees'),
    snapshotRoot: path.join(root, 'snapshots'),
    mcpConfigRoot: path.join(root, 'mcp'),
    port: 0,
    stallThresholdMs: 30_000,
    heartbeatIntervalMs: 5_000,
  };
}

function initGitRepo(dir: string, initialFile = 'app.ts', initialContent = 'export const v = 0;\n'): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: dir, stdio: 'pipe' });
  fs.writeFileSync(path.join(dir, initialFile), initialContent, 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
}

describe('Wave 1 Security & Consistency Hardening', () => {
  afterAll(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sanitizes API keys on rate-limit broadcasts and strips parent secrets in isolated env', async () => {
    const root = makeTempDir('cove-w1-quota-');
    const runtime = createDaemonRuntime({ paths: makePaths(root), skipInitialHealthCheck: true });
    try {
      const secretKey = 'sk-ant-super-secret-never-broadcast-12345';
      runtime.db
        .prepare(
          `INSERT INTO engines (
            id, name, type, binary_path, default_model, default_effort, available_models, available_efforts,
            env_vars, health_status, health_message
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ok', 'ready')`
        )
        .run(
          'claude-api-secret',
          'Claude Secret Profile',
          'claude',
          '/usr/bin/false',
          'claude-sonnet-4-6',
          'medium',
          '["claude-sonnet-4-6"]',
          '["medium"]',
          JSON.stringify({ ANTHROPIC_API_KEY: secretKey, ANTHROPIC_BASE_URL: 'https://api.example.com' })
        );

      const seenEvents: ServerWsEvent[] = [];
      const tracker = new QuotaTracker(runtime.db, (evt) => seenEvents.push(evt));
      tracker.markRateLimited('claude-api-secret', 60_000, '429 rate limited');

      const healthEvt = seenEvents.find((e) => e.type === 'engine:health');
      expect(healthEvt).toBeDefined();
      expect(JSON.stringify(healthEvt)).not.toContain(secretKey);

      const prevSecret = process.env.ANTHROPIC_API_KEY;
      const prevCookie = process.env.CATPAW_COOKIE;
      process.env.ANTHROPIC_API_KEY = 'parent-leak-key';
      process.env.CATPAW_COOKIE = 'parent-cookie-leak';
      try {
        const isolated = buildEnrichedEnv({ COVE_ISOLATED_ENV: '1', SAFE_FLAG: 'yes' });
        expect(isolated.ANTHROPIC_API_KEY).toBeUndefined();
        expect(isolated.CATPAW_COOKIE).toBeUndefined();
        expect(isolated.COVE_ISOLATED_ENV).toBeUndefined();
        expect(isolated.SAFE_FLAG).toBe('yes');
      } finally {
        if (prevSecret === undefined) delete process.env.ANTHROPIC_API_KEY;
        else process.env.ANTHROPIC_API_KEY = prevSecret;
        if (prevCookie === undefined) delete process.env.CATPAW_COOKIE;
        else process.env.CATPAW_COOKIE = prevCookie;
      }
    } finally {
      await runtime.close();
    }
  });

  it('enforces least-privilege trust tier, blocks generic in friend mode, and fixes Seatbelt rules', () => {
    expect(resolveEffectiveTrustTier('friend', 'self_24x7')).toBe('friend');
    expect(resolveEffectiveTrustTier('self_24x7', 'friend')).toBe('friend');
    expect(resolveEffectiveTrustTier('self_24x7', 'self_24x7')).toBe('self_24x7');
    expect(getApprovalRequiredRemoteMcpTools('friend').has('tabbit_run')).toBe(true);
    expect(getApprovalRequiredRemoteMcpTools('friend').has('subagent_spawn')).toBe(true);
    expect(getApprovalRequiredRemoteMcpTools('self_24x7').size).toBe(0);

    const prevFlag = process.env.COVE_ALLOW_GENERIC_FRIEND;
    delete process.env.COVE_ALLOW_GENERIC_FRIEND;
    try {
      const genericEng = {
        id: 'catpaw',
        name: 'CatPaw',
        type: 'generic',
        binaryPath: '/usr/bin/catpaw',
        defaultModel: 'm',
        availableModels: ['m'],
        availableEfforts: ['medium'],
        healthStatus: 'ok',
        healthMessage: 'ok',
      } as EngineConfig;
      expect(assessEngineSandboxCompatibility(genericEng).sandboxSupported).toBe(false);

      const claudeOAuthEng = {
        ...genericEng,
        id: 'claude',
        name: 'Claude',
        type: 'claude',
      } as EngineConfig;
      expect(assessEngineSandboxCompatibility(claudeOAuthEng).sandboxSupported).toBe(true);
      const rtOpts = getEngineSandboxRuntimeOptions(claudeOAuthEng);
      expect(rtOpts.allowUserKeychain).toBe(true);
      expect(rtOpts.allowedWriteRegexes?.some((r) => new RegExp(r).test(`${os.homedir()}/.claude.json.tmp.123.abc`))).toBe(true);
      expect(rtOpts.allowedWriteRegexes?.some((r) => new RegExp(r).test(`${os.homedir()}/.claude.json.evil`))).toBe(false);

      const profile = generateMacOsSeatbeltProfile({
        allowedWriteDirs: ['/tmp/worktree'],
        allowedReadDirs: ['/tmp/worktree'],
        allowedWriteRegexes: rtOpts.allowedWriteRegexes,
        allowUserKeychain: true,
      });
      expect(profile).toContain('.npmrc');
      expect(profile).toContain('.kube');
      expect(profile).toContain('(allow file-read*');
    } finally {
      if (prevFlag !== undefined) process.env.COVE_ALLOW_GENERIC_FRIEND = prevFlag;
    }
  });

  it('enforces Human-in-the-Loop approval gate on friend tabbit_run and anti-deadlock on subagent_spawn', async () => {
    const root = makeTempDir('cove-w1-mcp-');
    const runtime = createDaemonRuntime({ paths: makePaths(root), skipInitialHealthCheck: true });
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', () => resolve()));
    const port = (runtime.server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const projRes = await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Gate Test', repoPath: root }),
      });
      const proj = (await projRes.json()) as { id: string };
      const sessRes = await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectId: proj.id, title: 'S1' }),
      });
      const sess = (await sessRes.json()) as { id: string };

      const token = runtime.pmo.runTokens.issue({
        projectId: proj.id,
        sessionId: sess.id,
        permission: 'worktree_write',
        allowedTools: ['tabbit_run', 'subagent_spawn', 'worktree_diff'],
        approvalRequiredTools: ['tabbit_run', 'subagent_spawn'],
        callerLabel: '好友的 Mac',
        parentWriteLockKey: 'wt:wt-parent-1',
      });

      // 1. Deadlocking synchronous subagent_spawn on same write lock is rejected with 409 immediately
      const deadlockRes = await fetch(`${baseUrl}/mcp?mcpToken=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'subagent_spawn',
            arguments: { roleSlug: 'backend', prompt: 'hi', wait: true, worktreeMode: 'inherit' },
          },
        }),
      });
      expect(deadlockRes.status).toBe(409);

      // 2. Cross-project worktreeId is rejected with 403
      const wtRes = await fetch(`${baseUrl}/mcp?mcpToken=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'worktree_diff',
            arguments: { worktreeId: 'wt-other-project-999' },
          },
        }),
      });
      expect(wtRes.status).toBe(403);

      // 3. Friend tabbit_run pauses for human decision; rejecting returns 403
      const tabbitPromise = fetch(`${baseUrl}/mcp?mcpToken=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'tabbit_run',
            arguments: { code: 'console.log("test")' },
          },
        }),
      });

      // Wait briefly for decision record to be created
      let decisionId: string | null = null;
      for (let i = 0; i < 20; i++) {
        const listRes = await fetch(`${baseUrl}/api/decisions?projectId=${proj.id}`);
        const list = (await listRes.json()) as Array<{ id: string; status: string; title: string }>;
        const pending = list.find((d) => d.status === 'pending' && d.title.includes('tabbit_run'));
        if (pending) {
          decisionId = pending.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(decisionId).not.toBeNull();

      await fetch(`${baseUrl}/api/decisions/${decisionId}/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'rejected', resolvedOptionId: 'reject' }),
      });

      const tabbitRes = await tabbitPromise;
      expect(tabbitRes.status).toBe(403);
    } finally {
      await runtime.close();
    }
  });

  it('applies multi-turn same-file edits conservatively without --index and blocks concurrent drift', async () => {
    const repoA = makeTempDir('cove-w1-gitA-');
    const repoB = makeTempDir('cove-w1-gitB-');
    initGitRepo(repoA, 'app.ts', 'export const a = 1;\nexport const b = 2;\n');
    const initialHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoA, encoding: 'utf8' }).trim();

    // Helper: simulate B editing app.ts based on A's immutable baseRef and pushing to stagingRef
    const runTurn = async (runId: string, newContent: string, driftBeforeApply?: string) => {
      const prep = await prepareLocalWorktreeForRemote(repoA, runId);
      execFileSync('git', ['init'], { cwd: repoB, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.name', 'B'], { cwd: repoB, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.email', 'b@local'], { cwd: repoB, stdio: 'pipe' });
      execFileSync('git', ['fetch', '--depth=1', repoA, prep.branchName], { cwd: repoB, stdio: 'pipe' });
      execFileSync('git', ['checkout', '-f', '-B', 'work', 'FETCH_HEAD'], { cwd: repoB, stdio: 'pipe' });
      fs.writeFileSync(path.join(repoB, 'app.ts'), newContent, 'utf8');
      execFileSync('git', ['add', '-A'], { cwd: repoB, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', `remote ${runId}`], { cwd: repoB, stdio: 'pipe' });
      execFileSync('git', ['push', repoA, `HEAD:${prep.stagingRef}`], { cwd: repoB, stdio: 'pipe' });

      if (driftBeforeApply !== undefined) {
        fs.writeFileSync(path.join(repoA, 'app.ts'), driftBeforeApply, 'utf8');
      }
      return applyRemotePushToWorktree(repoA, prep.stagingRef);
    };

    // Turn 1: clean A -> unstaged edit on A (HEAD and Index preserved!)
    const r1 = await runTurn('run-t1', 'export const a = 10;\nexport const b = 2;\n');
    expect(r1.updated).toBe(true);
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoA, encoding: 'utf8' }).trim()).toBe(initialHead);
    expect(execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repoA, encoding: 'utf8' }).trim()).toBe('');
    expect(fs.readFileSync(path.join(repoA, 'app.ts'), 'utf8')).toBe('export const a = 10;\nexport const b = 2;\n');

    // Turn 2: A now has unstaged edits on app.ts from Turn 1 -> B edits SAME file again -> succeeds cleanly!
    const r2 = await runTurn('run-t2', 'export const a = 10;\nexport const b = 20;\n');
    expect(r2.updated).toBe(true);
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoA, encoding: 'utf8' }).trim()).toBe(initialHead);
    expect(fs.readFileSync(path.join(repoA, 'app.ts'), 'utf8')).toBe('export const a = 10;\nexport const b = 20;\n');

    // Turn 3: Local user edits app.ts while B is running -> drift detected, conflict error thrown, stagingRef preserved!
    await expect(
      runTurn(
        'run-t3',
        'export const a = 999;\nexport const b = 20;\n',
        'export const a = 10;\nexport const b = 777;\n'
      )
    ).rejects.toThrow(/drifted/i);
    // A's local edit was NOT overwritten
    expect(fs.readFileSync(path.join(repoA, 'app.ts'), 'utf8')).toBe('export const a = 10;\nexport const b = 777;\n');
    // stagingRef is preserved for manual recovery
    const stagingSha = execFileSync('git', ['show-ref', '--verify', '--hash', 'refs/cove-remote/run-t3'], {
      cwd: repoA,
      encoding: 'utf8',
    }).trim();
    expect(stagingSha.length).toBe(40);

    // No-op run cleans up refs/cove-base/<runId>
    const prepNoop = await prepareLocalWorktreeForRemote(repoA, 'run-noop');
    const rNoop = await applyRemotePushToWorktree(repoA, prepNoop.stagingRef);
    expect(rNoop.updated).toBe(false);
    const leftRefs = execFileSync('git', ['for-each-ref', 'refs/cove-base/run-noop'], {
      cwd: repoA,
      encoding: 'utf8',
    }).trim();
    expect(leftRefs).toBe('');
  }, 20_000);
});
