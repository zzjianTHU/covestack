import fs from 'node:fs';
import path from 'node:path';
import type { PlanItem, SubagentTraceInfo } from '@coveworker/shared';
import { invalidateDarwinProxyCache } from '../config.js';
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

const AGY_FALLBACK_BINARIES = [
  '/Applications/Gemini.app/Contents/Helpers/agy',
  '/Applications/Antigravity.app/Contents/Helpers/agy',
];

const AGY_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const AGY_MODEL_EFFORT_SUFFIX_RE = /^(.*)-(low|medium|high|xhigh|max)$/i;
const AGY_AUTH_ERROR_RE =
  /(authentication failed or timed out|not logged into antigravity|token refresh failed|keyringAuth:\s*timed out|oauth.*timed out)/i;

/** Detect whether an agy CLI failure output indicates OAuth token refresh or login failure. */
export function isAgyAuthError(text: string): boolean {
  return AGY_AUTH_ERROR_RE.test(text);
}

/** Build an actionable error explaining why headless agy triggered the 4/0A... OAuth page. */
export function formatAgyAuthError(bin: string, rawError: string): string {
  const snippet = rawError.trim().slice(0, 200);
  const lines = [
    'Antigravity CLI (agy) 后台静默刷新 OAuth Token 失败或超时（>10s），从而触发了无法回填 4/0A... 授权码的浏览器弹窗。',
    `已自动重置代理缓存；请确认代理/VPN 可正常连通 oauth2.googleapis.com（且 localhost,127.0.0.1 直连），然后在系统终端手动运行一次 ${bin} 完成 token 刷新或登录后再重试。`,
  ];
  if (snippet) {
    lines.push(`原始错误: ${snippet}`);
  }
  return lines.join('\n');
}

function isAgyBinary(bin: string): boolean {
  const base = path.basename(bin).toLowerCase();
  return base === 'agy' || base === 'agy.exe' || base === 'agy.cmd' || base === 'agy.bat';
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
  private lastRegisteredAgyMcpUrl: string | null = null;

  private async ensureAgyHttpMcp(bin: string, mcpHttpUrl: string, envVars?: Record<string, string>): Promise<void> {
    try {
      new URL(mcpHttpUrl);
    } catch {
      return;
    }
    if (this.lastRegisteredAgyMcpUrl === mcpHttpUrl) return;
    this.lastRegisteredAgyMcpUrl = mcpHttpUrl;
    try {
      await runQuickProbe(bin, ['mcp', 'remove', 'coveworker'], envVars, 2000).catch(() => {});
      await runQuickProbe(bin, ['mcp', 'add', '-t', 'http', 'coveworker', mcpHttpUrl], envVars, 3000);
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

    const version = probe.stdout.trim().split('\n')[0] || 'ok';
    if (engine.envVars?.GEMINI_API_KEY) {
      return {
        status: 'ok',
        binaryPath: bin,
        version,
        message: 'Gemini CLI · API 分身就绪',
      };
    }

    return {
      status: 'ok',
      binaryPath: bin,
      version,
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
    let model = options.model || options.engine.defaultModel;
    const effort = (options.effort || options.engine.defaultEffort || '').toLowerCase();

    let appendEffortFlag = false;
    if (useAgy && model && model !== 'default') {
      const suffixMatch = model.match(AGY_MODEL_EFFORT_SUFFIX_RE);
      if (suffixMatch) {
        const [, baseModel, suffixEffort] = suffixMatch;
        if (effort && AGY_EFFORTS.has(effort) && effort !== suffixEffort.toLowerCase()) {
          const swappedModel = `${baseModel}-${effort}`;
          if (options.engine.availableModels.includes(swappedModel)) {
            model = swappedModel;
          }
        }
      } else if (effort && AGY_EFFORTS.has(effort)) {
        appendEffortFlag = true;
      }
    }

    if (model && model !== 'default') {
      args.push('--model', model);
    }

    if (useAgy) {
      if (options.cwd) {
        args.push('--add-dir', options.cwd);
      }
      const additionalDirs = resolveHeadlessAdditionalDirs({
        cwd: options.cwd,
        additionalDirs: options.additionalDirs,
        extraEnv: options.engine.envVars,
      });
      for (const dir of additionalDirs) {
        args.push('--add-dir', dir);
      }
      if (appendEffortFlag) {
        args.push('--effort', effort);
      }

      const isReadOnly =
        options.permission === 'read_only' || options.permissionPreset === 'read_only';
      if (isReadOnly) {
        // agy --mode plan triggers /plan implementation_plan flow and denies read commands in headless mode;
        // use --mode auto with explicit write-tool deny rules and read/MCP allow rules instead.
        args.push('--mode', 'auto');
      } else {
        args.push('--mode', 'auto', '--dangerously-skip-permissions');
      }

      if (resumeSessionId) {
        args.push('--conversation', resumeSessionId);
      }

      if (options.mcpHttpUrl && options.engine.envVars?.COVE_DISABLE_GLOBAL_MCP_MUTATION !== '1') {
        await this.ensureAgyHttpMcp(bin, options.mcpHttpUrl, options.engine.envVars);
      }

      const allowRules: string[] = [
        ...(options.mcpHttpUrl ? ['mcp(coveworker/*)', 'mcp(coveworker)'] : []),
        ...(isReadOnly
          ? [
              'command(rg *)',
              'command(grep *)',
              'command(find *)',
              'command(ls*)',
              'command(pwd)',
              'command(cat *)',
              'command(head *)',
              'command(tail *)',
              'command(wc *)',
              'command(tree*)',
              'command(git status*)',
              'command(git diff*)',
              'command(git log*)',
              'command(git show*)',
              'command(git branch*)',
              'command(git rev-parse*)',
            ]
          : []),
      ];
      const denyRules: string[] = isReadOnly
        ? [
            'write_to_file',
            'replace_file_content',
            'multi_replace_file_content',
            'write_file',
            'edit_file',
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
            if (res.status === 'ERROR' || res.is_error === true) {
              const errMsg = typeof res.error === 'string' ? res.error : typeof res.response === 'string' ? res.response : '';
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
    const combinedErr = `${attempt.resultError}\n${attempt.stderrLines.join('\n')}`;

    if (
      options.resumeSessionId &&
      !options.abortSignal?.aborted &&
      !attempt.accumulated &&
      /(conversation .* not found|session .* not found|context canceled)/i.test(combinedErr)
    ) {
      options.onEvent({
        type: 'trace_step',
        kind: 'warning',
        label: '原对话线程已过期或属于其他引擎，自动开启新对话',
      });
      attempt = await this.runAttempt(bin, useAgy, options, null);
    }

    if ((attempt.code !== 0 || attempt.resultError) && !attempt.accumulated) {
      const finalCombinedErr = `${attempt.resultError}\n${attempt.stderrLines.join('\n')}`;
      if (useAgy && isAgyAuthError(finalCombinedErr)) {
        invalidateDarwinProxyCache();
        options.onEvent({
          type: 'trace_step',
          kind: 'warning',
          label: 'Antigravity (agy) 认证刷新失败或超时',
          detail: '已清理代理缓存；请在终端运行一次 agy 刷新登录态',
        });
        throw new Error(formatAgyAuthError(bin, attempt.resultError || attempt.stderrLines.join('\n')));
      }
      throw new Error(
        attempt.resultError || attempt.stderrLines.join('\n') || `Antigravity CLI exited with code ${attempt.code}`
      );
    }

    options.onEvent({ type: 'done', finalText: attempt.accumulated });
    return attempt.accumulated;
  }
}
