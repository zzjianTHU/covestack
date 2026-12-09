import type { LocalWorkerNode } from '../workers/local-worker.js';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { EngineConfig, ServerWsEvent } from '@coveworker/shared';
import {
  ConnectPeerInviteSchema,
  CreateCliProfileSchema,
  CreatePeerInviteSchema,
} from '@coveworker/shared';
import type { Express, Request, Response } from 'express';
import {
  resolveApiConnection,
  sanitizeEngineForClient,
  sanitizeEnginesForClient,
} from '../adapters/api-engine.js';
import { checkAllEngines, getCliAdapter, getEngineById, listEngines } from '../adapters/registry.js';
import type { DbHandle } from '../db/database.js';
import { type Access, digest, secret } from './access.js';

interface PeerShareRow {
  id: string;
  share_name: string;
  engine_id: string;
  token_hash: string;
  public_url: string;
  daily_run_limit: number;
  daily_token_limit: number;
  active: number;
  created_at: number;
  revoked_at: number | null;
}

interface InvitePayloadV1 {
  v: 1;
  url: string;
  token: string;
  name: string;
  engineType: string;
  defaultModel: string;
  models: string[];
}

export function ensurePeerTables(db: DbHandle): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS peer_agent_shares (
      id TEXT PRIMARY KEY,
      share_name TEXT NOT NULL,
      engine_id TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      public_url TEXT NOT NULL,
      daily_run_limit INTEGER NOT NULL DEFAULT 80,
      daily_token_limit INTEGER NOT NULL DEFAULT 1500000,
      active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      revoked_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS peer_agent_usage (
      id TEXT PRIMARY KEY,
      share_id TEXT NOT NULL,
      is_run INTEGER NOT NULL DEFAULT 1,
      tokens INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_peer_usage_share_time
      ON peer_agent_usage(share_id, created_at);
  `);
}

function extractBearerToken(req: IncomingMessage): string {
  const auth = req.headers.authorization;
  if (!auth) return '';
  return /^Bearer\s+(\S+)$/i.exec(auth)?.[1]?.trim() || '';
}

export function authenticatePeerShare(req: IncomingMessage, db: DbHandle): PeerShareRow | null {
  const token = extractBearerToken(req);
  if (!token) return null;
  const hash = digest(token);
  const row = db
    .prepare('SELECT * FROM peer_agent_shares WHERE token_hash = ? AND active = 1')
    .get(hash.toString('hex')) as PeerShareRow | undefined;
  if (!row) return null;
  const stored = Buffer.from(row.token_hash, 'hex');
  if (stored.length !== hash.length || !timingSafeEqual(hash, stored)) return null;
  return row;
}

export function isAuthenticatedPeerRequest(req: Request, db: DbHandle): boolean {
  if (req.path !== '/api/peer/info' && !req.path.startsWith('/api/peer/v1/')) {
    return false;
  }
  return authenticatePeerShare(req, db) !== null;
}

function getShareUsage24h(db: DbHandle, shareId: string): { runs: number; tokens: number } {
  const since = Date.now() - 86_400_000;
  const row = db
    .prepare(
      `SELECT
        COALESCE(SUM(is_run), 0) AS runs,
        COALESCE(SUM(tokens), 0) AS tokens
       FROM peer_agent_usage
       WHERE share_id = ? AND created_at >= ?`
    )
    .get(shareId, since) as { runs: number; tokens: number } | undefined;
  return {
    runs: Number(row?.runs || 0),
    tokens: Number(row?.tokens || 0),
  };
}

function detectNetworkCandidates(port: number): Array<{
  label: string;
  url: string;
  kind: 'tailscale' | 'lan' | 'local';
}> {
  const candidates: Array<{ label: string; url: string; kind: 'tailscale' | 'lan' | 'local' }> = [];
  const seen = new Set<string>();
  const nets = os.networkInterfaces();

  for (const [ifName, addrs] of Object.entries(nets)) {
    for (const addr of addrs || []) {
      if (addr.internal || addr.family !== 'IPv4') continue;
      const ip = addr.address;
      if (!ip || seen.has(ip)) continue;
      seen.add(ip);

      const octets = ip.split('.').map(Number);
      // Skip Clash / Surge / benchmark fake-IP TUN virtual interfaces (198.18.0.0/15) & link-local 169.254.x.x
      if (
        (octets[0] === 198 && (octets[1] === 18 || octets[1] === 19)) ||
        (octets[0] === 169 && octets[1] === 254)
      ) {
        continue;
      }
      const isTailscaleCgnat =
        octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
      if (isTailscaleCgnat || /tailscale/i.test(ifName)) {
        candidates.push({
          label: `Tailscale 组网直连 (${ip})`,
          url: `http://${ip}:${port}`,
          kind: 'tailscale',
        });
      } else {
        candidates.push({
          label: `局域网直连 (${ip})`,
          url: `http://${ip}:${port}`,
          kind: 'lan',
        });
      }
    }
  }

  candidates.sort((a, b) => {
    const rank = { tailscale: 0, lan: 1, local: 2 };
    return rank[a.kind] - rank[b.kind];
  });

  candidates.push({
    label: `本机测试 (127.0.0.1:${port})`,
    url: `http://127.0.0.1:${port}`,
    kind: 'local',
  });
  return candidates;
}

export function encodePeerInviteLink(payload: InvitePayloadV1): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `cove://agent/${encoded}`;
}

export function decodePeerInviteLink(raw: string): InvitePayloadV1 {
  const trimmed = raw.trim();
  let b64 = '';
  if (trimmed.startsWith('cove://agent/')) {
    b64 = trimmed.slice('cove://agent/'.length).trim();
  } else if (trimmed.startsWith('covestack://agent/')) {
    b64 = trimmed.slice('covestack://agent/'.length).trim();
  } else if (/^[A-Za-z0-9_-]{24,}$/.test(trimmed)) {
    b64 = trimmed;
  } else {
    try {
      const u = new URL(trimmed);
      b64 = (u.searchParams.get('invite') || u.pathname.split('/').pop() || '').trim();
    } catch {
      throw new Error('分享链接格式无法识别，请粘贴以 cove://agent/ 开头的完整链接');
    }
  }

  if (!b64) {
    throw new Error('分享链接缺少凭证内容，请重新复制完整链接');
  }

  let parsed: Partial<InvitePayloadV1>;
  try {
    parsed = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8')) as Partial<InvitePayloadV1>;
  } catch {
    throw new Error('分享链接解码失败，请确认链接未被截断');
  }

  if (!parsed || typeof parsed.url !== 'string' || typeof parsed.token !== 'string') {
    throw new Error('分享链接缺少远端地址或授权令牌');
  }
  const cleanUrl = parsed.url.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(cleanUrl)) {
    throw new Error('分享链接中的地址必须以 http:// 或 https:// 开头');
  }

  return {
    v: 1,
    url: cleanUrl,
    token: parsed.token.trim(),
    name: (parsed.name || '好友共享').trim(),
    engineType: (parsed.engineType || 'claude').trim(),
    defaultModel: (parsed.defaultModel || 'default').trim(),
    models:
      Array.isArray(parsed.models) && parsed.models.length > 0
        ? parsed.models.map((m) => String(m).trim()).filter(Boolean)
        : [(parsed.defaultModel || 'default').trim()],
  };
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && 'text' in part) {
          return String((part as { text?: unknown }).text || '');
        }
        return JSON.stringify(part);
      })
      .join('\n');
  }
  if (content === null || content === undefined) return '';
  return JSON.stringify(content);
}

function parseBridgeToolCalls(rawText: string): {
  cleanText: string;
  toolCalls: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
} {
  const tagRe = /<cove_tool_calls>\s*([\s\S]*?)\s*<\/cove_tool_calls>/i;
  const match = tagRe.exec(rawText);
  if (!match) {
    return { cleanText: rawText.trim(), toolCalls: [] };
  }

  let parsedList: Array<{ name?: unknown; arguments?: unknown }> = [];
  try {
    const rawJson = match[1].trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    const parsed = JSON.parse(rawJson);
    parsedList = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return { cleanText: rawText.trim(), toolCalls: [] };
  }

  const toolCalls = parsedList
    .filter((item) => item && typeof item.name === 'string' && item.name.trim())
    .map((item) => ({
      id: `call_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      type: 'function' as const,
      function: {
        name: String(item.name).trim(),
        arguments:
          typeof item.arguments === 'string'
            ? item.arguments
            : JSON.stringify(item.arguments ?? {}),
      },
    }));

  const cleanText = rawText.replace(tagRe, '').trim();
  return { cleanText, toolCalls };
}

function buildCliPeerPrompt(
  messages: Array<Record<string, unknown>>,
  tools: Array<Record<string, unknown>>
): { systemPrompt: string; userPrompt: string; isNewToolLoopStart: boolean } {
  const systemMessages = messages
    .filter((m) => m.role === 'system')
    .map((m) => extractTextFromContent(m.content))
    .filter(Boolean);

  const toolSpecs = tools
    .map((t) => {
      const fn = (t.function as Record<string, unknown> | undefined) || t;
      return {
        name: fn.name,
        description: fn.description,
        parameters: fn.parameters,
      };
    })
    .filter((t) => typeof t.name === 'string');

  const toolProtocolPrompt =
    toolSpecs.length > 0
      ? [
          '【远程好友 Agent 协同执行协议】',
          '你正在为远程好友的本地代码库提供推理与工具编排支持。你当前所处的沙箱目录为空，切勿尝试直接读写当前本机目录。',
          '当你需要查看或修改好友的代码库、搜索文件或运行测试命令时，请使用下列远程工具，并严格按以下 XML+JSON 格式输出工具调用（可一次调用多个工具）：',
          '<cove_tool_calls>',
          '[{"name":"read_file","arguments":{"path":"package.json"}}]',
          '</cove_tool_calls>',
          '当你已经获得足够的工具返回结果、无需继续调用工具时，请不要输出 <cove_tool_calls> 标签，直接给出清晰完整的最终回复。',
          `可用远程工具列表：\n${JSON.stringify(toolSpecs)}`,
        ].join('\n')
      : '';

  const systemPrompt = [...systemMessages, toolProtocolPrompt].filter(Boolean).join('\n\n');

  const nonSystem = messages.filter((m) => m.role !== 'system');
  const lastMsgRole = String(nonSystem[nonSystem.length - 1]?.role || 'user');
  const isNewUserTurn = lastMsgRole === 'user';

  const formattedTurns = nonSystem.map((m) => {
    const role = String(m.role || 'user');
    if (role === 'user') {
      return `[用户]\n${extractTextFromContent(m.content)}`;
    }
    if (role === 'assistant') {
      const text = extractTextFromContent(m.content);
      const tcs = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      const tcPart =
        tcs.length > 0
          ? `\n<cove_tool_calls>${JSON.stringify(
              tcs.map((tc: Record<string, unknown>) => {
                const fn = (tc.function as Record<string, unknown>) || {};
                let args: unknown = fn.arguments;
                if (typeof args === 'string') {
                  try {
                    args = JSON.parse(args);
                  } catch {
                    // keep string
                  }
                }
                return { name: fn.name, arguments: args };
              })
            )}</cove_tool_calls>`
          : '';
      return `[助手]\n${text}${tcPart}`.trim();
    }
    if (role === 'tool') {
      return `[工具执行结果 (${String(m.tool_call_id || 'tool')})]\n${extractTextFromContent(m.content)}`;
    }
    return `[${role}]\n${extractTextFromContent(m.content)}`;
  });

  return {
    systemPrompt,
    userPrompt: formattedTurns.join('\n\n'),
    isNewToolLoopStart: isNewUserTurn,
  };
}

async function forwardApiEngineCompletion(
  engine: EngineConfig,
  reqBody: {
    model?: string;
    messages: Array<Record<string, unknown>>;
    tools?: Array<Record<string, unknown>>;
    max_tokens?: number;
  }
): Promise<{ status: number; payload: Record<string, unknown>; usedTokens: number }> {
  const conn = resolveApiConnection(engine);
  const chosenModel = reqBody.model || engine.defaultModel || 'default';
  if (!conn.baseUrl) {
    return {
      status: 500,
      payload: { error: { message: '共享 API 引擎缺少 Base URL' } },
      usedTokens: 0,
    };
  }

  if (conn.apiFormat === 'openai') {
    const clean = conn.baseUrl.replace(/\/+$/, '');
    const endpoint = clean.endsWith('/chat/completions')
      ? clean
      : /\/v\d+(?:beta)?(?:\/openai)?$/i.test(clean)
        ? `${clean}/chat/completions`
        : `${clean}/v1/chat/completions`;

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (conn.apiKey) headers.Authorization = `Bearer ${conn.apiKey}`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: chosenModel,
        messages: reqBody.messages,
        ...(reqBody.tools?.length ? { tools: reqBody.tools } : {}),
        ...(reqBody.max_tokens ? { max_tokens: reqBody.max_tokens } : {}),
      }),
    });
    const raw = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      parsed = { error: { message: raw.slice(0, 280) } };
    }
    const usage = (parsed.usage as { prompt_tokens?: number; completion_tokens?: number }) || {};
    return {
      status: res.status,
      payload: parsed,
      usedTokens: (usage.prompt_tokens || 0) + (usage.completion_tokens || 0),
    };
  }

  // Convert OpenAI wire request -> Anthropic /v1/messages -> OpenAI wire response
  const clean = conn.baseUrl.replace(/\/+$/, '');
  const endpoint =
    clean.endsWith('/v1/messages') || clean.endsWith('/messages')
      ? clean
      : clean.endsWith('/v1')
        ? `${clean}/messages`
        : `${clean}/v1/messages`;

  const systemParts = reqBody.messages
    .filter((m) => m.role === 'system')
    .map((m) => extractTextFromContent(m.content))
    .filter(Boolean);

  const anthropicMessages: Array<Record<string, unknown>> = [];
  for (const m of reqBody.messages) {
    if (m.role === 'system') continue;
    if (m.role === 'user') {
      anthropicMessages.push({ role: 'user', content: extractTextFromContent(m.content) || '...' });
    } else if (m.role === 'assistant') {
      const blocks: Array<Record<string, unknown>> = [];
      const text = extractTextFromContent(m.content);
      if (text) blocks.push({ type: 'text', text });
      const tcs = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      for (const tc of tcs) {
        const fn = ((tc as Record<string, unknown>).function as Record<string, unknown>) || {};
        let inputObj: Record<string, unknown> = {};
        try {
          inputObj = JSON.parse(String(fn.arguments || '{}')) as Record<string, unknown>;
        } catch {
          inputObj = {};
        }
        blocks.push({
          type: 'tool_use',
          id: String((tc as Record<string, unknown>).id || `toolu_${randomUUID().slice(0, 12)}`),
          name: String(fn.name || 'tool'),
          input: inputObj,
        });
      }
      if (blocks.length > 0) {
        anthropicMessages.push({ role: 'assistant', content: blocks });
      }
    } else if (m.role === 'tool') {
      const trBlock = {
        type: 'tool_result',
        tool_use_id: String(m.tool_call_id || ''),
        content: extractTextFromContent(m.content),
      };
      const prev = anthropicMessages[anthropicMessages.length - 1];
      if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
        (prev.content as Array<Record<string, unknown>>).push(trBlock);
      } else {
        anthropicMessages.push({ role: 'user', content: [trBlock] });
      }
    }
  }

  const anthropicTools = (reqBody.tools || [])
    .map((t) => {
      const fn = (t.function as Record<string, unknown> | undefined) || t;
      return {
        name: fn.name,
        description: fn.description || '',
        input_schema: fn.parameters || { type: 'object', properties: {} },
      };
    })
    .filter((t) => typeof t.name === 'string');

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01',
  };
  if (conn.apiKey) {
    headers['x-api-key'] = conn.apiKey;
    headers.Authorization = `Bearer ${conn.apiKey}`;
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: chosenModel,
      max_tokens: reqBody.max_tokens || 8192,
      ...(systemParts.length > 0 ? { system: systemParts.join('\n\n') } : {}),
      ...(anthropicTools.length > 0 ? { tools: anthropicTools } : {}),
      messages:
        anthropicMessages.length > 0 ? anthropicMessages : [{ role: 'user', content: 'OK' }],
    }),
  });
  const raw = await res.text();
  if (!res.ok) {
    return {
      status: res.status,
      payload: { error: { message: raw.slice(0, 280) } },
      usedTokens: 0,
    };
  }

  const data = JSON.parse(raw) as {
    content?: Array<{
      type: string;
      text?: string;
      id?: string;
      name?: string;
      input?: Record<string, unknown>;
    }>;
    usage?: { input_tokens?: number; output_tokens?: number };
  };
  const blocks = Array.isArray(data.content) ? data.content : [];
  const textContent = blocks
    .filter((b) => b.type === 'text' && b.text)
    .map((b) => b.text)
    .join('\n');
  const toolCalls = blocks
    .filter((b) => b.type === 'tool_use' && b.name)
    .map((b) => ({
      id: b.id || `call_${randomUUID().slice(0, 12)}`,
      type: 'function' as const,
      function: {
        name: b.name!,
        arguments: JSON.stringify(b.input || {}),
      },
    }));

  const promptTokens = data.usage?.input_tokens || 0;
  const completionTokens = data.usage?.output_tokens || 0;
  return {
    status: 200,
    usedTokens: promptTokens + completionTokens,
    payload: {
      id: `chatcmpl-${randomUUID().slice(0, 12)}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: chosenModel,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: textContent || (toolCalls.length > 0 ? null : ''),
            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          },
          finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    },
  };
}

function shellQuote(val: string): string {
  return `"${val.replace(/(["\\$`])/g, '\\$1')}"`;
}

export function mountPeerAndProfileRoutes(options: {
  localWorker: LocalWorkerNode;
  app: Express;
  db: DbHandle;
  access: Access;
  dataDir: string;
  broadcast: (event: ServerWsEvent) => void;
}): void {
  const { app, db, access, dataDir, broadcast } = options;
  ensurePeerTables(db);

  // 1. Create an isolated local CLI subscription profile clone (multi-account CLI support)
  app.post('/api/engines/cli-profile', async (req, res) => {
    const actor = access.actor(req);
    if (!actor || actor.kind !== 'owner') {
      return res.status(403).json({ error: '仅工作区管理员可新建本机订阅账号分身' });
    }
    const parsed = CreateCliProfileSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.message });
    }

    const { type, name } = parsed.data;
    const baseEngine = getEngineById(db, type);
    const baseId = `${type}-profile`;
    let suffix = 2;
    let engineId = `${baseId}-${suffix}`;
    while (getEngineById(db, engineId)) {
      suffix += 1;
      engineId = `${baseId}-${suffix}`;
    }

    const profilesRoot = path.join(dataDir, 'cli-profiles');
    const profileDir = path.join(profilesRoot, engineId);
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });

    const binaryPath =
      baseEngine?.binaryPath ||
      (type === 'claude' ? 'claude' : type === 'codex' ? 'codex' : 'agy');
    const binCmd = path.basename(binaryPath) || type;

    let envVars: Record<string, string> = {
      COVE_PROFILE_DIR: profileDir,
    };
    let loginCommand = '';

    if (type === 'claude') {
      loginCommand = `CLAUDE_CONFIG_DIR=${shellQuote(profileDir)} ${binCmd} auth login`;
      envVars = {
        ...envVars,
        CLAUDE_CONFIG_DIR: profileDir,
        COVE_LOGIN_CMD: loginCommand,
      };
    } else if (type === 'codex') {
      loginCommand = `CODEX_HOME=${shellQuote(profileDir)} ${binCmd} login`;
      envVars = {
        ...envVars,
        CODEX_HOME: profileDir,
        COVE_LOGIN_CMD: loginCommand,
      };
    } else {
      const xdgDir = path.join(profileDir, 'xdg');
      fs.mkdirSync(xdgDir, { recursive: true, mode: 0o700 });
      loginCommand = `HOME=${shellQuote(profileDir)} XDG_CONFIG_HOME=${shellQuote(xdgDir)} ${binCmd} login`;
      envVars = {
        ...envVars,
        GEMINI_CLI_HOME: profileDir,
        XDG_CONFIG_HOME: xdgDir,
        COVE_LOGIN_CMD: loginCommand,
      };
    }

    const defaultModel =
      baseEngine?.defaultModel ||
      (type === 'claude'
        ? 'claude-sonnet-4-6'
        : type === 'codex'
          ? 'gpt-5.4'
          : 'gemini-2.5-pro');
    const availableModels =
      baseEngine && baseEngine.availableModels.length > 0
        ? baseEngine.availableModels
        : [defaultModel];
    const availableEfforts =
      baseEngine && baseEngine.availableEfforts.length > 0
        ? baseEngine.availableEfforts
        : ['low', 'medium', 'high'];

    db.prepare(
      `INSERT INTO engines (
        id, name, type, binary_path, default_model, default_effort,
        available_models, available_efforts, args_template, env_vars,
        health_status, health_message, fix_hint, window_3h_limit_tokens, window_7d_limit_tokens
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'signedout', '独立订阅分身已创建，待登录新账号', ?, ?, ?)`
    ).run(
      engineId,
      name.trim(),
      type,
      binaryPath,
      defaultModel,
      baseEngine?.defaultEffort || 'high',
      JSON.stringify(availableModels),
      JSON.stringify(availableEfforts),
      JSON.stringify(envVars),
      `在终端运行：${loginCommand}`,
      baseEngine?.window3hLimitTokens || 450_000,
      baseEngine?.window7dLimitTokens || 4_000_000
    );

    const engines = await checkAllEngines(db, broadcast);
    const created = getEngineById(db, engineId);
    res.status(201).json({
      ok: true,
      engine: created ? sanitizeEngineForClient(created) : null,
      profileDir,
      loginCommand,
      engines: sanitizeEnginesForClient(engines),
    });
  });

  // 2. Network hints for generating a 1-click Friend Agent Invite Link
  app.get('/api/peer/network-hints', (req, res) => {
    const actor = access.actor(req);
    if (!actor || actor.kind !== 'owner') {
      return res.status(403).json({ error: '仅管理员可查看分享网络地址' });
    }
    const hostHeader = req.headers.host || '127.0.0.1:4321';
    const portMatch = /:(\d+)$/.exec(hostHeader);
    const port = portMatch ? Number(portMatch[1]) : Number(process.env.COVE_PORT || 4321);
    const hostEnv = (process.env.COVE_HOST || '127.0.0.1').trim();
    const hostBoundAll = hostEnv === '0.0.0.0' || hostEnv === '::';
    res.json({
      port,
      hostBoundAll,
      candidates: detectNetworkCandidates(port),
    });
  });

  // 3. Create a 1-link Friend Agent Share Invite (cove://agent/...)
  app.post('/api/peer/create-invite', (req, res) => {
    const actor = access.actor(req);
    if (!actor || actor.kind !== 'owner') {
      return res.status(403).json({ error: '仅管理员可生成好友 Agent 分享链接' });
    }
    const parsed = CreatePeerInviteSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.message });
    }

    const d = parsed.data;
    const engine = getEngineById(db, d.engineId);
    if (!engine) {
      return res.status(404).json({ error: '未找到要分享的引擎' });
    }

    const hostHeader = req.headers.host || '127.0.0.1:4321';
    const portMatch = /:(\d+)$/.exec(hostHeader);
    const port = portMatch ? Number(portMatch[1]) : Number(process.env.COVE_PORT || 4321);
    const candidates = detectNetworkCandidates(port);
    const chosenUrl = (d.publicUrl?.trim() || candidates[0]?.url || `http://127.0.0.1:${port}`).replace(
      /\/+$/,
      ''
    );
    if (!/^https?:\/\//i.test(chosenUrl)) {
      return res.status(400).json({ error: '可达访问地址需以 http:// 或 https:// 开头' });
    }

    const shareName = (d.alias?.trim() || '好友共享').slice(0, 80);
    const rawToken = `cove_peer_${secret()}`;
    const tokenHash = digest(rawToken).toString('hex');
    const shareId = `share-${randomUUID().slice(0, 12)}`;
    const now = Date.now();

    db.prepare(
      `INSERT INTO peer_agent_shares (
        id, share_name, engine_id, token_hash, public_url,
        daily_run_limit, daily_token_limit, active, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`
    ).run(
      shareId,
      shareName,
      engine.id,
      tokenHash,
      chosenUrl,
      d.dailyRunLimit,
      d.dailyTokenLimit,
      now
    );

    const models =
      engine.availableModels.length > 0
        ? engine.availableModels
        : [engine.defaultModel || 'default'];
    const inviteLink = encodePeerInviteLink({
      v: 1,
      url: chosenUrl,
      token: rawToken,
      name: shareName,
      engineType: engine.type,
      defaultModel: engine.defaultModel || models[0] || 'default',
      models,
    });

    res.status(201).json({
      ok: true,
      inviteLink,
      shareName,
      publicUrl: chosenUrl,
      memberId: shareId,
      engineId: engine.id,
      dailyRunLimit: d.dailyRunLimit,
      dailyTokenLimit: d.dailyTokenLimit,
    });
  });

  // 4. Peer Info Endpoint (called remotely when friend pastes cove://agent/... link)
  app.get('/api/peer/info', async (req, res) => {
    const share = authenticatePeerShare(req, db);
    if (!share) {
      return res.status(401).json({ error: '分享链接凭证无效或已被撤销' });
    }
    const engine = getEngineById(db, share.engine_id);
    if (!engine) {
      return res.status(404).json({ error: '好友分享的底层引擎已被移除' });
    }

    const adapter = getCliAdapter(engine.type);
    const health = await adapter.checkHealth(engine);
    const usage = getShareUsage24h(db, share.id);
    const models =
      engine.availableModels.length > 0
        ? engine.availableModels
        : [engine.defaultModel || 'default'];

    res.json({
      ok: health.status === 'ok',
      shareId: share.id,
      shareName: share.share_name,
      engineType: engine.type,
      defaultModel: engine.defaultModel || models[0] || 'default',
      availableModels: models,
      healthStatus: health.status,
      healthMessage: health.message,
      remainingRuns24h: Math.max(0, share.daily_run_limit - usage.runs),
      remainingTokens24h: Math.max(0, share.daily_token_limit - usage.tokens),
    });
  });

  // 5. Peer OpenAI-Compatible Chat & Tool-Call Bridge Endpoint
  app.post('/api/peer/v1/chat/completions', async (req, res) => {
    const share = authenticatePeerShare(req, db);
    if (!share) {
      return res.status(401).json({ error: { message: '分享链接凭证无效或已被撤销' } });
    }
    const engine = getEngineById(db, share.engine_id);
    if (!engine) {
      return res.status(404).json({ error: { message: '好友分享的底层引擎不存在' } });
    }

    const body = (req.body || {}) as {
      model?: string;
      messages?: Array<Record<string, unknown>>;
      tools?: Array<Record<string, unknown>>;
      max_tokens?: number;
    };
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const tools = Array.isArray(body.tools) ? body.tools : [];
    const chosenModel = body.model || engine.defaultModel || 'default';

    // Fast health probe short-circuit (zero subscription quota spent on connectivity checks)
    const isHealthProbe =
      (body.max_tokens || 0) <= 16 &&
      tools.length === 0 &&
      messages.length === 1 &&
      /Reply with OK/i.test(extractTextFromContent(messages[0]?.content));

    if (isHealthProbe) {
      const adapter = getCliAdapter(engine.type);
      const health = await adapter.checkHealth(engine);
      if (health.status !== 'ok') {
        return res.status(503).json({
          error: { message: `好友端引擎暂不可用: ${health.message}` },
        });
      }
      return res.json({
        id: `chatcmpl-probe-${Date.now()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: chosenModel,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'OK' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    }

    const usage24h = getShareUsage24h(db, share.id);
    const { systemPrompt, userPrompt, isNewToolLoopStart } = buildCliPeerPrompt(messages, tools);

    if (isNewToolLoopStart && usage24h.runs >= share.daily_run_limit) {
      return res.status(429).json({
        error: { message: `已达好友设定的 24 小时共享调用上限 (${share.daily_run_limit} 次)` },
      });
    }
    if (usage24h.tokens >= share.daily_token_limit) {
      return res.status(429).json({
        error: { message: `已达好友设定的 24 小时共享 Token 上限 (${share.daily_token_limit})` },
      });
    }

    try {
      if (engine.type === 'api') {
        const forwarded = await forwardApiEngineCompletion(engine, {
          model: chosenModel,
          messages,
          tools,
          max_tokens: body.max_tokens,
        });
        if (forwarded.status >= 200 && forwarded.status < 300) {
          db.prepare(
            `INSERT INTO peer_agent_usage (id, share_id, is_run, tokens, created_at)
             VALUES (?, ?, ?, ?, ?)`
          ).run(
            randomUUID(),
            share.id,
            isNewToolLoopStart ? 1 : 0,
            Math.max(1, forwarded.usedTokens),
            Date.now()
          );
        }
        return res.status(forwarded.status).json(forwarded.payload);
      }

      // Subscription CLI engine (Claude Code / Codex / Gemini / Generic / Mock)
      const sandboxDir = path.join(os.tmpdir(), 'coveworker-peer-sandbox');
      fs.mkdirSync(sandboxDir, { recursive: true });

      let inputTokens = 0;
      let outputTokens = 0;
      const rawOutput = await options.localWorker.runGuestAdapter({
        engine,
        cwd: sandboxDir,
        prompt: userPrompt || '你好',
        systemPrompt,
        model: chosenModel,
        effort: engine.defaultEffort || 'medium',
        permission: 'read_only',
        permissionPreset: 'read_only',
        onEvent: (ev) => {
          if (ev.type === 'usage') {
            inputTokens += ev.inputTokens || 0;
            outputTokens += ev.outputTokens || 0;
          }
        },
      });

      const { cleanText, toolCalls } = parseBridgeToolCalls(rawOutput);
      const estPromptTokens = inputTokens || Math.max(12, Math.ceil(userPrompt.length / 4));
      const estCompletionTokens =
        outputTokens || Math.max(8, Math.ceil((rawOutput || '').length / 4));

      db.prepare(
        `INSERT INTO peer_agent_usage (id, share_id, is_run, tokens, created_at)
         VALUES (?, ?, ?, ?, ?)`
      ).run(
        randomUUID(),
        share.id,
        isNewToolLoopStart ? 1 : 0,
        estPromptTokens + estCompletionTokens,
        Date.now()
      );

      return res.json({
        id: `chatcmpl-peer-${randomUUID().slice(0, 12)}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: chosenModel,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: cleanText || (toolCalls.length > 0 ? null : ''),
              ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
            },
            finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
          },
        ],
        usage: {
          prompt_tokens: estPromptTokens,
          completion_tokens: estCompletionTokens,
          total_tokens: estPromptTokens + estCompletionTokens,
        },
      });
    } catch (err) {
      return res.status(500).json({
        error: {
          message: err instanceof Error ? err.message : '好友共享 Agent 执行异常',
        },
      });
    }
  });

  // 6. Paste 1-Link to Import Friend's Shared Agent into Local Engine Pool
  app.post('/api/engines/connect-invite', async (req: Request, res: Response) => {
    const actor = access.actor(req);
    if (!actor || actor.kind !== 'owner') {
      return res.status(403).json({ error: '仅管理员可添加好友分享的 Agent 链接' });
    }
    const parsed = ConnectPeerInviteSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.message });
    }

    let decoded: InvitePayloadV1;
    try {
      decoded = decodePeerInviteLink(parsed.data.inviteLink);
    } catch (err) {
      return res.status(400).json({
        error: err instanceof Error ? err.message : '无效的好友分享链接',
      });
    }

    const started = Date.now();
    const infoUrl = `${decoded.url}/api/peer/info`;
    let remoteInfo: {
      ok?: boolean;
      shareName?: string;
      engineType?: string;
      defaultModel?: string;
      availableModels?: string[];
      healthStatus?: string;
      healthMessage?: string;
      remainingRuns24h?: number;
      error?: string;
    };

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12_000);
      try {
        const probeRes = await fetch(infoUrl, {
          method: 'GET',
          headers: { Authorization: `Bearer ${decoded.token}` },
          signal: controller.signal,
        });
        const text = await probeRes.text();
        try {
          remoteInfo = JSON.parse(text) as typeof remoteInfo;
        } catch {
          remoteInfo = { error: text.slice(0, 200) };
        }
        if (!probeRes.ok) {
          return res.status(400).json({
            error:
              remoteInfo.error ||
              `连接好友节点失败 (HTTP ${probeRes.status})，请确认好友电脑在线且开启了共享访问`,
          });
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return res.status(400).json({
        error: `无法连上好友分享地址 (${decoded.url})：${
          err instanceof Error ? err.message : '网络不可达'
        }。若双方不在同一 Wi-Fi，建议开启 Tailscale 或填写公网隧道地址`,
      });
    }

    const latencyMs = Date.now() - started;
    const displayName = (
      parsed.data.alias?.trim() ||
      remoteInfo.shareName ||
      decoded.name ||
      '好友共享'
    ).slice(0, 80);
    const models =
      remoteInfo.availableModels && remoteInfo.availableModels.length > 0
        ? remoteInfo.availableModels
        : decoded.models;
    const defaultModel = remoteInfo.defaultModel || decoded.defaultModel || models[0] || 'default';
    const peerBaseUrl = `${decoded.url}/api/peer/v1`;

    const existingPeer = listEngines(db).find(
      (e) =>
        e.type === 'api' &&
        e.envVars?.COVE_PEER_AGENT === '1' &&
        e.envVars?.COVE_API_KEY === decoded.token
    );

    let engineId = existingPeer?.id || '';
    if (!engineId) {
      const baseId = `peer-${(remoteInfo.engineType || decoded.engineType || 'agent')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')}`;
      engineId = baseId;
      let suffix = 2;
      while (getEngineById(db, engineId)) {
        engineId = `${baseId}-${suffix++}`;
      }
    }

    const envVars: Record<string, string> = {
      COVE_API_FORMAT: 'openai',
      COVE_API_BASE_URL: peerBaseUrl,
      COVE_API_KEY: decoded.token,
      COVE_PEER_AGENT: '1',
      COVE_PEER_HOST: decoded.url,
      COVE_PEER_ENGINE_TYPE: remoteInfo.engineType || decoded.engineType || 'claude',
    };

    const quotaHint =
      remoteInfo.remainingRuns24h !== undefined ? ` · 今日余 ${remoteInfo.remainingRuns24h} 次` : '';
    const healthStatus = remoteInfo.ok === false ? 'broken' : 'ok';
    const healthMsg =
      remoteInfo.ok === false
        ? `好友端引擎待就绪: ${remoteInfo.healthMessage || '请提醒好友检查登录态'}`
        : `好友共享已连通 (${latencyMs}ms)${quotaHint}`;

    if (existingPeer) {
      db.prepare(
        `UPDATE engines SET
          name = ?, binary_path = ?, default_model = ?, available_models = ?,
          args_template = 'openai', env_vars = ?, health_status = ?, health_message = ?, fix_hint = NULL
         WHERE id = ?`
      ).run(
        displayName,
        peerBaseUrl,
        defaultModel,
        JSON.stringify(models),
        JSON.stringify(envVars),
        healthStatus,
        healthMsg,
        engineId
      );
    } else {
      db.prepare(
        `INSERT INTO engines (
          id, name, type, binary_path, default_model, default_effort,
          available_models, available_efforts, args_template, env_vars,
          health_status, health_message, window_3h_limit_tokens, window_7d_limit_tokens
        ) VALUES (?, ?, 'api', ?, ?, 'medium', ?, ?, 'openai', ?, ?, ?, 1000000, 10000000)`
      ).run(
        engineId,
        displayName,
        peerBaseUrl,
        defaultModel,
        JSON.stringify(models),
        JSON.stringify(['low', 'medium', 'high']),
        JSON.stringify(envVars),
        healthStatus,
        healthMsg
      );
    }

    const updatedEngines = listEngines(db);
    broadcast({
      type: 'engine:health',
      payload: { engines: sanitizeEnginesForClient(updatedEngines) },
    });
    const saved = getEngineById(db, engineId)!;
    res.status(201).json({
      ok: true,
      engine: sanitizeEngineForClient(saved),
      latencyMs,
      message: `${displayName} 已添加，可直接在对话模型下拉框中选用`,
      engines: sanitizeEnginesForClient(updatedEngines),
    });
  });
}
