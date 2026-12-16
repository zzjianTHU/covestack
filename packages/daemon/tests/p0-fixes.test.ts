import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Role, ServerWsEvent } from '@coveworker/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { ClaudeAdapter } from '../src/adapters/claude.js';
import { createDaemonRuntime, type DaemonRuntime } from '../src/api/server.js';
import type { DaemonPaths } from '../src/config.js';
import { createDatabase } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { resolveAllowedMcpTools } from '../src/mcp/scope.js';
import { QuotaTracker } from '../src/orchestrator/quota.js';
import { applyRemotePushToWorktree, prepareLocalWorktreeForRemote, pushChangesToRemoteStagingRef, syncRepoFromRemoteProxy } from '../src/relay/git-http.js';
import { loadOrCreateNodeIdentity } from '../src/relay/identity.js';
import { REMOTE_MCP_ALLOWED_TOOLS, getAllowedRemoteMcpTools } from '../src/relay/remote-protocol.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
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
    stallThresholdMs: 90_000,
    heartbeatIntervalMs: 30_000,
  };
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'index.ts'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('P0 Audit Fixes & Cleanup Verification', () => {
  it('allows Primary PMO goalId calls & parent artifact_read via /mcp, streams run:delta to collaborators, and handles Bearer CORS preflight', async () => {
    const repoDir = makeTempDir('cove-p0-repo-');
    initGitRepo(repoDir);
    const dataDir = makeTempDir('cove-p0-data-');
    const rt: DaemonRuntime = createDaemonRuntime({
      paths: makePaths(dataDir),
      defaultRepoPath: repoDir,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });
    await new Promise<void>((resolve) => rt.server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = rt.server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;

    try {
      const now = Date.now();
      const projAId = 'proj-coveworker';
      const projBId = 'proj-other-secret';
      rt.db
        .prepare(
          `INSERT INTO projects (id, name, repo_path, default_branch, first_principles, created_at, updated_at)
           VALUES (?, 'Secret Project', ?, 'main', '', ?, ?)`
        )
        .run(projBId, repoDir, now, now);
      rt.db
        .prepare(
          `INSERT INTO goals (id, project_id, title, description, track, horizon, status, priority, sort_order, created_at, updated_at)
           VALUES ('goal-b', ?, 'Secret Goal', '', 'main', 'near', 'not_started', 1, 1, ?, ?)`
        )
        .run(projBId, now, now);

      const pmoSess = rt.db
        .prepare(`SELECT id FROM sessions WHERE project_id = ? AND pmo_role = 'primary' LIMIT 1`)
        .get(projAId) as { id: string };
      const childSessId = 'sess-child-1';
      rt.db
        .prepare(
          `INSERT INTO sessions (id, project_id, parent_session_id, pmo_role, title, mode, role_id, status, archived, created_at, updated_at)
           VALUES (?, ?, ?, 'task_genie', 'Child Genie', 'worker', 'role-backend', 'idle', 0, ?, ?)`
        )
        .run(childSessId, projAId, pmoSess.id, now, now);
      rt.db
        .prepare(
          `INSERT INTO task_runs (id, session_id, project_id, role_id, worker_node_id, engine_id, model, status, origin_kind, started_at, last_heartbeat_at)
           VALUES ('run-child-1', ?, ?, 'role-backend', 'local-main', 'mock', 'mock-1', 'completed', 'chat', ?, ?)`
        )
        .run(childSessId, projAId, now, now);
      rt.db
        .prepare(
          `INSERT INTO tool_artifacts (id, run_id, tool_name, raw_output, byte_length, line_count, created_at)
           VALUES ('art-child-1', 'run-child-1', 'bash', 'CHILD_OUTPUT_OK', 15, 1, ?)`
        )
        .run(now);
      rt.db
        .prepare(
          `INSERT INTO sessions (id, project_id, pmo_role, title, mode, role_id, status, archived, created_at, updated_at)
           VALUES ('sess-other-1', ?, 'primary', 'Other Sess', 'pmo', 'role-pmo', 'idle', 0, ?, ?)`
        )
        .run(projBId, now, now);
      rt.db
        .prepare(
          `INSERT INTO task_runs (id, session_id, project_id, role_id, worker_node_id, engine_id, model, status, origin_kind, started_at, last_heartbeat_at)
           VALUES ('run-other-1', 'sess-other-1', ?, 'role-backend', 'local-main', 'mock', 'mock-1', 'completed', 'chat', ?, ?)`
        )
        .run(projBId, now, now);
      rt.db
        .prepare(
          `INSERT INTO tool_artifacts (id, run_id, tool_name, raw_output, byte_length, line_count, created_at)
           VALUES ('art-other-1', 'run-other-1', 'bash', 'SECRET_OUT', 10, 1, ?)`
        )
        .run(now);

      // Issue a Primary PMO token (goalId: null)
      const pmoToken = rt.pmo.runTokens.issue({
        projectId: projAId,
        sessionId: pmoSess.id,
        goalId: null,
        permission: 'full_write',
        spawnDepth: 0,
      });

      const mcpCall = async (toolName: string, args: Record<string, unknown>) =>
        fetch(`${base}/mcp?mcpToken=${encodeURIComponent(pmoToken)}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: toolName, arguments: args },
          }),
        });

      // 1a. Primary PMO updating a goal with explicit goalId must succeed (not 403)
      const resSameGoal = await mcpCall('goal_upsert', {
        projectId: projAId,
        goalId: 'goal-cli-bridge',
        title: 'Updated via Primary PMO',
      });
      expect(resSameGoal.status).toBe(200);

      // 1b. Cross-project goalId must still be rejected (-32003 / 403)
      const resCrossGoal = await mcpCall('goal_upsert', {
        projectId: projAId,
        goalId: 'goal-b',
        title: 'Cross Project Hack',
      });
      expect(resCrossGoal.status).toBe(403);

      // 1c. Parent PMO reading child subagent's artifact must succeed
      const resChildArt = await mcpCall('artifact_read', { artifactId: '#art-child-1' });
      expect(resChildArt.status).toBe(200);

      // 1d. Reading another project's artifact must be rejected
      const resOtherArt = await mcpCall('artifact_read', { artifactId: '#art-other-1' });
      expect(resOtherArt.status).toBe(403);

      // 2. Non-owner collaborator receives run:delta for projA, NOT projB, and Bearer CORS preflight passes
      const ticket = rt.pairingManager.createTicket({
        kind: 'project_member',
        projectId: projAId,
        suggestedRole: 'observer',
      });
      const peerKeys = loadOrCreateNodeIdentity(makeTempDir('cove-p0-peer-'));
      const { buildPairingSignaturePayload, signPayload } = await import('../src/relay/identity.js');
      const ts = Date.now();
      const sig = signPayload(
        peerKeys.privkeyPem,
        buildPairingSignaturePayload({
          ticketId: ticket.id,
          secret: ticket.secret!,
          peerPubkey: peerKeys.pubkey,
          displayName: 'Collab Alice',
          timestamp: ts,
        })
      );
      const claim = rt.pairingManager.submitClaim({
        ticketId: ticket.id,
        secret: ticket.secret!,
        peerPubkey: peerKeys.pubkey,
        displayName: 'Collab Alice',
        signature: sig,
        timestamp: ts,
      });
      if (!claim.ok) throw new Error('Claim failed');
      const resolved = rt.pairingManager.resolveClaim({
        claimId: claim.claim.claimId,
        approve: true,
        role: 'observer',
      });
      if (!resolved.ok || !resolved.deviceToken) throw new Error('Resolve failed');

      // Preflight with Authorization from non-local Origin must return 200/204 with ACAO
      const preflight = await fetch(`${base}/api/projects`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://pwa.example.com',
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'authorization,content-type',
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe('https://pwa.example.com');

      const events: ServerWsEvent[] = [];
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(resolved.deviceToken)}`
      );
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      ws.on('message', (buf) => {
        try {
          events.push(JSON.parse(buf.toString()) as ServerWsEvent);
        } catch {
          // ignore
        }
      });

      rt.broadcast({
        type: 'run:delta',
        payload: {
          runId: 'run-a',
          sessionId: pmoSess.id,
          projectId: projAId,
          roleId: 'role-pmo',
          delta: 'VISIBLE_TO_ALICE',
        },
      });
      rt.broadcast({
        type: 'run:delta',
        payload: {
          runId: 'run-b',
          sessionId: 'sess-b',
          projectId: projBId,
          roleId: 'role-pmo',
          delta: 'HIDDEN_SECRET_DELTA',
        },
      });
      await new Promise((r) => setTimeout(r, 80));
      ws.close();

      const deltas = events
        .filter((e): e is Extract<ServerWsEvent, { type: 'run:delta' }> => e.type === 'run:delta')
        .map((e) => e.payload.delta);
      expect(deltas).toContain('VISIBLE_TO_ALICE');
      expect(deltas).not.toContain('HIDDEN_SECRET_DELTA');
    } finally {
      await rt.close();
    }
  });

  it('never falls back locally onto remote peer engines when primary CLI is missing', () => {
    const tmp = makeTempDir('cove-p0-quota-');
    const db = createDatabase(path.join(tmp, 'quota.db'));
    seedDatabase(db);
    const now = Date.now();
    // Make codex unavailable and register a healthy remote engine
    db.prepare(`UPDATE engines SET health_status = 'missing' WHERE id != 'mock'`).run();
    db.prepare(
      `INSERT INTO engines (
        id, name, type, binary_path, default_model, default_effort,
        available_models, available_efforts, env_vars, health_status, last_checked_at
      ) VALUES ('remote-pw1-codex', 'Friend Codex', 'codex', 'remote://pw1/codex', 'gpt-5', 'medium', '["gpt-5"]', '["medium"]', ?, 'ok', ?)`
    ).run(JSON.stringify({ COVE_REMOTE_WORKER_ID: 'peer-pw1', COVE_REMOTE_ENGINE_ID: 'codex' }), now);

    const qt = new QuotaTracker(db);
    const role: Role = {
      id: 'role-backend',
      slug: 'backend',
      name: 'Backend',
      title: 'Backend',
      description: '',
      systemPrompt: '',
      permission: 'worktree_write',
      primaryEngineId: 'codex',
      primaryModel: 'gpt-5',
      primaryEffort: 'medium',
      fallbackChain: [],
      skillNames: [],
      avatarKey: 'backend',
      accentColor: '#3b82f6',
      isCoordinator: false,
      sortOrder: 1,
    };

    const resolved = qt.resolveEngineForRole(role);
    expect(resolved.engine.id).toBe('mock');
    expect(resolved.engine.envVars?.COVE_REMOTE_WORKER_ID).toBeUndefined();
    db.close();
  });

  it('packages dirty worktree into hidden ref without polluting HEAD and preserves stagingRef on apply mismatch', async () => {
    const repoA = makeTempDir('cove-p0-gitA-');
    const repoB = makeTempDir('cove-p0-gitB-');
    initGitRepo(repoA);

    const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoA }).toString().trim();
    const logCountBefore = Number(
      execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: repoA }).toString().trim()
    );

    // Dirty A's working tree
    fs.writeFileSync(path.join(repoA, 'local-dirty.txt'), 'uncommitted local work\n', 'utf8');
    const prepared = await prepareLocalWorktreeForRemote(repoA, 'run-dirty-1');
    expect(prepared.createdWipCommit).toBe(true);
    expect(prepared.branchName).toBe('refs/cove-base/run-dirty-1');

    // HEAD and branch commit count on A must remain untouched!
    const headAfterPrep = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoA }).toString().trim();
    const logCountAfterPrep = Number(
      execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: repoA }).toString().trim()
    );
    expect(headAfterPrep).toBe(headBefore);
    expect(logCountAfterPrep).toBe(logCountBefore);

    // Sync to B via direct local file:// remote URL & simulate B adding a file and pushing stagingRef
    await syncRepoFromRemoteProxy({
      proxyUrl: repoA,
      targetDir: repoB,
      branchName: prepared.branchName,
    });
    expect(fs.readFileSync(path.join(repoB, 'local-dirty.txt'), 'utf8')).toContain('uncommitted');
    fs.writeFileSync(path.join(repoB, 'remote-added.txt'), 'added remotely\n', 'utf8');
    await pushChangesToRemoteStagingRef({
      targetDir: repoB,
      stagingRef: prepared.stagingRef,
      commitMessage: 'Remote work',
    });

    // Apply cleanly back into A's working tree without modifying HEAD
    const res = await applyRemotePushToWorktree(repoA, prepared.stagingRef);
    expect(res.updated).toBe(true);
    expect(res.changedFiles).toContain('remote-added.txt');
    expect(fs.readFileSync(path.join(repoA, 'remote-added.txt'), 'utf8')).toBe('added remotely\n');
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoA }).toString().trim()).toBe(headBefore);

    // Now verify stagingRef is preserved (not deleted) if local HEAD changed before apply
    const prep2 = await prepareLocalWorktreeForRemote(repoA, 'run-mismatch-2');
    await syncRepoFromRemoteProxy({
      proxyUrl: repoA,
      targetDir: repoB,
      branchName: prep2.branchName,
    });
    fs.writeFileSync(path.join(repoB, 'lost-check.txt'), 'keep me\n', 'utf8');
    await pushChangesToRemoteStagingRef({
      targetDir: repoB,
      stagingRef: prep2.stagingRef,
      commitMessage: 'Must survive conflict',
    });

    // User makes a new local commit on A while B was running
    fs.writeFileSync(path.join(repoA, 'concurrent.txt'), 'new commit\n', 'utf8');
    execFileSync('git', ['add', 'concurrent.txt'], { cwd: repoA });
    execFileSync('git', ['commit', '-m', 'concurrent commit'], { cwd: repoA });

    await expect(applyRemotePushToWorktree(repoA, prep2.stagingRef)).rejects.toThrow(prep2.stagingRef);
    const preservedRef = execFileSync('git', ['show-ref', '--verify', '--hash', prep2.stagingRef], {
      cwd: repoA,
    })
      .toString()
      .trim();
    expect(preservedRef.length).toBeGreaterThan(10);
  });

  it('wires HTTP MCP config for ClaudeAdapter and enforces trust-tiered remote MCP allowlist', async () => {
    const tmp = makeTempDir('cove-p0-claude-');
    const mockClaude = path.join(tmp, 'mock-claude.mjs');
    const seenConfigPath = path.join(tmp, 'seen.json');
    fs.writeFileSync(
      mockClaude,
      `#!/usr/bin/env node
import fs from 'node:fs';
const idx = process.argv.indexOf('--mcp-config');
const cfgPath = idx !== -1 ? process.argv[idx + 1] : '';
const cfg = cfgPath ? fs.readFileSync(cfgPath, 'utf8') : '';
fs.writeFileSync(${JSON.stringify(seenConfigPath)}, JSON.stringify({ cfgPath, cfg }));
console.log(JSON.stringify({ type: 'result', result: 'OK_CLAUDE_MCP' }));
`,
      { mode: 0o755 }
    );

    const adapter = new ClaudeAdapter();
    const reply = await adapter.run({
      engine: {
        id: 'claude-test',
        name: 'Claude Test',
        type: 'claude',
        binaryPath: mockClaude,
        defaultModel: 'sonnet',
        defaultEffort: 'medium',
        availableModels: ['sonnet'],
        availableEfforts: ['medium'],
        healthStatus: 'ok',
        healthMessage: 'ok',
        window3hLimitTokens: 1000,
        window7dLimitTokens: 10000,
      },
      prompt: 'hi',
      cwd: tmp,
      model: 'sonnet',
      permission: 'worktree_write',
      mcpConfigPath: path.join(tmp, 'legacy-stdio.mcp.json'),
      mcpHttpUrl: 'http://127.0.0.1:4321/mcp?mcpToken=secret-tok',
      onEvent: () => {},
    });
    expect(reply).toBe('OK_CLAUDE_MCP');
    const seen = JSON.parse(fs.readFileSync(seenConfigPath, 'utf8')) as {
      cfgPath: string;
      cfg: string;
    };
    expect(seen.cfg).toContain('http://127.0.0.1:4321/mcp?mcpToken=secret-tok');
    expect(fs.existsSync(seen.cfgPath)).toBe(false);

    // Trust-tiered MCP allowlist verification
    expect(REMOTE_MCP_ALLOWED_TOOLS.has('local_verify')).toBe(false);
    expect(getAllowedRemoteMcpTools('friend').has('subagent_spawn')).toBe(true);
    expect(getAllowedRemoteMcpTools('friend').has('worktree_merge')).toBe(false);
    expect(getAllowedRemoteMcpTools('self_24x7').has('worktree_merge')).toBe(true);
    expect(getAllowedRemoteMcpTools('self_24x7').has('goal_upsert')).toBe(true);
  });

  it('supports 1-click instant-share generating coveworker://direct and instant connectPeer without relay', async () => {
    const repoA = makeTempDir('cove-instant-a-');
    const repoB = makeTempDir('cove-instant-b-');
    initGitRepo(repoA);
    initGitRepo(repoB);
    const dataA = makeTempDir('cove-instant-dataA-');
    const dataB = makeTempDir('cove-instant-dataB-');

    const daemonA: DaemonRuntime = createDaemonRuntime({
      paths: makePaths(dataA),
      defaultRepoPath: repoA,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });
    const daemonB: DaemonRuntime = createDaemonRuntime({
      paths: makePaths(dataB),
      defaultRepoPath: repoB,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });

    await new Promise<void>((r) => daemonA.server.listen(0, '127.0.0.1', () => r()));
    await new Promise<void>((r) => daemonB.server.listen(0, '127.0.0.1', () => r()));
    const portA = (daemonA.server.address() as { port: number }).port;
    const portB = (daemonB.server.address() as { port: number }).port;
    const baseA = `http://127.0.0.1:${portA}`;
    const baseB = `http://127.0.0.1:${portB}`;

    try {
      // Configure directUrl to loopback portB so test works deterministically without firewall
      await fetch(`${baseB}/api/relay/config`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ directUrl: baseB }),
      });

      // 1 click on Host B: instant-share turns on sharing + returns coveworker://direct?...
      const shareRes = await fetch(`${baseB}/api/relay/instant-share`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ trustTier: 'self_24x7' }),
      });
      expect(shareRes.status).toBe(201);
      const shareJson = (await shareRes.json()) as {
        mode: 'direct' | 'relay';
        shareUrl: string;
        policy: { enabled: boolean; trustTier: string };
      };
      expect(shareJson.mode).toBe('direct');
      expect(shareJson.shareUrl.startsWith('coveworker://direct?')).toBe(true);
      expect(shareJson.policy.enabled).toBe(true);
      expect(shareJson.policy.trustTier).toBe('self_24x7');

      // 1 paste on Caller A: connectPeer parses coveworker://direct?... and connects immediately!
      const connRes = await fetch(`${baseA}/api/relay/peer-workers/connect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: '好友的 Mac',
          pairUrl: shareJson.shareUrl,
        }),
      });
      expect(connRes.status).toBe(201);
      const connJson = (await connRes.json()) as {
        mode: string;
        status: string;
        trustTier: string;
      };
      expect(connJson.mode).toBe('direct');
      expect(connJson.status).toBe('online');
      expect(connJson.trustTier).toBe('self_24x7');
    } finally {
      await daemonA.close();
      await daemonB.close();
    }
  });

  it('keeps role_dispatch prompts isolated in child task_genie sessions instead of leaking into Primary PMO console', async () => {
    const repo = makeTempDir('cove-role-dispatch-repo-');
    initGitRepo(repo);
    const dataDir = makeTempDir('cove-role-dispatch-data-');

    const daemon: DaemonRuntime = createDaemonRuntime({
      paths: makePaths(dataDir),
      defaultRepoPath: repo,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });
    await new Promise<void>((r) => daemon.server.listen(0, '127.0.0.1', () => r()));
    const port = (daemon.server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      // Route all roles to mock engine so role_dispatch executes deterministically
      daemon.db
        .prepare(`UPDATE engines SET health_status = 'ok' WHERE id = 'mock'`)
        .run();
      daemon.db
        .prepare(`UPDATE roles SET primary_engine_id = 'mock'`)
        .run();

      const project = (
        daemon.db.prepare('SELECT id FROM projects LIMIT 1').get() as { id: string }
      ).id;
      const primaryPmo = daemon.pmo.getPrimaryPmoSession(project);
      expect(primaryPmo).toBeTruthy();

      // Create a goal so role_dispatch includes goalId just like in production
      const goalRes = await fetch(`${base}/api/goals`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          projectId: project,
          title: '资产根因排查',
          description: '排查资产映射遗漏',
          track: 'side',
        }),
      });
      expect(goalRes.status).toBe(201);
      const goal = (await goalRes.json()) as { id: string };

      const dispatchPrompt = '【PMO 派单 · 只读根因排查】检查资产映射链路';

      // Call role_dispatch via /mcp WITHOUT sessionId to verify fallback never writes into Primary PMO
      const mcpRes = await fetch(`${base}/mcp?projectId=${encodeURIComponent(project)}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'role_dispatch',
            arguments: {
              projectId: project,
              roleSlug: 'backend',
              goalId: goal.id,
              content: dispatchPrompt,
            },
          },
        }),
      });
      expect(mcpRes.status).toBe(200);
      const mcpText = await mcpRes.text();
      expect(mcpText).toContain('childSessionId');

      // Primary PMO console must NOT contain the dispatched prompt as a user bubble
      const pmoMsgsRes = await fetch(`${base}/api/sessions/${primaryPmo!.id}/messages`);
      const pmoMsgs = (await pmoMsgsRes.json()) as Array<{ senderType: string; content: string }>;
      expect(pmoMsgs.some((m) => m.content.includes(dispatchPrompt))).toBe(false);

      // An isolated task_genie child session should hold the dispatched prompt
      const sessRes = await fetch(`${base}/api/sessions?projectId=${encodeURIComponent(project)}`);
      const sessions = (await sessRes.json()) as Array<{
        id: string;
        pmoRole: string;
        goalId: string | null;
      }>;
      const genieChild = sessions.find(
        (s) => s.pmoRole === 'task_genie' && s.goalId === goal.id
      );
      expect(genieChild).toBeTruthy();

      const childMsgsRes = await fetch(`${base}/api/sessions/${genieChild!.id}/messages`);
      const childMsgs = (await childMsgsRes.json()) as Array<{
        senderType: string;
        content: string;
      }>;
      expect(
        childMsgs.some((m) => m.senderType === 'user' && m.content === dispatchPrompt)
      ).toBe(true);
    } finally {
      await daemon.close();
    }
  });

  it('runs Agent-driven compaction & PMO shift handover and injects anchors into the next model prompt', async () => {
    const repo = makeTempDir('cove-handover-repo-');
    initGitRepo(repo);
    const dataDir = makeTempDir('cove-handover-data-');

    const daemon: DaemonRuntime = createDaemonRuntime({
      paths: makePaths(dataDir),
      defaultRepoPath: repo,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });
    await new Promise<void>((r) => daemon.server.listen(0, '127.0.0.1', () => r()));
    const port = (daemon.server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    const capturedSystemPrompts: Array<{ sessionId: string; prompt: string; systemPrompt: string }> =
      [];
    const origPick = daemon.workerRegistry.pickWorker.bind(daemon.workerRegistry);
    daemon.workerRegistry.pickWorker = ((engineType, preferredId) => {
      const worker = origPick(engineType, preferredId);
      return {
        ...worker,
        execute: async (spec, hooks) => {
          capturedSystemPrompts.push({
            sessionId: spec.sessionId,
            prompt: spec.prompt,
            systemPrompt: spec.systemPrompt || '',
          });
          return worker.execute(spec, hooks);
        },
        cancel: (runId) => worker.cancel(runId),
      };
    }) as typeof daemon.workerRegistry.pickWorker;

    try {
      daemon.db.prepare(`UPDATE engines SET health_status = 'ok' WHERE id = 'mock'`).run();
      daemon.db.prepare(`UPDATE roles SET primary_engine_id = 'mock'`).run();

      const project = (
        daemon.db.prepare('SELECT id FROM projects LIMIT 1').get() as { id: string }
      ).id;
      const primaryPmo = daemon.pmo.getPrimaryPmoSession(project)!;

      // 1) Have an initial conversation turn on Primary PMO
      const chat1 = await fetch(`${base}/api/sessions/${primaryPmo.id}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: '确认按 opt_1 执行，保持只读根因排查，不要修改源码。' }),
      });
      expect(chat1.status).toBe(200);

      // 2) Run Agent-driven /compact
      const compactRes = await fetch(`${base}/api/sessions/${primaryPmo.id}/compact`, {
        method: 'POST',
      });
      expect(compactRes.status).toBe(200);
      const compactJson = (await compactRes.json()) as {
        session: { externalSessionId: string | null; compactionCount: number };
        summaryMessageId: string;
        summarySource: 'agent' | 'fallback';
      };
      expect(compactJson.summarySource).toBe('agent');
      expect(compactJson.session.externalSessionId).toBeNull();
      expect(compactJson.session.compactionCount).toBe(1);

      // Verify compaction prompt reached the Agent summarizer
      expect(
        capturedSystemPrompts.some((c) => c.prompt.includes('[COVE_HANDOVER_SUMMARY] mode=compact'))
      ).toBe(true);

      // 3) Next chat turn after /compact MUST receive the compaction anchor in systemPrompt
      capturedSystemPrompts.length = 0;
      const chat2 = await fetch(`${base}/api/sessions/${primaryPmo.id}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: '继续汇报根因排查进度' }),
      });
      expect(chat2.status).toBe(200);
      expect(capturedSystemPrompts.length).toBeGreaterThan(0);
      expect(capturedSystemPrompts[0].systemPrompt).toContain('本会话上下文压缩交接锚点');
      expect(capturedSystemPrompts[0].systemPrompt).toContain('核心目标与当前阶段');

      // 4) Run Agent-driven PMO shift rotation
      capturedSystemPrompts.length = 0;
      const rotRes = await fetch(`${base}/api/projects/${project}/pmo/rotate`, {
        method: 'POST',
      });
      expect(rotRes.status).toBe(201);
      const rotJson = (await rotRes.json()) as {
        previous: { id: string; pmoRole: string };
        current: { id: string; pmoRole: string };
        handoffSummary: string;
        summarySource: 'agent' | 'fallback';
      };
      expect(rotJson.summarySource).toBe('agent');
      expect(rotJson.previous.pmoRole).toBe('archived_readonly');
      expect(rotJson.current.pmoRole).toBe('primary');
      expect(rotJson.handoffSummary).toContain('上一班次 Agent 交接备忘录');
      expect(
        capturedSystemPrompts.some((c) => c.prompt.includes('[COVE_HANDOVER_SUMMARY] mode=rotate'))
      ).toBe(true);

      // 5) First turn on the NEW PMO shift MUST receive the rotation handover memo in systemPrompt
      capturedSystemPrompts.length = 0;
      const chatNewShift = await fetch(`${base}/api/sessions/${rotJson.current.id}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: '新班次接手，汇报一下当前重点' }),
      });
      expect(chatNewShift.status).toBe(200);
      expect(capturedSystemPrompts.length).toBeGreaterThan(0);
      expect(capturedSystemPrompts[0].systemPrompt).toContain('上一任 PMO 换班交接备忘录');
      expect(capturedSystemPrompts[0].systemPrompt).toContain('核心目标与当前阶段');
    } finally {
      await daemon.close();
    }
  });

  it('enforces progressive disclosure on side-task prompts and scopes MCP tools by role & intent', async () => {
    const basicSideTools = resolveAllowedMcpTools({
      permission: 'worktree_write',
      isCoordinator: false,
      pmoRole: 'task_overview',
      roleSlug: 'god',
      explicitSkillNames: ['cove-routing'],
      prompt: '你好',
    });
    expect(basicSideTools).toContain('board_read');
    expect(basicSideTools).toContain('subagent_spawn');
    expect(basicSideTools).not.toContain('desktop_click');
    expect(basicSideTools).not.toContain('tabbit_open');
    expect(basicSideTools).not.toContain('goals_clear');

    const browserDesktopTools = resolveAllowedMcpTools({
      permission: 'worktree_write',
      isCoordinator: false,
      pmoRole: 'task_overview',
      roleSlug: 'god',
      prompt: '请打开浏览器并截屏检查登录页',
    });
    expect(browserDesktopTools).toContain('tabbit_open');
    expect(browserDesktopTools).toContain('desktop_screenshot');
    expect(browserDesktopTools).toContain('desktop_click');

    const readOnlyTools = resolveAllowedMcpTools({
      permission: 'read_only',
      isCoordinator: false,
      pmoRole: 'task_overview',
      roleSlug: 'reviewer',
      prompt: '帮我审查代码',
    });
    expect(readOnlyTools).toContain('board_read');
    expect(readOnlyTools).not.toContain('goal_upsert');
    expect(readOnlyTools).not.toContain('desktop_click');
    expect(readOnlyTools).not.toContain('tabbit_open');

    const checkerTabbitTools = resolveAllowedMcpTools({
      permission: 'read_only',
      isCoordinator: false,
      pmoRole: 'task_genie',
      roleSlug: 'fact-checker',
      prompt: '按 cove-tabbit 技能规范只读检查生产站',
    });
    expect(checkerTabbitTools).toContain('tabbit_diagnose');
    expect(checkerTabbitTools).toContain('tabbit_open');
    expect(checkerTabbitTools).toContain('tabbit_run');
    expect(checkerTabbitTools).toContain('tabbit_finish');
    expect(checkerTabbitTools).not.toContain('goal_upsert');
    expect(checkerTabbitTools).not.toContain('worktree_merge');

    // Primary PMO normal turns do NOT expose loop_schedule (preventing token-burning polling loops);
    // loop_schedule is progressively exposed only on explicit /loop / 定时 / 巡检 intent.
    const normalPmoTools = resolveAllowedMcpTools({
      permission: 'full_write',
      isCoordinator: true,
      pmoRole: 'primary',
      roleSlug: 'pmo',
      prompt: '派出三路专才并行推进阶段一',
      originKind: 'chat',
    });
    expect(normalPmoTools).not.toContain('loop_schedule');
    expect(normalPmoTools).not.toContain('lead_dispatch');
    expect(normalPmoTools).toContain('subagent_close');

    // System wake / auto-resume turns NEVER expose loop_schedule even if text mentions 巡检/定时
    const wakePmoTools = resolveAllowedMcpTools({
      permission: 'full_write',
      isCoordinator: true,
      pmoRole: 'primary',
      roleSlug: 'pmo',
      prompt: '后台专才已完成定时检查任务，请汇总进展',
      originKind: 'pmo_wake',
    });
    expect(wakePmoTools).not.toContain('loop_schedule');

    const explicitLoopPmoTools = resolveAllowedMcpTools({
      permission: 'full_write',
      isCoordinator: true,
      pmoRole: 'primary',
      roleSlug: 'pmo',
      prompt: '/loop 每隔 5 分钟巡检线上服务健康状态',
      originKind: 'chat',
    });
    expect(explicitLoopPmoTools).toContain('loop_schedule');

    const tmpRoot = makeTempDir('cove-progressive-');
    const repoDir = path.join(tmpRoot, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);
    const daemon = createDaemonRuntime({
      paths: makePaths(tmpRoot),
      defaultRepoPath: repoDir,
      skipInitialHealthCheck: true,
      seedDemoData: false,
      disableAutoResume: true,
    });
    daemon.db.prepare(`UPDATE engines SET health_status = 'missing' WHERE id != 'mock'`).run();

    const captured: Array<{ prompt: string; systemPrompt: string; mcpHttpUrl?: string | null }> = [];
    const origPick = daemon.workerRegistry.pickWorker.bind(daemon.workerRegistry);
    daemon.workerRegistry.pickWorker = ((engineType, preferredId) => {
      const worker = origPick(engineType, preferredId);
      return {
        ...worker,
        execute: async (spec, hooks) => {
          captured.push({
            prompt: spec.prompt,
            systemPrompt: spec.systemPrompt || '',
            mcpHttpUrl: spec.mcpHttpUrl,
          });
          return worker.execute(spec, hooks);
        },
        cancel: (runId) => worker.cancel(runId),
      };
    }) as typeof daemon.workerRegistry.pickWorker;

    try {
      await new Promise<void>((r) => daemon.server.listen(0, '127.0.0.1', () => r()));
      const port = (daemon.server.address() as { port: number }).port;
      const base = `http://127.0.0.1:${port}`;
      daemon.db.prepare(`UPDATE engines SET health_status = 'ok' WHERE id = 'mock'`).run();
      daemon.db.prepare(`UPDATE roles SET primary_engine_id = 'mock'`).run();
      const proj = daemon.db.prepare('SELECT id FROM projects LIMIT 1').get() as { id: string };
      daemon.db
        .prepare('UPDATE projects SET first_principles = ? WHERE id = ?')
        .run('UNIQUE_FIRST_PRINCIPLES_ANCHOR_XYZ', proj.id);

      // Seed an unrelated open incident on the project
      daemon.pmo.reportIncidentToPmo({
        projectId: proj.id,
        severity: 'blocker',
        category: 'self_reported_blocker',
        roleName: '测试工程师',
        summary: 'UNRELATED_WAVE1_BLOCKER_SECRET',
        wakePmo: false,
      });

      const goalRes = await fetch(`${base}/api/goals`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          projectId: proj.id,
          title: '你好',
          track: 'side',
          assignedRoleId: 'role-backend',
        }),
      });
      const goal = (await goalRes.json()) as { id: string };
      const overview = daemon.pmo.ensureTaskOverviewSession(goal.id);

      const chatRes = await fetch(`${base}/api/sessions/${overview.id}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: '你好' }),
      });
      expect(chatRes.status).toBe(200);
      expect(captured.length).toBe(1);
      // System prompt carries first principles once; user prompt must NOT duplicate it or leak unrelated blockers/board
      expect(captured[0].systemPrompt).toContain('UNIQUE_FIRST_PRINCIPLES_ANCHOR_XYZ');
      expect(captured[0].prompt).not.toContain('UNIQUE_FIRST_PRINCIPLES_ANCHOR_XYZ');
      expect(captured[0].prompt).not.toContain('UNRELATED_WAVE1_BLOCKER_SECRET');
      expect(captured[0].prompt).not.toContain('当前看板快照');
    } finally {
      await daemon.close();
    }
  });
});
