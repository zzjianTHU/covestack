import { Buffer } from 'node:buffer';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';

export const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

function digest(secret: string) {
  return Buffer.from(createHash('sha256').update(secret).digest('hex'), 'ascii');
}

export function createAuthenticator(secret?: string) {
  const expected = secret ? digest(secret) : undefined;
  return (header: string | null, authorization: string | null, query: string | null) => {
    if (!expected) return true;
    const bearer = authorization?.match(/^Bearer[ \t]+(.+)$/i)?.[1];
    return [header, bearer, query].some(
      value => value != null && timingSafeEqual(expected, digest(value))
    );
  };
}

interface Peer {
  roomId: string;
  role: 'host' | 'client';
  peerId: string;
}

export function parsePeer(params: URLSearchParams): Peer | undefined {
  const roomId = params.get('room');
  const role = params.get('role');
  if (!roomId?.trim() || (role !== 'host' && role !== 'client')) return;
  const peerId = params.get('peerId') ?? (role === 'host' ? 'host' : randomUUID());
  if (!peerId.trim()) return;
  return { roomId, role, peerId: role === 'host' ? 'host' : peerId };
}

// Both ws and Workers implement this subset of the WebSocket API.
interface Socket {
  readonly readyState: number;
  send(data: string): void;
  close(code: number, reason: string): void;
}

const OPEN = 1;

interface Room {
  host?: Socket;
  clients: Map<string, Socket>;
}

function send(socket: Socket | undefined, message: unknown) {
  if (socket?.readyState === OPEN) socket.send(JSON.stringify(message));
}

function broadcast(room: Room, message: unknown) {
  const data = JSON.stringify(message);
  for (const client of room.clients.values()) {
    if (client.readyState === OPEN) client.send(data);
  }
}

function parseMessage(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export class RoomRouter {
  private readonly rooms = new Map<string, Room>();
  private readonly started = Date.now();

  getStats() {
    let hosts = 0;
    let clients = 0;
    for (const room of this.rooms.values()) {
      if (room.host) hosts++;
      clients += room.clients.size;
    }
    return {
      rooms: this.rooms.size, hosts, clients,
      uptimeSec: Math.floor((Date.now() - this.started) / 1000),
    };
  }

  join(socket: Socket, { roomId, role, peerId }: Peer) {
    let room = this.rooms.get(roomId);
    if (!room) {
      room = { clients: new Map() };
      this.rooms.set(roomId, room);
    }

    if (role === 'host') {
      const previous = room.host;
      room.host = socket;
      previous?.close(4000, 'Replaced by new host');
      send(socket, { type: 'welcome', roomId, peerId, clients: [...room.clients.keys()] });
      broadcast(room, { type: 'host_online', roomId });
    } else {
      const previous = room.clients.get(peerId);
      room.clients.set(peerId, socket);
      previous?.close(4000, 'Replaced by new client');
      send(socket, { type: 'welcome', roomId, peerId, hostOnline: room.host?.readyState === OPEN });
      send(room.host, { type: 'client_joined', roomId, peerId });
    }

    // A replaced socket can still deliver queued messages or a late close event.
    const current = () => (role === 'host' ? room.host : room.clients.get(peerId)) === socket;

    return {
      message(text: string) {
        if (!current()) return;
        if (role === 'client') {
          if (room.host?.readyState !== OPEN) {
            send(socket, { type: 'error', error: 'host_offline', roomId });
            return;
          }
          send(room.host, { type: 'forward', roomId, fromPeerId: peerId, payload: parseMessage(text) });
          return;
        }

        const msg = parseMessage(text);
        if (!msg || typeof msg !== 'object' || !('type' in msg) || msg.type !== 'relay') return;
        if (!('toPeerId' in msg) || typeof msg.toPeerId !== 'string' || !('payload' in msg)) return;
        const frame = { type: 'forward', roomId, fromPeerId: 'host', payload: msg.payload };
        if (msg.toPeerId === '*') broadcast(room, frame);
        else send(room.clients.get(msg.toPeerId), frame);
      },
      leave: () => {
        if (!current()) return;
        if (role === 'host') {
          delete room.host;
          broadcast(room, { type: 'host_offline', roomId });
        } else {
          room.clients.delete(peerId);
          send(room.host, { type: 'client_left', roomId, peerId });
        }
        if (!room.host && !room.clients.size) this.rooms.delete(roomId);
      },
    };
  }
}
