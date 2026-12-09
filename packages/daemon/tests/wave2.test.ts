import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineConfig } from '@coveworker/shared';
import { ApiEngineAdapter } from '../src/adapters/api-engine.js';
import { ClaudeAdapter } from '../src/adapters/claude.js';
import { CodexAdapter, buildCodexExecArgs } from '../src/adapters/codex.js';
import { GeminiAdapter } from '../src/adapters/gemini.js';
import { resolveModelProfile } from '../src/adapters/model-capabilities.js';
import { createDaemonRuntime } from '../src/api/server.js';
import { createDatabase } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { ContextManager } from '../src/orchestrator/context.js';
import { parseRoleMentions } from '../src/orchestrator/pmo.js';
import { LocalWorkerNode } from '../src/workers/local-worker.js';
import { createWorktree } from '../src/workers/worktree.js';

const engine: EngineConfig = {
  id: 'wave2', name: 'Fixture', type: 'api', binaryPath: '', argsTemplate: 'openai',
  defaultModel: 'gpt-5.4', defaultEffort: 'high', availableModels: [], availableEfforts: [],
  healthStatus: 'ok', healthMessage: '', window3hLimitTokens: 0, window7dLimitTokens: 0,
};
const options = { engine, prompt: 'test', cwd: os.tmpdir(), permission: 'read_only' as const, onEvent: vi.fn() };
const disposable: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const item of disposable.splice(0)) fs.rmSync(item, { force: true, recursive: true });
});

describe('model capabilities at the adapter boundary', () => {
  it('runs an orchestrator model once with no unsupported effort argument', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave2-agy-'));
    disposable.push(dir);
    const bin = path.join(dir, 'agy');
    fs.writeFileSync(bin, `#!/bin/sh
echo invocation >> count
printf '%s\\n' "$@" > argv
echo '{"text":"ok"}'
`, { mode: 0o700 });
    const model = 'gemini-pro-orchestrator-neon';
    const result = await new GeminiAdapter().run({
      ...options, cwd: dir, engine: { ...engine, type: 'gemini', binaryPath: bin }, model, effort: 'max',
    });
    expect(result).toBe('ok');
    expect(fs.readFileSync(path.join(dir, 'count'), 'utf8').trim()).toBe('invocation');
    const args = fs.readFileSync(path.join(dir, 'argv'), 'utf8').split('\n');
    expect(args).toContain(model);
    expect(args).not.toContain('--effort');
    expect(args).toContain('--sandbox');
    expect(args).not.toContain('--dangerously-skip-permissions');
    const settingsIdx = args.indexOf('--settings');
    expect(settingsIdx).toBeGreaterThan(-1);
    const parsedSettings = JSON.parse(args[settingsIdx + 1]);
    expect(parsedSettings.permissions.allow).toEqual(expect.arrayContaining(['read_file(*)', 'command(*)']));
    expect(parsedSettings.permissions.deny).toEqual(expect.arrayContaining(['write_file(*)', 'write_file', 'edit_file']));
  });

  it('negotiates known variants, explicit empty profiles, reasoning budgets and thread support', () => {
    const agy = { ...engine, availableModels: ['family-low', 'family-high'] };
    expect(resolveModelProfile(agy, 'family-low', 'max', 'agy')).toMatchObject({ model: 'family-high', resume: true });
    expect(resolveModelProfile(agy, 'unknown', 'high', 'gemini').resume).toBe(false);
    const codex = { ...engine, type: 'codex' as const, modelEfforts: { disabled: [], small: ['low'] } };
    expect(buildCodexExecArgs({ ...options, engine: codex, model: 'disabled' }).join(' ')).not.toContain('model_reasoning_effort');
    expect(buildCodexExecArgs({ ...options, engine: codex, model: 'small' })).toContain('model_reasoning_effort="low"');
    expect(buildCodexExecArgs({ ...options, engine: codex, permission: 'read_only' })).not.toContain('sandbox_workspace_write.network_access=true');
    expect(buildCodexExecArgs({ ...options, engine: codex, permission: 'worktree_write' })).toContain('sandbox_workspace_write.network_access=true');
    expect(resolveModelProfile(engine, 'claude-haiku-4', 'high', 'anthropic').thinking).toBe(false);
    expect(resolveModelProfile(engine, 'claude-sonnet-4-6', 'high', 'anthropic')).toMatchObject({ thinking: true, effort: 'high' });
    expect(resolveModelProfile(engine, 'gpt-5.4', 'xhigh', 'openai').effort).toBe('xhigh');
  });
});

describe('native harness selection and bounded HTTP fallback', () => {
  it.each(['anthropic', 'openai'] as const)('uses the native %s harness by default', async format => {
    const isClaude = format === 'anthropic';
    const cli = vi.spyOn(isClaude ? ClaudeAdapter.prototype : CodexAdapter.prototype, 'run').mockResolvedValue('native');
    const http = vi.fn();
    vi.stubGlobal('fetch', http);
    const config = { ...engine, envVars: {
      COVE_API_FORMAT: format, COVE_API_BASE_URL: 'https://wave2.invalid/v1',
      COVE_API_CLI_BIN: process.execPath, COVE_API_KEY: 'fixture',
    } };
    expect(await new ApiEngineAdapter().run({ ...options, engine: config, resumeSessionId: 'cove-api-old' })).toBe('native');
    const job = cli.mock.calls[0][0];
    expect(job.resumeSessionId).toBeNull();
    expect(job.permission).toBe('read_only');
    if (isClaude) expect(job.extraCliFlags).toContain('--bare');
    else {
      expect(job.engine.envVars?.CODEX_HOME).toContain('coveworker-api-codex-homes');
      expect(job.extraCliFlags).toContain('model_providers.cove_api.wire_api="responses"');
    }
    expect(http).not.toHaveBeenCalled();
  });

  it('injects Streamable HTTP coveworker MCP config and allowedTools into Claude harness runs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave2-claude-mcp-'));
    disposable.push(dir);
    const bin = path.join(dir, 'claude');
    fs.writeFileSync(bin, `#!/bin/sh
printf '%s\\n' "$@" > argv
echo '{"type":"result","result":"ok"}'
`, { mode: 0o700 });
    const mcpUrl = 'http://127.0.0.1:4321/mcp?projectId=proj-1&mcpToken=cove_run_test';
    const out = await new ApiEngineAdapter().run({
      ...options,
      cwd: dir,
      mcpHttpUrl: mcpUrl,
      engine: {
        ...engine,
        envVars: {
          COVE_API_FORMAT: 'anthropic',
          COVE_API_BASE_URL: 'https://wave2.invalid/v1',
          COVE_API_CLI_BIN: bin,
          COVE_API_KEY: 'fixture',
        },
      },
    });
    expect(out).toBe('ok');
    const args = fs.readFileSync(path.join(dir, 'argv'), 'utf8').split('\n');
    expect(args).toContain('--bare');
    expect(args).toContain('--allowedTools');
    expect(args).toContain('mcp__coveworker__*');
    const mcpIdx = args.indexOf('--mcp-config');
    expect(mcpIdx).toBeGreaterThan(-1);
    expect(JSON.parse(args[mcpIdx + 1])).toEqual({
      mcpServers: { coveworker: { type: 'http', url: mcpUrl } },
    });
  });

  it.each(['anthropic', 'openai'] as const)('executes one read-only tool and sends the matching %s result', async format => {
    const first = format === 'anthropic'
      ? { content: [{ type: 'tool_use', id: 't', name: 'read_file', input: { path: 'a.txt' } }] }
      : { choices: [{ message: { tool_calls: [{ id: 't', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }] } }] };
    const last = format === 'anthropic' ? { content: [{ type: 'text', text: 'done' }] } : { choices: [{ message: { content: 'done' } }] };
    const http = vi.fn().mockResolvedValueOnce(Response.json(first)).mockResolvedValueOnce(Response.json(last));
    vi.stubGlobal('fetch', http);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave2-tools-'));
    disposable.push(dir);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'fixture-data');
    const config = { ...engine, envVars: { COVE_API_FORMAT: format, COVE_API_BASE_URL: 'http://localhost/v1' } };
    expect(await new ApiEngineAdapter().run({ ...options, cwd: dir, engine: config })).toBe('done');
    const payload = JSON.parse(http.mock.calls[1][1].body);
    expect(JSON.stringify(payload.tools)).not.toContain('write_file');
    expect(JSON.stringify(payload.messages.at(-1))).toContain('fixture-data');
    expect(JSON.stringify(payload.messages.at(-1))).toContain(format === 'anthropic' ? 'tool_use_id' : 'tool_call_id');
  });

  it('learns an unsupported HTTP effort without retrying the next task', async () => {
    const success = () => Response.json({ choices: [{ message: { content: 'ok' } }] });
    const http = vi.fn().mockResolvedValueOnce(new Response('reasoning_effort unsupported', { status: 422 }))
      .mockImplementation(async () => success());
    vi.stubGlobal('fetch', http);
    const job = { ...options, engine: { ...engine, id: 'reject-effort', envVars: { COVE_API_BASE_URL: 'http://localhost/v1' } } };
    for (let i = 0; i < 2; i++) expect(await new ApiEngineAdapter().run(job)).toBe('ok');
    expect(http.mock.calls.map(call => JSON.parse(call[1].body).reasoning_effort)).toEqual(['high', undefined, undefined]);
  });
});

describe('PMO context window', () => {
  const sessionId = 'sess-welcome';
  function setup() {
    const db = createDatabase(':memory:');
    seedDatabase(db, { seedDemoData: true });
    db.prepare("UPDATE sessions SET token_used = 7998, token_budget = 10000, external_session_id = 'old' WHERE id = ?").run(sessionId);
    return { db, ctx: new ContextManager(db) };
  }

  it('rotates at 80%, preserves the transcript and ignores an obsolete generation', () => {
    const { ctx, db } = setup();
    try {
      const before = db.prepare('SELECT id, content FROM messages WHERE session_id = ? ORDER BY rowid').all(sessionId);
      expect(ctx.addSessionTokens(sessionId, 1, 0)?.compactionCount).toBe(0);
      const after = ctx.addSessionTokens(sessionId, 1, 0)!;
      expect(after).toMatchObject({ externalSessionId: null, compactionCount: 1 });
      const late = ctx.addSessionTokens(sessionId, 50_000, 0);
      expect(late?.tokenUsed).toBe(after.tokenUsed);
      expect(late?.compactionCount).toBe(1);
      const all = db.prepare('SELECT id, content FROM messages WHERE session_id = ? ORDER BY rowid').all(sessionId);
      expect(all.slice(0, -1)).toEqual(before);
      expect(all).toHaveLength(before.length + 1);
    } finally { db.close(); }
  });

  it('rolls back usage and thread rotation when the anchor cannot be stored', () => {
    const { ctx, db } = setup();
    try {
      db.exec("CREATE TRIGGER reject_anchor BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'test failure'); END");
      expect(() => ctx.addSessionTokens(sessionId, 2)).toThrow('test failure');
      expect(db.prepare('SELECT token_used, external_session_id, compaction_count FROM sessions WHERE id = ?').get(sessionId))
        .toMatchObject({ token_used: 7998, external_session_id: 'old', compaction_count: 0 });
    } finally { db.close(); }
  });
});

it('carries the full committed anchor and subsequent messages through an actual PMO engine switch', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave2-chat-'));
  disposable.push(dataDir);
  const runtime = createDaemonRuntime({
    defaultRepoPath: dataDir, seedDemoData: true, skipInitialHealthCheck: true,
    disableAutoResume: true, disableAutoUpdateCheck: true,
    paths: { port: 0, dataDir, dbPath: ':memory:', worktreeRoot: path.join(dataDir, 'trees'),
      snapshotRoot: path.join(dataDir, 'snapshots'), mcpConfigRoot: path.join(dataDir, 'mcp'),
      stallThresholdMs: 90000, heartbeatIntervalMs: 30000 },
  });
  try {
    const session = runtime.pmo.getPrimaryPmoSession('proj-coveworker')!;
    runtime.db.prepare('UPDATE sessions SET token_budget = 10000, token_used = 7999 WHERE id = ?').run(session.id);
    runtime.db.prepare("UPDATE engines SET health_status = 'ok' WHERE id IN ('codex', 'mock')").run();
    let emitLateId: ((id: string) => void) | undefined;
    const execute = vi.spyOn(runtime.workerRegistry.pickWorker('mock'), 'execute').mockImplementation(async (job, hooks) => {
      if (job.engine.id === 'mock') emitLateId = hooks.onExternalSessionId;
      hooks.onExternalSessionId('thread-' + job.engine.id);
      return { finalText: 'saved-reply', handoffSummary: 'run-summary', inputTokens: 10, outputTokens: 1,
        steps: [], artifactIds: [] };
    });
    await runtime.pmo.handleChat(session.id, { content: 'Keep all details', engineOverride: 'mock' });
    const anchor = runtime.db.prepare("SELECT content FROM messages WHERE session_id = ? AND json_extract(metadata,'$.kind') = 'compaction_anchor'").get(session.id) as { content: string };
    expect(anchor.content).toContain('run-summary');
    expect(anchor.content).not.toContain('[near/');
    emitLateId!('obsolete-thread');
    const readThread = () => runtime.db.prepare('SELECT external_session_id FROM sessions WHERE id = ?').get(session.id);
    expect(readThread()).toMatchObject({ external_session_id: null });
    await runtime.pmo.handleChat(session.id, { content: 'Continue', engineOverride: 'codex' });
    const next = execute.mock.calls.at(-1)![0];
    expect(next.engine.id).toBe('codex');
    expect(next.resumeSessionId).toBeNull();
    expect(next.systemPrompt).toContain(anchor.content);
    expect(next.systemPrompt).toContain('saved-reply');
    expect(readThread()).toMatchObject({ external_session_id: 'thread-codex' });
  } finally { await runtime.close(); }
});

describe('unified workbench architecture (local asset bridge, dual-lane pool, worktree env bootstrap)', () => {
  it('streams local media via /api/local-file while blocking sensitive .env and key files', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave2-asset-'));
    disposable.push(dataDir);
    const imgPath = path.join(dataDir, 'lookbook_12x.jpg');
    const envPath = path.join(dataDir, '.env');
    fs.writeFileSync(imgPath, 'fake-jpeg-bytes');
    fs.writeFileSync(envPath, 'SECRET=123');

    const runtime = createDaemonRuntime({
      defaultRepoPath: dataDir,
      seedDemoData: false,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
      paths: {
        port: 0,
        dataDir,
        dbPath: ':memory:',
        worktreeRoot: path.join(dataDir, 'trees'),
        snapshotRoot: path.join(dataDir, 'snapshots'),
        mcpConfigRoot: path.join(dataDir, 'mcp'),
        stallThresholdMs: 90000,
        heartbeatIntervalMs: 30000,
      },
    });
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = runtime.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const okRes = await fetch(
        `http://127.0.0.1:${port}/api/local-file?path=${encodeURIComponent(`file://${imgPath}#L1`)}`
      );
      expect(okRes.status).toBe(200);
      expect(await okRes.text()).toBe('fake-jpeg-bytes');

      const blockedRes = await fetch(
        `http://127.0.0.1:${port}/api/local-file?path=${encodeURIComponent(envPath)}`
      );
      expect(blockedRes.status).toBe(404);
    } finally {
      await runtime.close();
    }
  });

  it('never starves interactive primary chat when background worktree pool is full', async () => {
    const db = createDatabase(':memory:');
    try {
      const node = new LocalWorkerNode(new ContextManager(db), 1);
      const mockEngine: EngineConfig = { ...engine, id: 'mock', type: 'mock', defaultModel: 'cove-sim-v1' };
      let releaseBg!: () => void;
      const bgGate = new Promise<void>((r) => {
        releaseBg = r;
      });
      const registryMod = await import('../src/adapters/registry.js');
      const fakeAdapter = {
        type: 'mock' as const,
        checkHealth: async () => ({ status: 'ok' as const, binaryPath: 'mock', message: 'ok' }),
        run: async (opts: { prompt: string; onEvent: (ev: { type: 'done'; finalText: string }) => void }) => {
          if (opts.prompt === 'bg-long') await bgGate;
          opts.onEvent({ type: 'done', finalText: `done:${opts.prompt}` });
          return `done:${opts.prompt}`;
        },
      };
      vi.spyOn(registryMod, 'getCliAdapter').mockReturnValue(fakeAdapter);

      const hooks = {
        onHeartbeat: () => {},
        onTextDelta: () => {},
        onTraceStep: () => {},
        onExternalSessionId: () => {},
        onRateLimit: () => {},
      };
      const bgPromise = node.execute(
        {
          runId: 'run-bg',
          sessionId: 's-bg',
          projectId: 'p1',
          roleId: 'role-backend',
          roleSlug: 'backend',
          engine: mockEngine,
          permission: 'worktree_write',
          cwd: os.tmpdir(),
          prompt: 'bg-long',
          lane: 'background',
        },
        hooks
      );
      const fastRes = await node.execute(
        {
          runId: 'run-fast',
          sessionId: 's-primary',
          projectId: 'p1',
          roleId: 'role-pmo',
          roleSlug: 'pmo',
          engine: mockEngine,
          permission: 'worktree_write',
          cwd: os.tmpdir(),
          prompt: 'interactive-chat',
          lane: 'interactive',
        },
        hooks
      );
      expect(fastRes.finalText).toBe('done:interactive-chat');
      releaseBg();
      const bgRes = await bgPromise;
      expect(bgRes.finalText).toBe('done:bg-long');
    } finally {
      db.close();
    }
  });

  it('auto-bootstraps gitignored .env into isolated worktrees without dirtying git status', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wave2-wt-env-'));
    disposable.push(root);
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'dev@covestack.local'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Cove Dev'], { cwd: repo });
    fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n');
    fs.writeFileSync(path.join(repo, 'index.ts'), 'export const x = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });
    fs.writeFileSync(path.join(repo, '.env'), 'LOCAL_KEY=works\n');

    const db = createDatabase(':memory:');
    seedDatabase(db, { defaultRepoPath: repo, seedDemoData: false });
    try {
      const wt = await createWorktree({
        db,
        worktreeRoot: path.join(root, 'worktrees'),
        projectId: 'proj-coveworker',
        repoPath: repo,
      });
      expect(fs.readFileSync(path.join(wt.path, '.env'), 'utf8')).toBe('LOCAL_KEY=works\n');
      const statusOut = execFileSync('git', ['status', '--porcelain'], { cwd: wt.path, encoding: 'utf8' });
      expect(statusOut.trim()).toBe('');
    } finally {
      db.close();
    }
  });

  it('allows switching Genie roles mid-conversation inside a branch task_overview session', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave2-role-switch-'));
    disposable.push(dataDir);
    const runtime = createDaemonRuntime({
      defaultRepoPath: dataDir,
      seedDemoData: false,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
      paths: {
        port: 0,
        dataDir,
        dbPath: ':memory:',
        worktreeRoot: path.join(dataDir, 'trees'),
        snapshotRoot: path.join(dataDir, 'snapshots'),
        mcpConfigRoot: path.join(dataDir, 'mcp'),
        stallThresholdMs: 90000,
        heartbeatIntervalMs: 30000,
      },
    });
    try {
      runtime.db.prepare("UPDATE roles SET primary_engine_id = 'mock'").run();
      const goalId = 'goal-coinbase-video';
      runtime.db
        .prepare(
          `INSERT INTO goals(id, project_id, title, status, assigned_role_id, created_at, updated_at)
           VALUES (?, 'proj-coveworker', 'Coinbase 30s Launch Video', 'developing', 'role-backend', 0, 0)`
        )
        .run(goalId);
      const overview = runtime.pmo.ensureTaskOverviewSession(goalId);
      const execute = vi
        .spyOn(runtime.workerRegistry.pickWorker('mock'), 'execute')
        .mockImplementation(async (job, hooks) => {
          hooks.onExternalSessionId('thread-' + job.roleId);
          return {
            finalText: `reply-from-${job.roleId}`,
            handoffSummary: 'ok',
            inputTokens: 10,
            outputTokens: 5,
            steps: [],
            artifactIds: [],
          };
        });

      await runtime.pmo.handleChat(overview.id, { content: 'First turn plan', roleId: 'role-backend' });
      const res2 = await runtime.pmo.handleChat(overview.id, {
        content: 'Second turn design UI',
        roleId: 'role-frontend',
      });

      expect(res2.assistantMessages[0].roleId).toBe('role-frontend');
      expect(res2.assistantMessages[0].content).toBe('reply-from-role-frontend');
      const secondJob = execute.mock.calls[1][0];
      expect(secondJob.roleId).toBe('role-frontend');
      expect(secondJob.resumeSessionId).toBeNull();
      expect(secondJob.systemPrompt).toContain('reply-from-role-backend');
      const updatedGoal = runtime.db
        .prepare('SELECT assigned_role_id FROM goals WHERE id = ?')
        .get(goalId) as { assigned_role_id: string };
      expect(updatedGoal.assigned_role_id).toBe('role-frontend');
    } finally {
      await runtime.close();
    }
  });

  it('resolves spaced multi-word @Genie names accurately and routes @Specialist replies exclusively into the child level', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave2-hierarchy-'));
    disposable.push(dataDir);
    const runtime = createDaemonRuntime({
      defaultRepoPath: dataDir,
      seedDemoData: false,
      skipInitialHealthCheck: true,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
      paths: {
        port: 0,
        dataDir,
        dbPath: ':memory:',
        worktreeRoot: path.join(dataDir, 'trees'),
        snapshotRoot: path.join(dataDir, 'snapshots'),
        mcpConfigRoot: path.join(dataDir, 'mcp'),
        stallThresholdMs: 90000,
        heartbeatIntervalMs: 30000,
      },
    });
    try {
      runtime.db.prepare("UPDATE roles SET primary_engine_id = 'mock'").run();
      runtime.db
        .prepare(
          `INSERT INTO roles (
            id, slug, name, title, avatar_key, accent_color, permission,
            description, system_prompt, primary_engine_id, primary_model, primary_effort,
            fallback_chain, is_coordinator, sort_order
          ) VALUES
            ('role-producer', 'launch-video-producer', 'Launch Video 制片老师', 'Producer', 'idea', '#f59e0b', 'worktree_write', '', 'producer', 'mock', 'cove-sim-v1', 'medium', '[]', 0, 20),
            ('role-analyst', 'launch-video-analyst', 'Launch 拆片官', 'Analyst', 'backend', '#6366f1', 'full_write', '', 'analyst', 'mock', 'cove-sim-v1', 'medium', '[]', 0, 21)`
        )
        .run();

      const allRoles = runtime.pmo.listRoles();
      const mentioned = parseRoleMentions(
        '你把这些没拆解的视频 全部都给我安排 @Launch 拆片官 给我拆解了',
        allRoles
      );
      expect(mentioned.map((r) => r.id)).toEqual(['role-analyst']);

      const goalId = 'goal-parent-video';
      runtime.db
        .prepare(
          `INSERT INTO goals(id, project_id, title, status, assigned_role_id, created_at, updated_at)
           VALUES (?, 'proj-coveworker', 'Coinbase Launch', 'developing', 'role-reviewer', 0, 0)`
        )
        .run(goalId);
      const parentSess = runtime.pmo.ensureTaskOverviewSession(goalId);

      vi.spyOn(runtime.workerRegistry.pickWorker('mock'), 'execute').mockImplementation(
        async (job, hooks) => {
          hooks.onExternalSessionId('thread-' + job.sessionId);
          return {
            finalText: `child-only-reply-from-${job.roleId}-in-${job.sessionId}`,
            handoffSummary: 'done',
            inputTokens: 8,
            outputTokens: 4,
            steps: [],
            artifactIds: [],
          };
        }
      );

      const parentRes = await runtime.pmo.handleChat(parentSess.id, {
        content: '你把这些没拆解的视频 全部都给我安排 @Launch 拆片官 给我拆解了',
      });
      // Upper level releases immediately without duplicating the child specialist's full reply
      expect(parentRes.assistantMessages).toHaveLength(0);

      const childRow = runtime.db
        .prepare(
          `SELECT id, parent_session_id FROM sessions
           WHERE goal_id = ? AND role_id = 'role-analyst' AND pmo_role = 'task_genie'`
        )
        .get(goalId) as { id: string; parent_session_id: string };
      expect(childRow).toBeTruthy();
      expect(childRow.parent_session_id).toBe(parentSess.id);

      await vi.waitFor(() => {
        const childReplies = runtime.db
          .prepare(
            `SELECT content FROM messages WHERE session_id = ? AND sender_type = 'role'`
          )
          .all(childRow.id) as Array<{ content: string }>;
        expect(childReplies).toHaveLength(1);
        expect(childReplies[0].content).toContain(
          `child-only-reply-from-role-analyst-in-${childRow.id}`
        );
      });

      const parentRoleReplies = runtime.db
        .prepare(`SELECT id FROM messages WHERE session_id = ? AND sender_type = 'role'`)
        .all(parentSess.id);
      expect(parentRoleReplies).toHaveLength(0);
    } finally {
      await runtime.close();
    }
  });
});
