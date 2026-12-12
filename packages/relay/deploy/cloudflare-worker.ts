import { DurableObject } from 'cloudflare:workers';
import { createAuthenticator, DEFAULT_MAX_BYTES, parsePeer, RoomRouter } from '../src/router.js';

interface Env {
  RELAY: DurableObjectNamespace<Relay>;
  RELAY_SECRET?: string;
}

export default {
  fetch(request: Request, env: Env) {
    // One instance keeps /health counts global without storing a room registry.
    return env.RELAY.getByName('relay').fetch(request);
  },
} satisfies ExportedHandler<Env>;

export class Relay extends DurableObject<Env> {
  private readonly router = new RoomRouter();
  private readonly authorized = createAuthenticator(this.env.RELAY_SECRET);

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const headers = request.headers;
    const upgrade = headers.get('Upgrade')?.toLowerCase() === 'websocket';
    if (request.method === 'GET' && url.pathname === '/health' && !upgrade) {
      return Response.json({ ok: true, ...this.router.getStats() });
    }
    if (request.method !== 'GET' || url.pathname !== '/relay' || !upgrade) {
      return Response.json({ error: 'Not found' }, { status: 404 });
    }
    if (!this.authorized(headers.get('x-relay-secret'), headers.get('Authorization'), url.searchParams.get('secret'))) {
      return new Response('Unauthorized', { status: 401 });
    }
    const peer = parsePeer(url.searchParams);
    if (!peer) return new Response('Invalid room, role or peerId', { status: 400 });

    const [client, server] = Object.values(new WebSocketPair());
    server.binaryType = 'arraybuffer';
    server.accept();
    const session = this.router.join(server, peer);
    server.addEventListener('message', ({ data }) => {
      const size = typeof data === 'string' ? new TextEncoder().encode(data).length : data.byteLength;
      if (size > DEFAULT_MAX_BYTES) {
        server.close(1009, 'Message too large');
        return;
      }
      try {
        session.message(typeof data === 'string' ? data : new TextDecoder().decode(data));
      } catch {
        server.close(1008, 'Invalid message');
      }
    });
    server.addEventListener('close', session.leave);
    server.addEventListener('error', session.leave);
    return new Response(null, { status: 101, webSocket: client });
  }
}
