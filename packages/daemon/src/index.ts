#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { buildEnrichedEnv, ensureDaemonDirectories, getDaemonPaths } from './config.js';
import { createDaemonRuntime } from './api/server.js';
import { saveRelayConfigToDb } from './relay/bridge-client.js';
import { spawnDetachedDaemonRestart } from './updater/auto-updater.js';
import { resolveGitToplevelSync } from './workers/worktree.js';

function parseCliArgs(argv: string[]) {
  const args = argv[0] === 'serve' ? argv.slice(1) : argv;
  const { values } = parseArgs({
    args,
    strict: false,
    options: {
      port: { type: 'string' },
      host: { type: 'string' },
      relay: { type: 'string' },
      'relay-secret': { type: 'string' },
      'direct-url': { type: 'string' },
      pair: { type: 'boolean', default: false },
    },
  });
  return values as {
    port?: string;
    host?: string;
    relay?: string;
    'relay-secret'?: string;
    'direct-url'?: string;
    pair?: boolean;
  };
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.port && /^\d+$/.test(cli.port)) {
    process.env.COVE_PORT = cli.port;
  }

  const paths = getDaemonPaths();
  ensureDaemonDirectories(paths);

  const defaultRepoPath = process.env.COVE_DEFAULT_REPO
    ? resolveGitToplevelSync(process.env.COVE_DEFAULT_REPO)
    : resolveGitToplevelSync(process.cwd());

  const runtime = createDaemonRuntime({
    paths,
    defaultRepoPath,
  });

  const relayOverride = cli.relay ?? process.env.COVE_RELAY_URL;
  const relaySecretOverride = cli['relay-secret'] ?? process.env.COVE_RELAY_SECRET;
  const directOverride = cli['direct-url'] ?? process.env.COVE_DIRECT_URL;
  if (relayOverride !== undefined || relaySecretOverride !== undefined || directOverride !== undefined) {
    saveRelayConfigToDb(runtime.db, {
      enabled: Boolean(relayOverride?.trim() || directOverride?.trim()),
      mode: relayOverride?.trim() ? 'relay' : 'direct',
      ...(relayOverride !== undefined ? { relayUrl: relayOverride.trim() } : {}),
      ...(relaySecretOverride !== undefined ? { relaySecret: relaySecretOverride } : {}),
      ...(directOverride !== undefined ? { directUrl: directOverride.trim() } : {}),
    });
    runtime.relayBridge.reconfigure();
  }

  const isDevEntry = Boolean(process.argv[1]?.endsWith('.ts'));
  if (!isDevEntry && process.env.COVE_DEV_MODE !== '1') {
    runtime.autoUpdater.setRestartHandler(async ({ repoDir, dataDir }) => {
      console.log('[CoveWorker Daemon] restarting after auto-update...');
      spawnDetachedDaemonRestart({
        oldPid: process.pid,
        repoDir,
        dataDir,
        env: buildEnrichedEnv(),
      });
      await runtime.close();
      process.exit(0);
    });
  }

  // Loopback by default: only bind to 0.0.0.0 / non-loopback when explicitly configured.
  const host = cli.host || process.env.COVE_HOST || '127.0.0.1';
  runtime.server.listen(paths.port, host, () => {
    console.log(`[CoveWorker Daemon] listening on http://${host}:${paths.port}`);
    console.log(`[CoveWorker Daemon] SQLite store at ${paths.dbPath}`);
    const relayStatus = runtime.relayBridge.getStatus();
    if (relayStatus.relayUrl) {
      console.log(
        `[CoveWorker Relay] room=${relayStatus.roomId} url=${relayStatus.relayUrl}`
      );
    }
    if (cli.pair) {
      const ticket = runtime.pairingManager.createTicket({ kind: 'owner_device', ttlSec: 300 });
      console.log('');
      console.log('=== CoveStack 5-Minute Pairing Ticket ===');
      console.log(`Room:   ${ticket.roomId}`);
      console.log(`Ticket: ${ticket.id}`);
      console.log(`URL:    ${ticket.pairUrl}`);
      console.log('=========================================');
    }
  });

  const shutdown = async () => {
    console.log('[CoveWorker Daemon] shutting down...');
    await runtime.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

setImmediate(() => {
  main().catch((err) => {
    console.error('[CoveWorker Daemon] fatal:', err);
    process.exit(1);
  });
});
