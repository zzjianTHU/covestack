import { getDaemonPaths } from '../config.js';
import { resolveModelProfile } from './model-capabilities.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PlanItem, SubagentTraceInfo } from '@coveworker/shared';
import {
  detectRateLimitMessage,
  resolveBinary,
  runQuickProbe,
  spawnLineBuffered,
  type AdapterHealthResult,
  type AdapterRunOptions,
  type CliAdapter,
} from './base.js';

const AGY_FALLBACK_BINARIES = [
  path.join(os.homedir(), '.local', 'bin', 'agy'),
  '/Applications/Antigravity.app/Contents/Helpers/agy',
  '/Applications/Gemini.app/Contents/Helpers/agy',
];

function isAgyBinary(bin: string): boolean {
  return path.basename(bin).toLowerCase() === 'agy';
}

function cleanSnippet(value: unknown, cwd: string, maxLen = 140): string {
  const raw = typeof value === 'string' ? value : '';
  if (!raw.trim()) return '';
  let normalized = raw;
  if (cwd) {
    normalized = normalized.replaceAll(`${cwd}/`, '');
  }
  normalized = normalized.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  return normalized.length > maxLen ? `${normalized.slice(0, maxLen - 1)}…` : normalized;
}

function extractConversationIdFromStep(
  su: Record<string, unknown>,
  toolInfo: Record<string, unknown> | null
): string | undefined {
  const direct =
    (typeof su.subagent_conversation_id === 'string' && su.subagent_conversation_id.trim()) ||
    (typeof su.subagentConversationId === 'string' && su.subagentConversationId.trim()) ||
    (typeof su.conversation_id === 'string' && su.conversation_id.trim()) ||
    (typeof su.conversationId === 'string' && su.conversationId.trim()) ||
    '';
  if (direct) return direct;

  const candidates = [su.tool_result, su.result, su.output, toolInfo?.result, toolInfo?.output];
  for (const cand of candidates) {
    if (!cand) continue;
    const text = typeof cand === 'string' ? cand : JSON.stringify(cand);
    const match = text.match(/conversation(?:_id|Id)["']?\s*[:=]\s*["']?([a-zA-Z0-9_-]{6,})/i);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

function mapAgyToolLabel(toolName: string, stepType: string): string {
  switch (toolName) {
    case 'read_file':
      return '读取文件';
    case 'write_file':
    case 'edit_file':
    case 'replace_file_content':
    case 'multi_replace_file_content':
      return '编辑文件';
    case 'call_mcp_tool':
      return '调用 MCP';
    case 'run_command':
      return '运行命令';
    case 'search_web':
      return '网页检索';
    case 'manage_subagents':
      return '管理子 Agent';
    case 'run_workflow':
      return '执行工作流';
    default:
      return toolName === stepType ? `执行 ${stepType}` : `调用 ${toolName}`;
  }
}

export function createAgyStepParser(
  cwd: string,
  onEvent: AdapterRunOptions['onEvent']
): { handleStepUpdate: (su: Record<string, unknown>) => void } {
  const seenTraceSteps = new Set<string>();
  const spawnedByStepIdx = new Map<string, SubagentTraceInfo>();
  const spawnedByConvId = new Map<string, SubagentTraceInfo>();
  let lastPlanFingerprint = '';

  const handleStepUpdate = (su: Record<string, unknown>) => {
    const stepType = String(su.step_type || '');
    const stepIdx = String(su.step_index ?? '');
    const state = String(su.state || '');
    const isActiveOrDone = state === 'RUNNING' || state === 'DONE' || !state;

    if (stepType === 'agent_response') {
      if (typeof su.text_delta === 'string' && su.text_delta) {
        onEvent({ type: 'text_delta', delta: su.text_delta });
      }
      return;
    }

    if (stepType === 'thought' || stepType === 'thinking') {
      const key = `thought-${stepIdx}`;
      if (!seenTraceSteps.has(key)) {
        seenTraceSteps.add(key);
        const detail = cleanSnippet(su.summary ?? su.title ?? su.thought, cwd, 160);
        onEvent({
          type: 'trace_step',
          kind: 'thinking',
          label: '正在深度思考',
          ...(detail ? { detail } : {}),
        });
      }
      return;
    }

    if (!stepType || stepType === 'user_input') {
      return;
    }

    const toolName = typeof su.tool_name === 'string' && su.tool_name ? su.tool_name : stepType;
    const toolInfo =
      su.tool_info && typeof su.tool_info === 'object'
        ? (su.tool_info as Record<string, unknown>)
        : null;
    const toolParams =
      toolInfo?.parameters && typeof toolInfo.parameters === 'object'
        ? (toolInfo.parameters as Record<string, unknown>)
        : null;

    if (toolName === 'update_steps' || stepType === 'update_steps') {
      const rawSteps = Array.isArray(toolParams?.steps)
        ? toolParams.steps
        : Array.isArray(su.steps)
          ? su.steps
          : null;
      if (rawSteps && isActiveOrDone) {
        const planItems: PlanItem[] = rawSteps
          .map((entry, idx) => {
            if (!entry || typeof entry !== 'object') return null;
            const rec = entry as Record<string, unknown>;
            const label = String(rec.title || rec.label || rec.content || '').trim();
            if (!label) return null;
            const rawStatus = String(rec.status || 'pending').toLowerCase();
            const status: PlanItem['status'] =
              rawStatus === 'done' || rawStatus === 'completed'
                ? 'completed'
                : rawStatus === 'in_progress' || rawStatus === 'running'
                  ? 'in_progress'
                  : 'pending';
            return { id: `agy-plan-${idx}`, label, status };
          })
          .filter((x): x is PlanItem => Boolean(x));

        if (planItems.length > 0) {
          const fingerprint = JSON.stringify(planItems);
          if (fingerprint !== lastPlanFingerprint) {
            lastPlanFingerprint = fingerprint;
            onEvent({ type: 'plan_update', items: planItems });
          }
          const traceKey = `update_steps-${stepIdx}`;
          if (!seenTraceSteps.has(traceKey)) {
            seenTraceSteps.add(traceKey);
            const doneCount = planItems.filter((p) => p.status === 'completed').length;
            const activeItem = planItems.find((p) => p.status === 'in_progress');
            const detail = activeItem
              ? `${doneCount}/${planItems.length} · ${cleanSnippet(activeItem.label, cwd, 100)}`
              : `${doneCount}/${planItems.length} 项`;
            onEvent({
              type: 'trace_step',
              kind: 'tool',
              label: '更新任务清单',
              detail,
            });
          }
        }
      }
      return;
    }

    if (toolName === 'update_focus' || stepType === 'update_focus') {
      const key = `update_focus-${stepIdx}`;
      if (!seenTraceSteps.has(key) && isActiveOrDone) {
        seenTraceSteps.add(key);
        const focus = cleanSnippet(toolParams?.focus ?? su.focus ?? su.summary ?? su.title, cwd, 140);
        onEvent({
          type: 'trace_step',
          kind: 'thinking',
          label: '阶段聚焦',
          ...(focus ? { detail: focus } : {}),
        });
      }
      return;
    }

    if (toolName === 'invoke_subagent' || stepType === 'invoke_subagent') {
      if (!isActiveOrDone) return;
      const role = String(toolParams?.Role || toolParams?.role || su.role || '')
        .replace(/\s+/g, ' ')
        .trim();
      const typeName = String(
        toolParams?.TypeName || toolParams?.type_name || toolParams?.typeName || su.type_name || ''
      )
        .replace(/\s+/g, ' ')
        .trim();
      const task = cleanSnippet(toolParams?.Prompt ?? toolParams?.prompt ?? su.prompt, cwd, 180);
      const displayRole = role || typeName || '子 Agent';
      const convId = extractConversationIdFromStep(su, toolInfo);
      const key = `invoke_subagent-${stepIdx}`;

      if (!seenTraceSteps.has(key)) {
        seenTraceSteps.add(key);
        const subagent: SubagentTraceInfo = {
          ...(convId ? { id: convId } : {}),
          role: displayRole,
          ...(typeName ? { typeName } : {}),
          ...(task ? { task } : {}),
          status: 'running',
        };
        spawnedByStepIdx.set(stepIdx, subagent);
        if (convId) spawnedByConvId.set(convId, subagent);

        onEvent({
          type: 'trace_step',
          kind: 'subagent',
          label: typeName ? `派出子 Agent · ${displayRole} (${typeName})` : `派出子 Agent · ${displayRole}`,
          ...(task ? { detail: task } : {}),
          subagent: { ...subagent },
        });
      } else if (convId) {
        const existing = spawnedByStepIdx.get(stepIdx);
        if (existing && !existing.id) {
          existing.id = convId;
          spawnedByConvId.set(convId, existing);
        }
      }
      return;
    }

    if (toolName === 'send_message' || stepType === 'send_message') {
      const key = `send_message-${stepIdx}`;
      if (!seenTraceSteps.has(key) && isActiveOrDone) {
        seenTraceSteps.add(key);
        const recipient = cleanSnippet(toolParams?.Recipient ?? toolParams?.recipient, cwd, 48);
        const msg = cleanSnippet(toolParams?.Message ?? toolParams?.message, cwd, 110);
        const detail = [recipient ? `→ ${recipient}` : '', msg].filter(Boolean).join(' · ');
        onEvent({
          type: 'trace_step',
          kind: 'subagent',
          label: '向子 Agent 发消息',
          ...(detail ? { detail } : {}),
        });
      }
      return;
    }

    const isSubagentReplyEvent =
      stepType === 'subagent_message' ||
      stepType === 'agent_message' ||
      stepType === 'system_message' ||
      /subagent/i.test(stepType);

    if (isSubagentReplyEvent && isActiveOrDone) {
      const convCandidate =
        (typeof su.subagent_conversation_id === 'string' && su.subagent_conversation_id) ||
        (typeof su.conversation_id === 'string' && su.conversation_id) ||
        (typeof su.sender_id === 'string' && su.sender_id) ||
        (typeof su.sender === 'string' && su.sender) ||
        '';
      const rawReplyText = [su.summary, su.title, su.message, su.text, su.content, su.role, su.sender]
        .filter((v) => typeof v === 'string' && v.trim())
        .join(' ');
      let matched = convCandidate ? spawnedByConvId.get(convCandidate) : undefined;
      if (!matched) {
        for (const candidate of spawnedByStepIdx.values()) {
          if (candidate.status !== 'running') continue;
          if (
            (candidate.role && rawReplyText.toLowerCase().includes(candidate.role.toLowerCase())) ||
            (candidate.typeName && rawReplyText.toLowerCase().includes(candidate.typeName.toLowerCase()))
          ) {
            matched = candidate;
            break;
          }
        }
      }

      if (matched) {
        const key = `subagent_reply-${stepIdx}`;
        if (!seenTraceSteps.has(key)) {
          seenTraceSteps.add(key);
          matched.status = 'completed';
          const snippet = cleanSnippet(su.summary ?? su.title ?? su.message ?? su.text ?? su.content, cwd, 140);
          onEvent({
            type: 'trace_step',
            kind: 'subagent',
            label: `子 Agent 已回报 · ${matched.role}`,
            ...(snippet ? { detail: snippet } : {}),
            subagent: { ...matched, status: 'completed' },
          });
        }
        return;
      }

      if (stepType !== 'system_message') {
        const key = `${stepType}-${stepIdx}`;
        if (!seenTraceSteps.has(key)) {
          seenTraceSteps.add(key);
          const snippet = cleanSnippet(su.summary ?? su.title ?? su.message ?? su.text ?? su.content, cwd, 140);
          onEvent({
            type: 'trace_step',
            kind: 'subagent',
            label: '子 Agent 消息更新',
            ...(snippet ? { detail: snippet } : {}),
          });
        }
        return;
      }
    }

    const key = `${stepType}-${stepIdx}`;
    if (!seenTraceSteps.has(key) && isActiveOrDone) {
      seenTraceSteps.add(key);
      const detailCandidate =
        (typeof toolParams?.CommandLine === 'string' && toolParams.CommandLine) ||
        (typeof toolParams?.ServerName === 'string' && typeof toolParams?.ToolName === 'string'
          ? `${toolParams.ServerName}/${toolParams.ToolName}`
          : '') ||
        (typeof toolParams?.Path === 'string' && toolParams.Path) ||
        (typeof toolParams?.TargetFile === 'string' && toolParams.TargetFile) ||
        (typeof toolParams?.AbsolutePath === 'string' && toolParams.AbsolutePath) ||
        (typeof toolParams?.Url === 'string' && toolParams.Url) ||
        (typeof toolParams?.Query === 'string' && toolParams.Query) ||
        (typeof toolParams?.query === 'string' && toolParams.query) ||
        (typeof toolParams?.Description === 'string' && toolParams.Description) ||
        (typeof toolParams?.Prompt === 'string' && toolParams.Prompt) ||
        (typeof toolParams?.Message === 'string' && toolParams.Message) ||
        (typeof toolParams?.Name === 'string' && toolParams.Name) ||
        (typeof toolParams?.Title === 'string' && toolParams.Title) ||
        (typeof toolParams?.Focus === 'string' && toolParams.Focus) ||
        (typeof toolParams?.Role === 'string' && toolParams.Role) ||
        (typeof toolInfo?.command === 'string' && toolInfo.command) ||
        (typeof su.file_path === 'string' && su.file_path) ||
        (typeof su.path === 'string' && su.path) ||
        (typeof su.command === 'string' && su.command) ||
        (typeof su.mcp_tool_name === 'string' && su.mcp_tool_name) ||
        (typeof su.title === 'string' && su.title) ||
        (typeof su.summary === 'string' && su.summary) ||
        '';
      const cleanDetail = cleanSnippet(detailCandidate, cwd, 140) || undefined;
      onEvent({
        type: 'trace_step',
        kind: 'tool',
        label: mapAgyToolLabel(toolName, stepType),
        detail: cleanDetail,
      });
    }
  };

  return { handleStepUpdate };
}

export class GeminiAdapter implements CliAdapter {
  type = 'gemini' as const;
  private ensuredAgyMcpUrls = new Set<string>();

  private async ensureAgyHttpMcp(bin: string, mcpHttpUrl: string, envVars?: Record<string, string>): Promise<void> {
    let baseUrl = mcpHttpUrl;
    try {
      const parsed = new URL(mcpHttpUrl);
      baseUrl = `${parsed.origin}${parsed.pathname}`;
    } catch {
      return;
    }
    if (this.ensuredAgyMcpUrls.has(baseUrl)) return;
    this.ensuredAgyMcpUrls.add(baseUrl);
    try {
      await runQuickProbe(bin, ['mcp', 'add', '-t', 'http', 'coveworker', baseUrl], envVars, 3000);
    } catch {
      // Non-fatal if agy rejects duplicate or sandbox forbids config write
    }
  }

  private resolveGeminiOrAgy(engine: AdapterRunOptions['engine']): { bin: string | null; label: string } {
    const preferred = engine.binaryPath || 'agy';
    const primary = resolveBinary(preferred, engine.envVars);
    if (primary) return { bin: primary, label: isAgyBinary(primary) ? 'agy' : preferred };

    const agyOnPath = resolveBinary('agy', engine.envVars);
    if (agyOnPath) return { bin: agyOnPath, label: 'agy' };

    for (const appBin of AGY_FALLBACK_BINARIES) {
      if (fs.existsSync(appBin)) {
        return { bin: appBin, label: 'agy' };
      }
    }

    const geminiOnPath = resolveBinary('gemini', engine.envVars);
    if (geminiOnPath) return { bin: geminiOnPath, label: 'gemini' };

    return { bin: null, label: preferred };
  }

  async checkHealth(engine: AdapterRunOptions['engine']): Promise<AdapterHealthResult> {
    const { bin, label } = this.resolveGeminiOrAgy(engine);
    if (!bin) {
      return {
        status: 'missing',
        binaryPath: engine.binaryPath || 'agy',
        message: '未检测到 Antigravity / Gemini CLI',
        fixHint: '请安装 Gemini / Antigravity 桌面端或在设置中指向 agy 可执行路径',
      };
    }

    const probe = await runQuickProbe(bin, ['--version'], engine.envVars);
    if (probe.exitCode !== 0) {
      return {
        status: 'broken',
        binaryPath: bin,
        message: (probe.stderr || probe.errorMessage || 'CLI 探活失败').slice(0, 180),
        fixHint: `运行 ${label} --version 检查环境`,
      };
    }

    return {
      status: 'ok',
      binaryPath: bin,
      version: probe.stdout.trim().split('\n')[0] || 'ok',
      message: isAgyBinary(bin) ? 'Antigravity / Gemini CLI (agy) 已就绪' : `${label} CLI 已就绪`,
    };
  }

  private async runAttempt(
    bin: string,
    useAgy: boolean,
    options: AdapterRunOptions,
    resumeSessionId: string | null | undefined
  ): Promise<{
    code: number;
    accumulated: string;
    resultError: string;
    stderrLines: string[];
  }> {
    const fullPrompt =
      options.systemPrompt && !(useAgy && resumeSessionId)
        ? `[角色规范]\n${options.systemPrompt}\n\n[任务]\n${options.prompt}`
        : options.prompt;

    const args: string[] = ['-p', fullPrompt, '--output-format', 'stream-json'];
    const { model } = resolveModelProfile(
      options.engine, options.model || options.engine.defaultModel, options.effort, useAgy ? 'agy' : 'gemini',
    );

    if (model && model !== 'default') {
      args.push('--model', model);
    }

    if (useAgy) {
      if (options.cwd) {
        args.push('--add-dir', options.cwd);
      }
      const uploadsDir = path.join(getDaemonPaths().dataDir, 'uploads');
      if (fs.existsSync(uploadsDir) && path.resolve(uploadsDir) !== path.resolve(options.cwd || '')) {
        args.push('--add-dir', uploadsDir);
      }
      const isReadOnly =
        options.permission === 'read_only' || options.permissionPreset === 'read_only';
      if (isReadOnly) {
        // agy --mode auto falls back to default interactive mode on accounts without auto-mode entitlement;
        // pair OS-level --sandbox with command(*)/read_file(*) allow rules and explicit write_file(*)/destructive
        // deny rules so compound read-only inspection commands never fail headless permission checks.
        args.push('--mode', 'auto', '--sandbox');
      } else {
        args.push('--mode', 'auto', '--dangerously-skip-permissions');
      }

      if (resumeSessionId) {
        args.push('--conversation', resumeSessionId);
      }

      if (
        options.mcpHttpUrl &&
        (!isReadOnly || options.allowMcpOrchestration) &&
        process.env.COVE_SKIP_GLOBAL_AGY_MCP !== '1'
      ) {
        await this.ensureAgyHttpMcp(bin, options.mcpHttpUrl, options.engine.envVars);
      }

      const allowRules: string[] = [
        ...(options.mcpHttpUrl ? ['mcp(coveworker/*)', 'mcp(coveworker)'] : []),
        ...(isReadOnly ? ['read_file(*)', 'command(*)'] : []),
      ];
      const denyRules: string[] = isReadOnly
        ? [
            'write_file(*)',
            'write_to_file',
            'replace_file_content',
            'multi_replace_file_content',
            'write_file',
            'edit_file',
            'notebook_edit',
            'command(rm *)',
            'command(git push*)',
            'command(git reset --hard*)',
            'command(git clean*)',
          ]
        : [];
      if (allowRules.length > 0 || denyRules.length > 0) {
        args.push(
          '--settings',
          JSON.stringify({
            permissions: {
              ...(allowRules.length > 0 ? { allow: allowRules } : {}),
              ...(denyRules.length > 0 ? { deny: denyRules } : {}),
            },
          })
        );
      }
    }

    let accumulated = '';
    let resultError = '';
    const stderrLines: string[] = [];
    const stepParser = createAgyStepParser(options.cwd, (ev) => {
      if (ev.type === 'text_delta') {
        accumulated += ev.delta;
      }
      options.onEvent(ev);
    });

    const code = await spawnLineBuffered({
      binary: bin,
      args,
      cwd: options.cwd,
      extraEnv: { ...(options.mcpEnv || {}), ...(options.engine.envVars || {}) },
      abortSignal: options.abortSignal,
      onStdoutLine: (line) => {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (typeof parsed.session_id === 'string') {
            options.onEvent({ type: 'session_id', sessionId: parsed.session_id });
          } else if (typeof parsed.conversation_id === 'string') {
            options.onEvent({ type: 'session_id', sessionId: parsed.conversation_id });
          }

          if (parsed.event === 'init') {
            options.onEvent({
              type: 'trace_step',
              kind: 'thinking',
              label: 'Antigravity 会话已连接',
            });
          } else if (parsed.event === 'step_update' && parsed.step_update && typeof parsed.step_update === 'object') {
            stepParser.handleStepUpdate(parsed.step_update as Record<string, unknown>);
          } else if (parsed.event === 'result' && parsed.result && typeof parsed.result === 'object') {
            const res = parsed.result as Record<string, unknown>;
            if (typeof res.conversation_id === 'string') {
              options.onEvent({ type: 'session_id', sessionId: res.conversation_id });
            }
            if (res.usage && typeof res.usage === 'object') {
              const u = res.usage as Record<string, unknown>;
              const rawInput = Number(u.input_tokens ?? 0);
              const cachedInput = Number(u.cache_read_tokens ?? 0);
              options.onEvent({
                type: 'usage',
                inputTokens: Math.max(0, rawInput - cachedInput),
                outputTokens: Number(u.output_tokens ?? 0),
              });
            }
            if (!accumulated && typeof res.response === 'string' && res.response) {
              accumulated = res.response;
              options.onEvent({ type: 'text_delta', delta: res.response });
            }
            if (!accumulated && Array.isArray(res.denied_actions) && res.denied_actions.length > 0) {
              const names = res.denied_actions
                .map((d) => (d && typeof d === 'object' ? String((d as Record<string, unknown>).action || '') : ''))
                .filter(Boolean)
                .join(', ');
              resultError = `无头模式权限被拒 (${names || 'tool'})，请检查引擎权限设置。`;
            }
            if (res.status === 'ERROR' || res.status === 'INTERRUPTED' || res.is_error === true) {
              const errMsg =
                typeof res.error === 'string' && res.error
                  ? res.error
                  : res.status === 'INTERRUPTED'
                    ? 'interrupted'
                    : typeof res.response === 'string'
                      ? res.response
                      : '';
              if (errMsg) resultError = errMsg;
            }
          } else if (typeof parsed.content === 'string') {
            accumulated += parsed.content;
            options.onEvent({ type: 'text_delta', delta: parsed.content });
          } else if (typeof parsed.text === 'string') {
            accumulated += parsed.text;
            options.onEvent({ type: 'text_delta', delta: parsed.text });
          }
        } catch {
          accumulated += (accumulated ? '\n' : '') + line;
          options.onEvent({ type: 'text_delta', delta: line + '\n' });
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

    return { code, accumulated, resultError, stderrLines };
  }

  async run(options: AdapterRunOptions): Promise<string> {
    const { bin } = this.resolveGeminiOrAgy(options.engine);
    if (!bin) {
      throw new Error('Antigravity / Gemini CLI 未安装');
    }

    const useAgy = isAgyBinary(bin);
    let attempt = await this.runAttempt(bin, useAgy, options, options.resumeSessionId);
    let combinedErr = `${attempt.resultError}\n${attempt.stderrLines.join('\n')}`;

    let retriedFresh = false;
    if (
      options.resumeSessionId &&
      !options.abortSignal?.aborted &&
      !attempt.accumulated &&
      /(conversation .* not found|session .* not found|requested entity was not found|not_found \(code 404\)|code 404.*not found|invalid conversation|context canceled|interrupted|already running|conversation is busy)/i.test(
        combinedErr
      )
    ) {
      retriedFresh = true;
      options.onEvent({
        type: 'trace_step',
        kind: 'warning',
        label: '原对话线程已过期或曾被中断，自动开启新对话继续',
      });
      attempt = await this.runAttempt(bin, useAgy, options, null);
      combinedErr = `${attempt.resultError}\n${attempt.stderrLines.join('\n')}`;
    }

    if (
      !retriedFresh &&
      !options.abortSignal?.aborted &&
      !attempt.accumulated &&
      /(^\s*interrupted\s*$|context canceled|stream closed|eligibility check failed[\s\S]*service unavailable)/im.test(
        combinedErr
      )
    ) {
      options.onEvent({
        type: 'trace_step',
        kind: 'warning',
        label: '模型流连接瞬时中断，1 秒后自动重连重试',
      });
      await new Promise((r) => setTimeout(r, 1000));
      if (!options.abortSignal?.aborted) {
        attempt = await this.runAttempt(bin, useAgy, options, null);
      }
    }

    if (options.abortSignal?.aborted && !attempt.accumulated) {
      throw new Error('Run aborted');
    }

    if ((attempt.code !== 0 || attempt.resultError) && !attempt.accumulated) {
      throw new Error(
        attempt.resultError || attempt.stderrLines.join('\n') || `Antigravity CLI exited with code ${attempt.code}`
      );
    }

    options.onEvent({ type: 'done', finalText: attempt.accumulated });
    return attempt.accumulated;
  }
}
