import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let cachedDarwinProxyEnv: Record<string, string> | null = null;

function isProxyTlsHealthy(proxyUrl: string): boolean {
  try {
    execFileSync(
      'curl',
      ['-fsSI', '--max-time', '2', '-x', proxyUrl, 'https://accounts.google.com'],
      { stdio: 'ignore', timeout: 2500 }
    );
    return true;
  } catch {
    return false;
  }
}

function detectDarwinProxyEnv(): Record<string, string> {
  if (cachedDarwinProxyEnv !== null) return cachedDarwinProxyEnv;
  if (
    process.platform !== 'darwin' ||
    process.env.COVE_DISABLE_SYSTEM_PROXY === '1' ||
    process.env.VITEST
  ) {
    cachedDarwinProxyEnv = {};
    return cachedDarwinProxyEnv;
  }

  const out: Record<string, string> = {};
  try {
    const raw = execFileSync('scutil', ['--proxy'], { encoding: 'utf8', timeout: 1500 });
    const getVal = (key: string): string | null => {
      const m = raw.match(new RegExp(`\\b${key}\\s*:\\s*([^\\s\\n]+)`));
      return m ? m[1] : null;
    };
    let sawBrokenProxy = false;
    if (getVal('HTTPSEnable') === '1') {
      const host = getVal('HTTPSProxy');
      const port = getVal('HTTPSPort');
      if (host && port) {
        const url = `http://${host}:${port}`;
        if (isProxyTlsHealthy(url)) {
          out.https_proxy = url;
          out.HTTPS_PROXY = url;
        } else {
          sawBrokenProxy = true;
        }
      }
    }
    if (getVal('HTTPEnable') === '1') {
      const host = getVal('HTTPProxy');
      const port = getVal('HTTPPort');
      if (host && port) {
        const url = `http://${host}:${port}`;
        if (out.HTTPS_PROXY === url || isProxyTlsHealthy(url)) {
          out.http_proxy = url;
          out.HTTP_PROXY = url;
        } else {
          sawBrokenProxy = true;
        }
      }
    }
    // If macOS SCDynamicStore advertises a TLS-broken proxy (e.g. local MITM capture on 127.0.0.1:1082),
    // instruct Rust/Go/Node CLIs to bypass it via NO_PROXY=*
    if (sawBrokenProxy && !out.HTTPS_PROXY && !out.HTTP_PROXY) {
      out.NO_PROXY = '*';
      out.no_proxy = '*';
    }
  } catch {
    // ignore scutil lookup failure
  }
  cachedDarwinProxyEnv = out;
  return cachedDarwinProxyEnv;
}

export interface DaemonPaths {
  port: number;
  dataDir: string;
  dbPath: string;
  worktreeRoot: string;
  snapshotRoot: string;
  mcpConfigRoot: string;
  stallThresholdMs: number;
  heartbeatIntervalMs: number;
  localCliSlots?: number;
}

function resolveDefaultDataDir(): string {
  if (process.env.COVE_DATA_DIR) {
    return process.env.COVE_DATA_DIR;
  }
  if (process.platform === 'darwin' && !process.env.VITEST) {
    const macAppSupportData = path.join(
      os.homedir(),
      'Library',
      'Application Support',
      'CoveStack',
      'data'
    );
    if (fs.existsSync(path.join(macAppSupportData, 'coveworker.db'))) {
      return macAppSupportData;
    }
  }
  return path.join(os.homedir(), '.coveworker');
}

export function getDaemonPaths(): DaemonPaths {
  const dataDir = resolveDefaultDataDir();
  return {
    port: Number(process.env.COVE_PORT || 4321),
    dataDir,
    dbPath: process.env.COVE_DB_PATH || path.join(dataDir, 'coveworker.db'),
    worktreeRoot: path.join(dataDir, 'worktrees'),
    snapshotRoot: path.join(dataDir, 'snapshots'),
    mcpConfigRoot: path.join(dataDir, 'mcp-configs'),
    stallThresholdMs: Number(process.env.COVE_STALL_THRESHOLD_MS || 300_000),
    localCliSlots: Number(process.env.COVE_LOCAL_CLI_SLOTS || 3),
    heartbeatIntervalMs: Number(process.env.COVE_HEARTBEAT_INTERVAL_MS || 10_000),
  };
}

export function ensureDaemonDirectories(paths: DaemonPaths): void {
  fs.mkdirSync(paths.dataDir, { recursive: true });
  fs.mkdirSync(paths.worktreeRoot, { recursive: true });
  fs.mkdirSync(paths.snapshotRoot, { recursive: true });
  fs.mkdirSync(paths.mcpConfigRoot, { recursive: true });
}

export function buildEnrichedEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const home = os.homedir();
  const candidates = [
    ...(process.env.PATH ? process.env.PATH.split(path.delimiter) : []),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    path.join(home, '.local', 'bin'),
    path.join(home, '.gemini', 'antigravity', 'bin'),
  ];

  const nvmDir = path.join(home, '.nvm', 'versions', 'node');
  if (fs.existsSync(nvmDir)) {
    try {
      const versions = fs.readdirSync(nvmDir).sort().reverse();
      for (const v of versions) {
        candidates.push(path.join(nvmDir, v, 'bin'));
      }
    } catch {
      // ignore nvm scan errors
    }
  }

  const seen = new Set<string>();
  const cleanPath: string[] = [];
  for (const dir of candidates) {
    if (dir && !seen.has(dir)) {
      seen.add(dir);
      cleanPath.push(dir);
    }
  }

  const proxyDefaults = detectDarwinProxyEnv();
  const baseEnv: NodeJS.ProcessEnv = { ...process.env };
  delete baseEnv.AGY_REQUIRE_AUTHENTICATED_UI_BOOTSTRAP;
  for (const k of Object.keys(baseEnv)) {
    if (k.startsWith('ANTIGRAVITY_')) {
      delete baseEnv[k];
    }
  }
  if (proxyDefaults.NO_PROXY === '*') {
    delete baseEnv.HTTP_PROXY;
    delete baseEnv.http_proxy;
    delete baseEnv.HTTPS_PROXY;
    delete baseEnv.https_proxy;
    delete baseEnv.ALL_PROXY;
    delete baseEnv.all_proxy;
  }

  return {
    ...baseEnv,
    ...proxyDefaults,
    ...extra,
    PATH: cleanPath.join(path.delimiter),
  };
}
