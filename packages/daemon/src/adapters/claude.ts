import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SubagentTraceInfo } from '@coveworker/shared';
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

const CLAUDE_READ_ONLY_ALLOWED_TOOLS = [
  'Read',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
  'Bash(rg *)',
  'Bash(grep *)',
  'Bash(find *)',
  'Bash(ls*)',
  'Bash(pwd)',
  'Bash(cat *)',
  'Bash(head *)',
  'Bash(tail *)',
  'Bash(wc *)',
  'Bash(tree*)',
  'Bash(git status*)',
  'Bash(git diff*)',
  'Bash(git log*)',
  'Bash(git show*)',
  'Bash(git branch*)',
  'Bash(git rev-parse*)',
] as const;

export function buildClaudeRunArgs(options: AdapterRunOptions): string[] {
  const args: string[] = [
    '-p',
    options.prompt,
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
  ];

  const model = options.model || options.engine.defaultModel;
  if (model && model !== 'default') {
    args.push('--model', model);
  }

  const effort = options.effort || options.engine.defaultEffort;
  if (effort) {
    args.push('--effort', effort);
  }

  if (options.systemPrompt) {
    args.push('--append-system-prompt', options.systemPrompt);
  }

  if (options.resumeSessionId) {
    args.push('--resume', options.resumeSessionId);
  }

  const additionalDirs = resolveHeadlessAdditionalDirs({
    cwd: options.cwd,
    additionalDirs: options.additionalDirs,
    extraEnv: options.engine.envVars,
  });
  for (const dir of additionalDirs) {
    // Place before non-variadic flags so Commander's variadic --add-dir terminates cleanly.
    args.push('--add-dir', dir);
  }

  if (options.mcpConfigPath) {
    args.push('--mcp-config', options.mcpConfigPath);
  }

  const isReadOnly =
    options.permission === 'read_only' || options.permissionPreset === 'read_only';
  if (isReadOnly) {
    const readOnlyAllowed = [
      ...(options.mcpConfigPath ? ['mcp__coveworker__*'] : []),
      ...CLAUDE_READ_ONLY_ALLOWED_TOOLS,
    ];
    // Place before --permission-mode so Commander's variadic --allowedTools terminates cleanly.
    args.push('--allowedTools', ...readOnlyAllowed);
    args.push('--permission-mode', 'plan');
  } else {
    // Headless execution has no interactive terminal for CLI approval dialogs;
    // bypass interactive prompts for write-enabled roles (aligned with Gemini/agy),
    // while CoveWorker enforces worktree isolation, DB guards, and human decision cards.
    args.push('--dangerously-skip-permissions');
  }

  return args;
}

export class ClaudeAdapter implements CliAdapter {
  type = 'claude' as const;

  async checkHealth(engine: AdapterRunOptions['engine']): Promise<AdapterHealthResult> {
    const bin = resolveBinary(engine.binaryPath || 'claude', engine.envVars);
    if (!bin) {
      return {
        status: 'missing',
        binaryPath: engine.binaryPath || 'claude',
        message: '未检测到 Claude Code CLI',
        fixHint: '请安装并登录 Claude Code: npm install -g @anthropic-ai/claude-code',
      };
    }

    const probe = await runQuickProbe(bin, ['--version'], engine.envVars);
    if (probe.exitCode !== 0) {
      const combined = `${probe.stderr}\n${probe.stdout}\n${probe.errorMessage || ''}`.trim();
      return {
        status: 'broken',
        binaryPath: bin,
        message: combined.slice(0, 180) || 'Claude Code CLI 启动失败',
        fixHint: '尝试在终端运行 claude --version 检查环境',
      };
    }

    const version = probe.stdout.trim().split('\n')[0] || 'unknown';
    if (engine.envVars?.ANTHROPIC_API_KEY || engine.envVars?.ANTHROPIC_AUTH_TOKEN) {
      return {
        status: 'ok',
        binaryPath: bin,
        version,
        message: 'Claude CLI · API 分身就绪',
      };
    }

    const authProbe = await runQuickProbe(bin, ['auth', 'status'], engine.envVars);
    if (authProbe.stdout.trim()) {
      try {
        const auth = JSON.parse(authProbe.stdout.trim()) as { loggedIn?: boolean };
        if (auth.loggedIn === false) {
          return {
            status: 'signedout',
            binaryPath: bin,
            version,
            message: engine.envVars?.COVE_PROFILE_DIR
              ? '独立订阅分身尚未登录账号'
              : 'Claude Code CLI 已安装，但尚未登录',
            fixHint: engine.envVars?.COVE_LOGIN_CMD
              ? `在终端运行：${engine.envVars.COVE_LOGIN_CMD}`
              : '在终端运行 claude auth login 完成登录授权',
          };
        }
      } catch {
        // ignore unparseable auth output
      }
    }

    return {
      status: 'ok',
      binaryPath: bin,
      version,
      message: 'Claude Code CLI 已就绪',
    };
  }

  async run(options: AdapterRunOptions): Promise<string> {
    const bin = resolveBinary(options.engine.binaryPath || 'claude', options.engine.envVars);
    if (!bin) {
      throw new Error('Claude Code CLI 未安装或不在 PATH 中');
    }

    let tempMcpConfigPath: string | null = null;
    let effectiveOptions = options;
    if (options.mcpHttpUrl) {
      tempMcpConfigPath = path.join(os.tmpdir(), `cove-claude-mcp-${randomUUID().slice(0, 8)}.json`);
      fs.writeFileSync(
        tempMcpConfigPath,
        JSON.stringify({
          mcpServers: {
            coveworker: {
              type: 'http',
              url: options.mcpHttpUrl,
            },
          },
        }),
        'utf8'
      );
      effectiveOptions = { ...options, mcpConfigPath: tempMcpConfigPath };
    }

    const args = buildClaudeRunArgs(effectiveOptions);

    let accumulated = '';
    let resultText = '';
    let resultError: string | null = null;
    const stderrLines: string[] = [];
    const spawnedSubagents = new Map<string, SubagentTraceInfo>();

    let code = 1;
    try {
      code = await spawnLineBuffered({
      binary: bin,
      args,
      cwd: options.cwd,
      extraEnv: { ...(options.mcpEnv || {}), ...(options.engine.envVars || {}) },
      abortSignal: options.abortSignal,
      onStdoutLine: (line) => {
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          if (line.trim()) {
            accumulated += (accumulated ? '\n' : '') + line;
            options.onEvent({ type: 'text_delta', delta: line + '\n' });
          }
          return;
        }

        if (typeof parsed.session_id === 'string') {
          options.onEvent({ type: 'session_id', sessionId: parsed.session_id });
        }

        const msgType = parsed.type;
        if (msgType === 'stream_event') {
          const ev = parsed.event as Record<string, unknown> | undefined;
          if (ev?.type === 'content_block_delta') {
            const delta = ev.delta as Record<string, unknown> | undefined;
            if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
              accumulated += delta.text;
              options.onEvent({ type: 'text_delta', delta: delta.text });
            }
          }
        } else if (msgType === 'assistant') {
          const message = parsed.message as Record<string, unknown> | undefined;
          const content = Array.isArray(message?.content) ? message.content : [];
          for (const block of content) {
            if (!block || typeof block !== 'object') continue;
            const b = block as Record<string, unknown>;
            if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) {
              options.onEvent({
                type: 'trace_step',
                kind: 'thinking',
                label: '思考过程',
                detail: b.thinking.trim(),
              });
            } else if (b.type === 'tool_use') {
              const toolName = String(b.name || 'tool');
              if (toolName === 'TodoWrite' && b.input && typeof b.input === 'object') {
                const todos = (b.input as Record<string, unknown>).todos;
                if (Array.isArray(todos)) {
                  const planItems = todos
                    .map((t, idx) => {
                      if (!t || typeof t !== 'object') return null;
                      const rec = t as Record<string, unknown>;
                      const label = String(rec.content || rec.label || '').trim();
                      if (!label) return null;
                      const rawStatus = String(rec.status || 'pending').toLowerCase();
                      const status: 'pending' | 'in_progress' | 'completed' =
                        rawStatus === 'completed'
                          ? 'completed'
                          : rawStatus === 'in_progress'
                            ? 'in_progress'
                            : 'pending';
                      return { id: `claude-plan-${idx}`, label, status };
                    })
                    .filter(
                      (x): x is { id: string; label: string; status: 'pending' | 'in_progress' | 'completed' } =>
                        Boolean(x)
                    );
                  if (planItems.length > 0) {
                    options.onEvent({ type: 'plan_update', items: planItems });
                  }
                }
              }
              if (toolName === 'Task' || toolName === 'Agent') {
                const inp =
                  b.input && typeof b.input === 'object'
                    ? (b.input as Record<string, unknown>)
                    : {};
                const typeName = String(inp.subagent_type || inp.type || '').trim();
                const description = String(inp.description || inp.name || '')
                  .replace(/\s+/g, ' ')
                  .trim();
                const prompt = String(inp.prompt || '')
                  .replace(/\s+/g, ' ')
                  .trim();
                const role = description || typeName || '子 Agent';
                const taskRaw = prompt || description;
                const task = taskRaw.length > 180 ? `${taskRaw.slice(0, 177)}…` : taskRaw;
                const toolId = typeof b.id === 'string' && b.id ? b.id : undefined;
                const subagent: SubagentTraceInfo = {
                  ...(toolId ? { id: toolId } : {}),
                  role,
                  ...(typeName ? { typeName } : {}),
                  ...(task ? { task } : {}),
                  status: 'running',
                };
                if (toolId) spawnedSubagents.set(toolId, subagent);
                options.onEvent({
                  type: 'trace_step',
                  kind: 'subagent',
                  label: typeName ? `派出子 Agent · ${role} (${typeName})` : `派出子 Agent · ${role}`,
                  ...(task ? { detail: task } : {}),
                  subagent: { ...subagent },
                });
              } else {
                options.onEvent({
                  type: 'trace_step',
                  kind: 'tool',
                  label: `调用工具 ${toolName}`,
                  detail: JSON.stringify(b.input ?? {}).slice(0, 240),
                });
              }
            } else if (b.type === 'text' && typeof b.text === 'string' && !accumulated) {
              accumulated = b.text;
              options.onEvent({ type: 'text_delta', delta: b.text });
            }
          }
        } else if (msgType === 'user') {
          const message = parsed.message as Record<string, unknown> | undefined;
          const content = Array.isArray(message?.content) ? message.content : [];
          for (const block of content) {
            if (!block || typeof block !== 'object') continue;
            const b = block as Record<string, unknown>;
            if (b.type === 'tool_result') {
              const toolUseId = String(b.tool_use_id || '');
              const matchedSub = toolUseId ? spawnedSubagents.get(toolUseId) : undefined;
              const raw =
                typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '');
              if (matchedSub) {
                const nextStatus = b.is_error ? 'failed' : 'completed';
                matchedSub.status = nextStatus;
                const brief = raw.replace(/\s+/g, ' ').trim().slice(0, 140);
                options.onEvent({
                  type: 'trace_step',
                  kind: 'subagent',
                  label: `${nextStatus === 'failed' ? '子 Agent 执行失败' : '子 Agent 已回报'} · ${matchedSub.role}`,
                  ...(brief ? { detail: brief } : {}),
                  subagent: { ...matchedSub, status: nextStatus },
                });
              }
              options.onEvent({
                type: 'tool_output',
                toolName: toolUseId || 'tool_result',
                rawOutput: raw,
              });
            }
          }
        } else if (msgType === 'result') {
          if (typeof parsed.result === 'string') {
            resultText = parsed.result;
          }
          const usage = parsed.usage as Record<string, unknown> | undefined;
          if (usage) {
            const inputTokens =
              Number(usage.input_tokens ?? 0) +
              Number(usage.cache_creation_input_tokens ?? 0);
            const outputTokens = Number(usage.output_tokens ?? 0);
            options.onEvent({ type: 'usage', inputTokens, outputTokens });
          }
          if (parsed.is_error) {
            const errStr = String(parsed.result || 'Claude 执行返回错误');
            resultError = errStr;
            const rl = detectRateLimitMessage(errStr);
            if (rl.matched) {
              options.onEvent({ type: 'rate_limit', message: errStr, cooldownMs: rl.cooldownMs });
            }
          }
        }
      },
      onStderrLine: (line) => {
        stderrLines.push(line);
        const rl = detectRateLimitMessage(line);
        if (rl.matched) {
          options.onEvent({ type: 'rate_limit', message: line, cooldownMs: rl.cooldownMs });
        }
      },
      });
    } finally {
      if (tempMcpConfigPath) {
        try {
          fs.unlinkSync(tempMcpConfigPath);
        } catch {
          // ignore cleanup failure
        }
      }
    }

    if (resultError) {
      throw new Error(resultError);
    }

    const finalText = resultText || accumulated;
    if (code !== 0 && !finalText) {
      const errText = stderrLines.join('\n') || `Claude CLI exited with code ${code}`;
      throw new Error(errText);
    }

    options.onEvent({ type: 'done', finalText });
    return finalText;
  }
}
