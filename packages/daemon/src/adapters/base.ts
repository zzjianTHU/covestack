import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineConfig, EngineType, PlanItem, RolePermission, SubagentTraceInfo } from '@coveworker/shared';
import { buildEnrichedEnv } from '../config.js';
import { getBuiltinSkillRoots, getDefaultGlobalSkillRoots } from '../skills/scanner.js';

export interface AdapterHealthResult {
  status: EngineConfig['healthStatus'];
  binaryPath: string;
  version?: string;
  message: string;
  fixHint?: string;
}

export type AdapterEvent =
  | { type: 'session_id'; sessionId: string }
  | { type: 'text_delta'; delta: string }
  | {
      type: 'trace_step';
      label: string;
      detail?: string;
      kind?: 'thinking' | 'tool' | 'handoff' | 'info' | 'warning' | 'subagent';
      subagent?: SubagentTraceInfo;
    }
  | { type: 'plan_update'; items: PlanItem[] }
  | { type: 'tool_output'; toolName: string; rawOutput: string }
  | { type: 'usage'; inputTokens: number; outputTokens: number }
  | { type: 'rate_limit'; message: string; cooldownMs: number }
  | { type: 'error'; message: string }
  | { type: 'done'; finalText: string };

export interface AdapterRunOptions {
  engine: EngineConfig;
  prompt: string;
  systemPrompt?: string;
  cwd: string;
  model?: string;
  effort?: string;
  permission: RolePermission;
  permissionPreset?: 'auto' | 'skip_confirm' | 'read_only';
  additionalDirs?: string[];
  resumeSessionId?: string | null;
  mcpConfigPath?: string | null;
  mcpHttpUrl?: string | null;
  mcpEnv?: Record<string, string>;
  roleSlug?: string;
  abortSignal?: AbortSignal;
  onEvent: (event: AdapterEvent) => void;
}

export interface CliAdapter {
  type: EngineType;
  checkHealth(engine: EngineConfig): Promise<AdapterHealthResult>;
  run(options: AdapterRunOptions): Promise<string>;
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve Windows .cmd/.bat shims cleanly. For standard npm/pnpm Node shims, unwrap directly
 * to `node <entry.js>` so multi-line prompts with quotes/newlines never break in cmd.exe.
 */
export function resolveSpawnCommand(
  binary: string,
  args: string[]
): { command: string; args: string[]; shell: boolean } {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary)) {
    try {
      const stat = fs.statSync(binary);
      if (stat.isFile() && stat.size < 8192) {
        const content = fs.readFileSync(binary, 'utf8');
        const m = content.match(/"%(?:~?dp0|basedir)%[\\/]([^"\r\n]+\.(?:[cm]?js))"/i);
        if (m?.[1]) {
          const scriptPath = path.resolve(path.dirname(binary), m[1]);
          if (fs.existsSync(scriptPath)) {
            return { command: process.execPath, args: [scriptPath, ...args], shell: false };
          }
        }
      }
    } catch {
      // fall through to shell spawn
    }
    return { command: binary, args, shell: true };
  }
  return { command: binary, args, shell: false };
}

/** Resolve executable binary in enriched PATH without throwing (cross-platform: macOS/Linux/Windows). */
export function resolveBinary(binaryNameOrPath: string, extraEnv?: Record<string, string>): string | null {
  if (!binaryNameOrPath || binaryNameOrPath.startsWith('builtin://')) {
    return binaryNameOrPath || null;
  }
  const isWin = process.platform === 'win32';
  const winExts = ['.exe', '.cmd', '.bat', '.com'];
  const hasExt = Boolean(path.extname(binaryNameOrPath));

  if (path.isAbsolute(binaryNameOrPath)) {
    if (isWin && !hasExt) {
      for (const ext of winExts) {
        const withExt = `${binaryNameOrPath}${ext}`;
        if (isExecutableFile(withExt)) return withExt;
      }
    }
    return isExecutableFile(binaryNameOrPath) ? binaryNameOrPath : null;
  }

  const env = buildEnrichedEnv(extraEnv);
  const dirs = (env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  const suffixes = isWin ? (hasExt ? [''] : [...winExts, '']) : [''];

  for (const dir of dirs) {
    for (const ext of suffixes) {
      const candidate = path.join(dir, `${binaryNameOrPath}${ext}`);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

export interface QuickProbeResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  errorMessage?: string;
}

/** Run a short CLI probe (e.g. --version) with a timeout. */
export function runQuickProbe(
  binary: string,
  args: string[],
  extraEnv?: Record<string, string>,
  timeoutMs = 6000
): Promise<QuickProbeResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    const resolved = resolveSpawnCommand(binary, args);
    const child = spawn(resolved.command, resolved.args, {
      env: buildEnrichedEnv(extraEnv),
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(resolved.shell ? { shell: true } : {}),
    });

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGKILL');
        resolve({ exitCode: null, stdout, stderr, errorMessage: 'Command timed out' });
      }
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode: null, stdout, stderr, errorMessage: err.message });
      }
    });

    child.on('close', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode: code, stdout, stderr });
      }
    });
  });
}

const HARD_QUOTA_RE =
  /(quota exceeded|check your plan|billing details|insufficient[_ ]?quota|credit balance.*low|out of credits|exceeded your current quota)/i;
const RATE_LIMIT_RE =
  /(rate[_ ]?limit|usage limit|too many requests|\b429\b|quota exceeded|insufficient[_ ]?quota|overloaded)/i;

export function detectRateLimitMessage(text: string): {
  matched: boolean;
  cooldownMs: number;
  hardQuota: boolean;
} {
  if (HARD_QUOTA_RE.test(text)) {
    return { matched: true, cooldownMs: 60 * 60 * 1000, hardQuota: true };
  }
  if (!RATE_LIMIT_RE.test(text)) {
    return { matched: false, cooldownMs: 0, hardQuota: false };
  }
  return { matched: true, cooldownMs: 5 * 60 * 1000, hardQuota: false };
}

export interface SpawnStreamingOptions {
  binary: string;
  args: string[];
  cwd: string;
  extraEnv?: Record<string, string>;
  abortSignal?: AbortSignal;
  onStdoutLine: (line: string) => void;
  onStderrLine?: (line: string) => void;
  onSpawn?: (controls: { terminateGracefully: (delayMs?: number) => void }) => void;
}

function terminateChildProcess(child: ReturnType<typeof spawn>, force: boolean): void {
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', ...(force ? ['/F'] : [])], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => {
        try {
          child.kill();
        } catch {
          // ignore
        }
      });
    } catch {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
    return;
  }
  try {
    child.kill(force ? 'SIGKILL' : 'SIGTERM');
  } catch {
    // ignore
  }
}

/** Shared line-buffered child process runner for all headless CLI adapters. */
export function spawnLineBuffered(opts: SpawnStreamingOptions): Promise<number> {
  return new Promise((resolve, reject) => {
    if (opts.abortSignal?.aborted) {
      reject(new Error('Process aborted before start'));
      return;
    }

    const sandboxProfile = opts.extraEnv?.COVE_SANDBOX_PROFILE_PATH;
    const childEnvVars = opts.extraEnv ? { ...opts.extraEnv } : undefined;
    if (childEnvVars) {
      delete childEnvVars.COVE_SANDBOX_PROFILE_PATH;
    }
    if (sandboxProfile && (process.platform !== 'darwin' || !fs.existsSync('/usr/bin/sandbox-exec'))) {
      reject(new Error('Required macOS Seatbelt sandbox-exec is unavailable on this host'));
      return;
    }
    const useDarwinSandbox =
      process.platform === 'darwin' &&
      Boolean(sandboxProfile) &&
      fs.existsSync('/usr/bin/sandbox-exec');
    const resolved = useDarwinSandbox
      ? {
          command: '/usr/bin/sandbox-exec',
          args: ['-f', sandboxProfile as string, opts.binary, ...opts.args],
          shell: false,
        }
      : resolveSpawnCommand(opts.binary, opts.args);

    const child = spawn(resolved.command, resolved.args, {
      cwd: opts.cwd,
      env: buildEnrichedEnv(childEnvVars),
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(resolved.shell ? { shell: true } : {}),
    });

    let stdoutBuf = '';
    let stderrBuf = '';
    let gracefulTimer: ReturnType<typeof setTimeout> | null = null;
    let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
    let gracefullyStopped = false;
    let aborted = false;
    let exited = false;

    const flushLines = (chunk: string, isErr: boolean) => {
      if (isErr) {
        stderrBuf += chunk;
        const lines = stderrBuf.split(/\r?\n/);
        stderrBuf = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim()) opts.onStderrLine?.(line);
        }
      } else {
        stdoutBuf += chunk;
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim()) opts.onStdoutLine(line);
        }
      }
    };

    child.stdout?.on('data', (d: Buffer) => flushLines(d.toString('utf8'), false));
    child.stderr?.on('data', (d: Buffer) => flushLines(d.toString('utf8'), true));

    opts.onSpawn?.({
      terminateGracefully: (delayMs = 250) => {
        if (gracefulTimer || exited) return;
        gracefulTimer = setTimeout(() => {
          if (exited) return;
          gracefullyStopped = true;
          terminateChildProcess(child, false);
          forceKillTimer = setTimeout(() => {
            if (!exited) terminateChildProcess(child, true);
          }, 1500);
          forceKillTimer.unref?.();
        }, delayMs);
      },
    });

    const onAbort = () => {
      if (exited) return;
      aborted = true;
      if (gracefulTimer) {
        clearTimeout(gracefulTimer);
        gracefulTimer = null;
      }
      terminateChildProcess(child, false);
      forceKillTimer = setTimeout(() => {
        if (!exited) terminateChildProcess(child, true);
      }, 1500);
      forceKillTimer.unref?.();
    };

    if (opts.abortSignal) {
      if (opts.abortSignal.aborted) {
        onAbort();
      } else {
        opts.abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    }

    child.on('error', (err) => {
      exited = true;
      if (gracefulTimer) clearTimeout(gracefulTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      opts.abortSignal?.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code, signal) => {
      exited = true;
      if (gracefulTimer) clearTimeout(gracefulTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      opts.abortSignal?.removeEventListener('abort', onAbort);
      if (stdoutBuf.trim()) opts.onStdoutLine(stdoutBuf);
      if (stderrBuf.trim()) opts.onStderrLine?.(stderrBuf);
      if (gracefullyStopped) {
        resolve(0);
      } else if (code !== null) {
        resolve(code);
      } else {
        resolve(aborted || signal ? 143 : 1);
      }
    });
  });
}

/**
 * Resolve additional local directories that headless CLI agents legitimately need to read
 * (CoveWorker screenshots/uploads and existing built-in/global skill roots), deduplicated
 * and excluding directories already inside `cwd`.
 *
 * Skips host-level default directories when running inside an outer remote sandbox
 * (`COVE_SANDBOX_PROFILE_PATH`) to preserve sandbox isolation.
 */
export function resolveHeadlessAdditionalDirs(options: {
  cwd?: string;
  additionalDirs?: string[];
  extraEnv?: Record<string, string>;
}): string[] {
  const outerSandboxed = Boolean(options.extraEnv?.COVE_SANDBOX_PROFILE_PATH);
  const autoCandidates: string[] = [];

  if (!outerSandboxed) {
    const dataDir =
      options.extraEnv?.COVE_DATA_DIR ||
      process.env.COVE_DATA_DIR ||
      path.join(os.homedir(), '.coveworker');
    autoCandidates.push(
      path.join(dataDir, 'screenshots'),
      path.join(dataDir, 'uploads')
    );
    for (const root of [...getBuiltinSkillRoots(), ...getDefaultGlobalSkillRoots()]) {
      autoCandidates.push(root.dir);
    }
  }

  const resolvedCwd = options.cwd ? path.resolve(options.cwd) : '';
  const seen = new Set<string>();
  const out: string[] = [];

  const maybeAdd = (raw: string, requireExists: boolean) => {
    if (!raw) return;
    const resolved = path.resolve(raw);
    if (seen.has(resolved)) return;
    if (
      resolvedCwd &&
      (resolved === resolvedCwd || resolved.startsWith(resolvedCwd + path.sep))
    ) {
      return;
    }
    if (requireExists && !fs.existsSync(resolved)) return;
    seen.add(resolved);
    out.push(resolved);
  };

  for (const dir of autoCandidates) {
    maybeAdd(dir, true);
  }
  for (const dir of options.additionalDirs ?? []) {
    maybeAdd(dir, false);
  }

  return out;
}

/** Parse space-separated CLI template flags respecting quoted segments. */
export function splitArgsTemplate(template: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < template.length; i++) {
    const ch = template[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) args.push(current);
  return args;
}
