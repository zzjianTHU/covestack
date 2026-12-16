import fs from 'node:fs';
import path from 'node:path';
import type { EngineConfig } from '@coveworker/shared';

const SECRET_ENV_KEY_RE = /(api[_-]?key|token|secret|password|authorization)/i;

export type CliApiProtocol = 'anthropic' | 'openai' | 'gemini';
export type CliApiProtocolHint = 'auto' | CliApiProtocol;

export interface CliApiDiscoveryResult {
  ok: boolean;
  protocol?: CliApiProtocol;
  targetCliType?: 'claude' | 'codex' | 'gemini';
  providerName?: string;
  idPrefix?: string;
  baseUrl?: string;
  defaultModel?: string;
  availableModels?: string[];
  apiKey?: string;
  latencyMs?: number;
  needBaseUrl?: boolean;
  message: string;
}

export interface MaterializedCliProfile {
  targetCliType: 'claude' | 'codex' | 'gemini';
  binaryPath: string;
  envVars: Record<string, string>;
  profileDir: string;
}

/** Mask an API secret for UI hints while never exposing raw keys. */
export function maskApiSecret(raw: string): string {
  const s = (raw || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '••••';
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

/** Determine whether an environment variable key carries sensitive credentials. */
export function isSecretEnvKey(key: string): boolean {
  if (key === 'COVE_API_KEY_SET' || key === 'COVE_API_KEY_HINT' || key === 'COVE_API_KEY_ENV') {
    return false;
  }
  return SECRET_ENV_KEY_RE.test(key);
}

/** Strip raw API keys/tokens from EngineConfig before sending over REST or WebSocket. */
export function sanitizeEngineForClient(engine: EngineConfig): EngineConfig {
  const env = engine.envVars || {};
  const sanitizedEnv: Record<string, string> = {};
  let firstSecret = '';

  for (const [k, v] of Object.entries(env)) {
    if (isSecretEnvKey(k)) {
      if (!firstSecret && v && v.trim()) {
        firstSecret = v.trim();
      }
      continue;
    }
    sanitizedEnv[k] = v;
  }

  const envRefName = (env.COVE_API_KEY_ENV || '').trim();
  const envRefSecret = envRefName ? (process.env[envRefName] || '').trim() : '';
  const effectiveSecret = firstSecret || envRefSecret;

  if (effectiveSecret || env.COVE_API_KEY_SET === '1') {
    sanitizedEnv.COVE_API_KEY_SET = '1';
    if (effectiveSecret) {
      sanitizedEnv.COVE_API_KEY_HINT = maskApiSecret(effectiveSecret);
    } else if (env.COVE_API_KEY_HINT) {
      sanitizedEnv.COVE_API_KEY_HINT = env.COVE_API_KEY_HINT;
    }
  }

  return {
    ...engine,
    envVars: sanitizedEnv,
  };
}

/** Sanitize a list of engines for client responses and WebSocket broadcasts. */
export function sanitizeEnginesForClient(engines: EngineConfig[]): EngineConfig[] {
  return engines.map(sanitizeEngineForClient);
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/^["']+|["']+$/g, '').replace(/\/+$/, '');
}

/** Parse either bare key or combined "URL key" / "Bearer key" pasted text. */
export function parsePastedApiInput(
  rawInput: string,
  rawBaseUrl?: string
): { apiKey: string; baseUrl: string } {
  const cleaned = (rawInput || '').trim().replace(/^["']+|["']+$/g, '');
  let baseUrl = normalizeBaseUrl(rawBaseUrl || '');
  let apiKey = cleaned;

  if (/\s/.test(cleaned)) {
    const tokens = cleaned.split(/\s+/).filter(Boolean);
    const urlTok = tokens.find((t) => /^https?:\/\//i.test(t));
    const keyTok = tokens.find((t) => t !== urlTok && !/^bearer$/i.test(t));
    if (urlTok && !baseUrl) {
      baseUrl = normalizeBaseUrl(urlTok);
    }
    if (keyTok) {
      apiKey = keyTok.replace(/^["']+|["']+$/g, '');
    }
  }

  return { apiKey, baseUrl };
}

function buildOpenAiModelsUrl(baseUrl: string): string {
  const normalized = normalizeBaseUrl(baseUrl);
  if (/\/v1$/i.test(normalized)) return `${normalized}/models`;
  return `${normalized}/v1/models`;
}

function buildAnthropicModelsUrl(baseUrl: string): string {
  const normalized = normalizeBaseUrl(baseUrl);
  if (/\/v1$/i.test(normalized)) return `${normalized}/models`;
  return `${normalized}/v1/models`;
}

async function probeOpenAiCompatible(
  baseUrl: string,
  apiKey: string
): Promise<{ ok: boolean; authError: boolean; models: string[]; latencyMs: number; detail?: string }> {
  const started = Date.now();
  const url = buildOpenAiModelsUrl(baseUrl);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      signal: AbortSignal.timeout(8000),
    });
    const latencyMs = Date.now() - started;
    if (res.status === 401 || res.status === 403) {
      return { ok: false, authError: true, models: [], latencyMs, detail: `HTTP ${res.status}` };
    }
    if (res.ok) {
      const json = (await res.json().catch(() => ({}))) as {
        data?: Array<{ id?: string }>;
      };
      const models = (json.data || [])
        .map((m) => String(m.id || '').trim())
        .filter(Boolean)
        .slice(0, 60);
      return { ok: true, authError: false, models, latencyMs };
    }
    if (res.status === 404 || res.status === 405) {
      return { ok: true, authError: false, models: [], latencyMs, detail: `HTTP ${res.status}` };
    }
    return { ok: false, authError: false, models: [], latencyMs, detail: `HTTP ${res.status}` };
  } catch (err) {
    return {
      ok: false,
      authError: false,
      models: [],
      latencyMs: Date.now() - started,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

async function probeAnthropicCompatible(
  baseUrl: string,
  apiKey: string
): Promise<{ ok: boolean; authError: boolean; models: string[]; latencyMs: number; detail?: string }> {
  const started = Date.now();
  const url = buildAnthropicModelsUrl(baseUrl);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'x-api-key': apiKey,
        Authorization: `Bearer ${apiKey}`,
        'anthropic-version': '2023-06-01',
      },
      signal: AbortSignal.timeout(8000),
    });
    const latencyMs = Date.now() - started;
    if (res.status === 401 || res.status === 403) {
      return { ok: false, authError: true, models: [], latencyMs, detail: `HTTP ${res.status}` };
    }
    if (res.ok) {
      const json = (await res.json().catch(() => ({}))) as {
        data?: Array<{ id?: string }>;
      };
      const models = (json.data || [])
        .map((m) => String(m.id || '').trim())
        .filter(Boolean)
        .slice(0, 60);
      return { ok: true, authError: false, models, latencyMs };
    }
    if (res.status === 404 || res.status === 405) {
      return { ok: true, authError: false, models: [], latencyMs, detail: `HTTP ${res.status}` };
    }
    return { ok: false, authError: false, models: [], latencyMs, detail: `HTTP ${res.status}` };
  } catch (err) {
    return {
      ok: false,
      authError: false,
      models: [],
      latencyMs: Date.now() - started,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

async function probeGeminiCompatible(
  baseUrl: string,
  apiKey: string
): Promise<{ ok: boolean; authError: boolean; models: string[]; latencyMs: number; detail?: string }> {
  const started = Date.now();
  const normalized = normalizeBaseUrl(baseUrl);
  const url = `${normalized}/v1beta/models?key=${encodeURIComponent(apiKey)}`;
  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(8000),
    });
    const latencyMs = Date.now() - started;
    if (res.status === 401 || res.status === 403 || res.status === 400) {
      return { ok: false, authError: true, models: [], latencyMs, detail: `HTTP ${res.status}` };
    }
    if (res.ok) {
      const json = (await res.json().catch(() => ({}))) as {
        models?: Array<{ name?: string }>;
      };
      const models = (json.models || [])
        .map((m) => String(m.name || '').replace(/^models\//, '').trim())
        .filter(Boolean)
        .slice(0, 60);
      return { ok: true, authError: false, models, latencyMs };
    }
    if (res.status === 404 || res.status === 405) {
      return { ok: true, authError: false, models: [], latencyMs, detail: `HTTP ${res.status}` };
    }
    return { ok: false, authError: false, models: [], latencyMs, detail: `HTTP ${res.status}` };
  } catch (err) {
    return {
      ok: false,
      authError: false,
      models: [],
      latencyMs: Date.now() - started,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

function inferProviderMeta(
  protocol: CliApiProtocol,
  baseUrl: string,
  apiKey: string
): { providerName: string; idPrefix: string; fallbackModels: string[] } {
  const lowerUrl = baseUrl.toLowerCase();
  if (protocol === 'anthropic') {
    const isOfficial = lowerUrl.includes('anthropic.com');
    return {
      providerName: isOfficial ? 'Claude API (Claude CLI)' : 'Anthropic 中转 (Claude CLI)',
      idPrefix: 'claude-api',
      fallbackModels: ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-4-5'],
    };
  }
  if (protocol === 'gemini') {
    return {
      providerName: 'Gemini API (Gemini CLI)',
      idPrefix: 'gemini-api',
      fallbackModels: ['gemini-2.5-pro', 'gemini-2.5-flash'],
    };
  }
  if (lowerUrl.includes('deepseek')) {
    return {
      providerName: 'DeepSeek (Codex CLI)',
      idPrefix: 'deepseek-cli',
      fallbackModels: ['deepseek-chat', 'deepseek-reasoner'],
    };
  }
  if (apiKey.startsWith('sk-or-') || lowerUrl.includes('openrouter')) {
    return {
      providerName: 'OpenRouter (Codex CLI)',
      idPrefix: 'openrouter-cli',
      fallbackModels: ['openai/gpt-5.4', 'anthropic/claude-sonnet-4-6'],
    };
  }
  const isOfficial = lowerUrl.includes('api.openai.com');
  return {
    providerName: isOfficial ? 'OpenAI API (Codex CLI)' : 'OpenAI 兼容中转 (Codex CLI)',
    idPrefix: isOfficial ? 'openai-cli' : 'codex-relay',
    fallbackModels: ['gpt-5.4', 'gpt-5.3-codex'],
  };
}

/**
 * Probe API key & optional base URL and resolve the target native CLI engine configuration.
 * Never builds or executes a custom agent harness; only configures native CLI isolation profiles.
 */
export async function discoverCliApiConfig(input: {
  apiKey?: string;
  baseUrl?: string;
  protocolHint?: CliApiProtocolHint;
}): Promise<CliApiDiscoveryResult> {
  const { apiKey, baseUrl } = parsePastedApiInput(input.apiKey || '', input.baseUrl);
  if (!apiKey) {
    return { ok: false, message: '请先粘贴 API Key 或「中转地址 + Key」' };
  }

  const hint = input.protocolHint || 'auto';
  const lowerUrl = baseUrl.toLowerCase();

  // Explicit or prefix-matched Anthropic -> Claude CLI
  if (
    hint === 'anthropic' ||
    (hint === 'auto' && (apiKey.startsWith('sk-ant-') || lowerUrl.includes('anthropic.com')))
  ) {
    const resolvedUrl = baseUrl || 'https://api.anthropic.com';
    const probe = await probeAnthropicCompatible(resolvedUrl, apiKey);
    if (!probe.ok) {
      return {
        ok: false,
        protocol: 'anthropic',
        targetCliType: 'claude',
        baseUrl: resolvedUrl,
        latencyMs: probe.latencyMs,
        message: probe.authError
          ? 'Anthropic API Key 认证失败（401/403），请检查密钥是否有效'
          : `无法连接 Anthropic 地址 (${resolvedUrl})：${probe.detail || '连接超时'}`,
      };
    }
    const meta = inferProviderMeta('anthropic', resolvedUrl, apiKey);
    const models = probe.models.length > 0 ? probe.models : meta.fallbackModels;
    return {
      ok: true,
      protocol: 'anthropic',
      targetCliType: 'claude',
      providerName: meta.providerName,
      idPrefix: meta.idPrefix,
      baseUrl: resolvedUrl,
      defaultModel: models[0],
      availableModels: models,
      apiKey,
      latencyMs: probe.latencyMs,
      message: `${meta.providerName} 探测成功，将自动配置为 Claude Code CLI 隔离分身`,
    };
  }

  // Explicit or prefix-matched Gemini -> Gemini CLI
  if (
    hint === 'gemini' ||
    (hint === 'auto' &&
      (apiKey.startsWith('AIza') || lowerUrl.includes('generativelanguage.googleapis.com')))
  ) {
    const resolvedUrl = baseUrl || 'https://generativelanguage.googleapis.com';
    const probe = await probeGeminiCompatible(resolvedUrl, apiKey);
    if (!probe.ok) {
      return {
        ok: false,
        protocol: 'gemini',
        targetCliType: 'gemini',
        baseUrl: resolvedUrl,
        latencyMs: probe.latencyMs,
        message: probe.authError
          ? 'Gemini API Key 认证失败，请检查密钥是否有效'
          : `无法连接 Gemini 地址 (${resolvedUrl})：${probe.detail || '连接超时'}`,
      };
    }
    const meta = inferProviderMeta('gemini', resolvedUrl, apiKey);
    const models = probe.models.length > 0 ? probe.models : meta.fallbackModels;
    return {
      ok: true,
      protocol: 'gemini',
      targetCliType: 'gemini',
      providerName: meta.providerName,
      idPrefix: meta.idPrefix,
      baseUrl: resolvedUrl,
      defaultModel: models[0],
      availableModels: models,
      apiKey,
      latencyMs: probe.latencyMs,
      message: `${meta.providerName} 探测成功，将自动配置为 Gemini CLI 隔离分身`,
    };
  }

  // OpenAI-compatible with explicit hint or known prefix / custom baseUrl
  if (baseUrl) {
    const openaiProbe = await probeOpenAiCompatible(baseUrl, apiKey);
    if (openaiProbe.ok) {
      const meta = inferProviderMeta('openai', baseUrl, apiKey);
      const models = openaiProbe.models.length > 0 ? openaiProbe.models : meta.fallbackModels;
      return {
        ok: true,
        protocol: 'openai',
        targetCliType: 'codex',
        providerName: meta.providerName,
        idPrefix: meta.idPrefix,
        baseUrl,
        defaultModel: models[0],
        availableModels: models,
        apiKey,
        latencyMs: openaiProbe.latencyMs,
        message: `${meta.providerName} 探测成功，将自动配置为 Codex CLI 隔离分身`,
      };
    }

    if (hint === 'auto') {
      const anthProbe = await probeAnthropicCompatible(baseUrl, apiKey);
      if (anthProbe.ok) {
        const meta = inferProviderMeta('anthropic', baseUrl, apiKey);
        const models = anthProbe.models.length > 0 ? anthProbe.models : meta.fallbackModels;
        return {
          ok: true,
          protocol: 'anthropic',
          targetCliType: 'claude',
          providerName: meta.providerName,
          idPrefix: meta.idPrefix,
          baseUrl,
          defaultModel: models[0],
          availableModels: models,
          apiKey,
          latencyMs: anthProbe.latencyMs,
          message: `${meta.providerName} 探测成功，将自动配置为 Claude Code CLI 隔离分身`,
        };
      }
    }

    return {
      ok: false,
      protocol: 'openai',
      targetCliType: 'codex',
      baseUrl,
      latencyMs: openaiProbe.latencyMs,
      message: openaiProbe.authError
        ? '中转站 / OpenAI API Key 认证失败（401/403）'
        : `无法连接地址 (${baseUrl})：${openaiProbe.detail || '请求失败'}`,
    };
  }

  // Bare unprefixed key without baseUrl: probe OpenRouter / OpenAI / DeepSeek sequentially/concurrently
  if (apiKey.startsWith('sk-or-')) {
    const orUrl = 'https://openrouter.ai/api/v1';
    const orProbe = await probeOpenAiCompatible(orUrl, apiKey);
    if (orProbe.ok) {
      const meta = inferProviderMeta('openai', orUrl, apiKey);
      const models = orProbe.models.length > 0 ? orProbe.models : meta.fallbackModels;
      return {
        ok: true,
        protocol: 'openai',
        targetCliType: 'codex',
        providerName: meta.providerName,
        idPrefix: meta.idPrefix,
        baseUrl: orUrl,
        defaultModel: models[0],
        availableModels: models,
        apiKey,
        latencyMs: orProbe.latencyMs,
        message: `${meta.providerName} 探测成功，将自动配置为 Codex CLI 隔离分身`,
      };
    }
  }

  const candidates = [
    'https://api.openai.com/v1',
    'https://api.deepseek.com/v1',
  ];
  const results = await Promise.all(
    candidates.map(async (url) => ({ url, res: await probeOpenAiCompatible(url, apiKey) }))
  );
  const hit = results.find((r) => r.res.ok);
  if (hit) {
    const meta = inferProviderMeta('openai', hit.url, apiKey);
    const models = hit.res.models.length > 0 ? hit.res.models : meta.fallbackModels;
    return {
      ok: true,
      protocol: 'openai',
      targetCliType: 'codex',
      providerName: meta.providerName,
      idPrefix: meta.idPrefix,
      baseUrl: hit.url,
      defaultModel: models[0],
      availableModels: models,
      apiKey,
      latencyMs: hit.res.latencyMs,
      message: `${meta.providerName} 探测成功，将自动配置为 Codex CLI 隔离分身`,
    };
  }

  return {
    ok: false,
    needBaseUrl: true,
    message: '未能自动识别官方端点，若为第三方中转 Key 请补充中转 Base URL 后重试',
  };
}

function escapeTomlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Materialize an isolated native CLI config directory under dataDir/cli-profiles/<engineId>.
 * Never mutates the user's global ~/.claude or ~/.codex configuration.
 */
export function materializeCliApiProfile(params: {
  dataDir: string;
  engineId: string;
  protocol: CliApiProtocol;
  baseUrl: string;
  apiKey: string;
  defaultModel: string;
}): MaterializedCliProfile {
  const safeId = params.engineId.replace(/[^a-zA-Z0-9_-]/g, '-');
  const profilesRoot = path.join(params.dataDir, 'cli-profiles');
  const profileDir = path.join(profilesRoot, safeId);
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(profileDir, 0o700);

  if (params.protocol === 'anthropic') {
    return {
      targetCliType: 'claude',
      binaryPath: 'claude',
      profileDir,
      envVars: {
        CLAUDE_CONFIG_DIR: profileDir,
        ANTHROPIC_BASE_URL: params.baseUrl,
        ANTHROPIC_AUTH_TOKEN: params.apiKey,
        ANTHROPIC_API_KEY: params.apiKey,
        COVE_PROFILE_DIR: profileDir,
        COVE_API_PROVIDER: 'anthropic',
      },
    };
  }

  if (params.protocol === 'gemini') {
    const isDefault = params.baseUrl.includes('generativelanguage.googleapis.com');
    return {
      targetCliType: 'gemini',
      binaryPath: 'gemini',
      profileDir,
      envVars: {
        GEMINI_API_KEY: params.apiKey,
        ...(isDefault ? {} : { GOOGLE_GEMINI_BASE_URL: params.baseUrl }),
        COVE_PROFILE_DIR: profileDir,
        COVE_API_PROVIDER: 'gemini',
      },
    };
  }

  const tomlPath = path.join(profileDir, 'config.toml');
  const tomlContent = [
    `model = "${escapeTomlString(params.defaultModel)}"`,
    'model_provider = "cove_api"',
    '',
    '[model_providers.cove_api]',
    'name = "CoveStack API"',
    `base_url = "${escapeTomlString(params.baseUrl)}"`,
    'env_key = "OPENAI_API_KEY"',
    'wire_api = "responses"',
    '',
  ].join('\n');
  fs.writeFileSync(tomlPath, tomlContent, { mode: 0o600 });
  fs.chmodSync(tomlPath, 0o600);

  return {
    targetCliType: 'codex',
    binaryPath: 'codex',
    profileDir,
    envVars: {
      CODEX_HOME: profileDir,
      OPENAI_API_KEY: params.apiKey,
      OPENAI_BASE_URL: params.baseUrl,
      COVE_PROFILE_DIR: profileDir,
      COVE_API_PROVIDER: 'openai',
    },
  };
}

/**
 * Re-probe live `/models` for an existing API-to-CLI profile engine using its stored credentials.
 * Returns an empty array if the engine is not an API profile or if probing fails.
 */
export async function probeApiProfileModels(engine: EngineConfig): Promise<string[]> {
  const env = engine.envVars;
  if (!env) return [];

  const provider = env.COVE_API_PROVIDER;
  const anthropicKey = env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN;
  if (provider === 'anthropic' || (engine.type === 'claude' && anthropicKey)) {
    const baseUrl = env.ANTHROPIC_BASE_URL || env.COVE_API_BASE_URL || 'https://api.anthropic.com';
    if (!anthropicKey) return [];
    const probe = await probeAnthropicCompatible(baseUrl, anthropicKey);
    return probe.ok ? probe.models : [];
  }

  const geminiKey = env.GEMINI_API_KEY;
  if (provider === 'gemini' || (engine.type === 'gemini' && geminiKey)) {
    const baseUrl =
      env.GOOGLE_GEMINI_BASE_URL ||
      env.COVE_API_BASE_URL ||
      'https://generativelanguage.googleapis.com';
    if (!geminiKey) return [];
    const probe = await probeGeminiCompatible(baseUrl, geminiKey);
    return probe.ok ? probe.models : [];
  }

  const openaiKey = env.OPENAI_API_KEY;
  if (provider === 'openai' || (engine.type === 'codex' && openaiKey)) {
    const baseUrl = env.OPENAI_BASE_URL || env.COVE_API_BASE_URL || 'https://api.openai.com/v1';
    if (!openaiKey) return [];
    const probe = await probeOpenAiCompatible(baseUrl, openaiKey);
    return probe.ok ? probe.models : [];
  }

  return [];
}
