# Deploy the CoveWorker relay

Run one relay instance for all peers in a room. Room membership lives in memory and disappears when the last peer leaves or the process restarts. The relay stores no messages and offers no replay.

## Node and Docker

Run these commands from the repository root with workspace dependencies installed. Set `RELAY_SECRET` in the environment before starting the relay if you want to require authentication.

```sh
npm run build --workspace=@coveworker/relay
node packages/relay/dist/cli.js --host 127.0.0.1 --port 8787
```

CLI flags override environment variables. The defaults are `RELAY_HOST=0.0.0.0`, `RELAY_PORT=8787`, and an empty `RELAY_SECRET` (open access). The CLI also accepts `--secret`. SIGINT and SIGTERM close active connections and stop the listener.

To run the container instead, use the repository root as the build context. Compose binds the published port to loopback. Set `RELAY_PORT` to change the host port.

```sh
docker compose -f packages/relay/deploy/docker-compose.yml up -d --build
curl -fsS "http://127.0.0.1:${RELAY_PORT:-8787}/health"
```

For public WSS, terminate TLS at a reverse proxy and forward the path, query, authentication headers and WebSocket upgrade to the Node HTTP listener. Set the proxy idle timeout above the 30-second ping interval. Node closes peers that miss a pong by the next interval. The default incoming message limit is 16 MiB.

## Endpoints

- `GET /health` returns public JSON with `ok`, `rooms`, `hosts`, `clients` and `uptimeSec`.
- Open `/relay?room=example&role=host` as the host. A new host replaces the previous host.
- Open `/relay?room=example&role=client&peerId=phone` as a client. Omitting `peerId` generates a UUID. Reconnecting with the same ID replaces that client's socket in this room.
- With a nonempty secret, send `x-relay-secret` or `Authorization: Bearer <secret>`. Clients unable to set headers can append a URL-encoded `secret` query parameter. Redact query strings from access logs. The shared secret grants access to all rooms and both roles.

The host receives each client message in a `forward` envelope with `roomId`, `fromPeerId` and `payload`. To reply, send `{"type":"relay","toPeerId":"phone","payload":"hello"}`. Use `"*"` to reach every client in that room. Missing or unknown targets are ignored. Clients receive `host_offline` when the host leaves and an error if they send while it is absent. Endpoints handle any application-level encryption.

## Cloudflare Workers

From the repository root, copy the example beside the Worker. Keep the relative import of `../src/router.js` so Wrangler bundles the shared TypeScript router.

```sh
cd packages/relay/deploy
cp wrangler.toml.example wrangler.toml
npx wrangler dev
```

For local authentication, set `RELAY_SECRET` in an untracked `.dev.vars` file and keep it out of version control. For a protected first deployment, provide the secret through Wrangler's `--secrets-file` option using a private environment file outside the repository. For an open relay, run `npx wrangler deploy` without a secret.

The [Durable Object WebSocket template](https://developers.cloudflare.com/durable-objects/examples/websocket-server/) uses one named object so health counts cover every room. It keeps connections in memory with the standard WebSocket API. Active connections incur duration charges. The migration registers the class, and the router never reads or writes Durable Object storage. The template uses [Node crypto compatibility](https://developers.cloudflare.com/workers/runtime-apis/nodejs/crypto/) for the same SHA-256 secret check as Node.
