import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ApiWireFormat } from '@coveworker/shared';
import { detectRateLimitMessage, type AdapterRunOptions } from './base.js';
import { buildAnthropicEndpoint, buildOpenAiEndpoint, type ResolvedApiConnection } from './api-connection.js';
import { buildCodingTools, executeCodingTool } from './api-workspace-tools.js';
import { resolveModelProfile } from './model-capabilities.js';

const SESSION_DIR = path.join(os.tmpdir(), 'coveworker-api-sessions');
const MAX_TOOL_TURNS = 20;

// Cache only provider parameter rejections. Transient/auth/rate-limit errors never change the profile.
const effortOverrides = new Map<string, { expires: number; effort?: string }>();

interface StoredConversation {
  apiFormat: ApiWireFormat;
  messages: unknown[];
}

function loadSessionHistory(sessionId: string | null | undefined, apiFormat: ApiWireFormat): unknown[] {
  if (!sessionId || !sessionId.startsWith('cove-api-')) return [];
  const file = path.join(SESSION_DIR, `${sessionId.replace(/[^a-zA-Z0-9_-]/g, '')}.json`);
  try {
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as StoredConversation;
    if (parsed.apiFormat !== apiFormat || !Array.isArray(parsed.messages)) return [];
    return parsed.messages.slice(-24);
  } catch {
    return [];
  }
}

function saveSessionHistory(sessionId: string, apiFormat: ApiWireFormat, messages: unknown[]): void {
  try {
    fs.mkdirSync(SESSION_DIR, { recursive: true });
    const file = path.join(SESSION_DIR, `${sessionId.replace(/[^a-zA-Z0-9_-]/g, '')}.json`);
    fs.writeFileSync(
      file,
      JSON.stringify({ apiFormat, messages: messages.slice(-30) }),
      { mode: 0o600 }
    );
  } catch {
    // non-fatal cache write failure
  }
}

type Message = Record<string, unknown>;
type ToolCall = { id: string; name: string; input: Record<string, unknown> };
interface Reply {
  assistant: Message;
  calls: ToolCall[];
  text: string[];
  thinking?: string;
  inputTokens: number;
  outputTokens: number;
}

interface AnthropicReply {
  content?: { type: string; text?: string; thinking?: string; id?: string; name?: string; input?: Record<string, unknown> }[];
  usage?: { input_tokens?: number; cache_creation_input_tokens?: number; output_tokens?: number };
}

function readAnthropic(data: AnthropicReply): Reply {
  const blocks = data.content ?? [];
  return {
    assistant: { role: 'assistant', content: blocks },
    calls: blocks.flatMap(b => b.type === 'tool_use' && b.id && b.name
      ? [{ id: b.id, name: b.name, input: b.input ?? {} }] : []),
    text: blocks.flatMap(b => b.type === 'text' && b.text ? [b.text] : []),
    thinking: blocks.find(b => b.type === 'thinking')?.thinking,
    inputTokens: (data.usage?.input_tokens ?? 0) + (data.usage?.cache_creation_input_tokens ?? 0),
    outputTokens: data.usage?.output_tokens ?? 0,
  };
}

interface OpenAiReply {
  choices?: { message?: {
    content?: string | null;
    reasoning_content?: string;
    tool_calls?: { id: string; function: { name: string; arguments: string } }[];
  } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

function readOpenAi(data: OpenAiReply): Reply {
  const message = data.choices?.[0]?.message;
  if (!message) throw new Error('API 返回结果缺少 choices[0].message');
  return {
    assistant: { role: 'assistant', content: message.content ?? null, ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {}) },
    calls: (message.tool_calls ?? []).map(call => {
      let input = {};
      try { input = JSON.parse(call.function.arguments) ?? {}; } catch { /* malformed arguments */ }
      return { id: call.id, name: call.function.name, input };
    }),
    thinking: message.reasoning_content,
    text: message.content ? [message.content] : [],
    inputTokens: data.usage?.prompt_tokens ?? 0,
    outputTokens: data.usage?.completion_tokens ?? 0,
  };
}

export async function runHttpFallback(conn: ResolvedApiConnection, model: string, options: AdapterRunOptions): Promise<string> {
  const anthropic = conn.apiFormat === 'anthropic';
  const endpoint = anthropic ? buildAnthropicEndpoint(conn.baseUrl) : buildOpenAiEndpoint(conn.baseUrl);
  const canWrite = options.permission !== 'read_only' && options.permissionPreset !== 'read_only';
  const tools = buildCodingTools(canWrite, {
    mcpHttpUrl: options.mcpHttpUrl,
    canOrchestrate: options.allowMcpOrchestration,
  }).map(t => anthropic
    ? { name: t.name, description: t.description, input_schema: t.parameters }
    : { type: 'function', function: t });
  const system = [options.systemPrompt || 'You are a senior software engineering agent working inside a repository.',
    'Workspace root: ' + options.cwd,
    canWrite ? 'Inspect relevant files before editing and verify changes.' : 'You are running in READ-ONLY mode.',
  ].join('\n\n');
  const sessionId = options.resumeSessionId?.startsWith('cove-api-') ? options.resumeSessionId : 'cove-api-' + randomUUID();
  options.onEvent({ type: 'session_id', sessionId });
  const messages = (loadSessionHistory(sessionId, conn.apiFormat) as Message[]).filter(m => m.role !== 'system');
  messages.push({ role: 'user', content: options.prompt });

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (anthropic) headers['anthropic-version'] = '2023-06-01';
  if (conn.apiKey) {
    headers.Authorization = 'Bearer ' + conn.apiKey;
    if (anthropic) headers['x-api-key'] = conn.apiKey;
  }
  const profile = resolveModelProfile(options.engine, model, options.effort, conn.apiFormat);
  const key = JSON.stringify([options.engine.id, endpoint, conn.apiFormat, model, profile.effort]);
  const cached = effortOverrides.get(key);
  let effort = cached && cached.expires > Date.now() ? cached.effort : profile.effort;
  const send = () => {
    const budget =
      effort === 'low'
        ? 2048
        : effort === 'medium'
          ? 6144
          : effort === 'high'
            ? 16000
            : effort === 'xhigh'
              ? 24576
              : 31999;
    const params = anthropic ? {
      system, messages, max_tokens: effort ? Math.max(16384, budget + 8192) : 8192,
      ...(effort ? { thinking: { type: 'enabled', budget_tokens: budget } } : {}),
    } : {
      messages: [{ role: 'system', content: system }, ...messages],
      ...(effort ? { reasoning_effort: effort } : {}),
    };
    return fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ model, tools, ...params }), signal: options.abortSignal });
  };

  const text: string[] = [];
  for (let turn = 0; turn < MAX_TOOL_TURNS; turn++) {
    options.abortSignal?.throwIfAborted();
    let response = await send();
    let raw = await response.text();
    const unsupported = anthropic ? /thinking|budget_tokens|max_tokens/i : /reasoning/i;
    while (effort && [400, 422].includes(response.status) && unsupported.test(raw)) {
      effort = !anthropic && effort === 'xhigh' ? 'high' : undefined;
      response = await send();
      raw = await response.text();
    }
    if (!response.ok) {
      const limit = detectRateLimitMessage(response.status + ' ' + raw);
      if (response.status === 429 || limit.matched) {
        options.onEvent({ type: 'rate_limit', message: raw.slice(0, 240), cooldownMs: limit.cooldownMs || 300_000 });
      }
      throw new Error(conn.apiFormat + ' API HTTP ' + response.status + ': ' + raw.slice(0, 320));
    }
    if (effort !== profile.effort && (!cached || cached.expires <= Date.now() || cached.effort !== effort)) {
      if (effortOverrides.size >= 256) effortOverrides.delete(effortOverrides.keys().next().value!);
      effortOverrides.set(key, { effort, expires: Date.now() + 300_000 });
    }
    const parsed = JSON.parse(raw);
    const reply = anthropic ? readAnthropic(parsed) : readOpenAi(parsed);
    messages.push(reply.assistant);
    options.onEvent({ type: 'usage', inputTokens: reply.inputTokens, outputTokens: reply.outputTokens });
    if (reply.thinking) options.onEvent({ type: 'trace_step', kind: 'thinking', label: '思考过程', detail: reply.thinking.slice(0, 400) });
    for (const delta of reply.text) {
      text.push(delta);
      options.onEvent({ type: 'text_delta', delta });
    }
    if (!reply.calls.length) break;
    const results: Message[] = [];
    for (const call of reply.calls) {
      options.abortSignal?.throwIfAborted();
      const detail = String(call.input.path || call.input.command || call.input.pattern || JSON.stringify(call.input));
      options.onEvent({ type: 'trace_step', kind: 'tool', label: call.name, detail: detail.slice(0, 160) });
      const output = await executeCodingTool(
        options.cwd,
        canWrite,
        call.name,
        call.input,
        options.abortSignal,
        options.mcpHttpUrl
      );
      options.onEvent({ type: 'tool_output', toolName: call.name, rawOutput: output });
      if (anthropic) results.push({ type: 'tool_result', tool_use_id: call.id, content: output });
      else messages.push({ role: 'tool', tool_call_id: call.id, content: output });
    }
    if (anthropic) messages.push({ role: 'user', content: results });
    if (turn === MAX_TOOL_TURNS - 1 && !text.length) text.push('已达单轮最大工具调用步数。');
  }
  saveSessionHistory(sessionId, conn.apiFormat, messages);
  const finalText = text.join('\n');
  options.onEvent({ type: 'done', finalText });
  return finalText;
}
