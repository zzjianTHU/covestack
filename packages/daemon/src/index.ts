import { buildEnrichedEnv, ensureDaemonDirectories, getDaemonPaths } from './config.js';
import { createDaemonRuntime } from './api/server.js';
import { spawnDetachedDaemonRestart } from './updater/auto-updater.js';
import { resolveGitToplevelSync } from './workers/worktree.js';

async function main() {
  const paths = getDaemonPaths();
  ensureDaemonDirectories(paths);

  const defaultRepoPath = process.env.COVE_DEFAULT_REPO
    ? resolveGitToplevelSync(process.env.COVE_DEFAULT_REPO)
    : resolveGitToplevelSync(process.cwd());

  const runtime = createDaemonRuntime({
    paths,
    defaultRepoPath,
  });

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
