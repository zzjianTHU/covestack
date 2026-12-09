import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDaemonRuntime, type DaemonRuntime } from '../src/api/server.js';

async function waitFor<T>(
  fn: () => Promise<T>,
  predicate: (val: T) => boolean,
  timeoutMs = 8000
): Promise<T> {
  const started = Date.now();
  while (true) {
    const val = await fn();
    if (predicate(val)) return val;
    if (Date.now() - started > timeoutMs) {
      throw new Error(`waitFor timed out; last value: ${JSON.stringify(val).slice(0, 400)}`);
    }
    await new Promise((r) => setTimeout(r, 80));
  }
}

describe('Co-op Room Task-Isolated Subscription/API Sharing & API Native CLI Harness', () => {
  let root: string;
  let hostRepo: string;
  let peerRepo: string;
  let hostBase: string;
  let peerBase: string;
  let hostOwnerKey: string;
  let peerOwnerKey: string;
  let hostRuntime: DaemonRuntime;
  let peerRuntime: DaemonRuntime;
  let mockApiServer: http.Server;
  let mockApiUrl: string;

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
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cove-coop-suite-'));
    hostRepo = path.join(root, 'host-repo');
    peerRepo = path.join(root, 'peer-empty-repo');
    fs.mkdirSync(hostRepo, { recursive: true });
    fs.mkdirSync(peerRepo, { recursive: true });

    for (const r of [hostRepo, peerRepo]) {
      execFileSync('git', ['init', '-b', 'main'], { cwd: r });
      execFileSync('git', ['config', 'user.email', 'dev@covestack.local'], { cwd: r });
      execFileSync('git', ['config', 'user.name', 'Cove Dev'], { cwd: r });
    }

    fs.writeFileSync(path.join(hostRepo, 'feature.ts'), 'export const stage = "host-initial";\n');
    fs.writeFileSync(path.join(hostRepo, '.env'), 'SUPER_SECRET_DB_KEY=never_leak_me\n');
    fs.writeFileSync(path.join(hostRepo, '.gitignore'), '.env\nnode_modules/\n');
    execFileSync('git', ['add', '.'], { cwd: hostRepo });
    execFileSync('git', ['commit', '-m', 'init host repo'], { cwd: hostRepo });

    fs.writeFileSync(path.join(peerRepo, 'README.md'), '# Peer unrelated project\n');
    execFileSync('git', ['add', '.'], { cwd: peerRepo });
    execFileSync('git', ['commit', '-m', 'init peer repo'], { cwd: peerRepo });

    mockApiServer = http.createServer((req, res) => {
      let rawBody = '';
      req.on('data', (chunk) => {
        rawBody += chunk.toString('utf8');
      });
      req.on('end', () => {
        if (req.method === 'GET' && req.url === '/v1/models') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [{ id: 'claude-sonnet-4-6' }] }));
          return;
        }
        if (req.method === 'POST' && req.url === '/v1/chat/completions') {
          const payload = JSON.parse(rawBody || '{}');
          if (payload.max_tokens === 16) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                choices: [{ message: { role: 'assistant', content: 'OK' } }],
                usage: { prompt_tokens: 2, completion_tokens: 1 },
              })
            );
            return;
          }
          const msgs = payload.messages || [];
          const hasTool = msgs.some((m: any) => m.role === 'tool');
          if (!hasTool) {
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
                          id: 'call_api_1',
                          type: 'function',
                          function: {
                            name: 'write_file',
                            arguments: JSON.stringify({
                              path: 'api-module.ts',
                              content: 'export const builtByFriendApi = true;\n',
                            }),
                          },
                        },
                      ],
                    },
                  },
                ],
                usage: { prompt_tokens: 30, completion_tokens: 20 },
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
                    content: '已通过好友共享的 API 引擎在隔离沙箱完成 api-module.ts 编写。',
                  },
                },
              ],
              usage: { prompt_tokens: 40, completion_tokens: 15 },
            })
          );
          return;
        }
        res.writeHead(404).end('Not found');
      });
    });
    await new Promise<void>((resolve) => mockApiServer.listen(0, '127.0.0.1', () => resolve()));
    mockApiUrl = `http://127.0.0.1:${(mockApiServer.address() as { port: number }).port}/v1`;

    const hostData = path.join(root, 'host-data');
    hostRuntime = createDaemonRuntime({
      paths: {
        port: 0,
        dataDir: hostData,
        dbPath: path.join(hostData, 'cove.db'),
        worktreeRoot: path.join(hostData, 'worktrees'),
        snapshotRoot: path.join(hostData, 'snapshots'),
        mcpConfigRoot: path.join(hostData, 'mcp'),
        stallThresholdMs: 60_000,
        heartbeatIntervalMs: 15_000,
      },
      defaultRepoPath: hostRepo,
      skipInitialHealthCheck: true,
    });
    await new Promise<void>((resolve) =>
      hostRuntime.server.listen(0, '127.0.0.1', () => resolve())
    );
    hostBase = `http://127.0.0.1:${(hostRuntime.server.address() as { port: number }).port}`;
    hostOwnerKey = fs.readFileSync(path.join(hostData, 'owner.key'), 'utf8').trim();

    const peerData = path.join(root, 'peer-data');
    peerRuntime = createDaemonRuntime({
      paths: {
        port: 0,
        dataDir: peerData,
        dbPath: path.join(peerData, 'cove.db'),
        worktreeRoot: path.join(peerData, 'worktrees'),
        snapshotRoot: path.join(peerData, 'snapshots'),
        mcpConfigRoot: path.join(peerData, 'mcp'),
        stallThresholdMs: 60_000,
        heartbeatIntervalMs: 15_000,
      },
      defaultRepoPath: peerRepo,
      skipInitialHealthCheck: true,
    });
    await new Promise<void>((resolve) =>
      peerRuntime.server.listen(0, '127.0.0.1', () => resolve())
    );
    peerBase = `http://127.0.0.1:${(peerRuntime.server.address() as { port: number }).port}`;
    peerOwnerKey = fs.readFileSync(path.join(peerData, 'owner.key'), 'utf8').trim();
  });

  afterEach(async () => {
    await peerRuntime.close();
    await hostRuntime.close();
    await new Promise<void>((resolve) => mockApiServer.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('delegates Anthropic API Engine to native Claude CLI harness (--bare) when COVE_API_HARNESS=native_cli without conflicting with builtin direct HTTP mode', async () => {
    const fakeClaudeCli = path.join(root, 'fake-claude-bare');
    fs.writeFileSync(
      fakeClaudeCli,
      `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('claude-mock 2.1.0');
  process.exit(0);
}
if (!args.includes('--bare')) {
  console.error('Expected --bare flag for API harness isolation');
  process.exit(2);
}
if (process.env.ANTHROPIC_API_KEY !== 'sk-ant-cli-backed-7788') {
  console.error('Missing injected ANTHROPIC_API_KEY');
  process.exit(3);
}
fs.writeFileSync(path.join(process.cwd(), 'cli-harness-proof.txt'), 'url=' + process.env.ANTHROPIC_BASE_URL);
console.log(JSON.stringify({ type: 'result', session_id: 'sess-bare-1', result: '原生 Claude CLI Harness 执行完毕', usage: { input_tokens: 15, output_tokens: 10 } }));
`,
      { mode: 0o755 }
    );

    const createApiRes = await callApi(hostBase, '/api/engines', hostOwnerKey, {
      id: 'ant-cli-backed',
      name: 'Anthropic CLI 借壳引擎',
      type: 'api',
      binaryPath: 'https://relay.example.com/v1',
      defaultModel: 'claude-sonnet-4-6',
      availableModels: ['claude-sonnet-4-6'],
      argsTemplate: 'anthropic',
      envVars: {
        COVE_API_FORMAT: 'anthropic',
        COVE_API_BASE_URL: 'https://relay.example.com/v1/messages',
        COVE_API_KEY: 'sk-ant-cli-backed-7788',
        COVE_API_HARNESS: 'native_cli',
        COVE_API_CLI_BIN: fakeClaudeCli,
      },
    });
    expect(createApiRes.status).toBe(201);
    expect(createApiRes.json.healthStatus).toBe('ok');
    expect(createApiRes.json.version).toContain('Claude 原生 Harness');

    const sess = await callApi(hostBase, '/api/sessions', hostOwnerKey, {
      projectId: 'proj-coveworker',
      title: '测试 API 借壳原生 CLI',
      mode: 'pmo_chat',
      roleId: 'role-backend',
    });

    const chatRes = await callApi(hostBase, `/api/sessions/${sess.json.id}/chat`, hostOwnerKey, {
      content: '请用原生 CLI Harness 写入验证文件',
      roleId: 'role-backend',
      engineOverride: 'ant-cli-backed',
    });
    expect(chatRes.status).toBe(200);
    expect(chatRes.json.assistantMessages[0].content).toContain('原生 Claude CLI Harness 执行完毕');
    expect(fs.readFileSync(path.join(hostRepo, 'cli-harness-proof.txt'), 'utf8')).toBe(
      'url=https://relay.example.com'
    );
  });

  it('runs Co-op Room over Relay (no Tailscale): shares both Friend Subscription CLI & API Engine in isolated sandboxes, blocks .env leaks, lands patches in Host Worktree for PMO approval, and cleans up sandboxes', async () => {
    // 1. Configure Host PMO First Principles
    const prinRes = await callApi(
      hostBase,
      '/api/projects/proj-coveworker/principles',
      hostOwnerKey,
      { firstPrinciples: 'RULE_NO_DIRECT_MAIN_POLLUTION_99' },
      'PATCH'
    );
    expect(prinRes.status).toBe(200);

    // 2. Mount a locally authenticated Subscription CLI AND a Direct API Engine on Peer (Friend's Mac)
    const friendSubCli = path.join(root, 'friend-local-claude');
    fs.writeFileSync(
      friendSubCli,
      `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.5.0'); process.exit(0); }
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
if (args[0] === 'purge') { process.exit(0); }
// Verify Host .env secret was NEVER leaked into Friend's sandbox!
if (fs.existsSync(path.join(process.cwd(), '.env'))) {
  console.error('SECURITY_VIOLATION: .env leaked to peer sandbox!');
  process.exit(9);
}
const allArgs = args.join(' ');
if (!allArgs.includes('RULE_NO_DIRECT_MAIN_POLLUTION_99')) {
  console.error('Missing Host PMO first principles contract');
  process.exit(8);
}
fs.writeFileSync(path.join(process.cwd(), 'feature.ts'), 'export const stage = "built-by-friend-subscription-cli";\\n');
fs.writeFileSync(path.join(process.cwd(), 'coop-new.ts'), 'export const coopReady = true;\\n');
console.log(JSON.stringify({ type: 'result', session_id: 'sub-sess-1', result: '好友本机 Claude 订阅已在隔离沙箱完成重构', usage: { input_tokens: 50, output_tokens: 30 } }));
`,
      { mode: 0o755 }
    );

    const subEngineRes = await callApi(peerBase, '/api/engines', peerOwnerKey, {
      id: 'friend-claude-sub',
      name: '好友 Claude Max 订阅',
      type: 'claude',
      binaryPath: friendSubCli,
      defaultModel: 'claude-sonnet-4-6',
      availableModels: ['claude-sonnet-4-6'],
    });
    expect(subEngineRes.status).toBe(201);
    expect(subEngineRes.json.healthStatus).toBe('ok');

    const apiEngineRes = await callApi(peerBase, '/api/engines/autoconnect-api', peerOwnerKey, {
      apiKey: 'sk-friend-shared-api-3344',
      baseUrl: mockApiUrl,
      alias: '好友共享 API 引擎',
    });
    expect(apiEngineRes.status).toBe(200);
    const friendApiEngineId = apiEngineRes.json.engine.id as string;

    // 3. Host creates Co-op Room with embedded zero-config Relay
    const hostRoom = await callApi(hostBase, '/api/coop/host', hostOwnerKey, {
      projectId: 'proj-coveworker',
      hostName: 'Bennie',
    });
    expect(hostRoom.status).toBe(201);
    const roomCode = hostRoom.json.roomCode as string;
    const relayUrl = (hostRoom.json.embeddedRelayUrl || hostRoom.json.relayUrl) as string;
    expect(roomCode).toMatch(/^COVE-/);

    // 4. Friend joins room: Subscription CLI = 'auto', API Engine = 'ask'
    const peerJoin = await callApi(peerBase, '/api/coop/join', peerOwnerKey, {
      roomCode,
      peerName: 'Charles',
      relayUrl: relayUrl.replace(/\/\/[^:/]+:/, '//127.0.0.1:'),
      permissions: {
        'friend-claude-sub': 'auto',
        [friendApiEngineId]: 'ask',
      },
      dailyRunLimit: 40,
    });
    expect(peerJoin.status).toBe(200);

    // Wait for Host to see Charles and both of Charles's offers (Subscription CLI + API Engine)
    const hostWithPeer = await waitFor(
      async () => (await callApi(hostBase, '/api/coop/status', hostOwnerKey)).json,
      (st) => st.peers.some((p: any) => !p.isHost && p.offers.length === 2)
    );
    const charlesPeer = hostWithPeer.peers.find((p: any) => !p.isHost);
    const subOffer = charlesPeer.offers.find((o: any) => o.engineId === 'friend-claude-sub');
    const apiOffer = charlesPeer.offers.find((o: any) => o.engineId === friendApiEngineId);
    expect(subOffer.isSubscriptionCli).toBe(true);
    expect(apiOffer.isSubscriptionCli).toBe(false);

    // 5. Host dispatches Task #1 to Charles's local Claude Subscription CLI
    const dispatch1 = await callApi(hostBase, '/api/coop/dispatch', hostOwnerKey, {
      projectId: 'proj-coveworker',
      title: '用好友订阅重构 feature 模块',
      prompt: '请重构 feature.ts 并新增 coop-new.ts',
      targetPeerId: charlesPeer.peerId,
      offerId: subOffer.offerId,
    });
    expect(dispatch1.status).toBe(201);
    const goal1Id = dispatch1.json.goal.id as string;

    // Wait for Patch to arrive on Host in isolated Worktree ('patch_ready')
    const afterPatch1 = await waitFor(
      async () => (await callApi(hostBase, '/api/coop/status', hostOwnerKey)).json,
      (st) => st.assignments.some((a: any) => a.goalId === goal1Id && a.status === 'patch_ready')
    );
    const assign1 = afterPatch1.assignments.find((a: any) => a.goalId === goal1Id);
    expect(assign1.worktreeId).toBeTruthy();
    expect(assign1.decisionId).toBeTruthy();

    // CRITICAL INVARIANT 1: Host's main working directory was NEVER directly mutated prior to PMO approval!
    expect(fs.readFileSync(path.join(hostRepo, 'feature.ts'), 'utf8')).toBe(
      'export const stage = "host-initial";\n'
    );
    expect(fs.existsSync(path.join(hostRepo, 'coop-new.ts'))).toBe(false);

    // CRITICAL INVARIANT 2: Friend's temporary sandbox directory was completely purged after execution!
    const peerSandboxesDir = path.join(root, 'peer-data', 'sandboxes');
    if (fs.existsSync(peerSandboxesDir)) {
      expect(fs.readdirSync(peerSandboxesDir)).toHaveLength(0);
    }

    // 6. Host PMO approves the Decision -> cleanly merges isolated Worktree into Host main branch!
    const approveDec = await callApi(
      hostBase,
      `/api/decisions/${assign1.decisionId}/resolve`,
      hostOwnerKey,
      {
        status: 'approved',
        resolvedOptionId: 'merge_main',
      }
    );
    expect(approveDec.status).toBe(200);

    expect(fs.readFileSync(path.join(hostRepo, 'feature.ts'), 'utf8')).toBe(
      'export const stage = "built-by-friend-subscription-cli";\n'
    );
    expect(fs.readFileSync(path.join(hostRepo, 'coop-new.ts'), 'utf8')).toBe(
      'export const coopReady = true;\n'
    );

    // 7. Host dispatches Task #2 to Charles's API Engine ('ask' mode -> pauses for Charles's approval!)
    const dispatch2 = await callApi(hostBase, '/api/coop/dispatch', hostOwnerKey, {
      projectId: 'proj-coveworker',
      title: '用好友 API 引擎新增模块',
      prompt: '请新增 api-module.ts',
      targetPeerId: charlesPeer.peerId,
      offerId: apiOffer.offerId,
    });
    expect(dispatch2.status).toBe(201);
    const goal2Id = dispatch2.json.goal.id as string;

    const peerPending = await waitFor(
      async () => (await callApi(peerBase, '/api/coop/status', peerOwnerKey)).json,
      (st) => st.pendingApprovals.length === 1
    );
    const reqId = peerPending.pendingApprovals[0].requestId as string;

    // Charles clicks Approve!
    const approvedRes = await callApi(peerBase, `/api/coop/approvals/${reqId}`, peerOwnerKey, {
      approved: true,
    });
    expect(approvedRes.status).toBe(200);

    await waitFor(
      async () => (await callApi(hostBase, '/api/coop/status', hostOwnerKey)).json,
      (st) => st.assignments.some((a: any) => a.goalId === goal2Id && a.status === 'patch_ready')
    );

    // Host PMO merges Task #2 via /api/coop/goals/:id/merge
    const merge2 = await callApi(hostBase, `/api/coop/goals/${goal2Id}/merge`, hostOwnerKey, {});
    expect(merge2.status).toBe(200);
    expect(fs.readFileSync(path.join(hostRepo, 'api-module.ts'), 'utf8')).toBe(
      'export const builtByFriendApi = true;\n'
    );
  });
});
