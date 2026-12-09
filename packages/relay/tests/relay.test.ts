import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createRelayServer, type RelayServerHandle } from '../src/index.js';

function connectWs(url: string): Promise<{
  ws: WebSocket;
  nextMsg: (predicate?: (m: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
  send: (payload: Record<string, unknown>) => void;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue: Array<Record<string, unknown>> = [];
    const waiters: Array<{
      predicate: (m: Record<string, unknown>) => boolean;
      resolve: (m: Record<string, unknown>) => void;
      timer: NodeJS.Timeout;
    }> = [];

    ws.on('message', (buf) => {
      const parsed = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
      const idx = waiters.findIndex((w) => w.predicate(parsed));
      if (idx >= 0) {
        const [hit] = waiters.splice(idx, 1);
        clearTimeout(hit.timer);
        hit.resolve(parsed);
      } else {
        queue.push(parsed);
      }
    });

    ws.once('open', () => {
      resolve({
        ws,
        send: (payload) => ws.send(JSON.stringify(payload)),
        nextMsg: (predicate = () => true, timeoutMs = 4000) => {
          const qIdx = queue.findIndex(predicate);
          if (qIdx >= 0) {
            const [item] = queue.splice(qIdx, 1);
            return Promise.resolve(item);
          }
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error('Timed out waiting for WS message')), timeoutMs);
            waiters.push({ predicate, resolve: res, timer });
          });
        },
      });
    });
    ws.once('error', reject);
  });
}

describe('@coveworker/relay stateless coop router', () => {
  let relay: RelayServerHandle;
  let wsUrl: string;
  let httpUrl: string;

  beforeEach(async () => {
    relay = createRelayServer({ heartbeatIntervalMs: 30_000 });
    const port = await relay.listen(0, '127.0.0.1');
    wsUrl = `ws://127.0.0.1:${port}`;
    httpUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    await relay.close();
  });

  it('creates rooms, rejects invalid room codes, routes events, and spools patches while host is offline', async () => {
    const healthRes = await fetch(`${httpUrl}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { ok: boolean };
    expect(healthJson.ok).toBe(true);

    // 1. Host creates room
    const host1 = await connectWs(wsUrl);
    host1.send({
      type: 'host:create',
      requestId: 'req-1',
      hostName: 'Bennie',
      projectId: 'proj-1',
      projectName: 'CoveStack',
    });
    const created = await host1.nextMsg((m) => m.type === 'host:created');
    const roomCode = String(created.roomCode);
    const hostSecret = String(created.hostSecret);
    expect(roomCode).toMatch(/^COVE-/);
    expect(hostSecret.length).toBeGreaterThan(16);

    // 2. Peer with wrong room code is rejected
    const badPeer = await connectWs(wsUrl);
    badPeer.send({
      type: 'peer:join',
      roomCode: 'COVE-XXXX99',
      peerName: 'Intruder',
    });
    const badErr = await badPeer.nextMsg((m) => m.type === 'relay:error');
    expect(badErr.code).toBe('ROOM_NOT_FOUND');
    badPeer.ws.close();

    // 3. Valid peer joins with shared subscription CLI & API engine offers
    const peer = await connectWs(wsUrl);
    peer.send({
      type: 'peer:join',
      roomCode,
      peerName: 'Charles',
      offers: [
        {
          offerId: 'offer-claude',
          peerId: '',
          peerName: 'Charles',
          engineId: 'claude',
          engineName: 'Claude Code',
          engineType: 'claude',
          isSubscriptionCli: true,
          defaultModel: 'claude-sonnet-4-6',
          availableModels: ['claude-sonnet-4-6'],
          permission: 'auto',
          dailyRunLimit: 50,
          remainingRuns24h: 50,
        },
      ],
    });
    const joined = await peer.nextMsg((m) => m.type === 'peer:joined');
    expect(joined.projectName).toBe('CoveStack');

    const hostPeersUpdate = await host1.nextMsg(
      (m) => m.type === 'room:peers' && Array.isArray(m.peers) && (m.peers as unknown[]).length === 2
    );
    expect((hostPeersUpdate.peers as Array<{ name: string }>).map((p) => p.name)).toContain('Charles');

    // 4. Host goes offline temporarily while Peer submits a finished task:patch_bundle
    host1.ws.close();
    await peer.nextMsg((m) => m.type === 'room:peers' && m.hostOnline === false);

    peer.send({
      type: 'relay:send',
      to: 'host',
      event: 'task:patch_bundle',
      payload: {
        goalId: 'goal-99',
        patch: 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n',
        summary: 'Implemented feature via friend subscription CLI',
      },
    });
    const spooledAck = await peer.nextMsg((m) => m.type === 'patch:spooled');
    expect(spooledAck.roomCode).toBe(roomCode);

    // 5. Host reconnects with hostSecret and automatically receives the spooled patch!
    const host2 = await connectWs(wsUrl);
    host2.send({
      type: 'host:create',
      roomCode,
      hostSecret,
      hostName: 'Bennie',
      projectId: 'proj-1',
      projectName: 'CoveStack',
    });
    const reconnected = await host2.nextMsg((m) => m.type === 'host:created');
    expect(reconnected.reconnected).toBe(true);

    const deliveredPatch = await host2.nextMsg(
      (m) => m.type === 'relay:event' && m.event === 'task:patch_bundle'
    );
    expect((deliveredPatch.payload as { goalId: string }).goalId).toBe('goal-99');

    peer.ws.close();
    host2.ws.close();
  });
});
