import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DARWIN_PROXY_CACHE_TTL_MS = 15_000;
let cachedDarwinProxyEnv: { env: Record<string, string>; expiresAt: number } | null = null;

/** Clear the cached macOS system proxy settings so the next call re-probes scutil. */
export function invalidateDarwinProxyCache(): void {
  cachedDarwinProxyEnv = null;
}

const LOCAL_NO_PROXY_HOSTS = ['localhost', '127.0.0.1', '::1', '*.local'];

/** Ensure local loopback hosts are bypassed whenever a proxy is active. */
export function mergeLocalNoProxy(existing?: string): string {
  if (existing?.trim() === '*') {
    return '*';
  }
  const merged: string[] = [];
  const seen = new Set<string>();
  const addHost = (host: string) => {
    const trimmed = host.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(trimmed);
  };
  if (existing) {
    for (const part of existing.split(',')) {
      addHost(part);
    }
  }
  for (const localHost of LOCAL_NO_PROXY_HOSTS) {
    addHost(localHost);
  }
  return merged.join(',');
}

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
  const now = Date.now();
  if (cachedDarwinProxyEnv !== null && now < cachedDarwinProxyEnv.expiresAt) {
    return cachedDarwinProxyEnv.env;
  }
  if (
    process.platform !== 'darwin' ||
    process.env.COVE_DISABLE_SYSTEM_PROXY === '1' ||
    process.env.VITEST
  ) {
    return {};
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
  cachedDarwinProxyEnv = { env: out, expiresAt: Date.now() + DARWIN_PROXY_CACHE_TTL_MS };
  return out;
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
}

export function getDaemonPaths(): DaemonPaths {
  const dataDir = process.env.COVE_DATA_DIR || path.join(os.homedir(), '.coveworker');
  return {
    port: Number(process.env.COVE_PORT || 4321),
    dataDir,
    dbPath: process.env.COVE_DB_PATH || path.join(dataDir, 'coveworker.db'),
    worktreeRoot: path.join(dataDir, 'worktrees'),
    snapshotRoot: path.join(dataDir, 'snapshots'),
    mcpConfigRoot: path.join(dataDir, 'mcp-configs'),
    stallThresholdMs: Number(process.env.COVE_STALL_THRESHOLD_MS || 300_000),
    heartbeatIntervalMs: Number(process.env.COVE_HEARTBEAT_INTERVAL_MS || 10_000),
  };
}

export function ensureDaemonDirectories(paths: DaemonPaths): void {
  fs.mkdirSync(paths.dataDir, { recursive: true });
  fs.mkdirSync(paths.worktreeRoot, { recursive: true });
  fs.mkdirSync(paths.snapshotRoot, { recursive: true });
  fs.mkdirSync(paths.mcpConfigRoot, { recursive: true });
}

export function detectLocalNetworkAddresses(): {
  tailscaleIp: string | null;
  lanIp: string | null;
} {
  const ifaces = os.networkInterfaces();
  let tailscaleIp: string | null = null;
  let lanIp: string | null = null;

  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.internal || info.family !== 'IPv4') continue;
      const addr = info.address;
      const parts = addr.split('.').map(Number);
      if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) continue;
      // Tailscale CGNAT range: 100.64.0.0/10
      if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) {
        if (!tailscaleIp) tailscaleIp = addr;
        continue;
      }
      // Private RFC1918 LAN IPv4
      const isPrivateLan =
        parts[0] === 192 && parts[1] === 168
          ? true
          : parts[0] === 10
            ? true
            : parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31;
      if (isPrivateLan && !lanIp) {
        lanIp = addr;
      }
    }
  }
  return { tailscaleIp, lanIp };
}

export function buildEnrichedEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const home = os.homedir();
  const isWin = process.platform === 'win32';
  const rawPath = process.env.PATH || process.env.Path || '';
  const candidates = [
    ...(rawPath ? rawPath.split(path.delimiter) : []),
    ...(isWin
      ? [
          process.env.APPDATA ? path.join(process.env.APPDATA, 'npm') : '',
          process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'pnpm') : '',
          process.env.APPDATA ? path.join(process.env.APPDATA, 'pnpm') : '',
          path.join(home, '.local', 'bin'),
          path.join(home, 'scoop', 'shims'),
          path.join(home, '.volta', 'bin'),
          process.env.NVM_SYMLINK || '',
          process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'nodejs') : '',
          process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'nodejs') : '',
          process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'Git', 'cmd') : '',
          process.env.LOCALAPPDATA
            ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Antigravity', 'resources', 'app', 'bin')
            : '',
        ]
      : [
          '/opt/homebrew/bin',
          '/opt/homebrew/sbin',
          '/usr/local/bin',
          path.join(home, '.local', 'bin'),
          path.join(home, '.gemini', 'antigravity', 'bin'),
        ]),
  ];

  if (!isWin) {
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
  }

  const seen = new Set<string>();
  const cleanPath: string[] = [];
  for (const dir of candidates) {
    const dedupeKey = isWin ? dir.toLowerCase() : dir;
    if (dir && !seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      cleanPath.push(dir);
    }
  }

  const proxyDefaults = detectDarwinProxyEnv();
  const baseEnv: NodeJS.ProcessEnv = { ...process.env };
  if (isWin && 'Path' in baseEnv) {
    delete baseEnv.Path;
  }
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

  const merged: NodeJS.ProcessEnv = {
    ...baseEnv,
    ...proxyDefaults,
    ...extra,
    PATH: cleanPath.join(path.delimiter),
  };

  const hasProxy = Boolean(
    merged.HTTPS_PROXY ||
      merged.https_proxy ||
      merged.HTTP_PROXY ||
      merged.http_proxy ||
      merged.ALL_PROXY ||
      merged.all_proxy
  );
  if (hasProxy && merged.NO_PROXY?.trim() !== '*' && merged.no_proxy?.trim() !== '*') {
    const safeNoProxy = mergeLocalNoProxy(merged.NO_PROXY || merged.no_proxy);
    merged.NO_PROXY = safeNoProxy;
    merged.no_proxy = safeNoProxy;
  }

  return merged;
}
