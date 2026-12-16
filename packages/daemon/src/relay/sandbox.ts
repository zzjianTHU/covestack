import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineConfig } from '@coveworker/shared';

export interface SandboxProfileOptions {
  allowedWriteDirs: string[];
  allowedReadDirs?: string[];
  allowedWriteLiterals?: string[];
  allowedWriteRegexes?: string[];
  extraDeniedReadPaths?: string[];
  allowUserKeychain?: boolean;
  readOnly?: boolean;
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

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function subpaths(paths: string[]): string[] {
  return resolveVariants(paths).map((p) => `  (subpath ${JSON.stringify(p)})`);
}

function literals(paths: string[]): string[] {
  return resolveVariants(paths).map((p) => `  (literal ${JSON.stringify(p)})`);
}

function regexRules(patterns: string[]): string[] {
  return patterns.map((p) => `  (regex #${JSON.stringify(p)})`);
}

export function generateMacOsSeatbeltProfile(options: SandboxProfileOptions): string {
  // Leave SecurityServer and system roots readable for TLS; allow user Keychain only when OAuth CLI requires it.
  const denied = [
    '~/.ssh',
    '~/.aws',
    '~/.gnupg',
    '~/.coveworker',
    '~/.config/gcloud',
    '~/.npmrc',
    '~/.netrc',
    '~/.kube',
    '~/.docker',
    '~/.git-credentials',
    ...(options.allowUserKeychain ? [] : ['~/Library/Keychains']),
    ...(options.extraDeniedReadPaths ?? []),
  ];
  const readableOverrides = options.allowedReadDirs ?? [];
  const writable = [
    ...options.allowedWriteDirs,
    '/tmp',
    '/private/tmp',
    '/private/var/folders',
    '/var/folders',
    '/dev/null',
    '/dev/tty',
    '/dev/ptmx',
  ];
  const writableLiterals = options.allowedWriteLiterals ?? [];
  const writableRegexes = options.allowedWriteRegexes ?? [];

  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny file-read*',
    ...subpaths(denied),
    ')',
  ];
  if (readableOverrides.length > 0) {
    lines.push('(allow file-read*', ...subpaths(readableOverrides), ')');
  }
  lines.push(
    '(deny file-write*)',
    '(allow file-write*',
    ...subpaths(writable),
    ...literals(writableLiterals),
    ...regexRules(writableRegexes),
    ')',
    ''
  );
  return lines.join('\n');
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

/** Assess friend sharing. Explicitly allowlists verified CLIs and discloses platform/OAuth boundaries honestly. */
export function assessEngineSandboxCompatibility(engine: EngineConfig): EngineSandboxAssessment {
  if (engine.id === 'mock') return { sandboxSupported: true, authMode: 'mock' };
  const env = engine.envVars;
  if (
    env?.ANTHROPIC_AUTH_TOKEN || env?.ANTHROPIC_API_KEY || env?.OPENAI_API_KEY ||
    env?.GEMINI_API_KEY || env?.COVE_API_KEY_SET === '1'
  ) {
    return {
      sandboxSupported: true,
      authMode: 'api_key',
      ...(process.platform !== 'darwin'
        ? { reason: '当前平台无 OS 级文件沙箱，仅启用 API Key 本地代理与配额护栏' }
        : {}),
    };
  }

  switch (engine.type) {
    case 'claude':
    case 'codex':
    case 'gemini':
      return {
        sandboxSupported: true,
        authMode: 'oauth_or_config_file',
        reason:
          process.platform === 'darwin'
            ? 'macOS 启用工作区写隔离与敏感凭证目录拦截；OAuth 模式需放行本机登录态，仅建议熟人好友使用'
            : '当前平台无 OS 级文件沙箱，仅启用配额护栏与只读旁观，仅建议熟人好友使用',
      };
    case 'generic':
      if (process.env.COVE_ALLOW_GENERIC_FRIEND === '1') {
        return { sandboxSupported: true, authMode: 'oauth_or_config_file' };
      }
      return {
        sandboxSupported: false,
        authMode: 'unknown',
        reason: '自定义 Generic CLI 未经凭证隔离验证（如可能注入本地 Cookie），仅限「我的设备」模式共享',
      };
    default:
      return { sandboxSupported: false, authMode: 'unknown' };
  }
}

export function getEngineSandboxRuntimeOptions(
  engine: EngineConfig
): Pick<
  SandboxProfileOptions,
  'allowedWriteDirs' | 'allowedWriteLiterals' | 'allowedWriteRegexes' | 'allowUserKeychain'
> {
  const assess = assessEngineSandboxCompatibility(engine);
  const env = engine.envVars ?? {};

  if (assess.authMode === 'api_key') {
    const profileDirs = [env.CLAUDE_CONFIG_DIR, env.CODEX_HOME].filter((d): d is string => Boolean(d));
    return {
      allowUserKeychain: false,
      allowedWriteDirs: profileDirs,
      allowedWriteLiterals: [],
      allowedWriteRegexes: [],
    };
  }

  if (engine.type === 'claude') {
    const homeVariants = resolveVariants([os.homedir()]);
    const claudeJsonRegexes = homeVariants.map(
      (h) => `^${escapeRegexLiteral(h)}/\\.claude\\.json(\\.tmp\\.[^/]+|\\.backup)?$`
    );
    return {
      allowUserKeychain: true,
      allowedWriteDirs: ['~/.claude'],
      allowedWriteLiterals: [],
      allowedWriteRegexes: claudeJsonRegexes,
    };
  }

  if (engine.type === 'gemini') {
    return {
      allowUserKeychain: true,
      allowedWriteDirs: ['~/.gemini', '~/.config/gemini', '~/.config/antigravity'],
      allowedWriteLiterals: [],
      allowedWriteRegexes: [],
    };
  }

  if (engine.type === 'codex') {
    return {
      allowUserKeychain: true,
      allowedWriteDirs: ['~/.codex'],
      allowedWriteLiterals: [],
      allowedWriteRegexes: [],
    };
  }

  return {
    allowUserKeychain: false,
    allowedWriteDirs: [],
    allowedWriteLiterals: [],
    allowedWriteRegexes: [],
  };
}
