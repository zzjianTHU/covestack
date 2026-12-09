import type { ApiWireFormat, EngineConfig } from '@coveworker/shared';
const SECRET_ENV_KEY_RE = /(api[_-]?key|token|secret|password|authorization)/i;

export interface ResolvedApiConnection {
  apiFormat: ApiWireFormat;
  baseUrl: string;
  apiKey: string;
  apiKeyEnv: string;
  isLocalEndpoint: boolean;
}

export function maskApiSecret(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '••••••••';
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

/**
 * Strip raw API keys / tokens from EngineConfig before sending over REST or WebSocket.
 */
export function sanitizeEngineForClient(engine: EngineConfig): EngineConfig {
  const env = engine.envVars || {};
  const sanitizedEnv: Record<string, string> = {};
  let hasSecret = false;
  let maskedHint = '';

  for (const [k, v] of Object.entries(env)) {
    if (k === 'COVE_API_KEY' || SECRET_ENV_KEY_RE.test(k)) {
      if (typeof v === 'string' && v.trim()) {
        hasSecret = true;
        if (!maskedHint) maskedHint = maskApiSecret(v);
      }
      continue;
    }
    sanitizedEnv[k] = v;
  }

  if (engine.type === 'api') {
    const envName = (env.COVE_API_KEY_ENV || '').trim();
    const fromProcessEnv = envName ? (process.env[envName] || '').trim() : '';
    if (hasSecret || fromProcessEnv) {
      sanitizedEnv.COVE_API_KEY_SET = '1';
      sanitizedEnv.COVE_API_KEY_HINT = maskedHint || maskApiSecret(fromProcessEnv);
    }
  }

  return {
    ...engine,
    envVars: sanitizedEnv,
  };
}

export function sanitizeEnginesForClient(engines: EngineConfig[]): EngineConfig[] {
  return engines.map(sanitizeEngineForClient);
}

export function resolveApiConnection(engine: EngineConfig): ResolvedApiConnection {
  const env = engine.envVars || {};
  const rawUrl = (env.COVE_API_BASE_URL || engine.binaryPath || '').trim().replace(/\/+$/, '');
  const rawFormat = (env.COVE_API_FORMAT || engine.argsTemplate || '').trim().toLowerCase();
  const apiFormat: ApiWireFormat =
    rawFormat === 'anthropic' ||
    (!rawFormat && /anthropic\.com/i.test(rawUrl))
      ? 'anthropic'
      : 'openai';

  const apiKeyEnv = (env.COVE_API_KEY_ENV || '').trim();
  const directKey = (env.COVE_API_KEY || '').trim();
  const envKey = apiKeyEnv ? (process.env[apiKeyEnv] || '').trim() : '';
  const apiKey = directKey || envKey;

  let isLocalEndpoint = false;
  try {
    const parsed = new URL(rawUrl);
    isLocalEndpoint = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname.toLowerCase());
  } catch {
    isLocalEndpoint = false;
  }

  return {
    apiFormat,
    baseUrl: rawUrl,
    apiKey,
    apiKeyEnv,
    isLocalEndpoint,
  };
}

export function buildAnthropicEndpoint(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/v1/messages') || clean.endsWith('/messages')) return clean;
  if (clean.endsWith('/v1')) return `${clean}/messages`;
  return `${clean}/v1/messages`;
}

export function buildOpenAiEndpoint(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/chat/completions')) return clean;
  if (/\/v\d+(?:beta)?(?:\/openai)?$/i.test(clean)) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}
