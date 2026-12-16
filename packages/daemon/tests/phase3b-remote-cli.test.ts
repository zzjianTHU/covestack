import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  EngineConfig,
  PeerWorkerConnection,
  Project,
  RemoteHostedJobInfo,
} from '@coveworker/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRelayServer, type RelayServerHandle } from '../../relay/src/server.js';
import { createDaemonRuntime, type DaemonRuntime } from '../src/api/server.js';
import type { DaemonPaths } from '../src/config.js';
import { startApiKeyInjectionProxy } from '../src/relay/api-key-proxy.js';
import { writeTempSandboxProfile } from '../src/relay/sandbox.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

const prevAllowGenericFriend = process.env.COVE_ALLOW_GENERIC_FRIEND;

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
    stallThresholdMs: 90_000,
    heartbeatIntervalMs: 30_000,
  };
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'hello.txt'), 'initial\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
}

function createScriptCli(dir: string, filename = 'friend-cli.mjs'): string {
  const scriptPath = path.join(dir, filename);
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const mode = process.argv[2] || 'work';
if (mode === '--version' || mode === '-v') {
  console.log('1.0.0');
  process.exit(0);
}
const cwd = process.argv[3] || process.cwd();

if (mode === 'slow') {
  console.log('STARTED_SLOW');
  setTimeout(() => process.exit(0), 20000);
} else {
  const helloPath = path.join(cwd, 'hello.txt');
  const prev = fs.existsSync(helloPath) ? fs.readFileSync(helloPath, 'utf8') : '';
  fs.writeFileSync(helloPath, prev + 'edited-by-friend\\n', 'utf8');
  fs.writeFileSync(path.join(cwd, 'friend-feature.ts'), 'export const fromFriend = true;\\n', 'utf8');
  console.log('FRIEND_CLI_DONE');
}
`,
    { mode: 0o755 }
  );
  return scriptPath;
}

beforeAll(() => {
  process.env.COVE_ALLOW_GENERIC_FRIEND = '1';
});

afterAll(() => {
  if (prevAllowGenericFriend === undefined) {
    delete process.env.COVE_ALLOW_GENERIC_FRIEND;
  } else {
    process.env.COVE_ALLOW_GENERIC_FRIEND = prevAllowGenericFriend;
  }
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 3b Remote CLI Sharing & 2-Daemon E2E', () => {
  it('connects A -> B over WSS Relay, dispatches a task using B native CLI, and syncs edits back into A local repo', async () => {
    const relay: RelayServerHandle = await createRelayServer({
      host: '127.0.0.1',
      port: 0,
      secret: 'p3b-secret',
    });

    const repoA = makeTempDir('cove-p3b-repoA-');
    initGitRepo(repoA);
    const dataA = makeTempDir('cove-p3b-dataA-');
    const dataB = makeTempDir('cove-p3b-dataB-');
    const cliDir = makeTempDir('cove-p3b-cli-');
    const scriptCli = createScriptCli(cliDir);

    const daemonB: DaemonRuntime = createDaemonRuntime({
      paths: makePaths(dataB),
      defaultRepoPath: dataB,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });
    const daemonA: DaemonRuntime = createDaemonRuntime({
      paths: makePaths(dataA),
      defaultRepoPath: repoA,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });

    await new Promise<void>((r) => daemonB.server.listen(0, '127.0.0.1', () => r()));
    await new Promise<void>((r) => daemonA.server.listen(0, '127.0.0.1', () => r()));
    const portB = (daemonB.server.address() as { port: number }).port;
    const portA = (daemonA.server.address() as { port: number }).port;
    const baseB = `http://127.0.0.1:${portB}`;
    const baseA = `http://127.0.0.1:${portA}`;
    const relayWs = `ws://127.0.0.1:${relay.port}`;

    try {
      // Configure B relay & register generic CLI on B
      await fetch(`${baseB}/api/relay/config`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          mode: 'relay',
          relayUrl: relayWs,
          relaySecret: 'p3b-secret',
        }),
      });

      const engRes = await fetch(`${baseB}/api/engines`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'friend-script',
          name: 'Friend Codex-Like CLI',
          type: 'generic',
          binaryPath: scriptCli,
          defaultModel: 'friend-v1',
          availableModels: ['friend-v1'],
          argsTemplate: 'work {{cwd}}',
        }),
      });
      expect(engRes.status).toBe(201);

      // Enable share policy on B
      const policyRes = await fetch(`${baseB}/api/relay/share-policy`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          trustTier: 'friend',
          sharedEngineIds: ['friend-script', 'mock'],
          maxConcurrentJobs: 1,
          defaultDailyRunLimit: 20,
        }),
      });
      expect(policyRes.status).toBe(200);

      // Issue pairing ticket on B
      const ticketRes = await fetch(`${baseB}/api/relay/pair/ticket`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'friend_cli', ttlSec: 300 }),
      });
      const ticket = (await ticketRes.json()) as { pairUrl: string };

      // Wait briefly for B's relay connection, then A initiates pairing + auto-approves on B
      await new Promise((r) => setTimeout(r, 150));
      const approveTimer = setInterval(async () => {
        const st = await (await fetch(`${baseB}/api/relay/status`)).json() as {
          pendingClaims: Array<{ claimId: string }>;
        };
        for (const c of st.pendingClaims) {
          await fetch(`${baseB}/api/relay/pair/resolve`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ claimId: c.claimId, approve: true }),
          });
        }
      }, 50);

      const connRes = await fetch(`${baseA}/api/relay/peer-workers/connect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: '好友的小Mac',
          pairUrl: ticket.pairUrl,
          relaySecret: 'p3b-secret',
          trustTier: 'friend',
        }),
      });
      clearInterval(approveTimer);
      expect(connRes.status).toBe(201);
      const conn = (await connRes.json()) as PeerWorkerConnection;
      expect(conn.status).toBe('online');
      expect(conn.offers.some((o) => o.engineId === 'friend-script')).toBe(true);

      // Verify remote engine synced into A's engine registry
      const enginesA = (await (await fetch(`${baseA}/api/engines`)).json()) as EngineConfig[];
      const remoteEngine = enginesA.find((e) => e.id === `remote-${conn.id}-friend-script`);
      expect(remoteEngine).toBeDefined();
      expect(remoteEngine!.healthStatus).toBe('ok');

      // Assign role-frontend on A to use the friend's remote CLI & chat directly
      await fetch(`${baseA}/api/roles/role-frontend`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          primaryEngineId: remoteEngine!.id,
          primaryModel: 'friend-v1',
        }),
      });

      const projectsA = (await (await fetch(`${baseA}/api/projects`)).json()) as Project[];
      const projA = projectsA[0];
      const sessRes = await fetch(`${baseA}/api/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          projectId: projA.id,
          title: 'Remote Friend Task',
          mode: 'worker',
          roleId: 'role-frontend',
        }),
      });
      const sess = (await sessRes.json()) as { id: string };

      const chatRes = await fetch(`${baseA}/api/sessions/${sess.id}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'Please edit hello.txt and add friend-feature.ts' }),
      });
      expect(chatRes.status).toBe(200);
      const chatJson = (await chatRes.json()) as {
        assistantMessages?: Array<{ content: string }>;
      };
      expect(chatJson.assistantMessages?.[0]?.content).toContain('FRIEND_CLI_DONE');

      // A's local Git project directory MUST now contain B's file edits!
      expect(fs.readFileSync(path.join(repoA, 'hello.txt'), 'utf8')).toContain('edited-by-friend');
      expect(fs.readFileSync(path.join(repoA, 'friend-feature.ts'), 'utf8')).toContain('fromFriend = true');

      // Hosted job recorded on B
      const hosted = (await (await fetch(`${baseB}/api/relay/hosted-jobs`)).json()) as RemoteHostedJobInfo[];
      expect(hosted.length).toBeGreaterThanOrEqual(1);
      expect(hosted[0].status).toBe('completed');
    } finally {
      await daemonA.close();
      await daemonB.close();
      await relay.close();
    }
  });

  it('supports Direct WS/HTTP mode (/ws/peer) without a relay and enforces daily quota + host kill switch', async () => {
    const repoA = makeTempDir('cove-p3b-dir-repoA-');
    initGitRepo(repoA);
    const dataA = makeTempDir('cove-p3b-dir-dataA-');
    const dataB = makeTempDir('cove-p3b-dir-dataB-');
    const cliDir = makeTempDir('cove-p3b-dir-cli-');
    const scriptCli = createScriptCli(cliDir);

    const daemonB: DaemonRuntime = createDaemonRuntime({
      paths: makePaths(dataB),
      defaultRepoPath: dataB,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });
    const daemonA: DaemonRuntime = createDaemonRuntime({
      paths: makePaths(dataA),
      defaultRepoPath: repoA,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });

    await new Promise<void>((r) => daemonB.server.listen(0, '127.0.0.1', () => r()));
    await new Promise<void>((r) => daemonA.server.listen(0, '127.0.0.1', () => r()));
    const portB = (daemonB.server.address() as { port: number }).port;
    const portA = (daemonA.server.address() as { port: number }).port;
    const baseB = `http://127.0.0.1:${portB}`;
    const baseA = `http://127.0.0.1:${portA}`;

    try {
      await fetch(`${baseB}/api/engines`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'fast-cli',
          name: '24x7 Fast CLI',
          type: 'generic',
          binaryPath: scriptCli,
          defaultModel: 'v1',
          availableModels: ['v1'],
          argsTemplate: 'work {{cwd}}',
        }),
      });
      await fetch(`${baseB}/api/engines`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'slow-cli',
          name: 'Slow CLI',
          type: 'generic',
          binaryPath: scriptCli,
          defaultModel: 'v1',
          availableModels: ['v1'],
          argsTemplate: 'slow {{cwd}}',
        }),
      });

      await fetch(`${baseB}/api/relay/share-policy`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          trustTier: 'friend',
          sharedEngineIds: ['fast-cli', 'slow-cli'],
          maxConcurrentJobs: 1,
          defaultDailyRunLimit: 2,
        }),
      });

      // Create an active device token on B directly through pairing flow
      const ticket = daemonB.pairingManager.createTicket({ kind: 'friend_cli', dailyRunLimit: 2 });
      const ts = Date.now();
      const { buildPairingSignaturePayload, signPayload } = await import('../src/relay/identity.js');
      const sig = signPayload(
        daemonA.hostIdentity.privkeyPem,
        buildPairingSignaturePayload({
          ticketId: ticket.id,
          secret: ticket.secret!,
          peerPubkey: daemonA.hostIdentity.pubkey,
          displayName: 'Direct Caller A',
          timestamp: ts,
        })
      );
      const claimRes = daemonB.pairingManager.submitClaim({
        ticketId: ticket.id,
        secret: ticket.secret!,
        peerPubkey: daemonA.hostIdentity.pubkey,
        displayName: 'Direct Caller A',
        signature: sig,
        timestamp: ts,
      });
      expect(claimRes.ok).toBe(true);
      if (!claimRes.ok) throw new Error('Claim failed');
      const approved = daemonB.pairingManager.resolveClaim({
        claimId: claimRes.claim.claimId,
        approve: true,
        dailyRunLimit: 2,
      });
      expect(approved.ok && approved.approved).toBe(true);
      const deviceToken = approved.ok ? approved.deviceToken! : '';

      // Connect A -> B via Direct mode (Tailscale/LAN path)
      const connRes = await fetch(`${baseA}/api/relay/peer-workers/connect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'My 24x7 Tailscale',
          mode: 'direct',
          trustTier: 'friend',
          directUrl: `http://127.0.0.1:${portB}`,
          deviceToken,
        }),
      });
      expect(connRes.status).toBe(201);
      const conn = (await connRes.json()) as PeerWorkerConnection;
      expect(conn.status).toBe('online');

      // Run 1: Fast CLI edits A's local repo cleanly
      const projectsA = (await (await fetch(`${baseA}/api/projects`)).json()) as Project[];
      const projA = projectsA[0];
      await fetch(`${baseA}/api/roles/role-backend`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          primaryEngineId: `remote-${conn.id}-fast-cli`,
          primaryModel: 'v1',
          fallbackChain: [],
        }),
      });
      const sess1 = (await (
        await fetch(`${baseA}/api/sessions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ projectId: projA.id, title: 'Direct Run 1', mode: 'worker', roleId: 'role-backend' }),
        })
      ).json()) as { id: string };
      const r1 = await fetch(`${baseA}/api/sessions/${sess1.id}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'edit directly' }),
      });
      expect(r1.status).toBe(200);
      expect(fs.readFileSync(path.join(repoA, 'friend-feature.ts'), 'utf8')).toContain('fromFriend = true');

      // Run 2: Slow CLI killed instantly by B-side stopHostedJob
      await fetch(`${baseA}/api/roles/role-backend`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          primaryEngineId: `remote-${conn.id}-slow-cli`,
          primaryModel: 'v1',
          fallbackChain: [],
        }),
      });
      const sess2 = (await (
        await fetch(`${baseA}/api/sessions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ projectId: projA.id, title: 'Slow Kill', mode: 'worker', roleId: 'role-backend' }),
        })
      ).json()) as { id: string };

      const slowPromise = fetch(`${baseA}/api/sessions/${sess2.id}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'run slow' }),
      });

      let killed = false;
      for (let i = 0; i < 40 && !killed; i++) {
        await new Promise((r) => setTimeout(r, 50));
        const active = (await (await fetch(`${baseB}/api/relay/hosted-jobs`)).json()) as RemoteHostedJobInfo[];
        const runningJob = active.find((j) => j.status === 'running');
        if (runningJob) {
          const stopRes = await fetch(`${baseB}/api/relay/hosted-jobs/${runningJob.runId}/stop`, {
            method: 'POST',
          });
          expect(stopRes.status).toBe(200);
          killed = true;
        }
      }
      expect(killed).toBe(true);
      await slowPromise;

      // Run 3: Should be rejected because dailyRunLimit = 2 was reached!
      const sess3 = (await (
        await fetch(`${baseA}/api/sessions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ projectId: projA.id, title: 'Over Quota', mode: 'worker', roleId: 'role-backend' }),
        })
      ).json()) as { id: string };
      const r3 = await fetch(`${baseA}/api/sessions/${sess3.id}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'exceed quota' }),
      });
      expect(r3.status).toBe(500);
      const r3Json = (await r3.json()) as {
        error?: string;
      };
      expect(r3Json.error).toContain('上限');
    } finally {
      await daemonA.close();
      await daemonB.close();
    }
  });

  it('enforces API key injection proxy isolation and macOS Seatbelt read/write boundaries', async () => {
    // 1. API Key injection proxy
    let seenHeaders: http.IncomingHttpHeaders = {};
    const upstream = http.createServer((req, res) => {
      seenHeaders = req.headers;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startApiKeyInjectionProxy({
      targetBaseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      injectHeaders: { 'x-api-key': 'real-secret-never-leaked' },
      stripHeaders: ['x-api-key'],
    });
    try {
      const resp = await fetch(`${proxy.proxyBaseUrl}/messages`, {
        headers: { 'x-api-key': 'cove-proxy-placeholder' },
      });
      expect(resp.status).toBe(200);
      expect(seenHeaders['x-api-key']).toBe('real-secret-never-leaked');
    } finally {
      await proxy.close();
      upstream.close();
    }

    // 2. macOS Seatbelt sandbox-exec verification
    if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
      const sandboxWork = makeTempDir('cove-p3b-sb-wt-');
      const secretDir = makeTempDir('cove-p3b-sb-secret-');
      const canaryPath = path.join(secretDir, 'canary-key.txt');
      fs.writeFileSync(canaryPath, 'TOP_SECRET', 'utf8');

      const profile = writeTempSandboxProfile(sandboxWork, {
        allowedWriteDirs: [sandboxWork],
        extraDeniedReadPaths: [secretDir],
      });
      try {
        // Writing inside allowed dir succeeds
        await execFileAsync('/usr/bin/sandbox-exec', [
          '-f',
          profile.profilePath,
          '/bin/sh',
          '-c',
          `echo ok > "${path.join(sandboxWork, 'allowed.txt')}"`,
        ]);
        expect(fs.readFileSync(path.join(sandboxWork, 'allowed.txt'), 'utf8').trim()).toBe('ok');

        // Reading denied secret canary fails with EPERM / Operation not permitted
        await expect(
          execFileAsync('/usr/bin/sandbox-exec', [
            '-f',
            profile.profilePath,
            '/bin/cat',
            canaryPath,
          ])
        ).rejects.toThrow(/Operation not permitted|not permitted/i);
      } finally {
        profile.cleanup();
      }
    }
  });
});
