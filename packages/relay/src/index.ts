import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';

export interface RelaySharedOffer {
  offerId: string;
  peerId: string;
  peerName: string;
  engineId: string;
  engineName: string;
  engineType: string;
  isSubscriptionCli: boolean;
  defaultModel: string;
  availableModels: string[];
  roleId?: string | null;
  roleName?: string | null;
  permission: 'off' | 'ask' | 'auto';
  dailyRunLimit: number;
  remainingRuns24h: number;
}

export interface RelayParticipantSummary {
  peerId: string;
  name: string;
  isHost: boolean;
  online: boolean;
  joinedAt: number;
  lastSeenAt: number;
  offers: RelaySharedOffer[];
}

export interface SpooledPatchItem {
  id: string;
  fromPeerId: string;
  fromPeerName: string;
  payload: unknown;
  byteLength: number;
  createdAt: number;
  expiresAt: number;
}

interface ParticipantRecord {
  peerId: string;
  name: string;
  isHost: boolean;
  ws: WebSocket | null;
  alive: boolean;
  joinedAt: number;
  lastSeenAt: number;
  offers: RelaySharedOffer[];
}

interface RoomRecord {
  roomCode: string;
  hostSecret: string;
  hostPeerId: string;
  hostName: string;
  passcode: string;
  projectId: string;
  projectName: string;
  createdAt: number;
  participants: Map<string, ParticipantRecord>;
  spooledPatches: SpooledPatchItem[];
}

export interface RelayServerOptions {
  port?: number;
  host?: string;
  heartbeatIntervalMs?: number;
  patchTtlMs?: number;
  maxPatchBytes?: number;
}

export interface RelayServerHandle {
  server: http.Server;
  wss: WebSocketServer;
  port: () => number;
  url: () => string;
  listen: (port?: number, host?: string) => Promise<number>;
  close: () => Promise<void>;
}

const MAX_SINGLE_PATCH_BYTES = 10 * 1024 * 1024; // 10 MB
const DEFAULT_PATCH_TTL_MS = 24 * 60 * 60 * 1000; // 24h

function normalizeRoomCode(raw?: string): string {
  const cleaned = (raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '');
  if (cleaned.length >= 4) return cleaned;
  const digits = String(Math.floor(1000 + Math.random() * 9000));
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const prefix =
    letters[Math.floor(Math.random() * letters.length)] +
    letters[Math.floor(Math.random() * letters.length)];
  return `COVE-${prefix}${digits}`;
}

function sendJson(ws: WebSocket | null, msg: Record<string, unknown>): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify(msg));
}

export function createRelayServer(options: RelayServerOptions = {}): RelayServerHandle {
  const rooms = new Map<string, RoomRecord>();
  const socketMembership = new Map<WebSocket, { roomCode: string; peerId: string }>();
  const maxPatchBytes = options.maxPatchBytes ?? MAX_SINGLE_PATCH_BYTES;
  const patchTtlMs = options.patchTtlMs ?? DEFAULT_PATCH_TTL_MS;
  const heartbeatMs = options.heartbeatIntervalMs ?? 25_000;

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          service: 'covestack-relay',
          activeRooms: rooms.size,
          connectedClients: socketMembership.size,
        })
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  const wss = new WebSocketServer({
    server,
    maxPayload: maxPatchBytes + 512 * 1024,
  });

  function summarizeRoomPeers(room: RoomRecord): {
    hostOnline: boolean;
    hostName: string;
    peers: RelayParticipantSummary[];
  } {
    const hostRec = room.participants.get(room.hostPeerId);
    const hostOnline = Boolean(hostRec?.ws && hostRec.ws.readyState === WebSocket.OPEN);
    const peers: RelayParticipantSummary[] = Array.from(room.participants.values()).map((p) => ({
      peerId: p.peerId,
      name: p.name,
      isHost: p.peerId === room.hostPeerId,
      online: Boolean(p.ws && p.ws.readyState === WebSocket.OPEN),
      joinedAt: p.joinedAt,
      lastSeenAt: p.lastSeenAt,
      offers: p.offers.map((o) => ({
        ...o,
        peerId: p.peerId,
        peerName: p.name,
      })),
    }));
    return { hostOnline, hostName: room.hostName, peers };
  }

  function broadcastPeers(room: RoomRecord): void {
    const summary = summarizeRoomPeers(room);
    for (const p of room.participants.values()) {
      sendJson(p.ws, {
        type: 'room:peers',
        roomCode: room.roomCode,
        projectId: room.projectId,
        projectName: room.projectName,
        hostPeerId: room.hostPeerId,
        hostName: summary.hostName,
        hostOnline: summary.hostOnline,
        peers: summary.peers,
      });
    }
  }

  function flushSpooledPatchesToHost(room: RoomRecord): void {
    const hostRec = room.participants.get(room.hostPeerId);
    if (!hostRec?.ws || hostRec.ws.readyState !== WebSocket.OPEN) return;
    const now = Date.now();
    const valid = room.spooledPatches.filter((item) => item.expiresAt > now);
    room.spooledPatches = [];
    for (const item of valid) {
      sendJson(hostRec.ws, {
        type: 'relay:event',
        roomCode: room.roomCode,
        fromPeerId: item.fromPeerId,
        fromPeerName: item.fromPeerName,
        event: 'task:patch_bundle',
        payload: item.payload,
        spooledAt: item.createdAt,
      });
    }
  }

  function detachSocket(ws: WebSocket): void {
    const bound = socketMembership.get(ws);
    if (!bound) return;
    socketMembership.delete(ws);
    const room = rooms.get(bound.roomCode);
    if (!room) return;
    const participant = room.participants.get(bound.peerId);
    if (participant && participant.ws === ws) {
      participant.ws = null;
      participant.lastSeenAt = Date.now();
      broadcastPeers(room);
    }
  }

  wss.on('connection', (ws) => {
    ws.on('pong', () => {
      const bound = socketMembership.get(ws);
      if (!bound) return;
      const room = rooms.get(bound.roomCode);
      const p = room?.participants.get(bound.peerId);
      if (p) {
        p.alive = true;
        p.lastSeenAt = Date.now();
      }
    });

    ws.on('message', (rawBuf) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(rawBuf.toString('utf8')) as Record<string, unknown>;
      } catch {
        sendJson(ws, { type: 'relay:error', message: 'Invalid JSON frame' });
        return;
      }

      const msgType = String(msg.type || '');
      const requestId = typeof msg.requestId === 'string' ? msg.requestId : undefined;

      if (msgType === 'host:create') {
        detachSocket(ws);
        let code = normalizeRoomCode(typeof msg.roomCode === 'string' ? msg.roomCode : undefined);
        const providedSecret = typeof msg.hostSecret === 'string' ? msg.hostSecret.trim() : '';
        const hostName = String(msg.hostName || 'Host').trim().slice(0, 60) || 'Host';
        const passcode = typeof msg.passcode === 'string' ? msg.passcode.trim() : '';
        const projectId = String(msg.projectId || 'default-project');
        const projectName = String(msg.projectName || '共享项目').slice(0, 120);
        const offers = Array.isArray(msg.offers) ? (msg.offers as RelaySharedOffer[]) : [];
        const now = Date.now();

        const existing = rooms.get(code);
        if (existing) {
          if (!providedSecret || existing.hostSecret !== providedSecret) {
            if (!msg.roomCode) {
              while (rooms.has(code)) {
                code = normalizeRoomCode();
              }
            } else {
              sendJson(ws, {
                type: 'relay:error',
                requestId,
                code: 'ROOM_TAKEN',
                message: '该房间码已被占用或房主密钥不匹配',
              });
              return;
            }
          } else {
            // Reconnecting Host!
            existing.hostName = hostName;
            existing.projectName = projectName || existing.projectName;
            const hostP = existing.participants.get(existing.hostPeerId)!;
            if (hostP.ws && hostP.ws !== ws) {
              socketMembership.delete(hostP.ws);
              try {
                hostP.ws.close();
              } catch {
                // ignore
              }
            }
            hostP.ws = ws;
            hostP.alive = true;
            hostP.name = hostName;
            hostP.lastSeenAt = now;
            hostP.offers = offers;
            socketMembership.set(ws, { roomCode: code, peerId: existing.hostPeerId });

            const summary = summarizeRoomPeers(existing);
            sendJson(ws, {
              type: 'host:created',
              requestId,
              roomCode: existing.roomCode,
              hostSecret: existing.hostSecret,
              peerId: existing.hostPeerId,
              reconnected: true,
              peers: summary.peers,
            });
            broadcastPeers(existing);
            flushSpooledPatchesToHost(existing);
            return;
          }
        }

        const hostPeerId = `host-${randomUUID().slice(0, 8)}`;
        const hostSecret = providedSecret || randomBytes(24).toString('base64url');
        const room: RoomRecord = {
          roomCode: code,
          hostSecret,
          hostPeerId,
          hostName,
          passcode,
          projectId,
          projectName,
          createdAt: now,
          participants: new Map([
            [
              hostPeerId,
              {
                peerId: hostPeerId,
                name: hostName,
                isHost: true,
                ws,
                alive: true,
                joinedAt: now,
                lastSeenAt: now,
                offers,
              },
            ],
          ]),
          spooledPatches: [],
        };
        rooms.set(code, room);
        socketMembership.set(ws, { roomCode: code, peerId: hostPeerId });

        const summary = summarizeRoomPeers(room);
        sendJson(ws, {
          type: 'host:created',
          requestId,
          roomCode: code,
          hostSecret,
          peerId: hostPeerId,
          reconnected: false,
          peers: summary.peers,
        });
        broadcastPeers(room);
        return;
      }

      if (msgType === 'peer:join') {
        detachSocket(ws);
        const code = String(msg.roomCode || '')
          .trim()
          .toUpperCase();
        const room = rooms.get(code);
        if (!room) {
          sendJson(ws, {
            type: 'relay:error',
            requestId,
            code: 'ROOM_NOT_FOUND',
            message: `未找到房间 ${code || '(空)'}，请确认房主已开启房间`,
          });
          return;
        }
        const incomingPass = typeof msg.passcode === 'string' ? msg.passcode.trim() : '';
        if (room.passcode && room.passcode !== incomingPass) {
          sendJson(ws, {
            type: 'relay:error',
            requestId,
            code: 'INVALID_PASSCODE',
            message: '房间口令不正确',
          });
          return;
        }

        const requestedPeerId = typeof msg.peerId === 'string' ? msg.peerId.trim() : '';
        const peerId =
          requestedPeerId && requestedPeerId !== room.hostPeerId
            ? requestedPeerId
            : `peer-${randomUUID().slice(0, 8)}`;
        const peerName = String(msg.peerName || '协作成员').trim().slice(0, 60) || '协作成员';
        const offers = Array.isArray(msg.offers) ? (msg.offers as RelaySharedOffer[]) : [];
        const now = Date.now();

        const prev = room.participants.get(peerId);
        if (prev?.ws && prev.ws !== ws) {
          socketMembership.delete(prev.ws);
          try {
            prev.ws.close();
          } catch {
            // ignore
          }
        }

        room.participants.set(peerId, {
          peerId,
          name: peerName,
          isHost: false,
          ws,
          alive: true,
          joinedAt: prev?.joinedAt || now,
          lastSeenAt: now,
          offers,
        });
        socketMembership.set(ws, { roomCode: code, peerId });

        const summary = summarizeRoomPeers(room);
        sendJson(ws, {
          type: 'peer:joined',
          requestId,
          roomCode: room.roomCode,
          peerId,
          projectId: room.projectId,
          projectName: room.projectName,
          hostPeerId: room.hostPeerId,
          hostName: summary.hostName,
          hostOnline: summary.hostOnline,
          peers: summary.peers,
        });
        broadcastPeers(room);
        return;
      }

      const bound = socketMembership.get(ws);
      if (!bound) {
        sendJson(ws, {
          type: 'relay:error',
          requestId,
          code: 'NOT_IN_ROOM',
          message: '尚未加入房间',
        });
        return;
      }
      const room = rooms.get(bound.roomCode);
      const sender = room?.participants.get(bound.peerId);
      if (!room || !sender) {
        sendJson(ws, {
          type: 'relay:error',
          requestId,
          code: 'ROOM_CLOSED',
          message: '房间已关闭',
        });
        return;
      }
      sender.lastSeenAt = Date.now();
      sender.alive = true;

      if (msgType === 'peer:update_offers') {
        sender.offers = Array.isArray(msg.offers) ? (msg.offers as RelaySharedOffer[]) : [];
        broadcastPeers(room);
        return;
      }

      if (msgType === 'room:close' && bound.peerId === room.hostPeerId) {
        for (const p of room.participants.values()) {
          if (p.ws) {
            sendJson(p.ws, {
              type: 'room:closed',
              roomCode: room.roomCode,
              reason: '房主已关闭联机房间',
            });
            socketMembership.delete(p.ws);
          }
        }
        rooms.delete(room.roomCode);
        return;
      }

      if (msgType === 'host:promote' && bound.peerId === room.hostPeerId) {
        const targetPeerId = String(msg.targetPeerId || '');
        const target = room.participants.get(targetPeerId);
        if (!target || !target.ws || target.ws.readyState !== WebSocket.OPEN) {
          sendJson(ws, {
            type: 'relay:error',
            requestId,
            code: 'TARGET_OFFLINE',
            message: '目标接管成员不在线',
          });
          return;
        }
        sender.isHost = false;
        target.isHost = true;
        room.hostPeerId = target.peerId;
        room.hostName = target.name;
        const newHostSecret = randomBytes(24).toString('base64url');
        room.hostSecret = newHostSecret;
        sendJson(target.ws, {
          type: 'host:promoted',
          roomCode: room.roomCode,
          hostSecret: newHostSecret,
          previousHostPeerId: sender.peerId,
          snapshot: msg.snapshot ?? null,
        });
        broadcastPeers(room);
        return;
      }

      if (msgType === 'relay:send') {
        const to = String(msg.to || 'host');
        const event = String(msg.event || '');
        const payload = msg.payload;

        if (to === '*') {
          for (const p of room.participants.values()) {
            if (p.peerId === sender.peerId) continue;
            sendJson(p.ws, {
              type: 'relay:event',
              roomCode: room.roomCode,
              fromPeerId: sender.peerId,
              fromPeerName: sender.name,
              event,
              payload,
            });
          }
          return;
        }

        const targetId = to === 'host' ? room.hostPeerId : to;
        const target = room.participants.get(targetId);

        // Spool completed patches when Host is temporarily offline!
        if (
          targetId === room.hostPeerId &&
          event === 'task:patch_bundle' &&
          (!target?.ws || target.ws.readyState !== WebSocket.OPEN)
        ) {
          const serialized = JSON.stringify(payload ?? {});
          const byteLength = Buffer.byteLength(serialized, 'utf8');
          if (byteLength > maxPatchBytes) {
            sendJson(ws, {
              type: 'relay:error',
              requestId,
              code: 'PATCH_TOO_LARGE',
              message: `暂存 Patch 超过上限 (${Math.round(maxPatchBytes / 1024 / 1024)}MB)`,
            });
            return;
          }
          const now = Date.now();
          room.spooledPatches = room.spooledPatches.filter((x) => x.expiresAt > now);
          room.spooledPatches.push({
            id: `spool-${randomUUID().slice(0, 8)}`,
            fromPeerId: sender.peerId,
            fromPeerName: sender.name,
            payload,
            byteLength,
            createdAt: now,
            expiresAt: now + patchTtlMs,
          });
          sendJson(ws, {
            type: 'patch:spooled',
            requestId,
            roomCode: room.roomCode,
          });
          return;
        }

        if (!target?.ws || target.ws.readyState !== WebSocket.OPEN) {
          sendJson(ws, {
            type: 'relay:error',
            requestId,
            code: 'PEER_OFFLINE',
            message: '目标节点当前离线',
          });
          return;
        }

        sendJson(target.ws, {
          type: 'relay:event',
          roomCode: room.roomCode,
          fromPeerId: sender.peerId,
          fromPeerName: sender.name,
          event,
          payload,
        });
      }
    });

    ws.on('close', () => {
      detachSocket(ws);
    });
    ws.on('error', () => {
      detachSocket(ws);
    });
  });

  const heartbeatTimer = setInterval(() => {
    for (const [ws, bound] of socketMembership.entries()) {
      const room = rooms.get(bound.roomCode);
      const p = room?.participants.get(bound.peerId);
      if (!p) continue;
      if (!p.alive) {
        detachSocket(ws);
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        continue;
      }
      p.alive = false;
      try {
        ws.ping();
      } catch {
        // ignore
      }
    }
  }, heartbeatMs);
  heartbeatTimer.unref?.();

  const currentPort = (): number => {
    const addr = server.address();
    return addr && typeof addr === 'object' ? addr.port : options.port || 0;
  };

  return {
    server,
    wss,
    port: currentPort,
    url: () => `ws://127.0.0.1:${currentPort()}`,
    listen: async (port = options.port ?? 0, host = options.host ?? '0.0.0.0') => {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      return currentPort();
    },
    close: async () => {
      clearInterval(heartbeatTimer);
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      rooms.clear();
      socketMembership.clear();
    },
  };
}

// Allow standalone CLI execution: `PORT=4323 node dist/index.js`
const isMainModule =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (isMainModule) {
  const port = Number(process.env.PORT || 4323);
  const host = process.env.HOST || '0.0.0.0';
  const relay = createRelayServer({ port, host });
  void relay.listen(port, host).then((actualPort) => {
    console.log(`[CoveStack Relay] Listening on ws://${host}:${actualPort} (health: http://${host}:${actualPort}/health)`);
  });
}
