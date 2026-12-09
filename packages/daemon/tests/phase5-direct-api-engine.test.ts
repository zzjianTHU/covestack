import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDaemonRuntime, type DaemonRuntime } from '../src/api/server.js';

const projectId = 'proj-coveworker';
const project = `/api/projects/${projectId}`;

describe('Phase 5: Direct API Coding Engine (Anthropic & OpenAI-Compatible)', () => {
  let root: string;
  let repo: string;
  let base: string;
  let apiServerUrl: string;
  let ownerKey: string;
  let runtime: DaemonRuntime;
  let mockLlmServer: http.Server;
  let receivedHeaders: Array<Record<string, string | string[] | undefined>> = [];

  async function apiCall(
    urlPath: string,
    token: string,
    body?: unknown,
    method = body === undefined ? 'GET' : 'POST'
  ) {
    const res = await fetch(base + urlPath, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const raw = await res.text();
    let parsed: any = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      parsed = { raw };
    }
    return { status: res.status, json: parsed };
  }

  beforeEach(async () => {
    receivedHeaders = [];
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cove-direct-api-'));
    repo = path.join(root, 'repo');
    fs.mkdirSync(repo, { recursive: true });

    execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'dev@covestack.local'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Cove Dev'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const version = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });

    // Start local mock Anthropic (/v1/messages) & OpenAI (/v1/chat/completions) server
    mockLlmServer = http.createServer((req, res) => {
      receivedHeaders.push(req.headers);
      let rawBody = '';
      req.on('data', (chunk) => {
        rawBody += chunk.toString('utf8');
      });
      req.on('end', () => {
        if (req.method === 'GET' && req.url === '/v1/models') {
          if (req.headers.authorization === 'Bearer sk-oa-test-secret-7766') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                data: [
                  { id: 'text-embedding-3-small' },
                  { id: 'gpt-4o-mini' },
                  { id: 'gpt-5.4' },
                  { id: 'whisper-1' },
                ],
              })
            );
            return;
          }
          res.writeHead(404).end('No models list');
          return;
        }

        const payload = JSON.parse(rawBody || '{}');

        // 1. Anthropic Messages API (/v1/messages)
        if (req.url === '/v1/messages') {
          if (req.headers['x-api-key'] !== 'sk-ant-test-secret-9988') {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Invalid x-api-key' } }));
            return;
          }
          const messages = payload.messages || [];
          const last = messages[messages.length - 1];

          // Probe request
          if (payload.max_tokens === 16) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                content: [{ type: 'text', text: 'OK' }],
                usage: { input_tokens: 8, output_tokens: 2 },
              })
            );
            return;
          }

          // Multi-step tool use: Step 1 -> read_file('app.ts'), Step 2 -> edit_file('app.ts'), Step 3 -> final text
          const hasToolResult =
            Array.isArray(last?.content) &&
            last.content.some((b: any) => b.type === 'tool_result');
          const toolResultCount = messages.filter(
            (m: any) =>
              Array.isArray(m.content) && m.content.some((b: any) => b.type === 'tool_result')
          ).length;

          if (!hasToolResult || toolResultCount === 0) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                content: [
                  { type: 'thinking', thinking: 'Reading app.ts before editing' },
                  {
                    type: 'tool_use',
                    id: 'tu_read_1',
                    name: 'read_file',
                    input: { path: 'app.ts' },
                  },
                ],
                usage: { input_tokens: 50, output_tokens: 20 },
              })
            );
            return;
          }

          if (toolResultCount === 1) {
            expect(JSON.stringify(last.content)).toContain('version = 1');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                content: [
                  {
                    type: 'tool_use',
                    id: 'tu_edit_1',
                    name: 'edit_file',
                    input: {
                      path: 'app.ts',
                      oldText: 'export const version = 1;',
                      newText: 'export const version = 2;',
                    },
                  },
                ],
                usage: { input_tokens: 70, output_tokens: 25 },
              })
            );
            return;
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              content: [{ type: 'text', text: 'Updated app.ts to version 2 via Anthropic API.' }],
              usage: { input_tokens: 80, output_tokens: 15 },
            })
          );
          return;
        }

        // 2. OpenAI-compatible Chat Completions (/v1/chat/completions)
        if (req.url === '/v1/chat/completions') {
          if (req.headers.authorization !== 'Bearer sk-oa-test-secret-7766') {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Invalid Bearer token' } }));
            return;
          }
          const messages = payload.messages || [];
          const hasToolMsg = messages.some((m: any) => m.role === 'tool');
          if (!hasToolMsg) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      role: 'assistant',
                      content: null,
                      tool_calls: [
                        {
                          id: 'call_write_1',
                          type: 'function',
                          function: {
                            name: 'write_file',
                            arguments: JSON.stringify({
                              path: 'api-created.ts',
                              content: 'export const viaOpenAiApi = true;\n',
                            }),
                          },
                        },
                      ],
                    },
                  },
                ],
                usage: { prompt_tokens: 60, completion_tokens: 30 },
              })
            );
            return;
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: 'Created api-created.ts via OpenAI-compatible Direct API.',
                  },
                },
              ],
              usage: { prompt_tokens: 90, completion_tokens: 18 },
            })
          );
          return;
        }

        res.writeHead(404).end('Not found');
      });
    });

    await new Promise<void>((resolve) =>
      mockLlmServer.listen(0, '127.0.0.1', () => resolve())
    );
    const llmPort = (mockLlmServer.address() as { port: number }).port;
    apiServerUrl = `http://127.0.0.1:${llmPort}`;

    const dataDir = path.join(root, 'data');
    runtime = createDaemonRuntime({
      paths: {
        port: 0,
        dataDir,
        dbPath: path.join(dataDir, 'cove.db'),
        worktreeRoot: path.join(dataDir, 'worktrees'),
        snapshotRoot: path.join(dataDir, 'snapshots'),
        mcpConfigRoot: path.join(dataDir, 'mcp'),
        stallThresholdMs: 60_000,
        heartbeatIntervalMs: 15_000,
      },
      defaultRepoPath: repo,
      skipInitialHealthCheck: true,
    });

    await new Promise<void>((resolve) =>
      runtime.server.listen(0, '127.0.0.1', () => resolve())
    );
    const daemonPort = (runtime.server.address() as { port: number }).port;
    base = `http://127.0.0.1:${daemonPort}`;
    ownerKey = fs.readFileSync(path.join(dataDir, 'owner.key'), 'utf8').trim();
  });

  afterEach(async () => {
    await runtime.close();
    await new Promise<void>((resolve) => mockLlmServer.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('masks API keys on REST responses, blocks member key edits, probes endpoint, and runs Anthropic tool-calling edits', async () => {
    // 1. Pre-save probe verifies valid & invalid API keys
    const badProbe = await apiCall('/api/engines/probe-api', ownerKey, {
      apiFormat: 'anthropic',
      baseUrl: apiServerUrl,
      apiKey: 'wrong-key',
      model: 'claude-sonnet-4-6',
    });
    expect(badProbe.status).toBe(200);
    expect(badProbe.json.ok).toBe(false);
    expect(badProbe.json.message).toContain('401');

    const goodProbe = await apiCall('/api/engines/probe-api', ownerKey, {
      apiFormat: 'anthropic',
      baseUrl: apiServerUrl,
      apiKey: 'sk-ant-test-secret-9988',
      model: 'claude-sonnet-4-6',
    });
    expect(goodProbe.status).toBe(200);
    expect(goodProbe.json.ok).toBe(true);

    // 2. Save Direct API engine and verify raw COVE_API_KEY is NEVER returned in REST responses
    const createRes = await apiCall('/api/engines', ownerKey, {
      id: 'anthropic-direct',
      name: 'Claude Direct API',
      type: 'api',
      binaryPath: apiServerUrl,
      defaultModel: 'claude-sonnet-4-6',
      availableModels: ['claude-sonnet-4-6', 'claude-opus-4-6'],
      argsTemplate: 'anthropic',
      envVars: {
        COVE_API_FORMAT: 'anthropic',
        COVE_API_BASE_URL: apiServerUrl,
        COVE_API_KEY: 'sk-ant-test-secret-9988',
      },
    });
    expect(createRes.status).toBe(201);
    expect(createRes.json.healthStatus).toBe('ok');
    expect(createRes.json.envVars.COVE_API_KEY).toBeUndefined();
    expect(createRes.json.envVars.COVE_API_KEY_SET).toBe('1');
    expect(createRes.json.envVars.COVE_API_KEY_HINT).toBe('sk-a••••9988');

    const listRes = await apiCall('/api/engines', ownerKey);
    expect(JSON.stringify(listRes.json)).not.toContain('sk-ant-test-secret-9988');

    // Member cannot create, edit, or probe API keys
    const memberRes = await apiCall(`${project}/members`, ownerKey, { name: 'Teammate' });
    const memberToken = memberRes.json.token as string;
    expect(
      (
        await apiCall('/api/engines/probe-api', memberToken, {
          apiFormat: 'anthropic',
          baseUrl: apiServerUrl,
          apiKey: 'x',
          model: 'claude-sonnet-4-6',
        })
      ).status
    ).toBe(403);
    expect(
      (await apiCall('/api/engines/anthropic-direct', memberToken, { name: 'Hack' }, 'PATCH'))
        .status
    ).toBe(403);

    // Updating models without re-entering COVE_API_KEY preserves the stored key
    const patchRes = await apiCall(
      '/api/engines/anthropic-direct',
      ownerKey,
      {
        name: 'Claude API Pro',
        envVars: {
          COVE_API_FORMAT: 'anthropic',
          COVE_API_BASE_URL: apiServerUrl,
        },
      },
      'PATCH'
    );
    expect(patchRes.status).toBe(200);
    expect(patchRes.json.healthStatus).toBe('ok');
    expect(patchRes.json.envVars.COVE_API_KEY_SET).toBe('1');

    // 3. Bind role-pmo (full/worktree write on main workbench) & execute multi-step read_file -> edit_file
    await apiCall(
      '/api/roles/role-pmo',
      ownerKey,
      {
        primaryEngineId: 'anthropic-direct',
        primaryModel: 'claude-sonnet-4-6',
      },
      'PATCH'
    );

    const sessionsRes = await apiCall(`/api/sessions?projectId=${projectId}`, ownerKey);
    const primarySess = sessionsRes.json.find((s: any) => s.pmoRole === 'primary');
    expect(primarySess).toBeTruthy();

    const chatRes = await apiCall(`/api/sessions/${primarySess.id}/chat`, ownerKey, {
      content: 'Bump version in app.ts from 1 to 2',
      roleId: 'role-pmo',
      permissionPreset: 'skip_confirm',
    });
    expect(chatRes.status, JSON.stringify(chatRes.json)).toBe(200);
    expect(chatRes.json.assistantMessages[0].content).toContain(
      'Updated app.ts to version 2 via Anthropic API.'
    );
    expect(fs.readFileSync(path.join(repo, 'app.ts'), 'utf8')).toContain('version = 2');
  });

  it('executes OpenAI-compatible Direct API engines inside isolated Git worktrees for shared team members', async () => {
    const createEngine = await apiCall('/api/engines', ownerKey, {
      id: 'openai-direct',
      name: 'OpenAI Compatible API',
      type: 'api',
      binaryPath: apiServerUrl,
      defaultModel: 'gpt-5.4',
      availableModels: ['gpt-5.4'],
      argsTemplate: 'openai',
      envVars: {
        COVE_API_FORMAT: 'openai',
        COVE_API_BASE_URL: apiServerUrl,
        COVE_API_KEY: 'sk-oa-test-secret-7766',
      },
    });
    expect(createEngine.status).toBe(201);

    await apiCall(
      '/api/roles/role-backend',
      ownerKey,
      {
        primaryEngineId: 'openai-direct',
        primaryModel: 'gpt-5.4',
      },
      'PATCH'
    );

    const memberRes = await apiCall(`${project}/members`, ownerKey, { name: 'Dev-CN' });
    const memberToken = memberRes.json.token as string;
    const memberId = memberRes.json.member.id as string;

    const nodesRes = await apiCall(`${project}/nodes`, ownerKey);
    const localNodeId = nodesRes.json[0].id as string;

    const pubRes = await apiCall(`${project}/published-agents`, ownerKey, {
      roleId: 'role-backend',
      name: 'Direct API Coder',
      description: 'OpenAI-compatible direct API coding agent',
      permission: 'worktree_write',
      allowHandoff: true,
      dailyRunLimit: 30,
      dailyTokenLimit: 1_000_000,
      nodeIds: [localNodeId],
      memberIds: [memberId],
      enabled: true,
    });
    expect(pubRes.status).toBe(201);

    // Member invokes the Direct API Agent -> edits isolated Git worktree without touching main repo!
    const launchRes = await apiCall(`${project}/tasks/launch`, memberToken, {
      publishedAgentId: pubRes.json.id,
      content: 'Create api-created.ts in the isolated branch',
    });
    expect(launchRes.status, JSON.stringify(launchRes.json)).toBe(201);
    expect(launchRes.json.chatResult.assistantMessages[0].content).toContain(
      'Created api-created.ts via OpenAI-compatible Direct API.'
    );
    expect(launchRes.json.chatResult.runs[0].tokenInput).toBe(150);
    expect(launchRes.json.chatResult.runs[0].tokenOutput).toBe(48);

    // Main checkout stays untouched while isolated worktree patch contains api-created.ts!
    expect(fs.existsSync(path.join(repo, 'api-created.ts'))).toBe(false);
    const wtId = launchRes.json.session.worktreeId as string;
    const patchRes = await apiCall(`/api/worktrees/${wtId}/patch`, memberToken);
    expect(patchRes.status).toBe(200);
    expect(patchRes.json.filesChanged).toContain('api-created.ts');
    expect(patchRes.json.patch).toContain('viaOpenAiApi = true');
  });

  it('auto-discovers provider protocol & coding models from 1-paste API key without altering existing Genie role bindings', async () => {
    const rolesBefore = (await apiCall('/api/roles', ownerKey)).json;

    // 1-paste auto-connect against OpenAI-compatible relay discovers /v1/models, filters non-chat models, ranks gpt-5.4 first
    const autoOa = await apiCall('/api/engines/autoconnect-api', ownerKey, {
      apiKey: `${apiServerUrl} sk-oa-test-secret-7766`,
    });
    expect(autoOa.status).toBe(200);
    expect(autoOa.json.ok).toBe(true);
    expect(autoOa.json.defaultModel).toBe('gpt-5.4');
    expect(autoOa.json.availableModels).toEqual(['gpt-5.4', 'gpt-4o-mini']);
    expect(autoOa.json.engine.healthStatus).toBe('ok');
    expect(autoOa.json.engine.envVars.COVE_API_KEY).toBeUndefined();
    expect(autoOa.json.engine.envVars.COVE_API_KEY_HINT).toBe('sk-o••••7766');

    // Genie role bindings remain 100% untouched until user chooses models themselves
    const rolesAfter = (await apiCall('/api/roles', ownerKey)).json;
    expect(
      rolesAfter.map((r: any) => ({
        id: r.id,
        primaryEngineId: r.primaryEngineId,
        primaryModel: r.primaryModel,
      }))
    ).toEqual(
      rolesBefore.map((r: any) => ({
        id: r.id,
        primaryEngineId: r.primaryEngineId,
        primaryModel: r.primaryModel,
      }))
    );
  });
});
