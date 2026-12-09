import type { ApiWireFormat, EngineConfig } from '@coveworker/shared';
import { buildAnthropicEndpoint, buildOpenAiEndpoint } from './api-connection.js';

export interface ApiProbeInput {
  apiFormat: ApiWireFormat;
  baseUrl: string;
  apiKey?: string;
  apiKeyEnv?: string;
  existingEngine?: EngineConfig | null;
  model: string;
}

export interface ApiProbeResult {
  ok: boolean;
  latencyMs: number;
  apiFormat: ApiWireFormat;
  endpoint: string;
  model: string;
  message: string;
}

export async function probeApiConnection(input: ApiProbeInput): Promise<ApiProbeResult> {
  const started = Date.now();
  const existingKey = input.existingEngine?.envVars?.COVE_API_KEY?.trim() || '';
  const envKey = input.apiKeyEnv?.trim() ? (process.env[input.apiKeyEnv.trim()] || '').trim() : '';
  const apiKey = (input.apiKey || '').trim() || envKey || existingKey;
  const endpoint =
    input.apiFormat === 'anthropic'
      ? buildAnthropicEndpoint(input.baseUrl)
      : buildOpenAiEndpoint(input.baseUrl);

  let isLocal = false;
  try {
    const u = new URL(input.baseUrl);
    isLocal = ['localhost', '127.0.0.1', '::1'].includes(u.hostname.toLowerCase());
  } catch {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      apiFormat: input.apiFormat,
      endpoint,
      model: input.model,
      message: 'Base URL 格式无效，请填写完整的 http(s):// 地址',
    };
  }

  if (!apiKey && !isLocal) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      apiFormat: input.apiFormat,
      endpoint,
      model: input.model,
      message: '请填写 API Key 或指定已设置的环境变量名',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);

  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    let body: Record<string, unknown>;

    if (input.apiFormat === 'anthropic') {
      if (apiKey) {
        headers['x-api-key'] = apiKey;
        headers.Authorization = `Bearer ${apiKey}`;
      }
      headers['anthropic-version'] = '2023-06-01';
      body = {
        model: input.model,
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Reply with OK' }],
      };
    } else {
      if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }
      body = {
        model: input.model,
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Reply with OK' }],
      };
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const raw = await res.text();
    const latencyMs = Date.now() - started;

    if (!res.ok) {
      let detail = raw.slice(0, 220);
      try {
        const parsed = JSON.parse(raw) as {
          error?: { message?: string } | string;
          message?: string;
        };
        if (typeof parsed.error === 'string') detail = parsed.error;
        else if (parsed.error?.message) detail = parsed.error.message;
        else if (parsed.message) detail = parsed.message;
      } catch {
        // keep raw snippet
      }
      return {
        ok: false,
        latencyMs,
        apiFormat: input.apiFormat,
        endpoint,
        model: input.model,
        message: `HTTP ${res.status}: ${detail || '请求被拒绝'}`,
      };
    }

    return {
      ok: true,
      latencyMs,
      apiFormat: input.apiFormat,
      endpoint,
      model: input.model,
      message: `API 连通成功 (${latencyMs}ms)`,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      apiFormat: input.apiFormat,
      endpoint,
      model: input.model,
      message: err instanceof Error ? err.message : '网络请求失败',
    };
  } finally {
    clearTimeout(timer);
  }
}

interface ProviderCandidate {
  key: string;
  name: string;
  idPrefix: string;
  apiFormat: ApiWireFormat;
  baseUrl: string;
  defaultModels: string[];
  requireProbeVerify?: boolean;
}

const KNOWN_API_PROVIDERS: ProviderCandidate[] = [
  {
    key: 'anthropic',
    name: 'Claude API',
    idPrefix: 'claude-api',
    apiFormat: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    defaultModels: ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-4-5'],
  },
  {
    key: 'openai',
    name: 'OpenAI API',
    idPrefix: 'openai-api',
    apiFormat: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    defaultModels: ['gpt-5.4', 'gpt-4.1', 'o3', 'gpt-4o'],
  },
  {
    key: 'deepseek',
    name: 'DeepSeek API',
    idPrefix: 'deepseek-api',
    apiFormat: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModels: ['deepseek-chat', 'deepseek-reasoner'],
  },
  {
    key: 'gemini',
    name: 'Gemini API',
    idPrefix: 'gemini-api',
    apiFormat: 'openai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModels: ['gemini-2.5-pro', 'gemini-2.5-flash'],
  },
  {
    key: 'openrouter',
    name: 'OpenRouter API',
    idPrefix: 'openrouter-api',
    apiFormat: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModels: [
      'anthropic/claude-sonnet-4.6',
      'openai/gpt-5.4',
      'deepseek/deepseek-chat-v3',
      'google/gemini-2.5-pro',
    ],
    requireProbeVerify: true,
  },
  {
    key: 'moonshot',
    name: 'Kimi API',
    idPrefix: 'kimi-api',
    apiFormat: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModels: ['kimi-k2-0905-preview', 'moonshot-v1-128k'],
  },
  {
    key: 'dashscope',
    name: 'Qwen API',
    idPrefix: 'qwen-api',
    apiFormat: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModels: ['qwen3-coder-plus', 'qwen-max', 'qwen-plus'],
  },
  {
    key: 'siliconflow',
    name: 'SiliconFlow API',
    idPrefix: 'siliconflow-api',
    apiFormat: 'openai',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModels: ['deepseek-ai/DeepSeek-V3', 'deepseek-ai/DeepSeek-R1', 'Qwen/Qwen3-Coder-480B-A35B-Instruct'],
  },
  {
    key: 'zhipu',
    name: 'GLM API',
    idPrefix: 'glm-api',
    apiFormat: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModels: ['glm-4.6', 'glm-4.5', 'glm-4-plus'],
  },
  {
    key: 'xai',
    name: 'xAI Grok API',
    idPrefix: 'xai-api',
    apiFormat: 'openai',
    baseUrl: 'https://api.x.ai/v1',
    defaultModels: ['grok-4', 'grok-3'],
  },
  {
    key: 'groq',
    name: 'Groq API',
    idPrefix: 'groq-api',
    apiFormat: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModels: ['llama-3.3-70b-versatile'],
  },
];

const NON_CHAT_MODEL_RE =
  /(embed|tts|whisper|dall-e|moderation|audio|realtime|transcribe|imagen|veo|babbage|davinci|aqa|rerank|speech)/i;

function scoreCodingModel(id: string): number {
  const s = id.toLowerCase();
  let score = 0;
  if (/claude-(?:sonnet-4-6|4-6-sonnet|3-7-sonnet|sonnet-4|3-5-sonnet)/.test(s)) score += 120;
  else if (/claude-(?:opus-4-6|opus-4)/.test(s)) score += 112;
  else if (/claude/.test(s)) score += 85;
  if (/gpt-5(?:\.\d+)?(?!-nano|-mini)/.test(s)) score += 118;
  else if (/gpt-4\.1(?!-nano|-mini)/.test(s)) score += 110;
  else if (/(?:^|\/)o3(?:$|-)|(?:^|\/)o4-mini/.test(s)) score += 106;
  else if (/gpt-4o(?!-mini)/.test(s)) score += 98;
  else if (/gpt-/.test(s)) score += 75;
  if (/gemini-2\.5-pro|gemini-3/.test(s)) score += 115;
  else if (/gemini-2\.5-flash/.test(s)) score += 102;
  else if (/gemini/.test(s)) score += 78;
  if (/deepseek-chat|deepseek-v3/.test(s)) score += 114;
  else if (/deepseek-reasoner|deepseek-r1/.test(s)) score += 105;
  if (/coder/.test(s)) score += 95;
  if (/kimi-k2/.test(s)) score += 100;
  if (/glm-4\.[56]/.test(s)) score += 96;
  if (/grok-[34]/.test(s)) score += 96;
  if (/preview|exp|vision|free/.test(s)) score -= 6;
  if (/\d{8}$/.test(s)) score -= 4;
  return score;
}

function rankCodingModels(rawIds: string[], fallbacks: string[]): string[] {
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawIds) {
    const id = String(raw || '')
      .trim()
      .replace(/^models\//i, '');
    if (!id || NON_CHAT_MODEL_RE.test(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    cleaned.push(id);
  }
  if (cleaned.length === 0) return fallbacks;
  cleaned.sort((a, b) => scoreCodingModel(b) - scoreCodingModel(a) || a.localeCompare(b));
  return cleaned.slice(0, 16);
}

function buildModelsEndpoint(baseUrl: string, apiFormat: ApiWireFormat): string {
  const clean = baseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/models')) return clean;
  if (apiFormat === 'anthropic') {
    if (clean.endsWith('/v1')) return `${clean}/models`;
    return `${clean}/v1/models`;
  }
  if (/\/v\d+(?:beta)?(?:\/openai)?$/i.test(clean)) return `${clean}/models`;
  return `${clean}/v1/models`;
}

function normalizeCustomBaseUrl(raw: string): string {
  let clean = raw.trim().replace(/^["']+|["']+$/g, '');
  if (!clean) return '';
  if (!/^https?:\/\//i.test(clean)) {
    const isLocal = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::|\/|$)/i.test(clean);
    clean = `${isLocal ? 'http' : 'https'}://${clean}`;
  }
  clean = clean
    .replace(/\/+$/, '')
    .replace(/\/v1\/chat\/completions$/i, '/v1')
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/v1\/messages$/i, '')
    .replace(/\/messages$/i, '');
  return clean;
}

async function fetchModelsList(
  baseUrl: string,
  apiFormat: ApiWireFormat,
  apiKey: string
): Promise<{ ok: boolean; status: number; models: string[]; latencyMs: number }> {
  const started = Date.now();
  const endpoint = buildModelsEndpoint(baseUrl, apiFormat);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7_500);
  try {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
      headers['x-api-key'] = apiKey;
    }
    if (apiFormat === 'anthropic') {
      headers['anthropic-version'] = '2023-06-01';
    }
    const res = await fetch(endpoint, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    const latencyMs = Date.now() - started;
    if (!res.ok) {
      return { ok: false, status: res.status, models: [], latencyMs };
    }
    const json = (await res.json()) as {
      data?: Array<{ id?: string; name?: string }>;
      models?: Array<{ id?: string; name?: string }>;
    };
    const list = Array.isArray(json.data)
      ? json.data
      : Array.isArray(json.models)
        ? json.models
        : [];
    const ids = list
      .map((item) => item?.id || item?.name || '')
      .filter((x): x is string => Boolean(x));
    return { ok: true, status: res.status, models: ids, latencyMs };
  } catch {
    return { ok: false, status: 0, models: [], latencyMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

export interface AutoDiscoveredApiResult {
  ok: boolean;
  needBaseUrl?: boolean;
  providerKey?: string;
  providerName?: string;
  idPrefix?: string;
  apiFormat?: ApiWireFormat;
  baseUrl?: string;
  apiKey?: string;
  defaultModel?: string;
  availableModels?: string[];
  latencyMs: number;
  message: string;
}

export async function autoDiscoverApiConnection(input: {
  apiKey: string;
  baseUrl?: string;
}): Promise<AutoDiscoveredApiResult> {
  const started = Date.now();
  let rawKey = (input.apiKey || '').trim().replace(/^["']+|["']+$/g, '');
  let rawUrl = (input.baseUrl || '').trim();

  // Support pasting "https://my-relay.example.com sk-xxxx" together in the single input box
  if (!rawUrl && /\s+/.test(rawKey)) {
    const tokens = rawKey.split(/\s+/).filter(Boolean);
    const urlTok = tokens.find((t) => /^https?:\/\//i.test(t));
    const keyTok = tokens.find((t) => t !== urlTok && !/^bearer$/i.test(t));
    if (urlTok && keyTok) {
      rawUrl = urlTok;
      rawKey = keyTok;
    }
  }
  rawKey = rawKey.replace(/^Bearer\s+/i, '').trim();

  const customUrl = normalizeCustomBaseUrl(rawUrl);
  let isLocalCustom = false;
  if (customUrl) {
    try {
      const u = new URL(customUrl);
      isLocalCustom = ['localhost', '127.0.0.1', '::1'].includes(u.hostname.toLowerCase());
    } catch {
      return {
        ok: false,
        needBaseUrl: true,
        latencyMs: Date.now() - started,
        message: '接口地址格式无效，请检查 http(s):// 地址',
      };
    }
  }

  if (!rawKey && !isLocalCustom) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      message: '请先粘贴 API Key',
    };
  }

  const probeCandidate = async (cand: ProviderCandidate): Promise<AutoDiscoveredApiResult> => {
    // OpenRouter's /models is public without auth, so verify key via /auth/key first
    if (cand.key === 'openrouter' && rawKey) {
      try {
        const authRes = await fetch(`${cand.baseUrl.replace(/\/+$/, '')}/auth/key`, {
          headers: { Authorization: `Bearer ${rawKey}` },
          signal: AbortSignal.timeout(6_500),
        });
        if (!authRes.ok) {
          return {
            ok: false,
            latencyMs: Date.now() - started,
            message: `OpenRouter 密钥校验未通过 (HTTP ${authRes.status})`,
          };
        }
      } catch {
        return {
          ok: false,
          latencyMs: Date.now() - started,
          message: '连接 OpenRouter 超时，请检查网络',
        };
      }
    }

    const listRes = await fetchModelsList(cand.baseUrl, cand.apiFormat, rawKey);
    if (listRes.ok && listRes.models.length > 0) {
      const ranked = rankCodingModels(listRes.models, cand.defaultModels);
      const chosenDefault = ranked[0] || cand.defaultModels[0];
      if (cand.requireProbeVerify && cand.key !== 'openrouter') {
        const verify = await probeApiConnection({
          apiFormat: cand.apiFormat,
          baseUrl: cand.baseUrl,
          apiKey: rawKey,
          model: chosenDefault,
        });
        if (!verify.ok) {
          return { ok: false, latencyMs: verify.latencyMs, message: verify.message };
        }
      }
      return {
        ok: true,
        providerKey: cand.key,
        providerName: cand.name,
        idPrefix: cand.idPrefix,
        apiFormat: cand.apiFormat,
        baseUrl: cand.baseUrl,
        apiKey: rawKey,
        defaultModel: chosenDefault,
        availableModels: ranked,
        latencyMs: listRes.latencyMs,
        message: `已自动识别 ${cand.name}（共 ${ranked.length} 个可用模型）`,
      };
    }

    // Fallback when endpoint blocks GET /models (e.g. strict Anthropic or custom relays)
    for (const model of cand.defaultModels.slice(0, 2)) {
      const probe = await probeApiConnection({
        apiFormat: cand.apiFormat,
        baseUrl: cand.baseUrl,
        apiKey: rawKey,
        model,
      });
      if (probe.ok) {
        return {
          ok: true,
          providerKey: cand.key,
          providerName: cand.name,
          idPrefix: cand.idPrefix,
          apiFormat: cand.apiFormat,
          baseUrl: cand.baseUrl,
          apiKey: rawKey,
          defaultModel: model,
          availableModels: cand.defaultModels,
          latencyMs: probe.latencyMs,
          message: `已连接 ${cand.name} (${probe.latencyMs}ms)`,
        };
      }
      if (probe.message.includes('HTTP 401') || probe.message.includes('HTTP 403')) {
        return { ok: false, latencyMs: probe.latencyMs, message: probe.message };
      }
    }

    return {
      ok: false,
      latencyMs: Date.now() - started,
      message: listRes.status
        ? `${cand.name} 返回 HTTP ${listRes.status}`
        : `无法连接 ${cand.name}`,
    };
  };

  // 1. Custom Base URL provided: auto-detect wire format & models against that URL
  if (customUrl) {
    const matchedKnown = KNOWN_API_PROVIDERS.find((p) =>
      customUrl.toLowerCase().includes(new URL(p.baseUrl).hostname.toLowerCase())
    );
    const hostLabel = (() => {
      try {
        return new URL(customUrl).hostname.replace(/^api\./i, '');
      } catch {
        return 'Custom';
      }
    })();
    const preferAnthropic =
      /^sk-ant-/i.test(rawKey) || /anthropic/i.test(customUrl);
    const formats: ApiWireFormat[] = preferAnthropic
      ? ['anthropic', 'openai']
      : ['openai', 'anthropic'];

    let lastErr = '未能连接该接口地址，请检查地址与密钥是否正确';
    for (const fmt of formats) {
      const defaults =
        fmt === 'anthropic'
          ? ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-4-5']
          : matchedKnown?.defaultModels || ['claude-sonnet-4-6', 'gpt-5.4', 'deepseek-chat'];
      const cand: ProviderCandidate = {
        key: matchedKnown?.key || 'custom',
        name: matchedKnown?.name || `${hostLabel} API`,
        idPrefix:
          matchedKnown?.idPrefix ||
          `${hostLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20) || 'custom'}-api`,
        apiFormat: fmt,
        baseUrl: customUrl,
        defaultModels: defaults,
      };
      const res = await probeCandidate(cand);
      if (res.ok) return res;
      lastErr = res.message;
    }
    return {
      ok: false,
      needBaseUrl: true,
      latencyMs: Date.now() - started,
      message: lastErr,
    };
  }

  // 2. Pure 1-paste API Key: match deterministic key prefixes first
  const byKey = (k: string) => KNOWN_API_PROVIDERS.find((p) => p.key === k)!;
  if (/^sk-ant-/i.test(rawKey)) {
    const res = await probeCandidate(byKey('anthropic'));
    return res.ok
      ? res
      : {
          ...res,
          needBaseUrl: false,
          message: `Anthropic 密钥校验未通过：${res.message}`,
        };
  }
  if (/^AIza[0-9A-Za-z_-]{16,}/.test(rawKey)) {
    const res = await probeCandidate(byKey('gemini'));
    return res.ok
      ? res
      : {
          ...res,
          needBaseUrl: false,
          message: `Google Gemini 密钥校验未通过：${res.message}`,
        };
  }
  if (/^sk-or-/i.test(rawKey)) {
    const res = await probeCandidate(byKey('openrouter'));
    return res.ok ? res : { ...res, needBaseUrl: false };
  }
  if (/^xai-/i.test(rawKey)) {
    const res = await probeCandidate(byKey('xai'));
    return res.ok ? res : { ...res, needBaseUrl: false };
  }
  if (/^gsk_/i.test(rawKey)) {
    const res = await probeCandidate(byKey('groq'));
    return res.ok ? res : { ...res, needBaseUrl: false };
  }
  if (/^sk-(?:proj|svcacct)-/i.test(rawKey)) {
    const res = await probeCandidate(byKey('openai'));
    return res.ok
      ? res
      : {
          ...res,
          needBaseUrl: true,
          message: `OpenAI 官方接口校验未通过（${res.message}）；若为中转站 Key 请填写中转地址`,
        };
  }

  // 3. Generic sk-... or unprefixed token: probe official providers concurrently!
  const parallelCandidates = [
    byKey('deepseek'),
    byKey('openai'),
    byKey('moonshot'),
    byKey('dashscope'),
    byKey('siliconflow'),
    byKey('zhipu'),
    byKey('anthropic'),
  ];
  const results = await Promise.all(parallelCandidates.map((c) => probeCandidate(c)));
  const hit = results.find((r) => r.ok);
  if (hit) return hit;

  return {
    ok: false,
    needBaseUrl: true,
    latencyMs: Date.now() - started,
    message: '官方接口未能识别该 Key；若来自第三方中转站，请在下方补充中转站地址后再点连接',
  };
}
