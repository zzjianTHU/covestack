import { on, once } from 'node:events';
import { afterEach, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createRelayServer, type RelayServerHandle, type RelayServerOptions } from '../src/index.js';

let relay: RelayServerHandle;
let base: string;

async function start(options: RelayServerOptions = {}) {
  relay = await createRelayServer({ host: '127.0.0.1', port: 0, ...options });
  base = `127.0.0.1:${relay.port}`;
}

afterEach(async () => {
  await relay?.close();
});

function connect(query: string, headers?: Record<string, string>, autoPong = true) {
  const socket = new WebSocket(`ws://${base}/relay?${query}`, { headers, autoPong });
  // Queue frames from the handshake onwards, including back-to-back notifications.
  const frames = on(socket, 'message');
  return {
    socket,
    async next() {
      const { value } = await frames.next();
      return JSON.parse(value[0].toString());
    },
    send(value: unknown) {
      socket.send(JSON.stringify(value));
    },
  };
}

async function rejection(path: string, headers?: Record<string, string>) {
  const socket = new WebSocket(`ws://${base}${path}`, { headers });
  const [, response] = await once(socket, 'unexpected-response');
  response.resume();
  return response.statusCode;
}

it('reports live counts on GET /health and returns JSON 404 elsewhere', async () => {
  await start();
  const health = async () => {
    const response = await fetch(`http://${base}/health`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    return response.json();
  };
  expect(await health()).toEqual({ ok: true, rooms: 0, hosts: 0, clients: 0, uptimeSec: expect.any(Number) });
  const host = connect('room=a&role=host');
  await host.next();
  await connect('room=a&role=client').next();
  await connect('room=b&role=client').next();
  expect(await health()).toMatchObject({ ok: true, rooms: 2, hosts: 1, clients: 2 });
  for (const [path, method] of [['/relay', 'GET'], ['/other', 'GET'], ['/health', 'POST']]) {
    const response = await fetch(`http://${base}${path}`, { method });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Not found' });
  }
});

it.each([
  '/wrong?room=a&role=host',
  '/relay?role=client',
  '/relay?room=%20&role=host',
  '/relay?room=a',
  '/relay?room=a&role=other',
  '/relay?room=a&role=client&peerId=',
  '/relay?room=a&role=host&peerId=%20',
])('rejects invalid upgrade %s without registering a room', async path => {
  await start();
  expect(await rejection(path)).toBeGreaterThanOrEqual(400);
  expect(relay.getStats().rooms).toBe(0);
});

it('requires the configured secret before upgrading either role and accepts all three sources', async () => {
  await start({ secret: 'a+b?c' });
  expect(await rejection('/relay?room=a&role=client')).toBe(401);
  expect(await rejection('/relay?room=a&role=host', { 'x-relay-secret': 'x' })).toBe(401);
  expect(await rejection('/relay?room=a&role=client&secret=a%2Bb%3Fd')).toBe(401);
  expect(await rejection('/relay?room=a&role=host', { authorization: 'Basic a+b?c' })).toBe(401);
  expect(relay.wss.clients.size).toBe(0);
  expect(relay.getStats().rooms).toBe(0);

  await connect('room=a&role=host', { 'x-relay-secret': 'a+b?c' }).next();
  await connect('room=a&role=client', { authorization: 'Bearer a+b?c' }).next();
  await connect('room=a&role=client&secret=a%2Bb%3Fc').next();
  expect(relay.getStats()).toMatchObject({ rooms: 1, hosts: 1, clients: 2 });
});

it('welcomes clients before a host, reports offline, and tracks joins, leaves and empty rooms', async () => {
  await start({ secret: '' });
  const client = connect('room=a&role=client');
  const welcome = await client.next();
  expect(welcome).toEqual({
    type: 'welcome', roomId: 'a', peerId: expect.stringMatching(/^[a-f0-9-]{36}$/), hostOnline: false,
  });
  client.send('hello');
  expect(await client.next()).toEqual({ type: 'error', roomId: 'a', error: 'host_offline' });

  const host = connect('room=a&role=host&peerId=custom');
  expect(await host.next()).toEqual({ type: 'welcome', roomId: 'a', peerId: 'host', clients: [welcome.peerId] });
  expect(await client.next()).toEqual({ type: 'host_online', roomId: 'a' });
  const second = connect('room=a&role=client&peerId=two');
  expect(await second.next()).toEqual({ type: 'welcome', roomId: 'a', peerId: 'two', hostOnline: true });
  expect(await host.next()).toEqual({ type: 'client_joined', roomId: 'a', peerId: 'two' });
  second.socket.close();
  expect(await host.next()).toEqual({ type: 'client_left', roomId: 'a', peerId: 'two' });

  host.socket.close();
  expect(await client.next()).toEqual({ type: 'host_offline', roomId: 'a' });
  expect(relay.getStats()).toMatchObject({ hosts: 0, clients: 1, rooms: 1 });
  client.socket.close();
  await expect.poll(() => relay.getStats().rooms).toBe(0);
});

it('forwards raw text, JSON strings and opaque objects, then unicasts and broadcasts in order', async () => {
  await start();
  const host = connect('room=a&role=host');
  expect(await host.next()).toEqual({ type: 'welcome', roomId: 'a', peerId: 'host', clients: [] });
  const first = connect('room=a&role=client&peerId=one');
  const second = connect('room=a&role=client&peerId=two');
  await Promise.all([first.next(), second.next(), host.next(), host.next()]);
  const opaque = { type: 'relay', roomId: 'b', toPeerId: '*', payload: { ciphertext: 'AQID==' } };
  first.socket.send('raw text');
  first.send('{"keep":"string"}');
  first.send(opaque);
  for (const payload of ['raw text', '{"keep":"string"}', opaque]) {
    expect(await host.next()).toEqual({ type: 'forward', roomId: 'a', fromPeerId: 'one', payload });
  }
  host.socket.send('invalid');
  host.send({ type: 'relay', payload: 'missing target' });
  host.send({ type: 'relay', toPeerId: 'unknown', payload: 0 });
  host.send({ type: 'relay', toPeerId: 'two', payload: opaque });
  host.send({ type: 'relay', toPeerId: '*', payload: null });
  const frame = { type: 'forward', roomId: 'a', fromPeerId: 'host' };
  expect(await second.next()).toEqual({ ...frame, payload: opaque });
  expect(await first.next()).toEqual({ ...frame, payload: null });
  expect(await second.next()).toEqual({ ...frame, payload: null });
});

it('isolates identical peer IDs, broadcasts and presence across rooms', async () => {
  await start();
  const a = connect('room=a&role=host');
  const b = connect('room=b&role=host');
  await Promise.all([a.next(), b.next()]);
  const left = connect('room=a&role=client&peerId=same');
  await left.next();
  expect(await a.next()).toEqual({ type: 'client_joined', roomId: 'a', peerId: 'same' });
  const right = connect('room=b&role=client&peerId=same');
  await right.next();
  expect(await b.next()).toEqual({ type: 'client_joined', roomId: 'b', peerId: 'same' });
  left.send({ roomId: 'b' });
  expect(await a.next()).toEqual({ type: 'forward', roomId: 'a', fromPeerId: 'same', payload: { roomId: 'b' } });
  a.send({ type: 'relay', roomId: 'b', toPeerId: 'same', payload: 'private' });
  a.send({ type: 'relay', toPeerId: '*', payload: 'local' });
  expect(await left.next()).toMatchObject({ roomId: 'a', payload: 'private' });
  expect(await left.next()).toMatchObject({ roomId: 'a', payload: 'local' });
  a.socket.close();
  expect(await left.next()).toEqual({ type: 'host_offline', roomId: 'a' });
  // Ordered markers would be preceded by any leaked frames on these connections.
  right.send('still connected');
  expect(await b.next()).toEqual({ type: 'forward', roomId: 'b', fromPeerId: 'same', payload: 'still connected' });
  b.send({ type: 'relay', toPeerId: '*', payload: 'only b' });
  expect(await right.next()).toEqual({ type: 'forward', roomId: 'b', fromPeerId: 'host', payload: 'only b' });
});

it('replaces the host without a stale offline notification or loss of routing', async () => {
  await start();
  const old = connect('room=a&role=host');
  await old.next();
  const client = connect('room=a&role=client&peerId=c');
  await client.next();
  const closed = once(old.socket, 'close');
  const replacement = connect('room=a&role=host');
  expect(await replacement.next()).toMatchObject({ clients: ['c'] });
  const [code, reason] = await closed;
  expect([code, reason.toString()]).toEqual([4000, 'Replaced by new host']);
  expect(await client.next()).toEqual({ type: 'host_online', roomId: 'a' });
  client.send('hello');
  expect(await replacement.next()).toMatchObject({ payload: 'hello' });
  replacement.send({ type: 'relay', toPeerId: 'c', payload: 'ok' });
  expect(await client.next()).toMatchObject({ payload: 'ok' });
});

it('keeps the new client registered when the same peer ID reconnects', async () => {
  await start();
  const host = connect('room=a&role=host');
  await host.next();
  const old = connect('room=a&role=client&peerId=c');
  await old.next();
  await host.next();
  const closed = once(old.socket, 'close');
  const current = connect('room=a&role=client&peerId=c');
  await current.next();
  expect((await closed)[0]).toBe(4000);
  expect(await host.next()).toEqual({ type: 'client_joined', roomId: 'a', peerId: 'c' });
  current.send('new');
  expect(await host.next()).toMatchObject({ type: 'forward', fromPeerId: 'c', payload: 'new' });
  expect(relay.getStats().clients).toBe(1);
});

it('enforces maxPayload and cleans up the oversized sender', async () => {
  await start({ maxMessageBytes: 8 });
  const client = connect('room=a&role=client');
  await client.next();
  const closed = once(client.socket, 'close');
  client.socket.send('123456789');
  expect((await closed)[0]).toBe(1009);
  await expect.poll(() => relay.getStats().rooms).toBe(0);
});

it('removes a peer that misses a pong and keeps responsive sockets alive', async () => {
  await start({ pingIntervalMs: 75 });
  const host = connect('room=a&role=host');
  await host.next();
  const silent = connect('room=a&role=client&peerId=silent', {}, false);
  await silent.next();
  await host.next();
  expect(await host.next()).toEqual({ type: 'client_left', roomId: 'a', peerId: 'silent' });
  expect(relay.getStats()).toMatchObject({ hosts: 1, clients: 0 });
});

it('shuts down active connections and tolerates repeated close calls', async () => {
  await start();
  const host = connect('room=a&role=host');
  await host.next();
  const closed = once(host.socket, 'close');
  await Promise.all([relay.close(), relay.close()]);
  expect((await closed)[0]).toBe(1001);
  expect(relay.server.listening).toBe(false);
  expect(relay.getStats().rooms).toBe(0);
});
