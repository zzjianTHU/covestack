import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineConfig } from '@coveworker/shared';

export interface SandboxProfileOptions {
  allowedWriteDirs: string[];
  extraDeniedReadPaths?: string[];
  allowUserKeychain?: boolean;
}

// A not-yet-created path may still have a symlinked parent, e.g. /var/folders.
function canonicalPath(absolute: string): string {
  try {
    return fs.realpathSync(absolute);
  } catch (error) {
    const parent = path.dirname(absolute);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === absolute) throw error;
    return path.join(canonicalPath(parent), path.basename(absolute));
  }
}

function subpaths(paths: string[]): string[] {
  const variants = new Set<string>();
  for (const input of paths) {
    if (!input) throw new Error('Empty sandbox path');
    const absolute = path.resolve(input.replace(/^~(?=\/|$)/, () => os.homedir()));
    variants.add(absolute);
    variants.add(canonicalPath(absolute));
  }
  return [...variants].map((p) => `  (subpath ${JSON.stringify(p)})`);
}

export function generateMacOsSeatbeltProfile(options: SandboxProfileOptions): string {
  // Leave SecurityServer and system roots readable for Codex TLS.
  const denied = [
    '~/.ssh', '~/.aws', '~/.gnupg', '~/.coveworker', '~/.config/gcloud',
    ...(options.allowUserKeychain ? [] : ['~/Library/Keychains']),
    ...(options.extraDeniedReadPaths ?? []),
  ];
  const writable = [
    ...options.allowedWriteDirs,
    '/tmp', '/private/tmp', '/private/var/folders', '/var/folders',
    '/dev/null', '/dev/tty', '/dev/ptmx',
  ];

  return [
    '(version 1)',
    '(allow default)',
    '(deny file-read*',
    ...subpaths(denied),
    ')',
    '(deny file-write*)',
    '(allow file-write*',
    ...subpaths(writable),
    ')',
    '',
  ].join('\n');
}

export function writeTempSandboxProfile(
  baseDir: string,
  options: SandboxProfileOptions
): { profilePath: string; content: string; cleanup: () => void } {
  const content = generateMacOsSeatbeltProfile(options);
  fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  const profilePath = path.resolve(baseDir, `sandbox-${randomUUID()}.sb`);
  fs.writeFileSync(profilePath, content, { mode: 0o600, flag: 'wx' });
  let cleaned = false;
  return {
    profilePath,
    content,
    cleanup() {
      if (cleaned) return;
      fs.rmSync(profilePath, { force: true });
      cleaned = true;
    },
  };
}

export interface EngineSandboxAssessment {
  sandboxSupported: boolean;
  authMode: 'api_key' | 'oauth_or_config_file' | 'mock' | 'unknown';
  reason?: string;
}

/** Assess friend sharing. Trusted self_24x7 nodes may still use personal OAuth. */
export function assessEngineSandboxCompatibility(engine: EngineConfig): EngineSandboxAssessment {
  if (engine.id === 'mock') return { sandboxSupported: true, authMode: 'mock' };
  const env = engine.envVars;
  if (
    env?.ANTHROPIC_AUTH_TOKEN || env?.ANTHROPIC_API_KEY || env?.OPENAI_API_KEY ||
    env?.GEMINI_API_KEY || env?.COVE_API_KEY_SET === '1'
  ) {
    return { sandboxSupported: true, authMode: 'api_key' };
  }

  switch (engine.type) {
    case 'codex':
    case 'generic':
      return { sandboxSupported: true, authMode: 'oauth_or_config_file' };
    case 'gemini':
      if (process.platform !== 'darwin') {
        return { sandboxSupported: true, authMode: 'oauth_or_config_file' };
      }
      return {
        sandboxSupported: false,
        authMode: 'oauth_or_config_file',
        reason: 'macOS Keychain OAuth 态不可按条目隔离，仅限 24×7 自有节点或改配 API 分身借出',
      };
    case 'claude':
      if (process.platform !== 'darwin') {
        return { sandboxSupported: true, authMode: 'oauth_or_config_file' };
      }
      return {
        sandboxSupported: false,
        authMode: 'oauth_or_config_file',
        reason: 'Claude 订阅 OAuth 依赖宿主机全局登录态，建议改用隔离 API Key 分身共享给好友',
      };
    default:
      return { sandboxSupported: false, authMode: 'unknown' };
  }
}
