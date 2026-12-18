import fs from 'node:fs';
import {
  detectRateLimitMessage,
  resolveBinary,
  resolveHeadlessAdditionalDirs,
  runQuickProbe,
  spawnLineBuffered,
  type AdapterHealthResult,
  type AdapterRunOptions,
  type CliAdapter,
} from './base.js';

const CODEX_FALLBACK_BINARIES = [
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
  '/Applications/Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
];

function extractReasoningText(item: Record<string, unknown>): string {
  if (typeof item.text === 'string' && item.text.trim()) {
    return item.text.trim();
  }
  if (Array.isArray(item.summary)) {
    const parts = item.summary
      .map((s) => {
        if (typeof s === 'string') return s;
        if (s && typeof s === 'object' && typeof (s as Record<string, unknown>).text === 'string') {
          return String((s as Record<string, unknown>).text);
        }
        return '';
      })
      .filter(Boolean);
    if (parts.length > 0) return parts.join('\n').trim();
  }
  if (Array.isArray(item.content)) {
    const parts = item.content
      .map((c) => {
        if (typeof c === 'string') return c;
        if (c && typeof c === 'object' && typeof (c as Record<string, unknown>).text === 'string') {
          return String((c as Record<string, unknown>).text);
        }
        return '';
      })
      .filter(Boolean);
    if (parts.length > 0) return parts.join('\n').trim();
  }
  return '';
}

function summarizeShellCommand(cmd: unknown): string {
  const raw = String(cmd || '').replace(/\s+/g, ' ').trim();
  if (!raw) return 'shell';
  const cleaned = raw.replace(/^\/bin\/(?:zsh|bash)\s+-lc\s+['"]?/, '').replace(/['"]$/, '');
  return cleaned.length > 68 ? cleaned.slice(0, 65) + '…' : cleaned;
}

export function buildCodexExecArgs(
  options: AdapterRunOptions,
  resumeSessionId?: string | null
): string[] {
  const isResume = Boolean(resumeSessionId);
  const fullPrompt =
    options.systemPrompt && !isResume
      ? `[角色规范]\n${options.systemPrompt}\n\n[任务]\n${options.prompt}`
      : options.prompt;

  const isReadOnly =
    options.permission === 'read_only' || options.permissionPreset === 'read_only';
  const sandboxMode = isReadOnly ? 'read-only' : 'workspace-write';

  const outerSandboxed =
    Boolean(options.engine.envVars?.COVE_SANDBOX_PROFILE_PATH) &&
    process.platform === 'darwin' &&
    fs.existsSync('/usr/bin/sandbox-exec');
  const bypassSandbox =
    outerSandboxed || (!isReadOnly && options.permissionPreset === 'skip_confirm');
  const additionalDirs = resolveHeadlessAdditionalDirs({
    cwd: options.cwd,
    additionalDirs: options.additionalDirs,
    extraEnv: options.engine.envVars,
  });

  const args: string[] = isResume
    ? [
        'exec',
        'resume',
        '--json',
        '--skip-git-repo-check',
        '-c',
        'notify=[]',
        ...(bypassSandbox
          ? ['--dangerously-bypass-approvals-and-sandbox']
          : ['-c', 'approval_policy="never"', '-c', `sandbox_mode="${sandboxMode}"`]),
      ]
    : [
        'exec',
        '--json',
        '--cd',
        options.cwd,
        ...(bypassSandbox
          ? ['--dangerously-bypass-approvals-and-sandbox']
          : [
              '-c',
              'approval_policy="never"',
              '--sandbox',
              sandboxMode,
              ...additionalDirs.flatMap((dir) => ['--add-dir', dir]),
            ]),
        '--skip-git-repo-check',
        '-c',
        'notify=[]',
      ];
  const model = options.model || options.engine.defaultModel;
  if (model && model !== 'default') {
    args.push('-m', model);
  }
  const effort = options.effort || options.engine.defaultEffort;
  if (effort) {
    args.push('-c', `model_reasoning_effort="${effort}"`);
  }
  if (options.mcpHttpUrl) {
    args.push('-c', `mcp_servers.coveworker.url=${JSON.stringify(options.mcpHttpUrl)}`);
    args.push('-c', 'mcp_servers.coveworker.enabled=true');
    args.push('-c', 'mcp_servers.coveworker.default_tools_approval_mode="approve"');
  }
  if (resumeSessionId) {
    args.push(resumeSessionId);
  }
  args.push(fullPrompt);
  return args;
}

export class CodexAdapter implements CliAdapter {
  type = 'codex' as const;
  private cachedWorkingBin = new Map<string, string>();

  private async resolveWorkingCodexBinary(
    configuredPath: string,
    extraEnv?: Record<string, string>,
    skipCache = false
  ): Promise<{
    bin: string | null;
    probeOutput?: { exitCode: number | null; stdout: string; stderr: string; errorMessage?: string };
  }> {
    const cacheKey = configuredPath || 'codex';
    if (!skipCache) {
      const cached = this.cachedWorkingBin.get(cacheKey);
      if (cached && fs.existsSync(cached)) {
        return { bin: cached, probeOutput: { exitCode: 0, stdout: 'cached', stderr: '' } };
      }
    }

    const candidates: string[] = [];
    const primary = resolveBinary(configuredPath || 'codex', extraEnv);
    if (primary) candidates.push(primary);
    for (const appBin of CODEX_FALLBACK_BINARIES) {
      if (fs.existsSync(appBin) && !candidates.includes(appBin)) {
        candidates.push(appBin);
      }
    }

    let lastBroken: {
      bin: string;
      probeOutput: { exitCode: number | null; stdout: string; stderr: string; errorMessage?: string };
    } | null = null;

    for (const candidate of candidates) {
      const probe = await runQuickProbe(candidate, ['--version'], extraEnv);
      if (probe.exitCode === 0) {
        this.cachedWorkingBin.set(cacheKey, candidate);
        return { bin: candidate, probeOutput: probe };
      }
      lastBroken = { bin: candidate, probeOutput: probe };
    }

    if (lastBroken) {
      return { bin: lastBroken.bin, probeOutput: lastBroken.probeOutput };
    }
    return { bin: null };
  }

  async checkHealth(engine: AdapterRunOptions['engine']): Promise<AdapterHealthResult> {
    const { bin, probeOutput } = await this.resolveWorkingCodexBinary(
      engine.binaryPath || 'codex',
      engine.envVars,
      true
    );
    if (!bin || !probeOutput) {
      return {
        status: 'missing',
        binaryPath: engine.binaryPath || 'codex',
        message: '未检测到 Codex CLI',
        fixHint: '请安装 Codex CLI (npm install -g @openai/codex@latest) 或安装 ChatGPT 桌面端',
      };
    }

    if (probeOutput.exitCode !== 0) {
      const combined = `${probeOutput.stderr}\n${probeOutput.stdout}\n${probeOutput.errorMessage || ''}`;
      if (/Missing optional dependency/i.test(combined)) {
        return {
          status: 'broken',
          binaryPath: bin,
          message: 'Codex CLI 缺少当前系统平台原生二进制依赖（如 @openai/codex-darwin-arm64）',
          fixHint: '在终端运行 npm install -g @openai/codex@latest 重新安装即可修复',
        };
      }
      return {
        status: 'broken',
        binaryPath: bin,
        message: combined.trim().slice(0, 200) || 'Codex CLI 异常',
        fixHint: '运行 codex --version 排查错误输出',
      };
    }

    const version = probeOutput.stdout.trim().split('\n')[0] || 'ok';
    if (engine.envVars?.OPENAI_API_KEY) {
      return {
        status: 'ok',
        binaryPath: bin,
        version,
        message: 'Codex CLI · API 分身就绪',
      };
    }

    const authProbe = await runQuickProbe(bin, ['login', 'status'], engine.envVars);
    const authText = `${authProbe.stdout}\n${authProbe.stderr}`.trim();
    if (authProbe.exitCode !== 0 || /not logged in/i.test(authText)) {
      return {
        status: 'signedout',
        binaryPath: bin,
        version,
        message: engine.envVars?.COVE_PROFILE_DIR
          ? '独立订阅分身尚未登录账号'
          : 'Codex CLI 已找到，但尚未登录',
        fixHint: engine.envVars?.COVE_LOGIN_CMD
          ? `在终端运行：${engine.envVars.COVE_LOGIN_CMD}`
          : `运行 ${bin} login 完成 ChatGPT 或 API 授权`,
      };
    }

    return {
      status: 'ok',
      binaryPath: bin,
      version,
      message: `Codex CLI 已就绪 (${authText.split('\n')[0] || '已登录'})`,
    };
  }

  private async runAttempt(
    bin: string,
    options: AdapterRunOptions,
    resumeSessionId: string | null | undefined
  ): Promise<{ code: number; accumulated: string; errorLines: string[] }> {
    const args = buildCodexExecArgs(options, resumeSessionId);

    let accumulated = '';
    const errorLines: string[] = [];
    let spawnControls: { terminateGracefully: (delayMs?: number) => void } | null = null;

    const code = await spawnLineBuffered({
      binary: bin,
      args,
      cwd: options.cwd,
      extraEnv: options.engine.envVars,
      abortSignal: options.abortSignal,
      onSpawn: (controls) => {
        spawnControls = controls;
      },
      onStdoutLine: (line) => {
        try {
          const ev = JSON.parse(line) as Record<string, unknown>;
          if (typeof ev.thread_id === 'string') {
            options.onEvent({ type: 'session_id', sessionId: ev.thread_id });
          }

          if (ev.type === 'turn.started') {
            options.onEvent({
              type: 'trace_step',
              kind: 'thinking',
              label: '正在分析请求与上下文',
            });
          } else if (ev.type === 'error' && typeof ev.message === 'string') {
            errorLines.push(ev.message);
            const rl = detectRateLimitMessage(ev.message);
            if (rl.matched) {
              options.onEvent({
                type: 'rate_limit',
                message: ev.message,
                cooldownMs: rl.cooldownMs,
              });
            }
          } else if (ev.type === 'turn.failed' && ev.error && typeof ev.error === 'object') {
            const msg = String((ev.error as Record<string, unknown>).message || 'Codex turn failed');
            errorLines.push(msg);
          } else if (
            (ev.type === 'item.started' || ev.type === 'item.updated' || ev.type === 'item.completed') &&
            ev.item &&
            typeof ev.item === 'object' &&
            (ev.item as Record<string, unknown>).type === 'todo_list'
          ) {
            const item = ev.item as Record<string, unknown>;
            const rawItems = Array.isArray(item.items) ? (item.items as Record<string, unknown>[]) : [];
            let foundActive = false;
            const planItems = rawItems
              .map((entry, idx) => {
                const label = String(entry.text || entry.label || entry.step || '').trim();
                if (!label) return null;
                const rawStatus = String(entry.status || '').toLowerCase();
                let status: 'pending' | 'in_progress' | 'completed';
                if (entry.completed === true || rawStatus === 'completed' || rawStatus === 'done') {
                  status = 'completed';
                } else if (rawStatus === 'in_progress' || rawStatus === 'running') {
                  status = 'in_progress';
                  foundActive = true;
                } else if (!foundActive && ev.type !== 'item.completed') {
                  status = 'in_progress';
                  foundActive = true;
                } else {
                  status = 'pending';
                }
                return { id: `codex-plan-${idx}`, label, status };
              })
              .filter((x): x is { id: string; label: string; status: 'pending' | 'in_progress' | 'completed' } => Boolean(x));
            if (planItems.length > 0) {
              options.onEvent({ type: 'plan_update', items: planItems });
            }
          } else if (ev.type === 'item.started' && ev.item && typeof ev.item === 'object') {
            const item = ev.item as Record<string, unknown>;
            if (item.type === 'command_execution') {
              options.onEvent({
                type: 'trace_step',
                kind: 'tool',
                label: `运行命令`,
                detail: summarizeShellCommand(item.command),
              });
            } else if (item.type === 'mcp_tool_call') {
              options.onEvent({
                type: 'trace_step',
                kind: 'tool',
                label: `调用工具 ${String(item.tool || item.name || 'mcp')}`,
              });
            } else if (item.type === 'web_search') {
              options.onEvent({
                type: 'trace_step',
                kind: 'tool',
                label: '检索资料',
                detail: String(item.query || '').slice(0, 100),
              });
            }
          } else if (ev.type === 'item.completed' && ev.item && typeof ev.item === 'object') {
            const item = ev.item as Record<string, unknown>;
            if (item.type === 'reasoning') {
              const thought = extractReasoningText(item);
              if (thought) {
                options.onEvent({
                  type: 'trace_step',
                  kind: 'thinking',
                  label: '思考过程',
                  detail: thought,
                });
              }
            } else if (item.type === 'agent_message' && typeof item.text === 'string') {
              accumulated += (accumulated ? '\n' : '') + item.text;
              options.onEvent({ type: 'text_delta', delta: item.text });
            } else if (item.type === 'command_execution') {
              const cmdLabel = summarizeShellCommand(item.command);
              if (typeof item.aggregated_output === 'string' && item.aggregated_output.trim()) {
                options.onEvent({
                  type: 'tool_output',
                  toolName: cmdLabel,
                  rawOutput: item.aggregated_output,
                });
              }
            } else if (item.type === 'file_change') {
              const changes = Array.isArray(item.changes)
                ? (item.changes as Record<string, unknown>[])
                    .map((c) => `${String(c.kind || 'edit')} ${String(c.path || '')}`.trim())
                    .join(', ')
                : '';
              options.onEvent({
                type: 'trace_step',
                kind: 'tool',
                label: '修改文件',
                detail: changes.slice(0, 140),
              });
            }
          } else if (ev.type === 'turn.completed') {
            if (ev.usage && typeof ev.usage === 'object') {
              const u = ev.usage as Record<string, unknown>;
              const rawInput = Number(u.input_tokens ?? 0);
              const cachedInput = Number(u.cached_input_tokens ?? 0);
              const effectiveInput = Math.max(0, rawInput - cachedInput);
              options.onEvent({
                type: 'usage',
                inputTokens: effectiveInput,
                outputTokens: Number(u.output_tokens ?? 0),
              });
            }
            if (accumulated.trim()) {
              spawnControls?.terminateGracefully(250);
            }
          }
        } catch {
          if (line.trim() && !line.includes('ERROR codex_')) {
            accumulated += (accumulated ? '\n' : '') + line;
            options.onEvent({ type: 'text_delta', delta: line + '\n' });
          }
        }
      },
      onStderrLine: (line) => {
        errorLines.push(line);
        const rl = detectRateLimitMessage(line);
        if (rl.matched) {
          options.onEvent({ type: 'rate_limit', message: line, cooldownMs: rl.cooldownMs });
        }
      },
    });

    return { code, accumulated, errorLines };
  }

  async run(options: AdapterRunOptions): Promise<string> {
    const { bin, probeOutput } = await this.resolveWorkingCodexBinary(
      options.engine.binaryPath || 'codex',
      options.engine.envVars
    );
    if (!bin || probeOutput?.exitCode !== 0) {
      throw new Error('Codex CLI 未安装或原生二进制依赖异常');
    }

    let attempt = await this.runAttempt(bin, options, options.resumeSessionId);
    if (
      options.resumeSessionId &&
      attempt.code !== 0 &&
      !attempt.accumulated &&
      /(not found|no rollout found|thread\/resume failed|no recorded session|session.*invalid|thread.*missing|thread[-_\s]?store\s+conflict)/i.test(
        attempt.errorLines.join('\n')
      )
    ) {
      options.onEvent({
        type: 'trace_step',
        kind: 'warning',
        label: 'Codex 原会话不可恢复，自动新建线程继续',
      });
      attempt = await this.runAttempt(bin, options, null);
    }

    if (attempt.code !== 0 && !attempt.accumulated) {
      throw new Error(attempt.errorLines.join('\n') || `Codex exited with code ${attempt.code}`);
    }

    options.onEvent({ type: 'done', finalText: attempt.accumulated });
    return attempt.accumulated;
  }
}
