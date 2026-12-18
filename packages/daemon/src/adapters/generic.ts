import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  detectRateLimitMessage,
  resolveBinary,
  resolveHeadlessAdditionalDirs,
  runQuickProbe,
  splitArgsTemplate,
  spawnLineBuffered,
  type AdapterHealthResult,
  type AdapterRunOptions,
  type CliAdapter,
} from './base.js';
import {
  buildDshModelOverridePatchYaml,
  resolveDshHeadlessProviderForModel,
} from './dsh-config.js';

const CATPAW_MODEL_TYPE_MAP: Record<string, string> = {
  auto: '0',
  'kimi-k3': '83',
  'gpt-5.6-sol': '82',
  'gpt-5.6-terra': '80',
  'gpt-5.6-luna': '81',
  'deepseek-v4-pro': '64',
  'kimi-k2.7-code': '78',
  'LongCat-2.0': '77',
  'MiniMax-M3': '70',
  'glm-5.3': '89',
  'gemini-3.6-flash': '94',
  'gemini-4-argon': '10002508',
  'gemini-3.8-flash': '94',
};

function extractCleanVersion(stdout: string, exitCode: number | null): string {
  if (exitCode !== 0) return 'executable';
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.includes('#XMDT#') && !/^[╔╚║═─]+/.test(l));
  return lines.find((l) => /\d+\.\d+\.\d+/.test(l)) || lines[0] || 'custom';
}

async function resolveCatpawCookieEnv(extraEnv?: Record<string, string>): Promise<Record<string, string>> {
  if (extraEnv?.CATPAW_COOKIE || process.env.CATPAW_COOKIE) {
    return {};
  }
  const catdeskBin =
    resolveBinary('catdesk', extraEnv) ||
    '/Applications/CatPaw Desk.app/Contents/Resources/bin/catdesk';
  if (catdeskBin && fs.existsSync(catdeskBin)) {
    const probe = await runQuickProbe(catdeskBin, ['auth', 'token'], extraEnv, 4000);
    if (probe.exitCode === 0 && probe.stdout.trim()) {
      try {
        const parsed = JSON.parse(probe.stdout) as { accessToken?: unknown };
        if (typeof parsed.accessToken === 'string' && parsed.accessToken.trim()) {
          return { CATPAW_COOKIE: `ssoid=${parsed.accessToken.trim()}` };
        }
      } catch {
        // fallback below
      }
    }
  }
  const ssoPath = path.join(os.homedir(), '.catpaw', 'sso_config.json');
  if (fs.existsSync(ssoPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(ssoPath, 'utf8')) as { ssoid?: unknown };
      if (typeof raw.ssoid === 'string' && raw.ssoid.trim()) {
        return { CATPAW_COOKIE: `ssoid=${raw.ssoid.trim()}` };
      }
    } catch {
      // ignore invalid JSON
    }
  }
  return {};
}

function resolveCatpawModelArg(model: string): string | null {
  const trimmed = model.trim();
  if (!trimmed || trimmed === 'default') return null;
  if (/^\d+$/.test(trimmed)) return trimmed;
  if (trimmed in CATPAW_MODEL_TYPE_MAP) return CATPAW_MODEL_TYPE_MAP[trimmed];
  const lower = trimmed.toLowerCase();
  const matched = Object.entries(CATPAW_MODEL_TYPE_MAP).find(([k]) => k.toLowerCase() === lower);
  return matched ? matched[1] : null;
}

export class GenericCliAdapter implements CliAdapter {
  type = 'generic' as const;

  async checkHealth(engine: AdapterRunOptions['engine']): Promise<AdapterHealthResult> {
    const bin = resolveBinary(engine.binaryPath, engine.envVars);
    if (!bin) {
      return {
        status: 'missing',
        binaryPath: engine.binaryPath,
        message: `未找到自定义 CLI: ${engine.binaryPath}`,
        fixHint: '请在「引擎与额度」填写正确的本机可执行命令或脚本路径',
      };
    }

    const probe = await runQuickProbe(bin, ['--version'], engine.envVars, 4000);
    return {
      status: 'ok',
      binaryPath: bin,
      version: extractCleanVersion(probe.stdout, probe.exitCode),
      message: `自定义 CLI 已挂载 (${bin})`,
    };
  }

  async run(options: AdapterRunOptions): Promise<string> {
    const bin = resolveBinary(options.engine.binaryPath, options.engine.envVars);
    if (!bin) {
      throw new Error(`自定义 CLI 不存在或不可执行: ${options.engine.binaryPath}`);
    }

    const baseName = path.basename(bin).toLowerCase();
    const isCatPaw = baseName === 'catpaw-cli' || options.engine.id === 'catpaw';
    const isDsh = baseName === 'dsh' || options.engine.id === 'dsh';
    const isReadOnly =
      options.permission === 'read_only' || options.permissionPreset === 'read_only';

    let resolvedDaemonUrl = options.mcpEnv?.COVE_DAEMON_URL || '';
    if (!resolvedDaemonUrl && options.mcpHttpUrl) {
      try {
        resolvedDaemonUrl = new URL(options.mcpHttpUrl).origin;
      } catch {
        resolvedDaemonUrl = '';
      }
    }
    const dshApiHint =
      isDsh && resolvedDaemonUrl && !options.resumeSessionId && options.mcpEnv
        ? `\n\n[CoveWorker 控制面 HTTP API] 如需读写看板/发决策卡/派遣子角色，可用 curl 调用：DAEMON=${resolvedDaemonUrl}，PROJECT_ID=${options.mcpEnv.COVE_PROJECT_ID || ''}，SESSION_ID=${options.mcpEnv.COVE_SESSION_ID || ''}${options.mcpEnv.COVE_GOAL_ID ? `，GOAL_ID=${options.mcpEnv.COVE_GOAL_ID}` : ''}。常用端点：GET /api/projects/:id/board、POST /api/decisions、POST /api/subagents/spawn、POST /api/projects/:id/goals/clear（需 approved decisionId）。`
        : '';

    const fullPrompt =
      options.systemPrompt && !((isCatPaw || isDsh) && options.resumeSessionId)
        ? `[角色规范]\n${options.systemPrompt}${dshApiHint}\n\n[任务]\n${options.prompt}`
        : `${options.prompt}${dshApiHint}`;

    const template =
      options.engine.argsTemplate || '--cwd {{cwd}} --model {{model}} --prompt {{prompt}}';
    const rawTokens = splitArgsTemplate(template);
    const resolvedModel = options.model || options.engine.defaultModel || 'default';
    const resolvedEffort = options.effort || options.engine.defaultEffort || 'medium';
    const args: string[] = [];
    let dshModelPatchPath: string | null = null;

    if (isCatPaw) {
      args.push('create', fullPrompt, '--directory', options.cwd);
      const modelNum = resolveCatpawModelArg(resolvedModel);
      if (modelNum !== null) {
        args.push('-m', modelNum);
      }
      const permMode = isReadOnly ? 'plan' : 'unsafeBypassPermissions';
      args.push('--permission-mode', permMode);
      if (options.mcpEnv && Object.keys(options.mcpEnv).length > 0) {
        args.push('--mcp-context', JSON.stringify(options.mcpEnv));
      }
      if (options.resumeSessionId) {
        args.push('-c', options.resumeSessionId);
      }
    } else if (isDsh) {
      const permMode = isReadOnly
        ? 'read-only'
        : options.permissionPreset === 'skip_confirm'
          ? 'danger-full-access'
          : 'workspace-write';
      const additionalDirs = resolveHeadlessAdditionalDirs({
        cwd: options.cwd,
        additionalDirs: options.additionalDirs,
        extraEnv: options.engine.envVars,
      });
      const dshProvider = resolveDshHeadlessProviderForModel(resolvedModel, options.engine.envVars);
      if (dshProvider) {
        try {
          dshModelPatchPath = path.join(os.tmpdir(), `cove-dsh-model-${randomUUID().slice(0, 8)}.yml`);
          fs.writeFileSync(
            dshModelPatchPath,
            buildDshModelOverridePatchYaml(dshProvider, resolvedModel),
            'utf8'
          );
        } catch {
          dshModelPatchPath = null;
        }
      }
      args.push(
        '--profile',
        'headless',
        ...(dshModelPatchPath ? ['--patch', dshModelPatchPath] : []),
        '--json',
        '--permission-mode',
        permMode,
        '--approval-policy',
        'never',
        '--add-dir',
        options.cwd,
        ...additionalDirs.flatMap((dir) => ['--add-dir', dir])
      );
      if (options.resumeSessionId) {
        args.push('--session-id', options.resumeSessionId);
      }
      args.push(fullPrompt);
    } else {
      for (let i = 0; i < rawTokens.length; i++) {
        const tok = rawTokens[i];
        if ((tok === '--model' || tok === '-m') && rawTokens[i + 1] === '{{model}}' && resolvedModel === 'default') {
          i += 1;
          continue;
        }
        args.push(
          tok
            .replace(/\{\{prompt\}\}/g, fullPrompt)
            .replace(/\{\{cwd\}\}/g, options.cwd)
            .replace(/\{\{model\}\}/g, resolvedModel)
            .replace(/\{\{effort\}\}/g, resolvedEffort)
        );
      }
    }

    const catpawEnv = isCatPaw ? await resolveCatpawCookieEnv(options.engine.envVars) : {};
    const catpawMcpEnv: Record<string, string> = {};
    if (isCatPaw && options.mcpHttpUrl) {
      let existingSettings: Record<string, unknown> = {};
      try {
        const settingsPath = path.join(os.homedir(), '.catpaw', 'settings.json');
        if (fs.existsSync(settingsPath)) {
          existingSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
        }
      } catch {
        existingSettings = {};
      }
      const existingMcp =
        existingSettings.mcpServers && typeof existingSettings.mcpServers === 'object'
          ? (existingSettings.mcpServers as Record<string, unknown>)
          : {};
      catpawMcpEnv.CATPAW_CONFIG_CONTENT = JSON.stringify({
        ...existingSettings,
        mcpServers: {
          ...existingMcp,
          coveworker: {
            type: 'streamable-http',
            url: options.mcpHttpUrl,
          },
        },
      });
    }
    const mergedEnv = {
      ...(options.mcpEnv || {}),
      ...(options.engine.envVars || {}),
      ...catpawEnv,
      ...catpawMcpEnv,
    };

    let accumulated = '';
    let reportedUsage = false;
    let inCatpawReply = false;
    const stderrLines: string[] = [];
    const structuredErrors: string[] = [];

    let code: number;
    try {
      code = await spawnLineBuffered({
      binary: bin,
      args,
      cwd: options.cwd,
      extraEnv: mergedEnv,
      abortSignal: options.abortSignal,
      onStdoutLine: (line) => {
        if (isCatPaw) {
          const cidMatch = line.match(/conversationId=([A-Za-z0-9_-]+)/i);
          if (cidMatch) {
            options.onEvent({ type: 'session_id', sessionId: cidMatch[1] });
          }
          const xmdjMatch = line.match(/#XMDJ#(\{.*?\})#XMDJ#/);
          if (xmdjMatch) {
            try {
              const payload = JSON.parse(xmdjMatch[1]) as {
                error?: { message?: string };
                toolCalls?: Array<Record<string, unknown>>;
              };
              if (payload.error?.message) {
                structuredErrors.push(payload.error.message);
              }
              if (Array.isArray(payload.toolCalls)) {
                for (const tc of payload.toolCalls) {
                  const tName = String(tc.name || tc.toolName || tc.tool || '工具');
                  const rawArgs = tc.arguments ?? tc.args ?? tc.input;
                  const detail =
                    typeof rawArgs === 'string'
                      ? rawArgs.slice(0, 160)
                      : rawArgs && typeof rawArgs === 'object'
                        ? JSON.stringify(rawArgs).slice(0, 160)
                        : undefined;
                  options.onEvent({
                    type: 'trace_step',
                    kind: 'tool',
                    label: `调用 ${tName}`,
                    detail,
                  });
                }
              }
            } catch {
              // ignore non-error telemetry JSON
            }
          }
          const errMsgMatch = line.match(/handlePromptSubmit unexpected error:\s*(.+)$/);
          if (errMsgMatch) {
            structuredErrors.push(errMsgMatch[1].trim());
          }
          const assistantIdx = line.indexOf('Assistant:');
          if (assistantIdx >= 0) {
            inCatpawReply = true;
            const replyPart = line.slice(assistantIdx + 'Assistant:'.length).replace(/^\s+/, '');
            if (replyPart) {
              accumulated += (accumulated ? '\n' : '') + replyPart;
              options.onEvent({ type: 'text_delta', delta: replyPart });
            }
            return;
          }
          if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d+\s/.test(line) || line.includes('#XMDT#') || /^[╔╚║]/.test(line.trim())) {
            inCatpawReply = false;
            return;
          }
          if (inCatpawReply) {
            accumulated += (accumulated ? '\n' : '') + line;
            options.onEvent({ type: 'text_delta', delta: '\n' + line });
          }
          return;
        }

        if (isDsh && line.trimStart().startsWith('{')) {
          try {
            const ev = JSON.parse(line) as Record<string, unknown>;
            if (typeof ev.sessionId === 'string') {
              options.onEvent({ type: 'session_id', sessionId: ev.sessionId });
            }
            if (ev.type === 'thinking' && typeof ev.text === 'string' && ev.text.trim()) {
              options.onEvent({
                type: 'trace_step',
                kind: 'thinking',
                label: '思考过程',
                detail: ev.text.trim(),
              });
            } else if (ev.type === 'text' && typeof ev.text === 'string') {
              accumulated += ev.text;
              options.onEvent({ type: 'text_delta', delta: ev.text });
            } else if (ev.type === 'status' && ev.usage && typeof ev.usage === 'object') {
              const u = ev.usage as Record<string, unknown>;
              const rawIn = Number(u.inputTokens ?? 0);
              const cached = Number(u.cacheReadTokens ?? 0);
              const total = Number(u.totalTokens ?? 0);
              const effectiveIn = Math.max(0, (rawIn > 0 ? rawIn : total) - cached);
              reportedUsage = true;
              options.onEvent({
                type: 'usage',
                inputTokens: effectiveIn,
                outputTokens: Number(u.outputTokens ?? 0),
              });
            } else if (
              ev.type === 'tool_call' ||
              ev.type === 'tool_start' ||
              ev.type === 'tool_use' ||
              ev.type === 'command'
            ) {
              const tName = String(ev.toolName || ev.name || ev.tool || 'command');
              const rawDetail = ev.command || ev.arguments || ev.input || ev.text;
              const detail =
                typeof rawDetail === 'string'
                  ? rawDetail.slice(0, 160)
                  : rawDetail && typeof rawDetail === 'object'
                    ? JSON.stringify(rawDetail).slice(0, 160)
                    : undefined;
              options.onEvent({
                type: 'trace_step',
                kind: 'tool',
                label: `调用 ${tName}`,
                detail,
              });
            } else if (ev.type === 'final' && typeof ev.text === 'string' && !accumulated) {
              accumulated = ev.text;
              options.onEvent({ type: 'text_delta', delta: ev.text });
            } else if (ev.type === 'error') {
              structuredErrors.push(String(ev.message || ev.error || 'DSH execution failed'));
            }
            return;
          } catch {
            // fall through to plain line handling
          }
        }

        if (line.includes('#XMDT#') || /^[╔╚║]/.test(line.trim())) {
          return;
        }
        accumulated += (accumulated ? '\n' : '') + line;
        options.onEvent({ type: 'text_delta', delta: line + '\n' });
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
      if (dshModelPatchPath) {
        fs.rmSync(dshModelPatchPath, { force: true });
      }
    }

    if ((code !== 0 || structuredErrors.length > 0) && !accumulated) {
      throw new Error(structuredErrors[0] || stderrLines.join('\n') || `CLI exited with code ${code}`);
    }

    if (!reportedUsage) {
      options.onEvent({
        type: 'usage',
        inputTokens: Math.ceil(fullPrompt.length / 3),
        outputTokens: Math.ceil(accumulated.length / 3),
      });
    }
    options.onEvent({ type: 'done', finalText: accumulated });
    return accumulated;
  }
}
