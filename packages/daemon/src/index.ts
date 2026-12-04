import { ensureDaemonDirectories, getDaemonPaths } from './config.js';
import { createDaemonRuntime } from './api/server.js';

async function main() {
  const paths = getDaemonPaths();
  ensureDaemonDirectories(paths);

  const runtime = createDaemonRuntime({
    paths,
    defaultRepoPath: process.env.COVE_DEFAULT_REPO || process.cwd(),
  });

  // Loopback by default: the daemon can run commands, so it is only reachable
  // from the network if COVE_HOST is set explicitly (e.g. COVE_HOST=0.0.0.0).
  const host = process.env.COVE_HOST || '127.0.0.1';
  runtime.server.listen(paths.port, host, () => {
    console.log(`[CoveWorker Daemon] listening on http://${host}:${paths.port}`);
    console.log(`[CoveWorker Daemon] SQLite store at ${paths.dbPath}`);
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
