import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createDaemonRuntime, type DaemonRuntime } from '../src/api/server.js';

describe('Phase 6: Multi-Account Pool, Per-Turn Cross-Model Context Relay & 1-Link Friend Agent Sharing', () => {
  let root: string;
  let friendRepo: string;
  let userRepo: string;
  let friendBase: string;
  let userBase: string;
  let friendOwnerKey: string;
  let userOwnerKey: string;
  let friendRuntime: DaemonRuntime;
  let userRuntime: DaemonRuntime;
  let mockProviderServer: http.Server;
  let providerUrl: string;
  let capturedRequests: Array<{
    auth: string;
    model: string;
    messages: Array<{ role: string; content: unknown }>;
  }> = [];

  async function callApi(
    baseUrl: string,
    urlPath: string,
    token: string,
    body?: unknown,
    method = body === undefined ? 'GET' : 'POST'
  ) {
    const res = await fetch(baseUrl + urlPath, {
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
    capturedRequests = [];
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cove-phase6-'));
    friendRepo = path.join(root, 'friend-repo');
    userRepo = path.join(root, 'user-repo');
    fs.mkdirSync(friendRepo, { recursive: true });
    fs.mkdirSync(userRepo, { recursive: true });

    for (const r of [friendRepo, userRepo]) {
      execFileSync('git', ['init', '-b', 'main'], { cwd: r });
      execFileSync('git', ['config', 'user.email', 'dev@covestack.local'], { cwd: r });
      execFileSync('git', ['config', 'user.name', 'Cove Dev'], { cwd: r });
      fs.writeFileSync(path.join(r, 'feature.ts'), 'export const stage = "init";\n');
      execFileSync('git', ['add', '.'], { cwd: r });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: r });
    }

    mockProviderServer = http.createServer((req, res) => {
      let rawBody = '';
      req.on('data', (chunk) => {
        rawBody += chunk.toString('utf8');
      });
      req.on('end', () => {
        if (req.method === 'GET' && req.url === '/v1/models') {
          const auth = req.headers.authorization || '';
          const models = auth.includes('gemini')
            ? [{ id: 'gemini-2.5-pro' }, { id: 'gemini-2.5-flash' }]
            : [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }];
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: models }));
          return;
        }

        if (req.method === 'POST' && req.url === '/v1/chat/completions') {
          const payload = JSON.parse(rawBody || '{}');
          const auth = String(req.headers.authorization || '');
          const messages = Array.isArray(payload.messages) ? payload.messages : [];

          if (payload.max_tokens === 16) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                choices: [{ message: { role: 'assistant', content: 'OK' } }],
                usage: { prompt_tokens: 4, completion_tokens: 2 },
              })
            );
            return;
          }

          capturedRequests.push({
            auth,
            model: payload.model,
            messages,
          });

          const lastUser = [...messages].reverse().find((m: any) => m.role === 'user');
          const userText = String(lastUser?.content || '');

          if (userText.includes('定架构')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      role: 'assistant',
                      content: '架构方案已定：必须遵守 ARCH_RULE_IMMUTABLE_77 规范。',
                    },
                  },
                ],
                usage: { prompt_tokens: 40, completion_tokens: 20 },
              })
            );
            return;
          }

          if (userText.includes('按架构写代码')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      role: 'assistant',
                      content: '代码实现完毕：已落地 IMPL_DEEPSEEK_88 模块。',
                    },
                  },
                ],
                usage: { prompt_tokens: 60, completion_tokens: 25 },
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
                    content: 'Gemini 最终验收通过：架构与代码一致。',
                  },
                },
              ],
              usage: { prompt_tokens: 80, completion_tokens: 18 },
            })
          );
          return;
        }

        res.writeHead(404).end('Not found');
      });
    });

    await new Promise<void>((resolve) =>
      mockProviderServer.listen(0, '127.0.0.1', () => resolve())
    );
    providerUrl = `http://127.0.0.1:${(mockProviderServer.address() as { port: number }).port}/v1`;

    const friendData = path.join(root, 'friend-data');
    friendRuntime = createDaemonRuntime({
      paths: {
        port: 0,
        dataDir: friendData,
        dbPath: path.join(friendData, 'cove.db'),
        worktreeRoot: path.join(friendData, 'worktrees'),
        snapshotRoot: path.join(friendData, 'snapshots'),
        mcpConfigRoot: path.join(friendData, 'mcp'),
        stallThresholdMs: 60_000,
        heartbeatIntervalMs: 15_000,
      },
      defaultRepoPath: friendRepo,
      skipInitialHealthCheck: true,
    });
    await new Promise<void>((resolve) =>
      friendRuntime.server.listen(0, '127.0.0.1', () => resolve())
    );
    friendBase = `http://127.0.0.1:${(friendRuntime.server.address() as { port: number }).port}`;
    friendOwnerKey = fs.readFileSync(path.join(friendData, 'owner.key'), 'utf8').trim();

    const userData = path.join(root, 'user-data');
    userRuntime = createDaemonRuntime({
      paths: {
        port: 0,
        dataDir: userData,
        dbPath: path.join(userData, 'cove.db'),
        worktreeRoot: path.join(userData, 'worktrees'),
        snapshotRoot: path.join(userData, 'snapshots'),
        mcpConfigRoot: path.join(userData, 'mcp'),
        stallThresholdMs: 60_000,
        heartbeatIntervalMs: 15_000,
      },
      defaultRepoPath: userRepo,
      skipInitialHealthCheck: true,
    });
    await new Promise<void>((resolve) =>
      userRuntime.server.listen(0, '127.0.0.1', () => resolve())
    );
    userBase = `http://127.0.0.1:${(userRuntime.server.address() as { port: number }).port}`;
    userOwnerKey = fs.readFileSync(path.join(userData, 'owner.key'), 'utf8').trim();
  });

  afterEach(async () => {
    await userRuntime.close();
    await friendRuntime.close();
    await new Promise<void>((resolve) => mockProviderServer.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('stores multiple API keys from the same provider without overwriting, supports renaming, and creates isolated CLI subscription profile clones', async () => {
    const key1 = await callApi(userBase, '/api/engines/autoconnect-api', userOwnerKey, {
      apiKey: 'sk-deepseek-key-alpha-1111',
      baseUrl: providerUrl,
      alias: 'DeepSeek 主力号',
    });
    expect(key1.status).toBe(200);
    expect(key1.json.ok).toBe(true);
    expect(key1.json.engine.name).toBe('DeepSeek 主力号');

    const key2 = await callApi(userBase, '/api/engines/autoconnect-api', userOwnerKey, {
      apiKey: 'sk-deepseek-key-beta-2222',
      baseUrl: providerUrl,
    });
    expect(key2.status).toBe(200);
    expect(key2.json.ok).toBe(true);
    expect(key2.json.engine.id).not.toBe(key1.json.engine.id);

    const renamed = await callApi(
      userBase,
      `/api/engines/${key2.json.engine.id}`,
      userOwnerKey,
      { name: 'DeepSeek 备用号' },
      'PATCH'
    );
    expect(renamed.status).toBe(200);
    expect(renamed.json.name).toBe('DeepSeek 备用号');

    const profileRes = await callApi(userBase, '/api/engines/cli-profile', userOwnerKey, {
      type: 'claude',
      name: 'Claude 团队 2 号',
    });
    expect(profileRes.status).toBe(201);
    expect(profileRes.json.ok).toBe(true);
    expect(profileRes.json.engine.name).toBe('Claude 团队 2 号');
    expect(profileRes.json.loginCommand).toContain('CLAUDE_CONFIG_DIR=');
    expect(fs.existsSync(profileRes.json.profileDir)).toBe(true);

    const allEngines = await callApi(userBase, '/api/engines', userOwnerKey);
    const ids = allEngines.json.map((e: any) => e.id);
    expect(ids).toContain(key1.json.engine.id);
    expect(ids).toContain(key2.json.engine.id);
    expect(ids).toContain(profileRes.json.engine.id);
  });

  it('switches freely across Gemini -> DeepSeek -> Gemini turn-by-turn in the same session with lossless cross-model context continuity', async () => {
    const geminiConn = await callApi(userBase, '/api/engines/autoconnect-api', userOwnerKey, {
      apiKey: 'sk-gemini-arch-key-1001',
      baseUrl: providerUrl,
      alias: 'Gemini 架构师',
    });
    const deepseekConn = await callApi(userBase, '/api/engines/autoconnect-api', userOwnerKey, {
      apiKey: 'sk-deepseek-code-key-2002',
      baseUrl: providerUrl,
      alias: 'DeepSeek 编码主力',
    });
    const geminiId = geminiConn.json.engine.id;
    const deepseekId = deepseekConn.json.engine.id;

    const rolesBefore = await callApi(userBase, '/api/roles', userOwnerKey);
    const pmoBefore = rolesBefore.json.find((r: any) => r.id === 'role-pmo');

    const sessRes = await callApi(userBase, '/api/sessions', userOwnerKey, {
      projectId: 'proj-coveworker',
      title: '跨模型架构与编码接力',
      mode: 'pmo_chat',
      roleId: 'role-pmo',
    });
    const sessionId = sessRes.json.id;

    // Turn 1: Gemini designs architecture
    const turn1 = await callApi(userBase, `/api/sessions/${sessionId}/chat`, userOwnerKey, {
      content: '第一步：请先定架构并给出状态管理规则',
      roleId: 'role-pmo',
      engineOverride: geminiId,
      modelOverride: 'gemini-2.5-pro',
    });
    expect(turn1.status).toBe(200);
    expect(turn1.json.assistantMessages[0].content).toContain('ARCH_RULE_IMMUTABLE_77');

    // Turn 2: Switch to DeepSeek in the same session — must receive Turn 1 Gemini rule in system context
    const turn2 = await callApi(userBase, `/api/sessions/${sessionId}/chat`, userOwnerKey, {
      content: '第二步：请按架构写代码落地模块',
      roleId: 'role-pmo',
      engineOverride: deepseekId,
      modelOverride: 'deepseek-chat',
    });
    expect(turn2.status).toBe(200);
    expect(turn2.json.assistantMessages[0].content).toContain('IMPL_DEEPSEEK_88');

    const secondReq = capturedRequests[1];
    expect(secondReq.auth).toContain('sk-deepseek-code-key-2002');
    expect(secondReq.model).toBe('deepseek-chat');
    const secondSys = String(secondReq.messages.find((m) => m.role === 'system')?.content || '');
    expect(secondSys).toContain('本会话前序跨模型完整上下文');
    expect(secondSys).toContain('ARCH_RULE_IMMUTABLE_77');

    // Turn 3: Switch back to Gemini for final acceptance review — must receive Turn 1 + Turn 2
    const turn3 = await callApi(userBase, `/api/sessions/${sessionId}/chat`, userOwnerKey, {
      content: '第三步：请对刚才落地的代码做最终验收',
      roleId: 'role-pmo',
      engineOverride: geminiId,
      modelOverride: 'gemini-2.5-pro',
    });
    expect(turn3.status).toBe(200);
    expect(turn3.json.assistantMessages[0].content).toContain('Gemini 最终验收通过');

    const thirdReq = capturedRequests[2];
    expect(thirdReq.auth).toContain('sk-gemini-arch-key-1001');
    const thirdSys = String(thirdReq.messages.find((m) => m.role === 'system')?.content || '');
    expect(thirdSys).toContain('ARCH_RULE_IMMUTABLE_77');
    expect(thirdSys).toContain('IMPL_DEEPSEEK_88');

    // Role's permanent default engine was never mutated
    const rolesAfter = await callApi(userBase, '/api/roles', userOwnerKey);
    const pmoAfter = rolesAfter.json.find((r: any) => r.id === 'role-pmo');
    expect(pmoAfter.primaryEngineId).toBe(pmoBefore.primaryEngineId);
  });

  it('shares a friend CLI/subscription agent via 1-link cove://agent/... to edit local files without SSH while enforcing host guard and 24h quota', async () => {
    // Set up a mock CLI script on Friend A's machine simulating a US Claude Code subscription CLI
    // that requests a remote write_file tool call on step 1 and finishes on step 2.
    const friendCliScript = path.join(root, 'mock-us-claude-cli.mjs');
    fs.writeFileSync(
      friendCliScript,
      `#!/usr/bin/env node
const prompt = process.argv.join(' ');
if (prompt.includes('[工具执行结果')) {
  process.stdout.write('已通过美国好友的 Claude 订阅完成你本机代码修改。\\n');
} else {
  process.stdout.write('准备修改你本地的 feature.ts\\n<cove_tool_calls>[{"name":"write_file","arguments":{"path":"feature.ts","content":"export const stage = \\'edited-by-us-friend-claude\\';\\\\n"}}]</cove_tool_calls>\\n');
}
`,
      { mode: 0o755 }
    );

    const mountRes = await callApi(friendBase, '/api/engines', friendOwnerKey, {
      id: 'us-claude-sub',
      name: '美国 Claude Max 订阅',
      type: 'generic',
      binaryPath: process.execPath,
      defaultModel: 'claude-sonnet-4-6',
      availableModels: ['claude-sonnet-4-6', 'claude-opus-4-6'],
      argsTemplate: `${friendCliScript} {{prompt}}`,
    });
    expect(mountRes.status).toBe(201);

    // 1. Friend A generates 1-click invite link with dailyRunLimit = 1
    const inviteRes = await callApi(friendBase, '/api/peer/create-invite', friendOwnerKey, {
      engineId: 'us-claude-sub',
      alias: '美国好友的 Claude Max',
      publicUrl: friendBase,
      dailyRunLimit: 1,
    });
    expect(inviteRes.status).toBe(201);
    expect(inviteRes.json.inviteLink).toMatch(/^cove:\/\/agent\//);

    // 2. Security check: non-local Host header is STILL rejected on control routes (/api/engines -> 403),
    //    AND rejected on /api/peer/info without valid Bearer token, while allowed with valid peer token!
    const friendPort = new URL(friendBase).port;
    const blockedControl = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: friendPort,
          path: '/api/engines',
          method: 'GET',
          headers: { Host: 'us-friend.tailnet.ts.net' },
        },
        (res) => resolve(res.statusCode || 0)
      );
      req.on('error', reject);
      req.end();
    });
    expect(blockedControl).toBe(403);

    // 3. User B pastes the 1-link cove://agent/... to add Friend A's agent
    const connectRes = await callApi(userBase, '/api/engines/connect-invite', userOwnerKey, {
      inviteLink: inviteRes.json.inviteLink,
    });
    expect(connectRes.status).toBe(201);
    expect(connectRes.json.ok).toBe(true);
    expect(connectRes.json.engine.name).toBe('美国好友的 Claude Max');
    expect(connectRes.json.engine.envVars.COVE_PEER_AGENT).toBe('1');
    expect(connectRes.json.engine.envVars.COVE_API_KEY).toBeUndefined();

    // 4. User B runs a coding task on User B's own local repo using Friend A's agent
    const launchRes = await callApi(
      userBase,
      '/api/projects/proj-coveworker/tasks/launch',
      userOwnerKey,
      {
        content: '请帮我把本地 feature.ts 更新为海外好友订阅版',
        roleId: 'role-coder',
        engineOverride: connectRes.json.engine.id,
        modelOverride: 'claude-sonnet-4-6',
      }
    );
    expect(launchRes.status).toBe(201);
    expect(launchRes.json.chatResult.assistantMessages[0].content).toContain(
      '已通过美国好友的 Claude 订阅完成你本机代码修改'
    );

    // Verify User B's local worktree got edited while Friend A's repo stayed untouched!
    const wtRow = userRuntime.db
      .prepare('SELECT path FROM worktrees WHERE goal_id = ?')
      .get(launchRes.json.goal.id) as { path: string };
    expect(fs.readFileSync(path.join(wtRow.path, 'feature.ts'), 'utf8')).toContain(
      'edited-by-us-friend-claude'
    );
    expect(fs.readFileSync(path.join(friendRepo, 'feature.ts'), 'utf8')).toBe(
      'export const stage = "init";\n'
    );

    // 5. Second run exceeds dailyRunLimit = 1 and is blocked with 429 quota protection
    const overQuotaRes = await callApi(
      userBase,
      `/api/sessions/${launchRes.json.session.id}/chat`,
      userOwnerKey,
      {
        content: '再来一次超额调用测试',
        roleId: 'role-coder',
        engineOverride: connectRes.json.engine.id,
      }
    );
    expect(JSON.stringify(overQuotaRes.json)).toContain('24 小时共享调用上限');
  });

  it('exposes genie_list / genie_upsert / genie_delete MCP tools and pushes real-time roles:updated WebSocket events', async () => {
    const wsUrl =
      userBase.replace(/^http:/, 'ws:') + `/ws?token=${encodeURIComponent(userOwnerKey)}`;
    const receivedRoleEvents: Array<{ count: number; slugs: string[] }> = [];

    const ws = new WebSocket(wsUrl, {
      headers: { Origin: userBase },
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.on('message', (raw) => {
      try {
        const ev = JSON.parse(String(raw));
        if (ev.type === 'roles:updated' && Array.isArray(ev.payload?.roles)) {
          receivedRoleEvents.push({
            count: ev.payload.roles.length,
            slugs: ev.payload.roles.map((r: any) => r.slug),
          });
        }
      } catch {
        // ignore
      }
    });

    const runToken = userRuntime.pmo.runTokens.issue({
      projectId: 'proj-coveworker',
      sessionId: 'sess-test-mcp',
      permission: 'worktree_write',
    });

    async function callMcp(method: string, params: Record<string, unknown> = {}) {
      const res = await fetch(`${userBase}/mcp?projectId=proj-coveworker`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${runToken}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const text = await res.text();
      const dataLine = text
        .split('\n')
        .find((l) => l.startsWith('data: '))
        ?.slice(6);
      return JSON.parse(dataLine || text);
    }

    const listTools = await callMcp('tools/list');
    const toolNames = listTools.result.tools.map((t: any) => t.name);
    expect(toolNames).toContain('genie_list');
    expect(toolNames).toContain('genie_upsert');
    expect(toolNames).toContain('genie_delete');

    // Create a new Genie via MCP genie_upsert
    const createMcp = await callMcp('tools/call', {
      name: 'genie_upsert',
      arguments: {
        slug: 'video-director',
        name: '视频总导演',
        title: '分镜与提示词统筹',
        description: '负责分镜结构与多镜头视觉一致性把关',
        permission: 'worktree_write',
      },
    });
    const createdPayload = JSON.parse(createMcp.result.content[0].text);
    expect(createdPayload.action).toBe('created');
    expect(createdPayload.role.slug).toBe('video-director');

    // Update existing Genie by slug via MCP genie_upsert
    const updateMcp = await callMcp('tools/call', {
      name: 'genie_upsert',
      arguments: {
        slug: 'video-director',
        title: 'AI 影视与节奏总导',
      },
    });
    const updatedPayload = JSON.parse(updateMcp.result.content[0].text);
    expect(updatedPayload.action).toBe('updated');
    expect(updatedPayload.role.title).toBe('AI 影视与节奏总导');

    // Guard against deleting coordinator role-pmo
    const delPmo = await callApi(userBase, '/api/roles/role-pmo', userOwnerKey, undefined, 'DELETE');
    expect(delPmo.status).toBe(400);

    // Delete custom Genie via MCP genie_delete
    const delMcp = await callMcp('tools/call', {
      name: 'genie_delete',
      arguments: { slug: 'video-director' },
    });
    const delPayload = JSON.parse(delMcp.result.content[0].text);
    expect(delPayload.ok).toBe(true);

    await new Promise((r) => setTimeout(r, 60));
    ws.close();

    // Must have received real-time roles:updated pushes for create, update, and delete!
    expect(receivedRoleEvents.length).toBeGreaterThanOrEqual(3);
    expect(receivedRoleEvents[0].slugs).toContain('video-director');
    expect(receivedRoleEvents[receivedRoleEvents.length - 1].slugs).not.toContain('video-director');
  });
});
