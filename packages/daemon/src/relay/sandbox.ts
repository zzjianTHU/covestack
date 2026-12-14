import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineConfig } from '@coveworker/shared';

export interface SandboxProfileOptions {
  allowedWriteDirs: string[];
  allowedWriteLiterals?: string[];
  extraDeniedReadPaths?: string[];
  allowUserKeychain?: boolean;
}

// A not-yet-created path may still have a symlinked parent, e.g. /var/folders.
function canonicalPath(absolute: string): string {
  try {
    return fs.realpathSync(absolute);
  } catch (error) {
    const parent = path.dirname(absolute);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === absolute) return absolute;
    return path.join(canonicalPath(parent), path.basename(absolute));
  }
}

function resolveVariants(paths: string[]): string[] {
  const variants = new Set<string>();
  for (const input of paths) {
    if (!input) continue;
    const absolute = path.resolve(input.replace(/^~(?=\/|$)/, () => os.homedir()));
    variants.add(absolute);
    variants.add(canonicalPath(absolute));
  }
  return [...variants];
}

function subpaths(paths: string[]): string[] {
  return resolveVariants(paths).map((p) => `  (subpath ${JSON.stringify(p)})`);
}

function literals(paths: string[]): string[] {
  return resolveVariants(paths).map((p) => `  (literal ${JSON.stringify(p)})`);
}

export function generateMacOsSeatbeltProfile(options: SandboxProfileOptions): string {
  // Leave SecurityServer and system roots readable for TLS; allow user Keychain only when OAuth CLI requires it.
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
  const writableLiterals = options.allowedWriteLiterals ?? [];

  return [
    '(version 1)',
    '(allow default)',
    '(deny file-read*',
    ...subpaths(denied),
    ')',
    '(deny file-write*)',
    '(allow file-write*',
    ...subpaths(writable),
    ...literals(writableLiterals),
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

/** Assess friend sharing. Allows both API-key profiles and native OAuth CLIs inside Seatbelt filesystem isolation. */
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
    case 'claude':
    case 'codex':
    case 'gemini':
    case 'generic':
      return {
        sandboxSupported: true,
        authMode: 'oauth_or_config_file',
        ...(process.platform === 'darwin' && (engine.type === 'claude' || engine.type === 'gemini')
          ? {
              reason:
                '好友模式下仍隔离 .ssh/.aws/.gnupg 与磁盘写入，仅放行本机 OAuth 登录态（Keychain）供 CLI 鉴权',
            }
          : {}),
      };
    default:
      return { sandboxSupported: false, authMode: 'unknown' };
  }
}

export function getEngineSandboxRuntimeOptions(
  engine: EngineConfig
): Pick<SandboxProfileOptions, 'allowedWriteDirs' | 'allowedWriteLiterals' | 'allowUserKeychain'> {
  const assess = assessEngineSandboxCompatibility(engine);
  const env = engine.envVars ?? {};

  if (assess.authMode === 'api_key') {
    const profileDirs = [env.CLAUDE_CONFIG_DIR, env.CODEX_HOME].filter((d): d is string => Boolean(d));
    return {
      allowUserKeychain: false,
      allowedWriteDirs: profileDirs,
      allowedWriteLiterals: [],
    };
  }

  if (engine.type === 'claude') {
    return {
      allowUserKeychain: true,
      allowedWriteDirs: ['~/.claude'],
      allowedWriteLiterals: ['~/.claude.json', '~/.claude.json.backup'],
    };
  }

  if (engine.type === 'gemini') {
    return {
      allowUserKeychain: true,
      allowedWriteDirs: ['~/.gemini', '~/.config/gemini', '~/.config/antigravity'],
      allowedWriteLiterals: [],
    };
  }

  if (engine.type === 'codex') {
    return {
      allowUserKeychain: true,
      allowedWriteDirs: ['~/.codex'],
      allowedWriteLiterals: [],
    };
  }

  return {
    allowUserKeychain: false,
    allowedWriteDirs: [],
    allowedWriteLiterals: [],
  };
}
