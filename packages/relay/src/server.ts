import { once } from 'node:events';
import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { createAuthenticator, DEFAULT_MAX_BYTES, parsePeer, RoomRouter } from './router.js';

export interface RelayServerOptions {
  host?: string;
  port?: number;
  secret?: string;
  maxMessageBytes?: number;
  pingIntervalMs?: number;
}

export interface RelayServerHandle {
  port: number;
  server: http.Server;
  wss: WebSocketServer;
  getStats(): { rooms: number; hosts: number; clients: number; uptimeSec: number };
  close(): Promise<void>;
}

export async function createRelayServer(options: RelayServerOptions = {}): Promise<RelayServerHandle> {
  const router = new RoomRouter();
  const authorized = createAuthenticator(options.secret);
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: options.maxMessageBytes ?? DEFAULT_MAX_BYTES,
  });
  const server = http.createServer((req, res) => {
    const healthy = req.method === 'GET' && req.url?.split('?')[0] === '/health';
    res.writeHead(healthy ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(healthy ? { ok: true, ...router.getStats() } : { error: 'Not found' }));
  });

  const awaitingPong = new WeakSet<WebSocket>();
  server.on('upgrade', (req, socket, head) => {
    function reject(status: string) {
      socket.on('error', () => socket.destroy());
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    }

    const target = req.url ?? '';
    if (target !== '/relay' && !target.startsWith('/relay?')) return reject('404 Not Found');
    const params = new URLSearchParams(target.slice('/relay'.length));
    const header = req.headers['x-relay-secret'];
    const allowed = authorized(
      typeof header === 'string' ? header : null,
      req.headers.authorization ?? null,
      params.get('secret')
    );
    if (!allowed) return reject('401 Unauthorized');
    const peer = parsePeer(params);
    if (!peer) return reject('400 Bad Request');

    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('error', () => {
        // ws initiates its own close for protocol errors, including maxPayload.
        if (ws.readyState === WebSocket.OPEN) ws.terminate();
      });
      ws.on('pong', () => awaitingPong.delete(ws));
      const session = router.join(ws, peer);
      ws.on('message', data => {
        try {
          session.message(data.toString());
        } catch {
          // Even valid JSON can be too deeply nested to serialize.
          ws.close(1008, 'Invalid message');
        }
      });
      ws.on('close', session.leave);
      wss.emit('connection', ws, req);
    });
  });

  server.listen(options.port ?? 8787, options.host ?? '0.0.0.0');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP listening address');

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (awaitingPong.has(ws)) {
        ws.terminate();
      } else {
        awaitingPong.add(ws);
        ws.ping();
      }
    }
  }, options.pingIntervalMs ?? 30_000);
  heartbeat.unref();

  async function shutdown() {
    clearInterval(heartbeat);
    const httpClosed = new Promise<void>(resolve => server.close(() => resolve()));
    const wsClosed = new Promise<void>(resolve => wss.close(() => resolve()));
    for (const ws of wss.clients) ws.close(1001, 'Server shutting down');
    const deadline = setTimeout(() => {
      for (const ws of wss.clients) ws.terminate();
      server.closeAllConnections();
    }, 1000);
    deadline.unref();
    await Promise.all([httpClosed, wsClosed]);
    clearTimeout(deadline);
  }

  let closing: Promise<void> | undefined;
  return {
    port: address.port,
    server,
    wss,
    getStats: () => router.getStats(),
    close: () => closing ??= shutdown(),
  };
}
