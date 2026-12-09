import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveBinary } from '../adapters/base.js';
import { buildEnrichedEnv } from '../config.js';

const execFileAsync = promisify(execFile);

export interface PublicRelayTunnelHandle {
  publicWsUrl: string;
  provider: 'cloudflare' | 'localhost.run';
  close: () => Promise<void>;
}

async function ensureCloudflaredBinary(dataDir: string): Promise<string | null> {
  const existingInPath = resolveBinary('cloudflared');
  if (existingInPath) return existingInPath;

  const binDir = path.join(dataDir, 'bin');
  const localBin = path.join(binDir, 'cloudflared');
  if (fs.existsSync(localBin)) {
    try {
      fs.accessSync(localBin, fs.constants.X_OK);
      return localBin;
    } catch {
      // re-chmod or re-download
    }
  }

  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const arch = os.arch() === 'arm64' ? 'arm64' : 'amd64';

  try {
    if (process.platform === 'darwin') {
      const tgzPath = path.join(binDir, 'cloudflared.tgz');
      const url = `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-${arch}.tgz`;
      await execFileAsync('curl', ['-fsSL', '--max-time', '14', '-o', tgzPath, url], {
        env: buildEnrichedEnv(),
        timeout: 16_000,
      });
      await execFileAsync('tar', ['-xzf', tgzPath, '-C', binDir], {
        env: buildEnrichedEnv(),
        timeout: 8_000,
      });
      fs.rmSync(tgzPath, { force: true });
      fs.chmodSync(localBin, 0o755);
      return fs.existsSync(localBin) ? localBin : null;
    }

    if (process.platform === 'linux') {
      const url = `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${arch}`;
      await execFileAsync('curl', ['-fsSL', '--max-time', '14', '-o', localBin, url], {
        env: buildEnrichedEnv(),
        timeout: 16_000,
      });
      fs.chmodSync(localBin, 0o755);
      return fs.existsSync(localBin) ? localBin : null;
    }
  } catch {
    // Fall back to SSH reverse tunnel if GitHub download is slow/blocked
  }

  return null;
}

function killChildCleanly(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.killed || child.exitCode !== null) {
      resolve();
      return;
    }
    const forceTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }, 1200);
    forceTimer.unref?.();
    child.once('exit', () => {
      clearTimeout(forceTimer);
      resolve();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(forceTimer);
      resolve();
    }
  });
}

function spawnCloudflaredQuickTunnel(
  binary: string,
  localPort: number,
  timeoutMs = 18_000
): Promise<PublicRelayTunnelHandle> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let detectedDomain: string | null = null;
    let edgeRegistered = false;
    const child = spawn(
      binary,
      [
        'tunnel',
        '--no-autoupdate',
        '--protocol',
        'http2',
        '--url',
        `http://127.0.0.1:${localPort}`,
      ],
      {
        env: buildEnrichedEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        void killChildCleanly(child);
        reject(new Error('Cloudflare 公网隧道边缘节点未就绪，自动切换备用公网通道'));
      }
    }, 9_000);

    const maybeFinish = () => {
      if (!settled && detectedDomain && edgeRegistered) {
        settled = true;
        clearTimeout(timer);
        resolve({
          publicWsUrl: `wss://${detectedDomain}`,
          provider: 'cloudflare',
          close: () => killChildCleanly(child),
        });
      }
    };

    const inspectChunk = (chunk: Buffer) => {
      if (settled) return;
      const text = chunk.toString('utf8');
      const match = text.match(/https:\/\/([a-z0-9-]+\.trycloudflare\.com)/i);
      if (match) {
        detectedDomain = match[1];
      }
      if (/Registered tunnel connection/i.test(text)) {
        edgeRegistered = true;
      }
      maybeFinish();
    };

    child.stdout?.on('data', inspectChunk);
    child.stderr?.on('data', inspectChunk);
    child.once('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    child.once('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`cloudflared exited early (${code ?? 'null'})`));
      }
    });
  });
}

function spawnSshLocalhostRunTunnel(
  localPort: number,
  timeoutMs = 14_000
): Promise<PublicRelayTunnelHandle> {
  return new Promise((resolve, reject) => {
    const sshBin = resolveBinary('ssh') || '/usr/bin/ssh';
    let settled = false;
    const child = spawn(
      sshBin,
      [
        '-T',
        '-o',
        'StrictHostKeyChecking=no',
        '-o',
        'UserKnownHostsFile=/dev/null',
        '-o',
        'ExitOnForwardFailure=yes',
        '-o',
        'ServerAliveInterval=25',
        '-R',
        `80:127.0.0.1:${localPort}`,
        'nokey@localhost.run',
      ],
      {
        env: buildEnrichedEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        void killChildCleanly(child);
        reject(new Error('公网直通隧道连接超时，请检查外网连接或填入自建 wss:// 中继地址'));
      }
    }, timeoutMs);

    const inspectChunk = (chunk: Buffer) => {
      if (settled) return;
      const text = chunk.toString('utf8');
      const match = text.match(/https:\/\/([a-z0-9-]+\.lhr\.life)/i);
      if (match) {
        settled = true;
        clearTimeout(timer);
        resolve({
          publicWsUrl: `wss://${match[1]}`,
          provider: 'localhost.run',
          close: () => killChildCleanly(child),
        });
      }
    };

    child.stdout?.on('data', inspectChunk);
    child.stderr?.on('data', inspectChunk);
    child.once('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    child.once('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`ssh tunnel exited early (${code ?? 'null'})`));
      }
    });
  });
}

export async function startZeroConfigPublicTunnel(options: {
  dataDir: string;
  localPort: number;
}): Promise<PublicRelayTunnelHandle> {
  const cfBin = await ensureCloudflaredBinary(options.dataDir);
  if (cfBin) {
    try {
      return await spawnCloudflaredQuickTunnel(cfBin, options.localPort);
    } catch {
      // Fallback to built-in SSH localhost.run
    }
  }
  return await spawnSshLocalhostRunTunnel(options.localPort);
}
