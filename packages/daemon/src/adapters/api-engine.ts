import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineConfig } from '@coveworker/shared';
import { resolveBinary, type AdapterHealthResult, type AdapterRunOptions, type CliAdapter } from './base.js';
import { ClaudeAdapter } from './claude.js';
import { CodexAdapter } from './codex.js';
import { resolveApiConnection, type ResolvedApiConnection } from './api-connection.js';
import { runHttpFallback } from './api-http-fallback.js';

export { resolveApiConnection, maskApiSecret, sanitizeEngineForClient, sanitizeEnginesForClient, type ResolvedApiConnection } from './api-connection.js';
export * from './api-discovery.js';

export function normalizeAnthropicCliBaseUrl(rawUrl: string): string {
  return rawUrl
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/v1\/messages$/i, '')
    .replace(/\/messages$/i, '')
    .replace(/\/v1$/i, '');
}

export function normalizeOpenAiCliBaseUrl(rawUrl: string): string {
  const clean = rawUrl
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/(?:chat\/completions|responses)$/i, '');
  if (/\/v\d+(?:beta)?(?:\/openai)?$/i.test(clean)) return clean;
  return `${clean}/v1`;
}

export function resolveNativeCliForApiEngine(
  engine: EngineConfig,
  conn: ResolvedApiConnection
): { kind: 'claude' | 'codex'; binary: string } | null {
  const env = engine.envVars || {};
  if (env.COVE_PEER_AGENT === '1') return null;
  const mode = (env.COVE_API_HARNESS || '').trim().toLowerCase();
  if (mode === 'builtin') return null;
  // Auto-enable native CLI harness on real remote cloud APIs when not explicitly set to 'builtin';
  // keep loopback mock endpoints on builtin unless explicitly set to 'native_cli'.
  if (mode !== 'native_cli' && (conn.isLocalEndpoint || /\/chat\/completions$/.test(conn.baseUrl))) return null;

  if (conn.apiFormat === 'anthropic') {
    const bin = resolveBinary(env.COVE_API_CLI_BIN || 'claude', env);
    return bin ? { kind: 'claude', binary: bin } : null;
  }

  const codexBin = resolveBinary(env.COVE_API_CLI_BIN || 'codex', env);
  if (codexBin) {
    return { kind: 'codex', binary: codexBin };
  }
  return null;
}

export class ApiEngineAdapter implements CliAdapter {
  readonly type = 'api' as const;

  async checkHealth(engine: EngineConfig): Promise<AdapterHealthResult> {
    const conn = resolveApiConnection(engine);
    if (!conn.baseUrl) {
      return {
        status: 'missing',
        binaryPath: engine.binaryPath || 'https://api.anthropic.com',
        message: '尚未填写 API Base URL',
        fixHint: '请在引擎配置中填写 API 地址与密钥',
      };
    }
    try {
      new URL(conn.baseUrl);
    } catch {
      return {
        status: 'broken',
        binaryPath: conn.baseUrl,
        message: `无效的 API 地址: ${conn.baseUrl}`,
        fixHint: '请填写以 https:// 或 http:// 开头的完整接口地址',
      };
    }

    if (!conn.apiKey && !conn.isLocalEndpoint) {
      return {
        status: 'signedout',
        binaryPath: conn.baseUrl,
        version: conn.apiFormat === 'anthropic' ? 'Anthropic API' : 'OpenAI 兼容 API',
        message: conn.apiKeyEnv
          ? `未检测到环境变量 ${conn.apiKeyEnv}`
          : '尚未配置 API Key',
        fixHint: conn.apiKeyEnv
          ? `请设置环境变量 ${conn.apiKeyEnv} 或在编辑面板直接填入密钥`
          : '点击右侧「配置密钥」填入 API Key 后即可直接调用',
      };
    }

    const nativeCli = resolveNativeCliForApiEngine(engine, conn);
    if (nativeCli) {
      return {
        status: 'ok',
        binaryPath: conn.baseUrl,
        version:
          nativeCli.kind === 'claude' ? 'Claude 原生 Harness' : 'Codex 原生 Harness',
        message: `已启用 ${nativeCli.kind === 'claude' ? 'Claude Code' : 'Codex'} 原生 CLI Harness 承载 API`,
      };
    }

    return {
      status: 'ok',
      binaryPath: conn.baseUrl,
      version: conn.apiFormat === 'anthropic' ? 'Anthropic API' : 'OpenAI 兼容 API',
      message: `直连 ${conn.apiFormat === 'anthropic' ? 'Anthropic' : 'OpenAI 兼容'} 接口已就绪`,
    };
  }

  async run(options: AdapterRunOptions): Promise<string> {
    const conn = resolveApiConnection(options.engine);
    if (!conn.baseUrl) {
      throw new Error('直连 API 引擎尚未配置 Base URL');
    }
    if (!conn.apiKey && !conn.isLocalEndpoint) {
      throw new Error(`直连 API 引擎「${options.engine.name}」尚未配置 API Key`);
    }

    const model =
      options.model && options.model !== 'default'
        ? options.model
        : options.engine.defaultModel;

    const nativeCli = resolveNativeCliForApiEngine(options.engine, conn);
    if (nativeCli?.kind === 'claude') {
      const cliBaseUrl = normalizeAnthropicCliBaseUrl(conn.baseUrl);
      const claudeEngine: EngineConfig = {
        ...options.engine,
        type: 'claude',
        binaryPath: nativeCli.binary,
        envVars: {
          ...(options.engine.envVars || {}),
          ANTHROPIC_BASE_URL: cliBaseUrl,
          ...(conn.apiKey
            ? {
                ANTHROPIC_API_KEY: conn.apiKey,
                ANTHROPIC_AUTH_TOKEN: conn.apiKey,
              }
            : {}),
        },
      };
      const resumeId =
        options.resumeSessionId && !options.resumeSessionId.startsWith('cove-api-')
          ? options.resumeSessionId
          : null;
      return await new ClaudeAdapter().run({
        ...options,
        engine: claudeEngine,
        model,
        resumeSessionId: resumeId,
        extraCliFlags: [...(options.extraCliFlags || []), '--bare'],
      });
    }

    if (nativeCli?.kind === 'codex') {
      const cliBaseUrl = normalizeOpenAiCliBaseUrl(conn.baseUrl);
      const codexProfileDir = path.join(
        os.tmpdir(),
        'coveworker-api-codex-homes',
        options.engine.id.replace(/[^a-zA-Z0-9_-]/g, '_')
      );
      fs.mkdirSync(codexProfileDir, { recursive: true, mode: 0o700 });
      const codexEngine: EngineConfig = {
        ...options.engine,
        type: 'codex',
        binaryPath: nativeCli.binary,
        envVars: {
          ...(options.engine.envVars || {}),
          CODEX_HOME: codexProfileDir,
          COVE_CUSTOM_OPENAI_KEY: conn.apiKey || 'local',
          OPENAI_API_KEY: conn.apiKey || 'local',
          OPENAI_BASE_URL: cliBaseUrl,
        },
      };
      const resumeId =
        options.resumeSessionId && !options.resumeSessionId.startsWith('cove-api-')
          ? options.resumeSessionId
          : null;
      return await new CodexAdapter().run({
        ...options,
        engine: codexEngine,
        model,
        resumeSessionId: resumeId,
        extraCliFlags: [
          ...(options.extraCliFlags || []),
          '-c',
          'model_provider="cove_api"',
          '-c',
          'model_providers.cove_api.name="CoveAPI"',
          '-c',
          `model_providers.cove_api.base_url=${JSON.stringify(cliBaseUrl)}`,
          '-c',
          'model_providers.cove_api.env_key="COVE_CUSTOM_OPENAI_KEY"',
          '-c',
          'model_providers.cove_api.wire_api="responses"',
        ],
      });
    }

    return runHttpFallback(conn, model, options);
  }
}
