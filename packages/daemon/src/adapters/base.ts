import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { EngineConfig, EngineType, PlanItem, RolePermission, SubagentTraceInfo } from '@coveworker/shared';
import { buildEnrichedEnv } from '../config.js';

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
  allowMcpOrchestration?: boolean;
  resumeSessionId?: string | null;
  mcpConfigPath?: string | null;
  mcpHttpUrl?: string | null;
  mcpEnv?: Record<string, string>;
  extraCliFlags?: string[];
  roleSlug?: string;
  abortSignal?: AbortSignal;
  onEvent: (event: AdapterEvent) => void;
}

export interface CliAdapter {
  type: EngineType;
  checkHealth(engine: EngineConfig): Promise<AdapterHealthResult>;
  run(options: AdapterRunOptions): Promise<string>;
}

/** Resolve executable binary in enriched PATH without throwing. */
export function resolveBinary(binaryNameOrPath: string, extraEnv?: Record<string, string>): string | null {
  if (!binaryNameOrPath || binaryNameOrPath.startsWith('builtin://')) {
    return binaryNameOrPath || null;
  }
  if (path.isAbsolute(binaryNameOrPath)) {
    return fs.existsSync(binaryNameOrPath) ? binaryNameOrPath : null;
  }
  const env = buildEnrichedEnv(extraEnv);
  const dirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, binaryNameOrPath);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue searching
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

    const child = spawn(binary, args, {
      env: buildEnrichedEnv(extraEnv),
      stdio: ['ignore', 'pipe', 'pipe'],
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

const RATE_LIMIT_RE = /(rate[_ ]?limit|usage limit|too many requests|\b429\b|quota exceeded|overloaded)/i;

export function detectRateLimitMessage(text: string): { matched: boolean; cooldownMs: number } {
  if (!RATE_LIMIT_RE.test(text)) {
    return { matched: false, cooldownMs: 0 };
  }
  return { matched: true, cooldownMs: 5 * 60 * 1000 };
}

export interface SpawnStreamingOptions {
  binary: string;
  args: string[];
  cwd: string;
  extraEnv?: Record<string, string>;
  abortSignal?: AbortSignal;
  idleTimeoutMs?: number;
  onStdoutLine: (line: string) => void;
  onStderrLine?: (line: string) => void;
  onSpawn?: (controls: { terminateGracefully: (delayMs?: number) => void }) => void;
}

/** Shared line-buffered child process runner for all headless CLI adapters. */
export function spawnLineBuffered(opts: SpawnStreamingOptions): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(opts.binary, opts.args, {
      cwd: opts.cwd,
      env: buildEnrichedEnv(opts.extraEnv),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdoutBuf = '';
    let stderrBuf = '';
    let gracefulTimer: ReturnType<typeof setTimeout> | null = null;
    let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let timedOutByIdle = false;
    let gracefullyStopped = false;

    const configuredIdleMs =
      opts.idleTimeoutMs ?? Number(process.env.COVE_CLI_IDLE_TIMEOUT_MS || 360_000);

    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (!Number.isFinite(configuredIdleMs) || configuredIdleMs <= 0) return;
      idleTimer = setTimeout(() => {
        timedOutByIdle = true;
        if (!child.killed) {
          child.kill('SIGTERM');
          forceKillTimer = setTimeout(() => {
            if (!child.killed) child.kill('SIGKILL');
          }, 1500);
        }
      }, configuredIdleMs);
      idleTimer.unref?.();
    };
    resetIdleTimer();

    const flushLines = (chunk: string, isErr: boolean) => {
      resetIdleTimer();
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
        if (gracefulTimer) return;
        gracefulTimer = setTimeout(() => {
          gracefullyStopped = true;
          if (!child.killed) {
            child.kill('SIGTERM');
            forceKillTimer = setTimeout(() => {
              if (!child.killed) child.kill('SIGKILL');
            }, 1500);
          }
        }, delayMs);
      },
    });

    const onAbort = () => {
      if (gracefulTimer) {
        clearTimeout(gracefulTimer);
        gracefulTimer = null;
      }
      child.kill('SIGTERM');
      forceKillTimer = setTimeout(() => {
        if (!child.killed) child.kill('SIGKILL');
      }, 1500);
    };

    if (opts.abortSignal) {
      if (opts.abortSignal.aborted) {
        onAbort();
      } else {
        opts.abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    }

    child.on('error', (err) => {
      if (idleTimer) clearTimeout(idleTimer);
      if (gracefulTimer) clearTimeout(gracefulTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      opts.abortSignal?.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code) => {
      if (idleTimer) clearTimeout(idleTimer);
      if (gracefulTimer) clearTimeout(gracefulTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      opts.abortSignal?.removeEventListener('abort', onAbort);
      if (stdoutBuf.trim()) opts.onStdoutLine(stdoutBuf);
      if (stderrBuf.trim()) opts.onStderrLine?.(stderrBuf);
      if (timedOutByIdle && !gracefullyStopped && !opts.abortSignal?.aborted) {
        reject(
          new Error(
            `模型流式响应超时无输出（已超过 ${Math.round(configuredIdleMs / 60_000) || 6} 分钟），已自动释放卡死进程，请重试或切换其他引擎`
          )
        );
        return;
      }
      resolve(gracefullyStopped ? 0 : (code ?? 0));
    });
  });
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
