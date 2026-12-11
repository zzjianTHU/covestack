import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Project, Role, ServerWsEvent } from '@coveworker/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  discoverCliApiConfig,
  maskApiSecret,
  materializeCliApiProfile,
  sanitizeEngineForClient,
} from '../src/adapters/api-to-cli.js';
import { createDaemonRuntime, type DaemonRuntime } from '../src/api/server.js';
import type { DaemonPaths } from '../src/config.js';
import { createDatabase, mapProjectRow, mapRoleRow, mapSessionRow } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { DeliveryEngine, resolveAutoVerifyCommand } from '../src/delivery/engine.js';
import { ContextManager } from '../src/orchestrator/context.js';
import { HeartbeatWatchdog } from '../src/orchestrator/heartbeat.js';
import { PmoOrchestrator } from '../src/orchestrator/pmo.js';
import { QuotaTracker } from '../src/orchestrator/quota.js';
import { LocalWorkerNode } from '../src/workers/local-worker.js';
import { WorkerRegistry } from '../src/workers/registry.js';
import type { WorkerNode, WorkerTaskSpec } from '../src/workers/types.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePaths(root: string): DaemonPaths {
  return {
    dataDir: root,
    dbPath: path.join(root, 'test.db'),
    worktreeRoot: path.join(root, 'worktrees'),
    snapshotRoot: path.join(root, 'snapshots'),
    mcpConfigRoot: path.join(root, 'mcp'),
    port: 0,
    stallThresholdMs: 90_000,
    heartbeatIntervalMs: 30_000,
  };
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 1A Foundation', () => {
  it('enforces RunTokens MCP scope and read_only tool filtering', async () => {
    const dataDir = makeTempDir('cove-p1-mcp-');
    const runtime: DaemonRuntime = createDaemonRuntime({
      paths: makePaths(dataDir),
      defaultRepoPath: dataDir,
      skipInitialHealthCheck: true,
      seedDemoData: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });

    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', resolve));
    const addr = runtime.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;

    const token = runtime.pmo.runTokens.issue({
      projectId: 'proj-coveworker',
      sessionId: 'sess-welcome',
      goalId: null,
      permission: 'read_only',
      spawnDepth: 0,
    });

    try {
      const mcpHeaders = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      };

      // 1. Invalid token -> 401
      const badTokRes = await fetch(`${base}/mcp?mcpToken=cove_run_invalid`, {
        method: 'POST',
        headers: mcpHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      expect(badTokRes.status).toBe(401);

      // 2. Wrong projectId -> 403
      const wrongProjRes = await fetch(
        `${base}/mcp?mcpToken=${encodeURIComponent(token)}&projectId=proj-other`,
        {
          method: 'POST',
          headers: mcpHeaders,
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
        }
      );
      expect(wrongProjRes.status).toBe(403);

      // 3. Wrong sessionId -> 403
      const wrongSessRes = await fetch(`${base}/mcp?mcpToken=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'board_read', arguments: { sessionId: 'sess-other' } },
        }),
      });
      expect(wrongSessRes.status).toBe(403);

      // 4. Write tool blocked under read_only -> 403
      const writeBlockedRes = await fetch(`${base}/mcp?mcpToken=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'worktree_merge', arguments: { worktreeId: 'wt-1' } },
        }),
      });
      expect(writeBlockedRes.status).toBe(403);

      // 5. Read tool genie_list & board_read allowed -> 200
      const listRes = await fetch(`${base}/mcp?mcpToken=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: mcpHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} }),
      });
      expect(listRes.status).toBe(200);
      const listText = await listRes.text();
      expect(listText).toContain('genie_list');
      expect(listText).toContain('board_read');
      expect(listText).not.toContain('worktree_merge');

      const genieRes = await fetch(`${base}/mcp?mcpToken=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: { name: 'genie_list', arguments: {} },
        }),
      });
      expect(genieRes.status).toBe(200);
      const genieBody = await genieRes.text();
      expect(genieBody).toContain('role-pmo');
    } finally {
      runtime.pmo.runTokens.revoke(token);
      await runtime.close();
    }
  });

  it('broadcasts roles:updated over WS and protects coordinator on DELETE /api/roles/:id', async () => {
    const dataDir = makeTempDir('cove-p1-roles-');
    const runtime: DaemonRuntime = createDaemonRuntime({
      paths: makePaths(dataDir),
      defaultRepoPath: dataDir,
      skipInitialHealthCheck: true,
      seedDemoData: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });

    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', resolve));
    const addr = runtime.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;

    const wsEvents: ServerWsEvent[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise<void>((resolve) => ws.on('open', () => resolve()));
    ws.on('message', (raw) => {
      wsEvents.push(JSON.parse(String(raw)) as ServerWsEvent);
    });

    try {
      // 1. Create custom role -> broadcasts roles:updated
      const createRes = await fetch(`${base}/api/roles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slug: 'custom-auditor',
          name: '审计专才',
          title: 'Security Auditor',
          avatarKey: 'reviewer',
          accentColor: '#3b82f6',
          permission: 'read_only',
          description: '负责安全审计',
          systemPrompt: '你是安全审计专才',
          primaryEngineId: 'claude',
          primaryModel: 'claude-sonnet-4-6',
          primaryEffort: 'medium',
          fallbackChain: [],
          skillNames: [],
        }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as Role;

      // 2. Patch role -> broadcasts roles:updated
      const patchRes = await fetch(`${base}/api/roles/${created.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Senior Auditor' }),
      });
      expect(patchRes.status).toBe(200);

      // 3. Apply recommendation -> broadcasts roles:updated
      const recRes = await fetch(`${base}/api/roles/apply-recommendation`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assignments: [
            {
              roleId: created.id,
              primaryEngineId: 'codex',
              primaryModel: 'gpt-6-astra',
              primaryEffort: 'high',
            },
          ],
        }),
      });
      expect(recRes.status).toBe(200);

      // 4. Cannot delete coordinator role-pmo
      const pmoDelRes = await fetch(`${base}/api/roles/role-pmo`, { method: 'DELETE' });
      expect(pmoDelRes.status).toBe(400);

      // 5. Bind a session to custom role, then delete custom role -> migrates session & broadcasts roles:updated
      const sessRes = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-coveworker',
          title: 'Custom Role Session',
          roleId: created.id,
        }),
      });
      const sess = (await sessRes.json()) as { id: string };

      const delRes = await fetch(`${base}/api/roles/${created.id}`, { method: 'DELETE' });
      expect(delRes.status).toBe(200);
      const delJson = (await delRes.json()) as { ok: boolean; deletedId: string; roles: Role[] };
      expect(delJson.ok).toBe(true);
      expect(delJson.roles.some((r) => r.id === created.id)).toBe(false);

      const migratedSess = runtime.db
        .prepare('SELECT role_id FROM sessions WHERE id = ?')
        .get(sess.id) as { role_id: string };
      expect(migratedSess.role_id).toBe('role-pmo');

      await new Promise((r) => setTimeout(r, 80));
      const roleEvents = wsEvents.filter((e) => e.type === 'roles:updated');
      expect(roleEvents.length).toBeGreaterThanOrEqual(4);
    } finally {
      ws.close();
      await runtime.close();
    }
  });

  it('removes command(sed *) from agy read-only allowlist', () => {
    const geminiSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/adapters/gemini.ts'),
      'utf8'
    );
    expect(geminiSrc).not.toContain('command(sed *)');
  });

  it('resolves and executes @auto build/typecheck verification commands', async () => {
    const nodeRepo = makeTempDir('cove-p1-autonode-');
    fs.writeFileSync(path.join(nodeRepo, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    fs.writeFileSync(
      path.join(nodeRepo, 'package.json'),
      JSON.stringify({ name: 'demo', scripts: { build: 'vite build', typecheck: 'tsc --noEmit' } })
    );
    expect(resolveAutoVerifyCommand(nodeRepo)).toBe('pnpm run build');

    const tcRepo = makeTempDir('cove-p1-autotc-');
    fs.writeFileSync(
      path.join(tcRepo, 'package.json'),
      JSON.stringify({ name: 'demo', scripts: { typecheck: 'tsc --noEmit' } })
    );
    expect(resolveAutoVerifyCommand(tcRepo)).toBe('npm run typecheck');

    const rustRepo = makeTempDir('cove-p1-autorust-');
    fs.writeFileSync(path.join(rustRepo, 'Cargo.toml'), '[package]\nname = "demo"\n');
    expect(resolveAutoVerifyCommand(rustRepo)).toBe('cargo check');

    // Run DeliveryEngine with @auto and spy commandRunner
    const dataDir = makeTempDir('cove-p1-deliv-');
    const paths = makePaths(dataDir);
    const db = createDatabase(paths.dbPath);
    seedDatabase(db, { defaultRepoPath: nodeRepo, seedDemoData: true });
    db.prepare(`UPDATE engines SET health_status = 'missing' WHERE id != 'mock'`).run();
    db.prepare(
      `UPDATE projects SET repo_path = ?, delivery_profile = ? WHERE id = 'proj-coveworker'`
    ).run(
      nodeRepo,
      JSON.stringify({
        githubRepo: '',
        autoCreatePr: false,
        autoMergeLowRisk: false,
        autoCleanupWorktree: false,
        blockDestructiveDb: false,
        maxReviewRounds: 0,
        deployCommand: '@auto',
        previewUrl: '',
        healthcheckUrl: '',
      })
    );

    const executed: string[] = [];
    const quota = new QuotaTracker(db);
    const registry = new WorkerRegistry();
    const ctxMgr = new ContextManager(db);
    registry.registerNode(new LocalWorkerNode(ctxMgr));
    const watchdog = new HeartbeatWatchdog(db, paths.stallThresholdMs, paths.heartbeatIntervalMs);
    const pmo = new PmoOrchestrator(db, paths, registry, quota, ctxMgr, watchdog);
    const delivery = new DeliveryEngine(
      db,
      paths,
      pmo,
      () => {},
      undefined,
      async (cmd, args) => {
        executed.push(`${cmd} ${args.join(' ')}`);
        return { stdout: 'ok', stderr: '' };
      }
    );

    const run = await delivery.runPipeline({ projectId: 'proj-coveworker', dryRun: false });
    expect(run.stage).toBe('done');
    expect(executed.some((c) => c.includes('pnpm run build'))).toBe(true);
    pmo.dispose();
    db.close();
  });

  it('auto-configures isolated native CLI profiles, masks secrets, and safely deletes engines', async () => {
    expect(maskApiSecret('sk-ant-secret-9988')).toBe('sk-a••••9988');
    expect(maskApiSecret('short')).toBe('••••');

    const dataDir = makeTempDir('cove-p1-apitocli-');
    const claudeProfile = materializeCliApiProfile({
      dataDir,
      engineId: 'claude-api-1',
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-test-123456',
      defaultModel: 'claude-sonnet-4-6',
    });
    expect(claudeProfile.targetCliType).toBe('claude');
    expect(claudeProfile.envVars.CLAUDE_CONFIG_DIR).toBe(
      path.join(dataDir, 'cli-profiles', 'claude-api-1')
    );

    const codexProfile = materializeCliApiProfile({
      dataDir,
      engineId: 'codex-relay-1',
      protocol: 'openai',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-openai-test-987654',
      defaultModel: 'gpt-5.4',
    });
    expect(codexProfile.targetCliType).toBe('codex');
    const tomlPath = path.join(dataDir, 'cli-profiles', 'codex-relay-1', 'config.toml');
    expect(fs.existsSync(tomlPath)).toBe(true);
    const tomlText = fs.readFileSync(tomlPath, 'utf8');
    expect(tomlText).toContain('base_url = "https://relay.example.com/v1"');
    expect(tomlText).toContain('env_key = "OPENAI_API_KEY"');

    // Sanitization strips raw secrets and adds mask hints
    const sanitized = sanitizeEngineForClient({
      id: 'codex-relay-1',
      name: 'Relay',
      type: 'codex',
      binaryPath: 'codex',
      defaultModel: 'gpt-5.4',
      defaultEffort: 'medium',
      availableModels: ['gpt-5.4'],
      availableEfforts: ['medium'],
      envVars: codexProfile.envVars,
      healthStatus: 'ok',
      healthMessage: 'ok',
      window3hLimitTokens: 500000,
      window7dLimitTokens: 5000000,
    });
    expect(sanitized.envVars?.OPENAI_API_KEY).toBeUndefined();
    expect(sanitized.envVars?.COVE_API_KEY_SET).toBe('1');
    expect(sanitized.envVars?.COVE_API_KEY_HINT).toBe('sk-o••••7654');

    // Integration test with mocked external fetch
    const runtime: DaemonRuntime = createDaemonRuntime({
      paths: makePaths(dataDir),
      defaultRepoPath: dataDir,
      skipInitialHealthCheck: true,
      seedDemoData: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', resolve));
    const addr = runtime.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.startsWith('http://127.0.0.1')) {
        return origFetch(input, init);
      }
      if (urlStr === 'https://api.anthropic.com/v1/models') {
        return new Response(
          JSON.stringify({ data: [{ id: 'claude-sonnet-4-6' }, { id: 'claude-opus-4-6' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr === 'https://relay.example.com/v1/models') {
        return new Response(
          JSON.stringify({ data: [{ id: 'gpt-5.4' }, { id: 'gpt-5.3-codex' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    try {
      const directDiscover = await discoverCliApiConfig({
        apiKey: 'https://relay.example.com/v1 sk-relay-secret-5566',
      });
      expect(directDiscover.ok).toBe(true);
      expect(directDiscover.targetCliType).toBe('codex');

      const autoRes = await fetch(`${base}/api/engines/autoconnect-cli`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiKey: 'sk-ant-test-secret-9988',
          alias: '我的 Claude API',
        }),
      });
      expect(autoRes.status).toBe(200);
      const autoJson = (await autoRes.json()) as {
        ok: boolean;
        engine: { id: string; type: string; envVars: Record<string, string> };
      };
      expect(autoJson.ok).toBe(true);
      expect(autoJson.engine.type).toBe('claude');
      expect(autoJson.engine.envVars.ANTHROPIC_API_KEY).toBeUndefined();
      expect(autoJson.engine.envVars.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(autoJson.engine.envVars.COVE_API_KEY_SET).toBe('1');
      expect(autoJson.engine.envVars.COVE_API_KEY_HINT).toBe('sk-a••••9988');

      const engineId = autoJson.engine.id;

      // GET /api/engines never leaks raw key
      const listRes = await fetch(`${base}/api/engines`);
      const listJson = (await listRes.json()) as Array<{
        id: string;
        envVars?: Record<string, string>;
      }>;
      const fetched = listJson.find((e) => e.id === engineId);
      expect(fetched?.envVars?.ANTHROPIC_API_KEY).toBeUndefined();
      expect(fetched?.envVars?.COVE_API_KEY_SET).toBe('1');

      // PATCH without secret preserves stored secret in DB
      const patchRes = await fetch(`${base}/api/engines/${engineId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '已重命名 Claude API',
          envVars: {
            CLAUDE_CONFIG_DIR: fetched?.envVars?.CLAUDE_CONFIG_DIR || '',
            COVE_API_KEY_SET: '1',
            COVE_API_KEY_HINT: 'sk-a••••9988',
          },
        }),
      });
      expect(patchRes.status).toBe(200);
      const rawRow = runtime.db
        .prepare('SELECT env_vars FROM engines WHERE id = ?')
        .get(engineId) as { env_vars: string };
      expect(JSON.parse(rawRow.env_vars).ANTHROPIC_API_KEY).toBe('sk-ant-test-secret-9988');

      // Built-in engine cannot be deleted
      const delBuiltin = await fetch(`${base}/api/engines/gemini`, { method: 'DELETE' });
      expect(delBuiltin.status).toBe(400);

      // Attach a role and historical task_run + usage_event to custom engine
      runtime.db
        .prepare(`UPDATE roles SET primary_engine_id = ? WHERE id = 'role-researcher'`)
        .run(engineId);
      runtime.db
        .prepare(
          `INSERT INTO task_runs (id, session_id, project_id, role_id, worker_node_id, engine_id, model, status, started_at, last_heartbeat_at)
           VALUES ('run-hist-1', 'sess-welcome', 'proj-coveworker', 'role-researcher', 'local-main', ?, 'claude-sonnet-4-6', 'completed', 1000, 1000)`
        )
        .run(engineId);
      runtime.db
        .prepare(
          `INSERT INTO usage_events (id, engine_id, run_id, role_id, model, token_input, token_output, created_at)
           VALUES ('use-hist-1', ?, 'run-hist-1', 'role-researcher', 'claude-sonnet-4-6', 100, 50, 1000)`
        )
        .run(engineId);

      // Delete custom engine: preserves history, reassigns role dynamically, cleans profile dir
      const delCustom = await fetch(`${base}/api/engines/${engineId}`, { method: 'DELETE' });
      expect(delCustom.status).toBe(200);
      expect(
        fs.existsSync(path.join(dataDir, 'cli-profiles', engineId))
      ).toBe(false);

      const histRun = runtime.db
        .prepare('SELECT id FROM task_runs WHERE id = ?')
        .get('run-hist-1');
      expect(histRun).toBeDefined();
      const histUsage = runtime.db
        .prepare('SELECT id FROM usage_events WHERE id = ?')
        .get('use-hist-1');
      expect(histUsage).toBeDefined();

      const reassignedRole = runtime.db
        .prepare('SELECT primary_engine_id FROM roles WHERE id = ?')
        .get('role-researcher') as { primary_engine_id: string };
      expect(reassignedRole.primary_engine_id).not.toBe(engineId);
    } finally {
      globalThis.fetch = origFetch;
      await runtime.close();
    }
  });

  it('auto-falls back on same-turn rate limit without lock deadlock and injects <=3000-char handover only on engine switch', async () => {
    const dataDir = makeTempDir('cove-p1-fallback-');
    const runtime: DaemonRuntime = createDaemonRuntime({
      paths: makePaths(dataDir),
      defaultRepoPath: dataDir,
      skipInitialHealthCheck: true,
      seedDemoData: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });

    const recordedSpecs: WorkerTaskSpec[] = [];
    const stubWorker: WorkerNode = {
      id: 'local-main',
      name: 'Stub Local Worker',
      kind: 'local',
      getInfo() {
        return {
          id: 'local-main',
          name: 'Stub Local Worker',
          kind: 'local',
          status: 'online',
          capabilities: ['claude', 'codex', 'gemini', 'generic', 'mock'],
          activeRunCount: 0,
          lastSeenAt: Date.now(),
        };
      },
      supportsEngine: () => true,
      async execute(spec, hooks) {
        recordedSpecs.push(spec);
        if (spec.engine.id === 'gemini') {
          hooks.onRateLimit('gemini', '429 rate limit exceeded', 60_000);
          throw new Error('429 rate limit exceeded');
        }
        return {
          finalText: `OK from ${spec.engine.id}`,
          handoffSummary: 'done',
          inputTokens: 15,
          outputTokens: 25,
          artifactIds: [],
          steps: [],
        };
      },
      cancel: () => false,
    };
    runtime.workerRegistry.registerNode(stubWorker);

    try {
      runtime.db.prepare(`UPDATE engines SET health_status = 'ok' WHERE id IN ('gemini', 'codex')`).run();
      runtime.db
        .prepare(
          `UPDATE roles SET primary_engine_id = 'gemini', primary_model = 'gemini-4-neon-medium',
           fallback_chain = ? WHERE id = 'role-pmo'`
        )
        .run(JSON.stringify([{ engineId: 'codex', model: 'gpt-6-astra', effort: 'medium' }]));

      const project = mapProjectRow(
        runtime.db.prepare('SELECT * FROM projects WHERE id = ?').get('proj-coveworker') as Record<
          string,
          unknown
        >
      ) as Project;
      const role = mapRoleRow(
        runtime.db.prepare('SELECT * FROM roles WHERE id = ?').get('role-pmo') as Record<
          string,
          unknown
        >
      );
      const session = mapSessionRow(
        runtime.db.prepare('SELECT * FROM sessions WHERE id = ?').get('sess-welcome') as Record<
          string,
          unknown
        >
      );

      // Seed prior long conversation turns + current user turn
      const longTurn = '架构讨论细节 '.repeat(300);
      runtime.db
        .prepare(
          `INSERT INTO messages (id, session_id, sender_type, role_id, content, created_at)
           VALUES ('msg-u1', 'sess-welcome', 'user', NULL, ?, 1000),
                  ('msg-r1', 'sess-welcome', 'role', 'role-pmo', ?, 2000),
                  ('msg-u2', 'sess-welcome', 'user', NULL, '请继续实现当前任务', 3000)`
        )
        .run(longTurn, longTurn);

      const res = await runtime.pmo.dispatchRoleTask({
        session,
        project,
        role,
        prompt: '请继续实现当前任务',
        useWorktree: false,
      });

      expect(recordedSpecs.map((s) => s.engine.id)).toEqual(['gemini', 'codex']);
      expect(res.finalText).toBe('OK from codex');
      expect(res.degradedNotice).toContain('触发限流冷却');
      expect(res.degradedNotice).toContain('Codex');

      // Switched run gets concise handover summary (<= 3000 chars for the handover block)
      const codexSysPrompt = recordedSpecs[1].systemPrompt || '';
      expect(codexSysPrompt).toContain('[引擎切换交接摘要');
      const handoverStart = codexSysPrompt.indexOf('[引擎切换交接摘要');
      const handoverSlice = codexSysPrompt.slice(handoverStart).split('\n\n[主工作区')[0];
      expect(handoverSlice.length).toBeLessThanOrEqual(3000);

      // Claude attempt did NOT get handover summary, and lock is completely free after retry
      expect(recordedSpecs[0].systemPrompt || '').not.toContain('[引擎切换交接摘要');
      expect(runtime.pmo.getWriteLock().isLocked(`cwd:${project.repoPath}`)).toBe(false);

      // Next normal turn on same engine (codex -> codex) does NOT inject handover summary
      runtime.db
        .prepare(
          `INSERT INTO messages (id, session_id, sender_type, role_id, content, created_at)
           VALUES ('msg-u3', 'sess-welcome', 'user', NULL, '继续下一步', 4000)`
        )
        .run();
      await runtime.pmo.dispatchRoleTask({
        session,
        project,
        role,
        prompt: '继续下一步',
        useWorktree: false,
        resumeSessionId: 'ext-codex-1',
      });
      expect(recordedSpecs[2].engine.id).toBe('codex');
      expect(recordedSpecs[2].systemPrompt || '').not.toContain('[引擎切换交接摘要');
    } finally {
      await runtime.close();
    }
  });

  it('7. manages hidden standalone scratch workspace (proj-scratch) without polluting project list or goals', async () => {
    const dataDir = makeTempDir('cove-scratch-');
    const runtime: DaemonRuntime = createDaemonRuntime({
      paths: makePaths(dataDir),
      defaultRepoPath: dataDir,
      skipInitialHealthCheck: true,
      seedDemoData: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
    });
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', resolve));
    const addr = runtime.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const projRes = await fetch(`${baseUrl}/api/projects`);
      expect(projRes.status).toBe(200);
      const projects = (await projRes.json()) as Array<{ id: string }>;
      expect(projects.some((p) => p.id === 'proj-scratch')).toBe(false);

      const delRes = await fetch(`${baseUrl}/api/projects/proj-scratch`, {
        method: 'DELETE',
      });
      expect(delRes.status).toBe(400);

      const createSessRes = await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-scratch',
          title: '调研 WebRTC 穿透',
          mode: 'pmo_chat',
          pmoRole: 'task_overview',
          roleId: 'role-pmo',
        }),
      });
      expect(createSessRes.status).toBe(201);
      const created = (await createSessRes.json()) as { id: string; projectId: string; goalId: string | null };
      expect(created.projectId).toBe('proj-scratch');
      expect(created.goalId).toBeNull();

      const listScratchRes = await fetch(`${baseUrl}/api/sessions?projectId=proj-scratch`);
      expect(listScratchRes.status).toBe(200);
      const scratchList = (await listScratchRes.json()) as Array<{ id: string }>;
      expect(scratchList.some((s) => s.id === created.id)).toBe(true);

      const boardGoals = runtime.db
        .prepare('SELECT id FROM goals WHERE project_id = ?')
        .all('proj-scratch');
      expect(boardGoals).toHaveLength(0);
    } finally {
      await runtime.close();
    }
  });
});
