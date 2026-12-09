/**
 * Optional 1-Command Serverless Global Relay (Cloudflare Workers + Durable Objects)
 * Deploy permanently for free: `cd packages/relay && npx wrangler deploy`
 * Then set `COVE_DEFAULT_RELAY_URL=wss://covestack-relay.<your-subdomain>.workers.dev`
 */
export interface Env {
  COVE_ROOMS: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(req: Request): Promise<Response> };
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return Response.json({ ok: true, service: 'covestack-cloudflare-relay' });
    }
    // Route by room shard (global hub DO handles room creation & lookup)
    const id = env.COVE_ROOMS.idFromName('global-cove-hub-v1');
    return env.COVE_ROOMS.get(id).fetch(request);
  },
};

export class CoveRoomDurableObject {
  private sockets = new Set<WebSocket>();
  private rooms = new Map<
    string,
    {
      roomCode: string;
      hostSecret: string;
      hostPeerId: string;
      hostName: string;
      passcode: string;
      projectId: string;
      projectName: string;
      participants: Map<
        string,
        {
          peerId: string;
          name: string;
          isHost: boolean;
          ws: WebSocket | null;
          joinedAt: number;
          lastSeenAt: number;
          offers: unknown[];
        }
      >;
      spooledPatches: Array<{
        fromPeerId: string;
        fromPeerName: string;
        payload: unknown;
        createdAt: number;
      }>;
    }
  >();
  private membership = new Map<WebSocket, { roomCode: string; peerId: string }>();

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return Response.json({ ok: true, activeRooms: this.rooms.size });
    }
    const pair = new (globalThis as unknown as { WebSocketPair: new () => { 0: WebSocket; 1: WebSocket } }).WebSocketPair();
    const client = pair[0];
    const server = pair[1] as WebSocket & { accept: () => void };
    server.accept();
    this.sockets.add(server);

    const send = (ws: WebSocket | null, obj: Record<string, unknown>) => {
      if (ws && this.sockets.has(ws)) {
        try {
          ws.send(JSON.stringify(obj));
        } catch {
          // ignore closed socket
        }
      }
    };

    const broadcastPeers = (roomCode: string) => {
      const room = this.rooms.get(roomCode);
      if (!room) return;
      const hostP = room.participants.get(room.hostPeerId);
      const hostOnline = Boolean(hostP?.ws && this.sockets.has(hostP.ws));
      const peers = Array.from(room.participants.values()).map((p) => ({
        peerId: p.peerId,
        name: p.name,
        isHost: p.peerId === room.hostPeerId,
        online: Boolean(p.ws && this.sockets.has(p.ws)),
        joinedAt: p.joinedAt,
        lastSeenAt: p.lastSeenAt,
        offers: p.offers,
      }));
      for (const p of room.participants.values()) {
        send(p.ws, {
          type: 'room:peers',
          roomCode: room.roomCode,
          projectId: room.projectId,
          projectName: room.projectName,
          hostPeerId: room.hostPeerId,
          hostName: room.hostName,
          hostOnline,
          peers,
        });
      }
    };

    server.addEventListener('message', (ev) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      const mType = String(msg.type || '');
      const now = Date.now();

      if (mType === 'host:create') {
        const code =
          String(msg.roomCode || '')
            .trim()
            .toUpperCase() || `COVE-${Math.floor(100000 + Math.random() * 900000)}`;
        const existing = this.rooms.get(code);
        if (existing && existing.hostSecret === msg.hostSecret) {
          const hp = existing.participants.get(existing.hostPeerId)!;
          hp.ws = server;
          hp.lastSeenAt = now;
          hp.offers = Array.isArray(msg.offers) ? msg.offers : [];
          this.membership.set(server, { roomCode: code, peerId: existing.hostPeerId });
          send(server, {
            type: 'host:created',
            roomCode: code,
            hostSecret: existing.hostSecret,
            peerId: existing.hostPeerId,
            reconnected: true,
            peers: [],
          });
          broadcastPeers(code);
          const pending = existing.spooledPatches.splice(0);
          for (const item of pending) {
            send(server, {
              type: 'relay:event',
              roomCode: code,
              fromPeerId: item.fromPeerId,
              fromPeerName: item.fromPeerName,
              event: 'task:patch_bundle',
              payload: item.payload,
            });
          }
          return;
        }
        const hostPeerId = `host-${crypto.randomUUID().slice(0, 8)}`;
        const hostSecret = crypto.randomUUID().replace(/-/g, '');
        const hostName = String(msg.hostName || 'Host');
        this.rooms.set(code, {
          roomCode: code,
          hostSecret,
          hostPeerId,
          hostName,
          passcode: String(msg.passcode || ''),
          projectId: String(msg.projectId || 'proj'),
          projectName: String(msg.projectName || '共享项目'),
          participants: new Map([
            [
              hostPeerId,
              {
                peerId: hostPeerId,
                name: hostName,
                isHost: true,
                ws: server,
                joinedAt: now,
                lastSeenAt: now,
                offers: Array.isArray(msg.offers) ? msg.offers : [],
              },
            ],
          ]),
          spooledPatches: [],
        });
        this.membership.set(server, { roomCode: code, peerId: hostPeerId });
        send(server, {
          type: 'host:created',
          roomCode: code,
          hostSecret,
          peerId: hostPeerId,
          reconnected: false,
          peers: [],
        });
        broadcastPeers(code);
        return;
      }

      if (mType === 'peer:join') {
        const code = String(msg.roomCode || '').trim().toUpperCase();
        const room = this.rooms.get(code);
        if (!room) {
          send(server, { type: 'relay:error', code: 'ROOM_NOT_FOUND', message: `未找到房间 ${code}` });
          return;
        }
        const peerId = String(msg.peerId || '') || `peer-${crypto.randomUUID().slice(0, 8)}`;
        const peerName = String(msg.peerName || '成员');
        room.participants.set(peerId, {
          peerId,
          name: peerName,
          isHost: false,
          ws: server,
          joinedAt: now,
          lastSeenAt: now,
          offers: Array.isArray(msg.offers) ? msg.offers : [],
        });
        this.membership.set(server, { roomCode: code, peerId });
        send(server, {
          type: 'peer:joined',
          roomCode: code,
          peerId,
          projectId: room.projectId,
          projectName: room.projectName,
          hostPeerId: room.hostPeerId,
          hostName: room.hostName,
          hostOnline: true,
          peers: [],
        });
        broadcastPeers(code);
        return;
      }

      const bound = this.membership.get(server);
      if (!bound) return;
      const room = this.rooms.get(bound.roomCode);
      const sender = room?.participants.get(bound.peerId);
      if (!room || !sender) return;

      if (mType === 'peer:update_offers') {
        sender.offers = Array.isArray(msg.offers) ? msg.offers : [];
        broadcastPeers(room.roomCode);
        return;
      }

      if (mType === 'relay:send') {
        const to = String(msg.to || 'host');
        const event = String(msg.event || '');
        if (to === '*') {
          for (const p of room.participants.values()) {
            if (p.peerId !== sender.peerId) {
              send(p.ws, {
                type: 'relay:event',
                roomCode: room.roomCode,
                fromPeerId: sender.peerId,
                fromPeerName: sender.name,
                event,
                payload: msg.payload,
              });
            }
          }
          return;
        }
        const targetId = to === 'host' ? room.hostPeerId : to;
        const target = room.participants.get(targetId);
        if (targetId === room.hostPeerId && event === 'task:patch_bundle' && (!target?.ws || !this.sockets.has(target.ws))) {
          room.spooledPatches.push({
            fromPeerId: sender.peerId,
            fromPeerName: sender.name,
            payload: msg.payload,
            createdAt: now,
          });
          send(server, { type: 'patch:spooled', roomCode: room.roomCode });
          return;
        }
        if (target?.ws) {
          send(target.ws, {
            type: 'relay:event',
            roomCode: room.roomCode,
            fromPeerId: sender.peerId,
            fromPeerName: sender.name,
            event,
            payload: msg.payload,
          });
        }
      }
    });

    const onClose = () => {
      this.sockets.delete(server);
      const bound = this.membership.get(server);
      if (bound) {
        this.membership.delete(server);
        const room = this.rooms.get(bound.roomCode);
        const p = room?.participants.get(bound.peerId);
        if (p && p.ws === server) p.ws = null;
        broadcastPeers(bound.roomCode);
      }
    };
    server.addEventListener('close', onClose);
    server.addEventListener('error', onClose);

    return new Response(null, { status: 101, webSocket: client } as ResponseInit);
  }
}
