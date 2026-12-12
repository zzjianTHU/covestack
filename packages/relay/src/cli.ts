#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { createRelayServer } from './server.js';

async function main() {
  const { values } = parseArgs({
    options: {
      port: { type: 'string', default: process.env.RELAY_PORT ?? '8787' },
      host: { type: 'string', default: process.env.RELAY_HOST ?? '0.0.0.0' },
      secret: { type: 'string', default: process.env.RELAY_SECRET },
    },
  });
  const port = Number(values.port);
  if (!/^\d+$/.test(values.port) || port > 65535) {
    throw new Error('Relay port must be an integer between 0 and 65535');
  }

  const relay = await createRelayServer({ host: values.host, port, secret: values.secret });
  console.log(`Relay listening on ${values.host}:${relay.port}`);
  const shutdown = () => void relay.close();
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
