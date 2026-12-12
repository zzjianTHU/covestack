import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  NodeIdentityInfo,
  PairingTicketInfo,
  PendingPairingRequest,
  Project,
  ServerWsEvent,
  TrustedDeviceInfo,
} from '@coveworker/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createRelayServer, type RelayServerHandle } from '../../relay/src/server.js';
import { createDaemonRuntime, type DaemonRuntime } from '../src/api/server.js';
import type { DaemonPaths } from '../src/config.js';
import { createDatabase } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { computeRepoTreeHash, ProgressCircuitBreaker } from '../src/orchestrator/progress-circuit.js';
import {
  buildPairingSignaturePayload,
  loadOrCreateNodeIdentity,
  signPayload,
} from '../src/relay/identity.js';
import { PersistentWorktreeLeaseManager, WorktreeWriteLock } from '../src/workers/write-lock.js';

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

function nextWsJson(ws: WebSocket, predicate?: (msg: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error('Timed out waiting for WebSocket message'));
    }, 5000);
    const onMsg = (raw: WebSocket.RawData) => {
      try {
        const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (!predicate || predicate(parsed)) {
          clearTimeout(timer);
          ws.off('message', onMsg);
          resolve(parsed);
        }
      } catch {
        // ignore non-json
      }
    };
    ws.on('message', onMsg);
  });
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 2A Relay, AuthZ, Leases & Circuit Breaker', () => {
  it('enforces single-use pairing tickets, Ed25519 signature checks, expiry, and project-scoped roles', async () => {
    const root = makeTempDir('cove-p2-authz-');
    const paths = makePaths(root);
    const runtime: DaemonRuntime = createDaemonRuntime({
      paths,
      defaultRepoPath: root,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableRelayAutoStart: true,
      disableAutoUpdateCheck: true,
    });
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = runtime.server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Create two projects: projA and projB
      const projARes = await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Project A', repoPath: root }),
      });
      const projA = (await projARes.json()) as Project;
      const projBRes = await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Project B', repoPath: root }),
      });
      const projB = (await projBRes.json()) as Project;

      // Owner pubkey seeded into project_members for both projects
      const statusRes = await fetch(`${baseUrl}/api/relay/status`);
      const statusJson = (await statusRes.json()) as {
        identity: NodeIdentityInfo;
        config: { relayUrl: string };
      };
      expect(statusJson.config.relayUrl).toBe('');
      expect(fs.statSync(path.join(root, 'identity.json')).mode & 0o777).toBe(0o600);
      const membersRes = await fetch(`${baseUrl}/api/projects/${projA.id}/members`);
      const members = (await membersRes.json()) as Array<{ peerPubkey: string; role: string }>;
      expect(members.some((m) => m.peerPubkey === statusJson.identity.pubkey && m.role === 'owner')).toBe(true);

      // Expired ticket should return 410
      const expiredTicket = runtime.pairingManager.createTicket({
        kind: 'project_member',
        projectId: projA.id,
        ttlSec: -1,
      });
      const clientDir = makeTempDir('cove-p2-client-');
      const clientId = loadOrCreateNodeIdentity(clientDir);
      const now = Date.now();
      const expiredSig = signPayload(
        clientId.privkeyPem,
        buildPairingSignaturePayload({
          ticketId: expiredTicket.id,
          secret: expiredTicket.secret!,
          peerPubkey: clientId.pubkey,
          displayName: 'Bob Laptop',
          timestamp: now,
        })
      );
      const expRes = await fetch(`${baseUrl}/api/relay/pair/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ticketId: expiredTicket.id,
          secret: expiredTicket.secret,
          peerPubkey: clientId.pubkey,
          displayName: 'Bob Laptop',
          signature: expiredSig,
          timestamp: now,
        }),
      });
      expect(expRes.status).toBe(410);

      // Valid contributor ticket for Project A only
      const ticketRes = await fetch(`${baseUrl}/api/relay/pair/ticket`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'project_member',
          projectId: projA.id,
          suggestedRole: 'contributor',
          ttlSec: 300,
        }),
      });
      expect(ticketRes.status).toBe(201);
      const ticket = (await ticketRes.json()) as PairingTicketInfo;

      // Bad signature rejected 403 without consuming ticket
      const badSigRes = await fetch(`${baseUrl}/api/relay/pair/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ticketId: ticket.id,
          secret: ticket.secret,
          peerPubkey: clientId.pubkey,
          displayName: 'Bob Laptop',
          signature: 'invalid_sig_value_long_enough_for_schema',
          timestamp: now,
        }),
      });
      expect(badSigRes.status).toBe(403);

      // Valid signature succeeds & consumes ticket atomically
      const validSig = signPayload(
        clientId.privkeyPem,
        buildPairingSignaturePayload({
          ticketId: ticket.id,
          secret: ticket.secret!,
          peerPubkey: clientId.pubkey,
          displayName: 'Bob Laptop',
          timestamp: now,
        })
      );
      const claimRes = await fetch(`${baseUrl}/api/relay/pair/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ticketId: ticket.id,
          secret: ticket.secret,
          peerPubkey: clientId.pubkey,
          displayName: 'Bob Laptop',
          signature: validSig,
          timestamp: now,
        }),
      });
      expect(claimRes.status).toBe(201);
      const claim = (await claimRes.json()) as PendingPairingRequest;

      // Replaying the same ticket fails 409
      const replayRes = await fetch(`${baseUrl}/api/relay/pair/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ticketId: ticket.id,
          secret: ticket.secret,
          peerPubkey: clientId.pubkey,
          displayName: 'Bob Laptop',
          signature: validSig,
          timestamp: now,
        }),
      });
      expect(replayRes.status).toBe(409);

      // Owner approves claim as 'contributor' on projA
      const resolveRes = await fetch(`${baseUrl}/api/relay/pair/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          claimId: claim.claimId,
          approve: true,
          role: 'contributor',
        }),
      });
      expect(resolveRes.status).toBe(200);
      const resolved = (await resolveRes.json()) as {
        ok: boolean;
        device: TrustedDeviceInfo;
        deviceToken: string;
      };
      expect(resolved.ok).toBe(true);
      expect(resolved.deviceToken.startsWith('cwdev_')).toBe(true);

      const authHeaders = {
        authorization: `Bearer ${resolved.deviceToken}`,
        host: 'remote-client.example:4310',
        origin: 'https://pwa.remote.example',
      };

      // Non-owner contributor sees only Project A, NOT Project B
      const listProjects = await fetch(`${baseUrl}/api/projects`, { headers: authHeaders });
      expect(listProjects.status).toBe(200);
      const visibleProjects = (await listProjects.json()) as Project[];
      expect(visibleProjects.map((p) => p.id)).toContain(projA.id);
      expect(visibleProjects.map((p) => p.id)).not.toContain(projB.id);

      // Can read projA board & create goal in projA (contributor)
      expect((await fetch(`${baseUrl}/api/projects/${projA.id}/board`, { headers: authHeaders })).status).toBe(200);
      expect(
        (
          await fetch(`${baseUrl}/api/goals`, {
            method: 'POST',
            headers: { ...authHeaders, 'content-type': 'application/json' },
            body: JSON.stringify({ projectId: projA.id, title: 'Contrib Goal' }),
          })
        ).status
      ).toBe(201);

      // Blocked from projB (403) and owner-only host/project routes (403)
      expect((await fetch(`${baseUrl}/api/projects/${projB.id}/board`, { headers: authHeaders })).status).toBe(403);
      expect(
        (
          await fetch(`${baseUrl}/api/projects/${projA.id}/delivery-profile`, {
            method: 'PATCH',
            headers: { ...authHeaders, 'content-type': 'application/json' },
            body: JSON.stringify({ maxReviewRounds: 3 }),
          })
        ).status
      ).toBe(403);
      expect((await fetch(`${baseUrl}/api/relay/devices`, { headers: authHeaders })).status).toBe(403);

      // Revoke immediately blocks HTTP and terminates active direct WS connection
      const directWs = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(resolved.deviceToken)}`);
      await new Promise<void>((resolve, reject) => {
        directWs.once('open', () => resolve());
        directWs.once('error', reject);
      });
      const wsClosedPromise = new Promise<number>((resolve) => {
        directWs.once('close', (code) => resolve(code));
      });

      const revokeRes = await fetch(`${baseUrl}/api/relay/devices/${resolved.device.id}/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: 'test revoke' }),
      });
      expect(revokeRes.status).toBe(200);
      expect(await wsClosedPromise).toBe(4001);

      // Subsequent HTTP request with revoked token returns 401
      expect((await fetch(`${baseUrl}/api/projects`, { headers: authHeaders })).status).toBe(401);
    } finally {
      await runtime.close();
    }
  });

  it('tunnels HTTP /api requests and replays missed WS events by seq across WSS relay disconnects, and kills on revoke', async () => {
    const relay: RelayServerHandle = await createRelayServer({
      host: '127.0.0.1',
      port: 0,
      secret: 'team-relay-secret-xyz',
    });
    const root = makeTempDir('cove-p2-relay-e2e-');
    const runtime: DaemonRuntime = createDaemonRuntime({
      paths: makePaths(root),
      defaultRepoPath: root,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = runtime.server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${port}`;
    const relayWsBase = `ws://127.0.0.1:${relay.port}`;

    try {
      // Configure host relay & wait for host connection
      const cfgRes = await fetch(`${baseUrl}/api/relay/config`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          mode: 'relay',
          relayUrl: relayWsBase,
          relaySecret: 'team-relay-secret-xyz',
        }),
      });
      expect(cfgRes.status).toBe(200);

      // Connect peer client to relay with matching secret
      const peerWs = new WebSocket(
        `${relayWsBase}/relay?room=${encodeURIComponent(runtime.hostIdentity.roomId)}&role=client&peerId=phone-1`,
        { headers: { 'x-relay-secret': 'team-relay-secret-xyz' } }
      );
      const welcome = await nextWsJson(peerWs, (m) => m.type === 'welcome');
      if (welcome.hostOnline !== true) {
        await nextWsJson(peerWs, (m) => m.type === 'host_online');
      }

      // Create owner ticket & submit claim via relay tunnel
      const ticket = runtime.pairingManager.createTicket({ kind: 'owner_device', ttlSec: 300 });
      const phoneDir = makeTempDir('cove-p2-phone-');
      const phoneId = loadOrCreateNodeIdentity(phoneDir);
      const ts = Date.now();
      const sig = signPayload(
        phoneId.privkeyPem,
        buildPairingSignaturePayload({
          ticketId: ticket.id,
          secret: ticket.secret!,
          peerPubkey: phoneId.pubkey,
          displayName: 'iPhone PWA',
          timestamp: ts,
        })
      );

      peerWs.send(
        JSON.stringify({
          kind: 'pair:claim',
          id: 'claim-1',
          ticketId: ticket.id,
          secret: ticket.secret,
          peerPubkey: phoneId.pubkey,
          displayName: 'iPhone PWA',
          signature: sig,
          timestamp: ts,
        })
      );

      const pendingAck = await nextWsJson(
        peerWs,
        (m) => m.type === 'forward' && (m.payload as { kind?: string })?.kind === 'pair:pending_ack'
      );
      const claimId = (pendingAck.payload as { claimId: string }).claimId;

      const resolveRes = await fetch(`${baseUrl}/api/relay/pair/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ claimId, approve: true }),
      });
      expect(resolveRes.status).toBe(200);

      const pairResultFrame = await nextWsJson(
        peerWs,
        (m) => m.type === 'forward' && (m.payload as { kind?: string })?.kind === 'pair:result'
      );
      const pairPayload = pairResultFrame.payload as { approved: boolean; deviceToken: string; deviceId: string };
      expect(pairPayload.approved).toBe(true);
      const deviceToken = pairPayload.deviceToken;

      // Proxy HTTP GET /api/projects through relay
      peerWs.send(
        JSON.stringify({
          kind: 'http:req',
          id: 'req-1',
          method: 'GET',
          path: '/api/projects',
          headers: { authorization: `Bearer ${deviceToken}` },
        })
      );
      const httpResFrame = await nextWsJson(
        peerWs,
        (m) => m.type === 'forward' && (m.payload as { kind?: string; id?: string })?.kind === 'http:res'
      );
      const httpPayload = httpResFrame.payload as { status: number; body: string };
      expect(httpPayload.status).toBe(200);
      expect(JSON.parse(httpPayload.body)).toHaveLength(1);

      // Subscribe WS events via relay & verify seq replay after disconnect
      peerWs.send(JSON.stringify({ kind: 'ws:subscribe', token: deviceToken, lastSeq: 0 }));
      const subAck1 = await nextWsJson(
        peerWs,
        (m) => m.type === 'forward' && (m.payload as { kind?: string })?.kind === 'ws:subscribed'
      );
      const baseSeq = (subAck1.payload as { currentSeq: number }).currentSeq;

      // Emit an idea creation -> broadcasts event seq > baseSeq
      const projId = (JSON.parse(httpPayload.body) as Project[])[0].id;
      await fetch(`${baseUrl}/api/ideas`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectId: projId, content: 'Offline missed idea #1' }),
      });
      const liveEv = await nextWsJson(
        peerWs,
        (m) =>
          m.type === 'forward' &&
          (m.payload as { kind?: string; event?: ServerWsEvent })?.kind === 'ws:event' &&
          (m.payload as { event: ServerWsEvent }).event.type === 'idea:updated'
      );
      const seqAfterFirstIdea = (liveEv.payload as { seq: number }).seq;
      expect(seqAfterFirstIdea).toBeGreaterThan(baseSeq);

      // Disconnect peer, trigger second idea while offline, reconnect with lastSeq=seqAfterFirstIdea
      peerWs.close();
      await fetch(`${baseUrl}/api/ideas`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectId: projId, content: 'Offline missed idea #2' }),
      });

      const peerWs2 = new WebSocket(
        `${relayWsBase}/relay?room=${encodeURIComponent(runtime.hostIdentity.roomId)}&role=client&peerId=phone-2`,
        { headers: { 'x-relay-secret': 'team-relay-secret-xyz' } }
      );
      await nextWsJson(peerWs2, (m) => m.type === 'welcome');
      peerWs2.send(
        JSON.stringify({ kind: 'ws:subscribe', token: deviceToken, lastSeq: seqAfterFirstIdea })
      );
      const subAck2 = await nextWsJson(
        peerWs2,
        (m) => m.type === 'forward' && (m.payload as { kind?: string })?.kind === 'ws:subscribed'
      );
      const replayed = (subAck2.payload as { replay: Array<{ seq: number; event: ServerWsEvent }> }).replay;
      expect(replayed.some((r) => r.event.type === 'idea:updated' && r.seq > seqAfterFirstIdea)).toBe(true);

      // Kill switch (revoke-all) pushes ws:revoked and blocks further http:req over relay
      await fetch(`${baseUrl}/api/relay/devices/revoke-all`, { method: 'POST' });
      const revokedFrame = await nextWsJson(
        peerWs2,
        (m) => m.type === 'forward' && (m.payload as { kind?: string })?.kind === 'ws:revoked'
      );
      expect((revokedFrame.payload as { kind: string }).kind).toBe('ws:revoked');

      peerWs2.send(
        JSON.stringify({
          kind: 'http:req',
          id: 'req-after-revoke',
          method: 'GET',
          path: '/api/projects',
          headers: { authorization: `Bearer ${deviceToken}` },
        })
      );
      const deniedFrame = await nextWsJson(
        peerWs2,
        (m) => m.type === 'forward' && (m.payload as { kind?: string; id?: string })?.id === 'req-after-revoke'
      );
      expect((deniedFrame.payload as { status: number }).status).toBe(401);
      peerWs2.close();
    } finally {
      await runtime.close();
      await relay.close();
    }
  });

  it('persists worktree leases across DB reopen with TTL takeover and monotonic fencing tokens', async () => {
    const dir = makeTempDir('cove-p2-leases-');
    const dbPath = path.join(dir, 'leases.db');
    const db1 = createDatabase(dbPath);
    seedDatabase(db1, { defaultRepoPath: dir });

    const mgr1 = new PersistentWorktreeLeaseManager(db1, { ttlMs: 40, renewIntervalMs: 15 });
    const l1 = mgr1.acquireLease('wt-1', 'run-1', 'peer-A');
    expect(l1).not.toBeNull();
    expect(l1!.fencingToken).toBe(1);
    expect(mgr1.verifyFencingToken('wt-1', 1)).toBe(true);

    // Competing holder blocked before TTL expiry
    expect(mgr1.acquireLease('wt-1', 'run-2', 'peer-B')).toBeNull();

    // Simulate TTL expiry + DB reopen (daemon restart)
    await new Promise((r) => setTimeout(r, 60));
    db1.close();

    const db2 = createDatabase(dbPath);
    const lock2 = new WorktreeWriteLock(db2, { ttlMs: 500, renewIntervalMs: 50 });
    const mgr2 = lock2.getLeaseManager()!;
    expect(mgr2.verifyFencingToken('wt-1', 1)).toBe(false);

    const l2 = mgr2.acquireLease('wt-1', 'run-2', 'peer-B');
    expect(l2).not.toBeNull();
    expect(l2!.fencingToken).toBe(2);

    // Stale holder cannot release run-2's lease
    expect(mgr2.releaseLease('wt-1', l1!.fencingToken)).toBe(false);
    expect(mgr2.verifyFencingToken('wt-1', l2!.fencingToken)).toBe(true);

    // Current holder can release & next lock gets strictly higher token
    expect(mgr2.releaseLease('wt-1', l2!.fencingToken)).toBe(true);
    const releaseLock = await lock2.acquire('wt-1', { holderRunId: 'run-3', holderPeerId: 'local' });
    expect(mgr2.getLease('wt-1')?.fencingToken).toBe(3);
    releaseLock();
    expect(mgr2.getLease('wt-1')).toBeNull();
    db2.close();
  });

  it('trips ProgressCircuitBreaker on unchanged git write-tree + failures and unconfirmed limit, resetting on human confirmation', async () => {
    const repoDir = makeTempDir('cove-p2-circuit-');
    execFileSync('git', ['init'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'v1\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    const tree1 = await computeRepoTreeHash(repoDir);
    expect(tree1).toBeTruthy();

    const breaker = new ProgressCircuitBreaker({ noProgressLimit: 2, unconfirmedLimit: 5 });
    expect(breaker.recordRound({ key: 'loop:1', treeHash: tree1, failedTests: 2 }).tripped).toBe(false);
    expect(breaker.recordRound({ key: 'loop:1', treeHash: tree1, failedTests: 2 }).noProgressRounds).toBe(1);

    // Real code change resets noProgressRounds
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'v2\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    const tree2 = await computeRepoTreeHash(repoDir);
    expect(tree2).not.toBe(tree1);
    const afterMutation = breaker.recordRound({ key: 'loop:1', treeHash: tree2, failedTests: 2 });
    expect(afterMutation.noProgressRounds).toBe(0);
    expect(afterMutation.tripped).toBe(false);

    // Same tree2 + same failedTests for 2 consecutive subsequent rounds trips
    breaker.recordRound({ key: 'loop:1', treeHash: tree2, failedTests: 2 });
    const tripped = breaker.recordRound({ key: 'loop:1', treeHash: tree2, failedTests: 2 });
    expect(tripped.tripped).toBe(true);
    expect(tripped.reason).toContain('Unchanged git tree hash');

    // Human confirmation clears tripped state
    const reset = breaker.recordHumanConfirmation('loop:1');
    expect(reset.tripped).toBe(false);
    expect(reset.unconfirmedRounds).toBe(0);
    expect(reset.noProgressRounds).toBe(0);
  });
});
