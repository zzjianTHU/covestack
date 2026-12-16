import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { resolveHeadlessAdditionalDirs } from '../src/adapters/base.js';
import { buildClaudeRunArgs } from '../src/adapters/claude.js';
import { buildCodexExecArgs } from '../src/adapters/codex.js';
import { readTools } from '../src/mcp/scope.js';
import { createCoveMcpServer } from '../src/mcp/tools.js';
import {
  createAgyStepParser,
  formatAgyAuthError,
  isAgyAuthError,
} from '../src/adapters/gemini.js';
import { GenericCliAdapter } from '../src/adapters/generic.js';
import { checkAllEngines } from '../src/adapters/registry.js';
import { isAllowedHost, isAllowedOrigin } from '../src/api/local-access.js';
import { createDaemonRuntime, type DaemonRuntime } from '../src/api/server.js';
import {
  buildEnrichedEnv,
  invalidateDarwinProxyCache,
  mergeLocalNoProxy,
  type DaemonPaths,
} from '../src/config.js';
import { createDatabase, mapRoleRow } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { scanDestructiveDbChanges } from '../src/delivery/db-guard.js';
import { ContextManager } from '../src/orchestrator/context.js';
import { HeartbeatWatchdog } from '../src/orchestrator/heartbeat.js';
import {
  buildBlindAdvisorPrompt,
  buildCliInjectionPreview,
  detectGenieBlockerReport,
  hasExplicitTaskCreationIntent,
  isReadOnlyReviewIntent,
  parseRoleMentions,
  parseSkillMentions,
} from '../src/orchestrator/pmo.js';
import { QuotaTracker } from '../src/orchestrator/quota.js';
import { readDiscoveredSkillFile, scanSkills } from '../src/skills/scanner.js';
import {
  archiveAndRemoveWorktree,
  createWorktree,
  getWorktreeDiff,
  listGitWorktreePaths,
  mergeWorktreeToLocal,
  resolveGitToplevelSync,
} from '../src/workers/worktree.js';
import { WorktreeWriteLock } from '../src/workers/write-lock.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('CoveWorker Daemon Core', () => {
  it('seeds 9 preset roles, 5 engines, and default project idempotently', () => {
    const db = createDatabase(':memory:');
    seedDatabase(db, { defaultRepoPath: '/tmp/sample-repo' });
    seedDatabase(db, { defaultRepoPath: '/tmp/sample-repo' });

    const roleCount = (db.prepare('SELECT COUNT(*) as c FROM roles').get() as { c: number }).c;
    const engineCount = (db.prepare('SELECT COUNT(*) as c FROM engines').get() as { c: number }).c;
    const projectCount = (db.prepare('SELECT COUNT(*) as c FROM projects').get() as { c: number }).c;
    const goalCount = (db.prepare('SELECT COUNT(*) as c FROM goals').get() as { c: number }).c;

    expect(roleCount).toBe(9);
    expect(engineCount).toBe(5);
    expect(projectCount).toBe(1);
    expect(goalCount).toBe(0);
    db.close();
  });

  it('creates isolated Git Worktree, inspects diff, and archives+removes cleanly', async () => {
    const tmpRoot = makeTempDir('cove-git-');
    const repoDir = path.join(tmpRoot, 'repo');
    const worktreeRoot = path.join(tmpRoot, 'worktrees');
    const snapshotRoot = path.join(tmpRoot, 'snapshots');
    fs.mkdirSync(repoDir, { recursive: true });

    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@coveworker.local'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'Cove Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# hello\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    const db = createDatabase(':memory:');
    seedDatabase(db, { defaultRepoPath: repoDir, seedDemoData: true });

    const wt = await createWorktree({
      db,
      worktreeRoot,
      projectId: 'proj-coveworker',
      repoPath: repoDir,
      goalId: 'goal-cli-bridge',
      branchName: 'cove/test-wt',
      baseBranch: 'main',
    });

    expect(fs.existsSync(wt.path)).toBe(true);
    fs.writeFileSync(path.join(wt.path, 'README.md'), '# hello\nupdated line\n', 'utf8');
    fs.writeFileSync(path.join(wt.path, 'new-file.ts'), 'export const x = 1;\n', 'utf8');

    const diff = await getWorktreeDiff(wt);
    expect(diff.filesChanged).toBeGreaterThanOrEqual(2);
    expect(diff.diffText).toContain('updated line');
    expect(diff.diffText).toContain('new-file.ts');

    const cleaned = await archiveAndRemoveWorktree({
      db,
      snapshotRoot,
      worktreeId: wt.id,
      repoPath: repoDir,
      deleteBranch: true,
      reason: 'test_cleanup',
    });

    expect(cleaned.status).toBe('removed');
    expect(cleaned.snapshotPath && fs.existsSync(cleaned.snapshotPath)).toBe(true);
    expect(fs.existsSync(wt.path)).toBe(false);

    const activePaths = await listGitWorktreePaths(repoDir);
    expect(activePaths).not.toContain(wt.path);
    db.close();
  });

  it('detects stalled task runs via HeartbeatWatchdog and marks Goal stalled', () => {
    const db = createDatabase(':memory:');
    seedDatabase(db, { seedDemoData: true });
    const watchdog = new HeartbeatWatchdog(db, 1000, 10000);

    const now = Date.now();
    db.prepare(
      `INSERT INTO task_runs (
        id, session_id, project_id, goal_id, role_id, worker_node_id,
        engine_id, status, started_at, last_heartbeat_at
      ) VALUES ('run-stale', 'sess-welcome', 'proj-coveworker', 'goal-cli-bridge', 'role-backend', 'local-main', 'mock', 'running', ?, ?)`
    ).run(now - 5000, now - 5000);

    const stalledCount = watchdog.checkStalledRuns(now);
    expect(stalledCount).toBe(1);

    const runRow = db.prepare('SELECT status FROM task_runs WHERE id = ?').get('run-stale') as { status: string };
    const goalRow = db.prepare('SELECT runtime_health FROM goals WHERE id = ?').get('goal-cli-bridge') as {
      runtime_health: string;
    };

    expect(runRow.status).toBe('stalled');
    expect(goalRow.runtime_health).toBe('stalled');

    watchdog.recordHeartbeat('run-stale');
    const recoveredGoal = db.prepare('SELECT runtime_health FROM goals WHERE id = ?').get('goal-cli-bridge') as {
      runtime_health: string;
    };
    expect(recoveredGoal.runtime_health).toBe('active');
    db.close();
  });

  it('collapses large tool output and performs anchor-preserving compaction', () => {
    const db = createDatabase(':memory:');
    seedDatabase(db, { seedDemoData: true });
    const ctx = new ContextManager(db);

    const bigOutput = 'A'.repeat(2500);
    const collapsed = ctx.collapseToolOutput('run-1', 'vitest', bigOutput);
    expect(collapsed.collapsed).toBe(true);
    expect(collapsed.artifactId).toBeTruthy();

    const stored = ctx.getArtifact(collapsed.artifactId!);
    expect(stored?.rawOutput).toBe(bigOutput);

    db.prepare(`UPDATE sessions SET external_session_id = 'ext-123', token_used = 150000 WHERE id = 'sess-welcome'`).run();
    const { session } = ctx.compactSession('sess-welcome');
    expect(session.externalSessionId).toBeNull();
    expect(session.compactionCount).toBe(1);
    expect(session.tokenUsed).toBeLessThan(150000);
    db.close();
  });

  it('parses @role mentions and isolates blind-review prompts from PMO drafts', () => {
    const db = createDatabase(':memory:');
    seedDatabase(db, { seedDemoData: true });
    const roles = db.prepare('SELECT * FROM roles ORDER BY sort_order ASC').all() as Record<string, unknown>[];
    const mapped = roles.map((r) => ({
      id: String(r.id),
      slug: String(r.slug),
      name: String(r.name),
      title: String(r.title),
      avatarKey: String(r.avatar_key),
      accentColor: String(r.accent_color),
      permission: r.permission as 'read_only' | 'worktree_write' | 'full_write',
      description: String(r.description),
      systemPrompt: String(r.system_prompt),
      primaryEngineId: String(r.primary_engine_id),
      primaryModel: String(r.primary_model),
      primaryEffort: String(r.primary_effort),
      fallbackChain: [],
      skillNames: [],
      isCoordinator: Boolean(r.is_coordinator),
      sortOrder: Number(r.sort_order),
    }));

    const parsed = parseRoleMentions('先让@点子王出方案，再交给@后端写模块，最后@审一下', mapped);
    expect(parsed.map((r) => r.slug)).toEqual(['idea-king', 'backend', 'reviewer']);

    const blindPrompt = buildBlindAdvisorPrompt(
      {
        id: 'p1',
        name: 'Demo',
        repoPath: '/tmp/demo',
        defaultBranch: 'main',
        firstPrinciples: '轻量调度第一',
        deliveryProfile: {
          autoCreatePr: true,
          maxReviewRounds: 2,
          autoMergeLowRisk: true,
          autoCleanupWorktree: true,
          blockDestructiveDb: true,
        },
        createdAt: 0,
        updatedAt: 0,
      },
      '帮我设计插件扩展架构'
    );
    expect(blindPrompt).toContain('轻量调度第一');
    expect(blindPrompt).toContain('帮我设计插件扩展架构');
    expect(blindPrompt).not.toContain('PMO草稿');
    db.close();
  });

  it('checks real local engines cleanly without throwing even on broken CLIs', async () => {
    const db = createDatabase(':memory:');
    seedDatabase(db, { seedDemoData: true });
    const engines = await checkAllEngines(db);
    expect(engines.length).toBe(5);
    const mock = engines.find((e) => e.id === 'mock');
    expect(mock?.healthStatus).toBe('ok');
    db.close();
  });

  it('executes custom generic CLI adapter via argsTemplate and triggers worker quota fallback at 80%', async () => {
    const tmpDir = makeTempDir('cove-generic-');
    const scriptPath = path.join(tmpDir, 'custom-cli.sh');
    fs.writeFileSync(
      scriptPath,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "custom-cli 1.0.0"; exit 0; fi\necho "CUSTOM_OK:$*"\n',
      { mode: 0o755 }
    );

    const adapter = new GenericCliAdapter();
    const health = await adapter.checkHealth({
      id: 'custom',
      name: 'Custom CLI',
      type: 'generic',
      binaryPath: scriptPath,
      defaultModel: 'deepseek-r2',
      defaultEffort: 'high',
      availableModels: ['deepseek-r2'],
      availableEfforts: ['high'],
      argsTemplate: '--model {{model}} --prompt {{prompt}}',
      healthStatus: 'ok',
      healthMessage: '',
      window3hLimitTokens: 1000,
      window7dLimitTokens: 10000,
    });
    expect(health.status).toBe('ok');

    const output = await adapter.run({
      engine: {
        id: 'custom',
        name: 'Custom CLI',
        type: 'generic',
        binaryPath: scriptPath,
        defaultModel: 'deepseek-r2',
        defaultEffort: 'high',
        availableModels: ['deepseek-r2'],
        availableEfforts: ['high'],
        argsTemplate: '--model {{model}} --prompt {{prompt}}',
        healthStatus: 'ok',
        healthMessage: '',
        window3hLimitTokens: 1000,
        window7dLimitTokens: 10000,
      },
      prompt: 'hello world',
      cwd: tmpDir,
      permission: 'read_only',
      onEvent: () => {},
    });
    expect(output).toContain('CUSTOM_OK:--model deepseek-r2');

    // Verify 80% quota fallback for worker roles while preserving PMO
    const db = createDatabase(':memory:');
    seedDatabase(db, { seedDemoData: true });
    db.prepare(`UPDATE engines SET health_status = 'ok', window_3h_limit_tokens = 1000`).run();
    const tracker = new QuotaTracker(db);
    tracker.recordUsage('codex', 'r1', 'role-backend', 'gpt-6.2-astra', 500, 350); // 85% > 80%

    const backendRole = mapRoleRow(
      db.prepare('SELECT * FROM roles WHERE id = ?').get('role-backend') as Record<string, unknown>
    );
    const resolved = tracker.resolveEngineForRole(backendRole);
    expect(resolved.degraded).toBe(true);
    expect(resolved.engine.id).not.toBe('codex');
    db.close();
  });

  it('runs end-to-end REST orchestration, fallback quota, idea triage, and decision resolution', async () => {
    const dataDir = makeTempDir('cove-e2e-');
    const paths: DaemonPaths = {
      port: 0,
      dataDir,
      dbPath: path.join(dataDir, 'test.db'),
      worktreeRoot: path.join(dataDir, 'worktrees'),
      snapshotRoot: path.join(dataDir, 'snapshots'),
      mcpConfigRoot: path.join(dataDir, 'mcp'),
      stallThresholdMs: 90_000,
      heartbeatIntervalMs: 30_000,
    };

    const runtime: DaemonRuntime = createDaemonRuntime({
      paths,
      defaultRepoPath: dataDir,
      skipInitialHealthCheck: true,
      seedDemoData: true,
    });

    // Switch PMO & workers to mock for deterministic zero-token integration test
    runtime.db
      .prepare(`UPDATE engines SET health_status = 'missing' WHERE id != 'mock'`)
      .run();

    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', resolve));
    const addr = runtime.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;

    try {
      const chatRes = await fetch(`${base}/api/sessions/sess-welcome/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: '请帮我评估扩展插件体系，让@点子王 独立出方案，@后端大师 落地模块 [LARGE_OUTPUT_TEST]',
        }),
      });
      expect(chatRes.status).toBe(200);
      const chatJson = (await chatRes.json()) as {
        assistantMessages: { roleId: string; collapsedTrace?: { artifactIds: string[] } }[];
        runs: unknown[];
      };
      // Idea king + backend + PMO synthesis = 3 role messages
      expect(chatJson.assistantMessages.length).toBe(3);
      expect(chatJson.runs.length).toBe(3);

      const quotaRes = await fetch(`${base}/api/quota`);
      const quotas = (await quotaRes.json()) as { engineId: string; window3hUsedTokens: number }[];
      const mockQuota = quotas.find((q) => q.engineId === 'mock');
      expect(mockQuota?.window3hUsedTokens).toBeGreaterThan(0);

      // Add a conflicting idea + normal idea and triage
      await fetch(`${base}/api/ideas`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-coveworker',
          content: '我们要自建一套完整大模型推理runtime来替代本地CLI',
        }),
      });
      const triageRes = await fetch(`${base}/api/projects/proj-coveworker/ideas/triage`, {
        method: 'POST',
      });
      expect(triageRes.status).toBe(200);
      const triageJson = (await triageRes.json()) as { updatedIdeas: { status: string }[] };
      expect(triageJson.updatedIdeas.some((i) => i.status === 'conflict')).toBe(true);

      // Resolve welcome decision
      const resolveRes = await fetch(`${base}/api/decisions/dec-welcome/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'approved', resolvedOptionId: 'opt-approve' }),
      });
      expect(resolveRes.status).toBe(200);
      const boardRes = await fetch(`${base}/api/projects/proj-coveworker/board`);
      const board = (await boardRes.json()) as { goals: { id: string; status: string }[] };
      const uxGoal = board.goals.find((g) => g.id === 'goal-badge-ux');
      expect(uxGoal?.status).toBe('done');

      // Multi-project-group isolation: creating a second project group gets its own PMO session, board, and principles
      const proj2Res = await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '增长实验项目组',
          repoPath: dataDir,
          firstPrinciples: '项目组B专属基准',
        }),
      });
      expect(proj2Res.status).toBe(201);
      const proj2 = (await proj2Res.json()) as { id: string };

      const sess2Res = await fetch(`${base}/api/sessions?projectId=${proj2.id}`);
      const sess2List = (await sess2Res.json()) as { id: string; projectId: string; roleId: string }[];
      expect(sess2List.length).toBe(1);
      expect(sess2List[0].roleId).toBe('role-pmo');

      const board2Res = await fetch(`${base}/api/projects/${proj2.id}/board`);
      const board2 = (await board2Res.json()) as { goals: unknown[]; project: { firstPrinciples: string } };
      expect(board2.goals.length).toBe(0);
      expect(board2.project.firstPrinciples).toBe('项目组B专属基准');

      // Milestone 2: Delivery Engine DB Guard + Review Gate + Remote Channels
      const destructiveDiff = [
        'diff --git a/migrations/002.sql b/migrations/002.sql',
        '+++ b/migrations/002.sql',
        '+ALTER TABLE users ADD COLUMN nickname TEXT;',
        '+DROP TABLE legacy_orders;',
      ].join('\n');
      const blockedRun = await runtime.deliveryEngine.runPipeline({
        projectId: 'proj-coveworker',
        goalId: 'goal-cli-bridge',
        diffOverride: destructiveDiff,
        dryRun: true,
      });
      expect(blockedRun.stage).toBe('blocked');
      expect(blockedRun.findings.length).toBe(1);

      const safeDiff = [
        'diff --git a/migrations/003.sql b/migrations/003.sql',
        '+++ b/migrations/003.sql',
        '+CREATE TABLE IF NOT EXISTS audit_log (id TEXT PRIMARY KEY);',
      ].join('\n');
      const okRun = await runtime.deliveryEngine.runPipeline({
        projectId: 'proj-coveworker',
        goalId: 'goal-quota-fallback',
        diffOverride: safeDiff,
        dryRun: true,
      });
      expect(okRun.stage).toBe('done');

      // Remote channels config + Feishu interactive callback resolves decision
      const chRes = await fetch(`${base}/api/channels/feishu`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          config: { webhookUrl: 'https://open.feishu.cn/mock' },
        }),
      });
      expect(chRes.status).toBe(200);

      const decsRes = await fetch(`${base}/api/decisions?projectId=proj-coveworker`);
      const decs = (await decsRes.json()) as { id: string; riskType: string; status: string }[];
      const dbDec = decs.find((d) => d.riskType === 'db_destructive' && d.status === 'pending');
      expect(dbDec).toBeTruthy();

      const cbRes = await fetch(`${base}/api/channels/feishu/callback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: { value: { decisionId: dbDec!.id, status: 'revised' } } }),
      });
      expect(cbRes.status).toBe(200);
      const cbJson = (await cbRes.json()) as { decision: { status: string } };
      expect(cbJson.decision.status).toBe('revised');
    } finally {
      await runtime.close();
    }
  });

  it('scans SQL and unified diffs for destructive DB changes without false positives on additive changes', () => {
    const safeFindings = scanDestructiveDbChanges(
      '+++ b/mig.sql\n+CREATE TABLE t (id TEXT);\n+ALTER TABLE t ADD COLUMN name TEXT;\n+DELETE FROM t WHERE id = 1;'
    );
    expect(safeFindings.length).toBe(0);

    const dangerousFindings = scanDestructiveDbChanges(
      '+++ b/mig.sql\n+DROP COLUMN old_secret;\n+ALTER TABLE users ALTER COLUMN age TYPE INT;\n+DELETE FROM users;'
    );
    expect(dangerousFindings.length).toBe(3);
  });

  it('scans project/global skills with project override, blocks path traversal, and builds CLI injection preview', () => {
    const repoDir = makeTempDir('cove-skill-repo-');
    const globalRoot = makeTempDir('cove-skill-global-');

    const globalSkillDir = path.join(globalRoot, 'deploy-check');
    fs.mkdirSync(globalSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(globalSkillDir, 'SKILL.md'),
      '---\nname: deploy-check\ndescription: Global deployment check\n---\nBody',
      'utf8'
    );

    const projectSkillDir = path.join(repoDir, '.agents', 'skills', 'deploy-check');
    fs.mkdirSync(projectSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(projectSkillDir, 'SKILL.md'),
      '---\nname: deploy-check\ndescription: Project-level override check\n---\nProject body',
      'utf8'
    );

    fs.writeFileSync(path.join(repoDir, 'AGENTS.md'), '# Repo rules\nAlways test.\n', 'utf8');

    const scan = scanSkills(repoDir, {
      globalRoots: [{ source: 'agents', dir: globalRoot }],
    });
    expect(scan.skills.length).toBe(1);
    expect(scan.skills[0].scope).toBe('project');
    expect(scan.skills[0].description).toBe('Project-level override check');
    expect(scan.ruleFiles.map((r) => r.name)).toContain('AGENTS.md');

    const readOk = readDiscoveredSkillFile(scan.skills[0].filePath, repoDir, {
      globalRoots: [{ source: 'agents', dir: globalRoot }],
    });
    expect(readOk.content).toContain('Project body');

    expect(() =>
      readDiscoveredSkillFile('/etc/passwd', repoDir, {
        globalRoots: [{ source: 'agents', dir: globalRoot }],
      })
    ).toThrow();

    const parsedSkills = parseSkillMentions('请用 /deploy-check 检查一下发布流程', scan.skills);
    expect(parsedSkills.map((s) => s.name)).toEqual(['deploy-check']);

    const db = createDatabase(':memory:');
    seedDatabase(db, { defaultRepoPath: repoDir, seedDemoData: true });
    const roles = (
      db.prepare('SELECT * FROM roles').all() as Record<string, unknown>[]
    ).map(mapRoleRow);
    const reviewer = roles.find((r) => r.id === 'role-reviewer')!;
    const backend = { ...roles.find((r) => r.id === 'role-backend')!, skillNames: ['deploy-check'] };

    const claudeReadOnly = buildCliInjectionPreview({
      role: reviewer,
      engine: {
        id: 'claude',
        name: 'Claude Code',
        type: 'claude',
        binaryPath: 'claude',
        defaultModel: 'opus',
        defaultEffort: 'high',
        availableModels: ['opus'],
        availableEfforts: ['high'],
        argsTemplate: null,
        envVars: {},
        healthStatus: 'ok',
        healthMessage: '',
        fixHint: null,
        version: null,
        window3hLimitTokens: 600_000,
        window7dLimitTokens: 6_000_000,
        cooldownUntil: null,
        lastCheckedAt: null,
      },
      project: {
        id: 'p1',
        name: 'Demo',
        repoPath: repoDir,
        defaultBranch: 'main',
        firstPrinciples: '安全第一',
        deliveryProfile: {
          autoCreatePr: true,
          maxReviewRounds: 2,
          autoMergeLowRisk: true,
          autoCleanupWorktree: true,
          blockDestructiveDb: true,
        },
        createdAt: 0,
        updatedAt: 0,
      },
      allSkills: scan.skills,
      ruleFiles: scan.ruleFiles,
    });
    expect(claudeReadOnly.permissionFlags).toEqual([
      '--add-dir',
      '<data/skills>',
      '--allowedTools',
      'Read,Glob,Grep,...',
      '--permission-mode',
      'plan',
    ]);

    const codexWritable = buildCliInjectionPreview({
      role: backend,
      engine: {
        id: 'codex',
        name: 'Codex CLI',
        type: 'codex',
        binaryPath: 'codex',
        defaultModel: 'gpt-6.2-astra',
        defaultEffort: 'high',
        availableModels: ['gpt-6.2-astra'],
        availableEfforts: ['high'],
        argsTemplate: null,
        envVars: {},
        healthStatus: 'ok',
        healthMessage: '',
        fixHint: null,
        version: null,
        window3hLimitTokens: 800_000,
        window7dLimitTokens: 8_000_000,
        cooldownUntil: null,
        lastCheckedAt: null,
      },
      project: {
        id: 'p1',
        name: 'Demo',
        repoPath: repoDir,
        defaultBranch: 'main',
        firstPrinciples: '安全第一',
        deliveryProfile: {
          autoCreatePr: true,
          maxReviewRounds: 2,
          autoMergeLowRisk: true,
          autoCleanupWorktree: true,
          blockDestructiveDb: true,
        },
        createdAt: 0,
        updatedAt: 0,
      },
      allSkills: scan.skills,
      ruleFiles: scan.ruleFiles,
    });
    expect(codexWritable.permissionFlags).toEqual([
      '--sandbox',
      'workspace-write',
      '--add-dir',
      '<data/skills>',
      "-c 'notify=[]'",
    ]);
    expect(codexWritable.effectiveSystemPrompt).toContain('deploy-check');
    expect(codexWritable.effectiveSystemPrompt).toContain('【冲突护栏】');

    const agyReadOnly = buildCliInjectionPreview({
      role: reviewer,
      engine: {
        id: 'gemini',
        name: 'Antigravity / Gemini CLI',
        type: 'gemini',
        binaryPath: '/Applications/Gemini.app/Contents/Helpers/agy',
        defaultModel: 'gemini-4-neon-medium',
        defaultEffort: 'medium',
        availableModels: ['gemini-4-neon-medium'],
        availableEfforts: ['low', 'medium', 'high'],
        argsTemplate: null,
        envVars: {},
        healthStatus: 'ok',
        healthMessage: '',
        fixHint: null,
        version: null,
        window3hLimitTokens: 900_000,
        window7dLimitTokens: 9_000_000,
        cooldownUntil: null,
        lastCheckedAt: null,
      },
      project: {
        id: 'p1',
        name: 'Demo',
        repoPath: repoDir,
        defaultBranch: 'main',
        firstPrinciples: '安全第一',
        deliveryProfile: {
          autoCreatePr: true,
          maxReviewRounds: 2,
          autoMergeLowRisk: true,
          autoCleanupWorktree: true,
          blockDestructiveDb: true,
        },
        createdAt: 0,
        updatedAt: 0,
      },
      allSkills: scan.skills,
      ruleFiles: scan.ruleFiles,
    });
    expect(agyReadOnly.permissionFlags).toEqual([
      '--mode',
      'auto',
      '--add-dir',
      '<data/skills>',
      '--settings:deny-writes',
    ]);
    expect(agyReadOnly.cliCommandPreview).toContain('--output-format stream-json');
  });

  it('supports session archive/rename/cleanup, project folder CRUD guards, stageAssignments & role skills via REST', async () => {
    const tmpRoot = makeTempDir('cove-phasea-rest-');
    const paths: DaemonPaths = {
      port: 0,
      dataDir: tmpRoot,
      dbPath: path.join(tmpRoot, 'test.db'),
      worktreeRoot: path.join(tmpRoot, 'worktrees'),
      snapshotRoot: path.join(tmpRoot, 'snapshots'),
      mcpConfigRoot: path.join(tmpRoot, 'mcp'),
      stallThresholdMs: 90_000,
      heartbeatIntervalMs: 30_000,
    };
    const runtime: DaemonRuntime = createDaemonRuntime({
      paths,
      defaultRepoPath: tmpRoot,
      skipInitialHealthCheck: true,
      seedDemoData: true,
    });
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', () => resolve()));
    const address = runtime.server.address() as { port: number };
    const base = `http://127.0.0.1:${address.port}`;

    try {
      // Cannot delete the last remaining project
      const delLastRes = await fetch(`${base}/api/projects/proj-coveworker`, { method: 'DELETE' });
      expect(delLastRes.status).toBe(400);

      // Create second project, update folder, then delete it cleanly
      const createProjRes = await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Team Beta', repoPath: tmpRoot }),
      });
      expect(createProjRes.status).toBe(201);
      const projBeta = (await createProjRes.json()) as { id: string; name: string };

      const patchProjRes = await fetch(`${base}/api/projects/${projBeta.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Team Beta Renamed', defaultBranch: 'develop' }),
      });
      expect(patchProjRes.status).toBe(200);
      const patchedProj = (await patchProjRes.json()) as { name: string; defaultBranch: string };
      expect(patchedProj.name).toBe('Team Beta Renamed');
      expect(patchedProj.defaultBranch).toBe('develop');

      const delProjRes = await fetch(`${base}/api/projects/${projBeta.id}`, { method: 'DELETE' });
      expect(delProjRes.status).toBe(200);

      // Session CRUD + cleanup-empty
      const s1Res = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: 'proj-coveworker', title: '新任务', mode: 'pmo_chat' }),
      });
      const s1 = (await s1Res.json()) as { id: string };
      const s2Res = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: 'proj-coveworker', title: '新任务', mode: 'pmo_chat' }),
      });
      const s2 = (await s2Res.json()) as { id: string };

      const patchSessRes = await fetch(`${base}/api/sessions/${s1.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '已命名任务', archived: true }),
      });
      expect(patchSessRes.status).toBe(200);
      const patchedSess = (await patchSessRes.json()) as { title: string; archived: boolean };
      expect(patchedSess.title).toBe('已命名任务');
      expect(patchedSess.archived).toBe(true);

      const cleanupRes = await fetch(`${base}/api/projects/proj-coveworker/sessions/cleanup-empty`, {
        method: 'POST',
      });
      expect(cleanupRes.status).toBe(200);
      const cleanupJson = (await cleanupRes.json()) as { deletedIds: string[] };
      expect(cleanupJson.deletedIds).toContain(s2.id);
      expect(cleanupJson.deletedIds).not.toContain(s1.id);

      const delSessRes = await fetch(`${base}/api/sessions/${s1.id}`, { method: 'DELETE' });
      expect(delSessRes.status).toBe(200);

      // Goal stageAssignments & role skillNames + injection-preview
      const patchGoalRes = await fetch(`${base}/api/goals/goal-cli-bridge`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          stageAssignments: {
            plan: 'role-pmo',
            develop: 'role-backend',
            test: 'role-qa',
            accept: 'role-checker',
          },
        }),
      });
      expect(patchGoalRes.status).toBe(200);
      const patchedGoal = (await patchGoalRes.json()) as {
        stageAssignments?: Record<string, string>;
      };
      expect(patchedGoal.stageAssignments?.accept).toBe('role-checker');

      const patchRoleRes = await fetch(`${base}/api/roles/role-backend`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skillNames: ['demo-skill'] }),
      });
      expect(patchRoleRes.status).toBe(200);
      const patchedRole = (await patchRoleRes.json()) as { skillNames: string[] };
      expect(patchedRole.skillNames).toEqual(['demo-skill']);

      const previewRes = await fetch(
        `${base}/api/roles/role-backend/injection-preview?projectId=proj-coveworker`
      );
      expect(previewRes.status).toBe(200);
      const previewJson = (await previewRes.json()) as { permission: string; worktreePolicy: string };
      expect(previewJson.permission).toBe('worktree_write');
      expect(previewJson.worktreePolicy).toContain('Worktree');
    } finally {
      await runtime.close();
    }
  });

  it('serializes concurrent WorktreeWriteLock acquisitions and merges worktree back into local branch', async () => {
    const lock = new WorktreeWriteLock();
    const events: string[] = [];
    await Promise.all([
      lock.withLock('goal:1', async () => {
        events.push('start-1');
        await new Promise((r) => setTimeout(r, 30));
        events.push('end-1');
      }),
      lock.withLock('goal:1', async () => {
        events.push('start-2');
        await new Promise((r) => setTimeout(r, 10));
        events.push('end-2');
      }),
    ]);
    expect(events).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);

    const repoDir = makeTempDir('cove-wt-merge-repo-');
    const wtRoot = makeTempDir('cove-wt-merge-root-');
    const snapRoot = makeTempDir('cove-wt-merge-snap-');
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@local'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'init\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    const db = createDatabase(':memory:');
    seedDatabase(db, { defaultRepoPath: repoDir, seedDemoData: true });
    const wt = await createWorktree({
      db,
      worktreeRoot: wtRoot,
      projectId: 'proj-coveworker',
      repoPath: repoDir,
      goalId: 'goal-cli-bridge',
      baseBranch: 'main',
    });

    fs.writeFileSync(path.join(wt.path, 'feature.txt'), 'merged cleanly\n', 'utf8');
    const merged = await mergeWorktreeToLocal({
      db,
      snapshotRoot: snapRoot,
      worktreeId: wt.id,
      repoPath: repoDir,
    });
    expect(merged.targetBranch).toBe('main');
    expect(fs.existsSync(path.join(repoDir, 'feature.txt'))).toBe(true);
    expect(fs.existsSync(wt.path)).toBe(false);
    db.close();
  });

  it('supports Phase B PMO rotation, zero-draft task launch, direct Genie summon receipts, stale downstream marking & handoff', async () => {
    const tmpRoot = makeTempDir('cove-phaseb-rest-');
    const paths: DaemonPaths = {
      port: 0,
      dataDir: tmpRoot,
      dbPath: path.join(tmpRoot, 'test.db'),
      worktreeRoot: path.join(tmpRoot, 'worktrees'),
      snapshotRoot: path.join(tmpRoot, 'snapshots'),
      mcpConfigRoot: path.join(tmpRoot, 'mcp'),
      stallThresholdMs: 90_000,
      heartbeatIntervalMs: 30_000,
    };
    const runtime: DaemonRuntime = createDaemonRuntime({
      paths,
      defaultRepoPath: tmpRoot,
      skipInitialHealthCheck: true,
      seedDemoData: true,
    });
    runtime.db.prepare(`UPDATE roles SET primary_engine_id = 'mock', primary_model = 'cove-sim-v1'`).run();

    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', () => resolve()));
    const address = runtime.server.address() as { port: number };
    const base = `http://127.0.0.1:${address.port}`;

    try {
      // 1) PMO Rotation archives old primary as read-only and blocks new chats on it
      const rotRes = await fetch(`${base}/api/projects/proj-coveworker/pmo/rotate`, {
        method: 'POST',
      });
      expect(rotRes.status).toBe(201);
      const rotJson = (await rotRes.json()) as {
        previous: { id: string; pmoRole: string };
        current: { id: string; pmoRole: string };
        handoffSummary: string;
      };
      expect(rotJson.previous.pmoRole).toBe('archived_readonly');
      expect(rotJson.current.pmoRole).toBe('primary');
      expect(rotJson.handoffSummary).toContain('PMO 换班锚点交接');

      const blockedChatRes = await fetch(`${base}/api/sessions/${rotJson.previous.id}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'hello old shift' }),
      });
      expect(blockedChatRes.status).toBe(400);

      // 2) Atomic launchTask creates side-quest goal + task_overview session & notifies primary PMO
      const launchRes = await fetch(`${base}/api/projects/proj-coveworker/tasks/launch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: '顺手修复导出 CSV 编码问题',
          track: 'side',
        }),
      });
      expect(launchRes.status).toBe(201);
      const launchJson = (await launchRes.json()) as {
        goal: { id: string; track: string; title: string };
        session: { id: string; pmoRole: string; goalId: string };
      };
      expect(launchJson.goal.track).toBe('side');
      expect(launchJson.session.pmoRole).toBe('task_overview');
      expect(launchJson.session.goalId).toBe(launchJson.goal.id);

      const primaryMsgsRes = await fetch(`${base}/api/sessions/${rotJson.current.id}/messages`);
      const primaryMsgs = (await primaryMsgsRes.json()) as Array<{ content: string }>;
      expect(primaryMsgs.some((m) => m.content.includes('新增支线任务'))).toBe(true);

      // 3) Advance goal to awaiting_acceptance, summon writable Genie directly, and verify receipt + staleStages
      await fetch(`${base}/api/goals/${launchJson.goal.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'awaiting_acceptance' }),
      });

      const summonRes = await fetch(`${base}/api/goals/${launchJson.goal.id}/summon-genie`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roleId: 'role-backend' }),
      });
      expect(summonRes.status).toBe(201);
      const genieSess = (await summonRes.json()) as { id: string; pmoRole: string; roleId: string };
      expect(genieSess.pmoRole).toBe('task_genie');

      const directChatRes = await fetch(`${base}/api/sessions/${genieSess.id}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '补上 BOM 头兼容 Excel' }),
      });
      expect(directChatRes.status).toBe(200);

      const overviewMsgsRes = await fetch(`${base}/api/sessions/${launchJson.session.id}/messages`);
      const overviewMsgs = (await overviewMsgsRes.json()) as Array<{
        content: string;
        metadata?: { kind?: string };
      }>;
      expect(
        overviewMsgs.some((m) => m.metadata?.kind === 'human_intervention_receipt')
      ).toBe(true);

      const boardRes = await fetch(`${base}/api/projects/proj-coveworker/board`);
      const boardJson = (await boardRes.json()) as {
        goals: Array<{ id: string; staleStages?: string[] }>;
      };
      const targetGoal = boardJson.goals.find((g) => g.id === launchJson.goal.id);
      expect(targetGoal?.staleStages).toContain('test');
      expect(targetGoal?.staleStages).toContain('accept');

      // 4) Handoff next stage clears the stale test stage cleanly
      const handoffRes = await fetch(`${base}/api/goals/${launchJson.goal.id}/handoff-next`, {
        method: 'POST',
      });
      expect(handoffRes.status).toBe(200);
      const handoffJson = (await handoffRes.json()) as {
        goal: { status: string; staleStages?: string[] };
      };
      expect(handoffJson.goal.status).toBe('testing');
      expect(handoffJson.goal.staleStages).not.toContain('test');
    } finally {
      await runtime.close();
    }
  });

  it('routes Genies with offline primary CLI to an online real CLI before falling back to mock', () => {
    const db = createDatabase(':memory:');
    seedDatabase(db, { seedDemoData: true });
    db.prepare(`UPDATE engines SET health_status = 'missing' WHERE id IN ('gemini', 'catpaw', 'dsh')`).run();
    db.prepare(`UPDATE engines SET health_status = 'ok' WHERE id = 'codex'`).run();

    // Even if a role's fallbackChain only listed catpaw -> mock, codex should still win over mock
    db.prepare(
      `UPDATE roles SET fallback_chain = ? WHERE id = 'role-pmo'`
    ).run(
      JSON.stringify([
        { engineId: 'catpaw', model: 'default', effort: 'medium' },
        { engineId: 'mock', model: 'cove-sim-v1', effort: 'medium' },
      ])
    );

    const tracker = new QuotaTracker(db);
    const pmoRole = mapRoleRow(
      db.prepare('SELECT * FROM roles WHERE id = ?').get('role-pmo') as Record<string, unknown>
    );
    const resolved = tracker.resolveEngineForRole(pmoRole);
    expect(resolved.degraded).toBe(true);
    expect(resolved.engine.id).toBe('codex');
    db.close();
  });

  it('mirrors @Genie prompts and replies into auto-summoned task_genie child sessions', async () => {
    const tmpRoot = makeTempDir('cove-child-mirror-');
    const paths: DaemonPaths = {
      port: 0,
      dataDir: tmpRoot,
      dbPath: path.join(tmpRoot, 'test.db'),
      worktreeRoot: path.join(tmpRoot, 'worktrees'),
      snapshotRoot: path.join(tmpRoot, 'snapshots'),
      mcpConfigRoot: path.join(tmpRoot, 'mcp'),
      stallThresholdMs: 90_000,
      heartbeatIntervalMs: 30_000,
    };
    const runtime: DaemonRuntime = createDaemonRuntime({
      paths,
      defaultRepoPath: tmpRoot,
      skipInitialHealthCheck: true,
      seedDemoData: true,
    });
    try {
      // Force all roles onto mock so this test verifies orchestration deterministically without external LLM latency
      runtime.db
        .prepare(`UPDATE roles SET primary_engine_id = 'mock', primary_model = 'cove-sim-v1'`)
        .run();

      const overviewSess = runtime.pmo.ensureTaskOverviewSession('goal-cli-bridge');
      const res = await runtime.pmo.handleChat(overviewSess.id, {
        content: '请 @点子王 独立给一个轻量接入方案',
      });
      expect(res.assistantMessages.length).toBeGreaterThanOrEqual(2);

      const childSess = runtime.db
        .prepare(
          `SELECT * FROM sessions WHERE goal_id = 'goal-cli-bridge' AND role_id = 'role-idea-king' AND pmo_role = 'task_genie' LIMIT 1`
        )
        .get() as { id: string } | undefined;
      expect(childSess).toBeTruthy();

      const childMsgs = runtime.db
        .prepare(`SELECT sender_type, role_id, content FROM messages WHERE session_id = ? ORDER BY created_at ASC`)
        .all(childSess!.id) as Array<{ sender_type: string; role_id: string | null; content: string }>;
      expect(childMsgs.some((m) => m.sender_type === 'user' && m.content.includes('@点子王'))).toBe(true);
      expect(childMsgs.some((m) => m.sender_type === 'role' && m.role_id === 'role-idea-king')).toBe(true);
    } finally {
      await runtime.close();
    }
  });

  it('ignores external_session_id from another engine when a Genie switches engines', async () => {
    const tmpRoot = makeTempDir('cove-cross-engine-resume-');
    const paths: DaemonPaths = {
      port: 0,
      dataDir: tmpRoot,
      dbPath: path.join(tmpRoot, 'test.db'),
      worktreeRoot: path.join(tmpRoot, 'worktrees'),
      snapshotRoot: path.join(tmpRoot, 'snapshots'),
      mcpConfigRoot: path.join(tmpRoot, 'mcp'),
      stallThresholdMs: 90_000,
      heartbeatIntervalMs: 30_000,
    };
    const runtime: DaemonRuntime = createDaemonRuntime({
      paths,
      defaultRepoPath: tmpRoot,
      skipInitialHealthCheck: true,
      seedDemoData: true,
    });
    try {
      const pmoSess = runtime.pmo.getPrimaryPmoSession('proj-coveworker')!;
      runtime.db
        .prepare(
          `INSERT INTO task_runs (
            id, session_id, project_id, role_id, worker_node_id, engine_id, model, status, started_at, last_heartbeat_at, finished_at
          ) VALUES ('run-old-codex', ?, 'proj-coveworker', 'role-pmo', 'local-main', 'codex', 'gpt-6.2-astra', 'completed', 1000, 1500, 2000)`
        )
        .run(pmoSess.id);
      runtime.db
        .prepare(`UPDATE sessions SET external_session_id = 'codex-thread-xyz' WHERE id = ?`)
        .run(pmoSess.id);
      runtime.db
        .prepare(`UPDATE roles SET primary_engine_id = 'mock', primary_model = 'cove-sim-v1' WHERE id = 'role-pmo'`)
        .run();

      let observedResumeId: string | null | undefined = 'unset';
      const origExecute = runtime.workerRegistry.pickWorker('mock').execute.bind(
        runtime.workerRegistry.pickWorker('mock')
      );
      runtime.workerRegistry.pickWorker('mock').execute = async (job, cb) => {
        observedResumeId = job.resumeSessionId;
        return origExecute(job, cb);
      };

      const res = await runtime.pmo.handleChat(pmoSess.id, { content: '你好，检查跨引擎切线' });
      expect(res.assistantMessages.length).toBe(1);
      expect(observedResumeId).toBeNull();
    } finally {
      await runtime.close();
    }
  });

  it('parses catpaw-cli telemetry/Assistant lines and dsh --json events cleanly', async () => {
    const tmpDir = makeTempDir('cove-catpaw-dsh-');
    const fakeCatpaw = path.join(tmpDir, 'catpaw-cli');
    fs.writeFileSync(
      fakeCatpaw,
      `#!/bin/sh
echo '2026-12-03 12:00:00.000 host cli [INFO] #XMDT#{conversationId=cp-sess-123}#XMDT# start'
echo '2026-12-03 12:00:00.100 host cli [INFO] #XMDT#{conversationId=cp-sess-123}#XMDT# #XMDJ#{"toolCalls":[]}#XMDJ# Assistant: 第一行回复'
echo '第二行补充'
`,
      { mode: 0o755 }
    );

    const fakeDsh = path.join(tmpDir, 'dsh');
    fs.writeFileSync(
      fakeDsh,
      `#!/bin/sh
echo '{"type":"session","sessionId":"dsh-sess-456"}'
echo '{"type":"thinking","text":"思考一下"}'
echo '{"type":"text","text":"收到！"}'
echo '{"type":"status","phase":"step_end","usage":{"inputTokens":120,"outputTokens":10,"cacheReadTokens":20}}'
echo '{"type":"final","sessionId":"dsh-sess-456","text":"收到！"}'
`,
      { mode: 0o755 }
    );

    const adapter = new GenericCliAdapter();
    let cpSess = '';
    const cpOut = await adapter.run({
      engine: {
        id: 'catpaw',
        name: 'CatPaw CLI',
        type: 'generic',
        binaryPath: fakeCatpaw,
        defaultModel: 'kimi-k3',
        defaultEffort: 'medium',
        availableModels: ['auto', 'kimi-k3'],
        availableEfforts: ['medium'],
        argsTemplate: 'create {{prompt}} -m {{model}}',
        envVars: { CATPAW_COOKIE: 'ssoid=test' },
        healthStatus: 'ok',
        healthMessage: '',
        window3hLimitTokens: 1000,
        window7dLimitTokens: 10000,
      },
      prompt: 'hi',
      cwd: tmpDir,
      model: 'kimi-k3',
      permission: 'worktree_write',
      onEvent: (ev) => {
        if (ev.type === 'session_id') cpSess = ev.sessionId;
      },
    });
    expect(cpSess).toBe('cp-sess-123');
    expect(cpOut).toBe('第一行回复\n第二行补充');

    let dshSess = '';
    let dshTokens = 0;
    const dshOut = await adapter.run({
      engine: {
        id: 'dsh',
        name: 'DSH CLI',
        type: 'generic',
        binaryPath: fakeDsh,
        defaultModel: 'kimi-k3',
        defaultEffort: 'medium',
        availableModels: ['kimi-k3'],
        availableEfforts: ['medium'],
        argsTemplate: '--profile headless --json {{prompt}}',
        healthStatus: 'ok',
        healthMessage: '',
        window3hLimitTokens: 1000,
        window7dLimitTokens: 10000,
      },
      prompt: 'hi',
      cwd: tmpDir,
      permission: 'read_only',
      onEvent: (ev) => {
        if (ev.type === 'session_id') dshSess = ev.sessionId;
        if (ev.type === 'usage') dshTokens = ev.inputTokens + ev.outputTokens;
      },
    });
    expect(dshSess).toBe('dsh-sess-456');
    expect(dshOut).toBe('收到！');
    expect(dshTokens).toBe(110);
  });

  it('enforces decision approval guard on goals_clear & agent goal_delete, preserves parent Lead, and auto-archives child sessions on done', async () => {
    const tmpRoot = makeTempDir('cove-phase1-guard-');
    const paths: DaemonPaths = {
      port: 0,
      dataDir: tmpRoot,
      dbPath: path.join(tmpRoot, 'test.db'),
      worktreeRoot: path.join(tmpRoot, 'worktrees'),
      snapshotRoot: path.join(tmpRoot, 'snapshots'),
      mcpConfigRoot: path.join(tmpRoot, 'mcp'),
      stallThresholdMs: 90_000,
      heartbeatIntervalMs: 30_000,
    };
    const runtime = createDaemonRuntime({
      paths,
      defaultRepoPath: tmpRoot,
      skipInitialHealthCheck: true,
    });
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', () => resolve()));
    const address = runtime.server.address() as { port: number };
    const base = `http://127.0.0.1:${address.port}`;

    try {
      const overviewRes = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-coveworker',
          title: '主控测试',
          mode: 'pmo_chat',
          pmoRole: 'primary',
        }),
      });
      const primarySess = (await overviewRes.json()) as { id: string };

      const goalRes = await fetch(`${base}/api/goals`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-coveworker',
          title: '前端视觉打磨',
          assignedRoleId: 'role-frontend',
        }),
      });
      const goal = (await goalRes.json()) as { id: string; assignedRoleId: string };
      expect(goal.assignedRoleId).toBe('role-frontend');

      const childSessRes = await fetch(`${base}/api/goals/${goal.id}/summon-genie`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roleId: 'role-idea-king' }),
      });
      const childSess = (await childSessRes.json()) as { id: string; archived: boolean };
      expect(childSess.archived).toBe(false);

      // Marking goal done must auto-archive its task_genie child sessions
      const doneRes = await fetch(`${base}/api/goals/${goal.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'done' }),
      });
      expect(doneRes.status).toBe(200);
      const sessListAfterDone = (await (
        await fetch(`${base}/api/sessions?projectId=proj-coveworker&includeArchived=1`)
      ).json()) as Array<{ id: string; archived: boolean }>;
      expect(sessListAfterDone.find((s) => s.id === childSess.id)?.archived).toBe(true);

      // Agent goal_delete and goals_clear must fail 403 before approved decision
      const deniedDelete = await fetch(`${base}/api/goals/${goal.id}`, {
        method: 'DELETE',
        headers: { 'x-cove-actor': 'agent' },
      });
      expect(deniedDelete.status).toBe(403);

      const deniedClear = await fetch(`${base}/api/projects/proj-coveworker/goals/clear`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decisionId: 'dec-missing' }),
      });
      expect(deniedClear.status).toBe(404);

      const decRes = await fetch(`${base}/api/decisions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-coveworker',
          sessionId: primarySess.id,
          title: '清空看板确认',
          summary: '确认清空所有看板任务',
          recommendation: 'approve',
          options: [{ id: 'approve', label: '确认清空', consequence: '不可恢复' }],
          riskType: 'high_risk_guard',
        }),
      });
      expect(decRes.status).toBe(201);
      const dec = (await decRes.json()) as { id: string };

      // Session must receive clickable decision card link
      const msgs = (await (
        await fetch(`${base}/api/sessions/${primarySess.id}/messages`)
      ).json()) as Array<{ metadata?: { decisionId?: string } | null }>;
      expect(msgs.some((m) => m.metadata?.decisionId === dec.id)).toBe(true);

      // Pending decision still blocked (403)
      const pendingClear = await fetch(`${base}/api/projects/proj-coveworker/goals/clear`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decisionId: dec.id }),
      });
      expect(pendingClear.status).toBe(403);

      // Approve decision -> clear succeeds
      const approveRes = await fetch(`${base}/api/decisions/${dec.id}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'approved', resolvedOptionId: 'approve' }),
      });
      expect(approveRes.status).toBe(200);

      const okClear = await fetch(`${base}/api/projects/proj-coveworker/goals/clear`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decisionId: dec.id }),
      });
      expect(okClear.status).toBe(200);
      const clearJson = (await okClear.json()) as { ok: boolean; deletedCount: number };
      expect(clearJson.ok).toBe(true);
      expect(clearJson.deletedCount).toBeGreaterThanOrEqual(1);
    } finally {
      await runtime.close();
    }
  });

  it('supports Context Capsule isolation, multi-turn subagent mesh, depth limit, and parallel isolated worktrees', async () => {
    const tmpRoot = makeTempDir('cove-phase1-subagent-');
    const repoDir = path.join(tmpRoot, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@cove.local'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'CoveTest'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Cove Test\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    const paths: DaemonPaths = {
      port: 0,
      dataDir: tmpRoot,
      dbPath: path.join(tmpRoot, 'test.db'),
      worktreeRoot: path.join(tmpRoot, 'worktrees'),
      snapshotRoot: path.join(tmpRoot, 'snapshots'),
      mcpConfigRoot: path.join(tmpRoot, 'mcp'),
      stallThresholdMs: 90_000,
      heartbeatIntervalMs: 30_000,
    };
    const runtime = createDaemonRuntime({
      paths,
      defaultRepoPath: repoDir,
      skipInitialHealthCheck: true,
      seedDemoData: true,
    });
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', () => resolve()));
    const address = runtime.server.address() as { port: number };
    const base = `http://127.0.0.1:${address.port}`;

    try {
      // Point test roles at builtin mock engine for deterministic execution
      for (const rid of ['role-pmo', 'role-frontend', 'role-backend', 'role-reviewer']) {
        await fetch(`${base}/api/roles/${rid}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ primaryEngineId: 'mock', primaryModel: 'cove-sim-v1' }),
        });
      }

      const goalRes = await fetch(`${base}/api/goals`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-coveworker',
          title: '并发隔离与胶囊测试',
          assignedRoleId: 'role-frontend',
        }),
      });
      const goal = (await goalRes.json()) as { id: string; assignedRoleId: string };

      const rootSessRes = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-coveworker',
          title: 'Lead 对话',
          mode: 'pmo_chat',
          pmoRole: 'task_overview',
          roleId: 'role-frontend',
          goalId: goal.id,
        }),
      });
      const rootSess = (await rootSessRes.json()) as { id: string };

      // Publish Context Capsule & verify facts_only strips handoffLayer
      const putCapRes = await fetch(`${base}/api/goals/${goal.id}/capsule`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          factsLayer: '已确认入口为 src/api/server.ts:100',
          handoffLayer: '主控主观建议：考虑重构路由',
          fileMap: ['src/api/server.ts'],
          verifiedCommands: ['npm test -> 17 passed'],
        }),
      });
      expect(putCapRes.status).toBe(200);

      const factsCap = (await (
        await fetch(`${base}/api/goals/${goal.id}/capsule?mode=facts_only`)
      ).json()) as { factsLayer: string; handoffLayer: string; fileMap: string[] };
      expect(factsCap.factsLayer).toContain('src/api/server.ts:100');
      expect(factsCap.handoffLayer).toBe('');
      expect(factsCap.fileMap).toEqual(['src/api/server.ts']);

      // Parallel isolated_worktree spawns on same Goal get separate worktrees & preserve Lead
      const [spawnA, spawnB] = await Promise.all([
        fetch(`${base}/api/subagents/spawn`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId: 'proj-coveworker',
            parentSessionId: rootSess.id,
            goalId: goal.id,
            roleSlug: 'backend',
            prompt: '实现子模块 A',
            workspaceMode: 'isolated_worktree',
            contextMode: 'facts_only',
          }),
        }).then((r) => r.json() as Promise<{ childSessionId: string; status: string; worktreeId?: string | null }>),
        fetch(`${base}/api/subagents/spawn`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId: 'proj-coveworker',
            parentSessionId: rootSess.id,
            goalId: goal.id,
            label: 'SQLite审计员',
            engineId: 'mock',
            model: 'cove-sim-v1',
            prompt: '审计数据库锁与迁移脚本',
            workspaceMode: 'isolated_worktree',
            contextMode: 'isolated',
          }),
        }).then((r) => r.json() as Promise<{ childSessionId: string; status: string; roleName: string; worktreeId?: string | null }>),
      ]);

      expect(spawnA.status).toBe('completed');
      expect(spawnB.status).toBe('completed');
      expect(spawnB.roleName).toBe('SQLite审计员');
      expect(spawnA.worktreeId).toBeTruthy();
      expect(spawnB.worktreeId).toBeTruthy();
      expect(spawnA.worktreeId).not.toBe(spawnB.worktreeId);

      // Parent Goal Lead must remain role-frontend (not overwritten by backend child)
      const boardAfter = (await (
        await fetch(`${base}/api/projects/proj-coveworker/board`)
      ).json()) as { goals: Array<{ id: string; assignedRoleId?: string | null }> };
      expect(boardAfter.goals.find((g) => g.id === goal.id)?.assignedRoleId).toBe('role-frontend');

      // Multi-turn sendToSubagent
      const sendRes = await fetch(`${base}/api/subagents/${spawnB.childSessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '再补充检查一下索引覆盖率' }),
      });
      expect(sendRes.status).toBe(200);
      const sendJson = (await sendRes.json()) as { status: string; finalText?: string };
      expect(sendJson.status).toBe('completed');
      expect(sendJson.finalText?.length).toBeGreaterThan(0);

      // Depth guard: depth 1 -> 2 -> 3 allowed, depth 4 rejected
      const d2 = (await (
        await fetch(`${base}/api/subagents/spawn`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId: 'proj-coveworker',
            parentSessionId: spawnB.childSessionId,
            roleSlug: 'reviewer',
            prompt: 'depth 2',
            contextMode: 'isolated',
          }),
        })
      ).json()) as { childSessionId: string };
      const d3 = (await (
        await fetch(`${base}/api/subagents/spawn`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId: 'proj-coveworker',
            parentSessionId: d2.childSessionId,
            roleSlug: 'reviewer',
            prompt: 'depth 3',
            contextMode: 'isolated',
          }),
        })
      ).json()) as { childSessionId: string };
      const d4Res = await fetch(`${base}/api/subagents/spawn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-coveworker',
          parentSessionId: d3.childSessionId,
          roleSlug: 'reviewer',
          prompt: 'depth 4 should reject',
          contextMode: 'isolated',
        }),
      });
      expect(d4Res.status).toBe(400);
    } finally {
      await runtime.close();
    }
  });

  it('serves CoveWorker MCP over Streamable HTTP (/mcp) and discovers built-in recommended skills', async () => {
    const tmpRoot = makeTempDir('cove-phase1-mcp-');
    const paths: DaemonPaths = {
      port: 0,
      dataDir: tmpRoot,
      dbPath: path.join(tmpRoot, 'test.db'),
      worktreeRoot: path.join(tmpRoot, 'worktrees'),
      snapshotRoot: path.join(tmpRoot, 'snapshots'),
      mcpConfigRoot: path.join(tmpRoot, 'mcp'),
      stallThresholdMs: 90_000,
      heartbeatIntervalMs: 30_000,
    };
    const runtime = createDaemonRuntime({
      paths,
      defaultRepoPath: tmpRoot,
      skipInitialHealthCheck: true,
    });
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', () => resolve()));
    const address = runtime.server.address() as { port: number };
    const base = `http://127.0.0.1:${address.port}`;

    try {
      const scan = scanSkills(tmpRoot);
      const names = scan.skills.map((s) => s.name);
      expect(names).toContain('cove-routing');
      expect(names).toContain('cove-subagents');
      expect(names).toContain('cove-grill-me');
      expect(names).toContain('cove-loop');

      const routingSkill = scan.skills.find((s) => s.name === 'cove-routing')!;
      const loaded = readDiscoveredSkillFile(routingSkill.filePath, tmpRoot);
      expect(loaded.content).toContain('subagent_spawn');

      const listToolsRes = await fetch(`${base}/mcp?projectId=proj-coveworker`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: {},
        }),
      });
      expect(listToolsRes.status).toBe(200);
      const listRaw = await listToolsRes.text();
      expect(listRaw).toContain('goals_clear');
      expect(listRaw).toContain('subagent_spawn');
      expect(listRaw).toContain('lead_dispatch');
      expect(listRaw).toContain('context_read');

      const callBoardRes = await fetch(`${base}/mcp?projectId=proj-coveworker`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'board_read',
            arguments: {},
          },
        }),
      });
      expect(callBoardRes.status).toBe(200);
      const boardRaw = await callBoardRes.text();
      expect(boardRaw).toContain('proj-coveworker');
    } finally {
      await runtime.close();
    }
  });

  it('supports lead_dispatch, syncs Goal assignedRoleId with task_overview, rejects generic ad-hoc labels, and notifies Lead of PMO-spawned subagents', async () => {
    const tmpRoot = makeTempDir('cove-lead-sync-');
    const paths: DaemonPaths = {
      port: 0,
      dataDir: tmpRoot,
      dbPath: path.join(tmpRoot, 'test.db'),
      worktreeRoot: path.join(tmpRoot, 'worktrees'),
      snapshotRoot: path.join(tmpRoot, 'snapshots'),
      mcpConfigRoot: path.join(tmpRoot, 'mcp'),
      stallThresholdMs: 90_000,
      heartbeatIntervalMs: 30_000,
    };
    const runtime = createDaemonRuntime({
      paths,
      defaultRepoPath: tmpRoot,
      skipInitialHealthCheck: true,
    });
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', () => resolve()));
    const address = runtime.server.address() as { port: number };
    const base = `http://127.0.0.1:${address.port}`;

    try {
      for (const rid of ['role-pmo', 'role-frontend', 'role-researcher']) {
        await fetch(`${base}/api/roles/${rid}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ primaryEngineId: 'mock', primaryModel: 'cove-sim-v1' }),
        });
      }

      const primary = (await (
        await fetch(`${base}/api/sessions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId: 'proj-coveworker',
            title: 'PMO 指挥台',
            mode: 'pmo_chat',
            pmoRole: 'primary',
          }),
        })
      ).json()) as { id: string };

      const goal = (await (
        await fetch(`${base}/api/goals`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId: 'proj-coveworker',
            title: 'Lead 同步测试',
            assignedRoleId: 'role-pmo',
          }),
        })
      ).json()) as { id: string };

      // 1) lead_dispatch creates task_overview with Goal Lead and runs it
      const leadRes = await fetch(`${base}/api/goals/${goal.id}/lead-dispatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: '请先摸清需求并规划',
          parentSessionId: primary.id,
        }),
      });
      expect(leadRes.status).toBe(200);
      const leadJson = (await leadRes.json()) as {
        overviewSessionId: string;
        leadRoleId: string;
        status: string;
      };
      expect(leadJson.status).toBe('completed');
      expect(leadJson.leadRoleId).toBe('role-pmo');

      // 2) Updating goal.assignedRoleId syncs task_overview.roleId
      await fetch(`${base}/api/goals/${goal.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assignedRoleId: 'role-frontend' }),
      });
      const sessList = (await (
        await fetch(`${base}/api/sessions?projectId=proj-coveworker`)
      ).json()) as Array<{ id: string; roleId: string }>;
      expect(sessList.find((s) => s.id === leadJson.overviewSessionId)?.roleId).toBe(
        'role-frontend'
      );

      // 3) Reject missing roleSlug+label or generic "临时专家" label
      const badBlank = await fetch(`${base}/api/subagents/spawn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-coveworker',
          parentSessionId: primary.id,
          goalId: goal.id,
          prompt: '调研一下',
        }),
      });
      expect(badBlank.status).toBe(400);

      const badGeneric = await fetch(`${base}/api/subagents/spawn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-coveworker',
          parentSessionId: primary.id,
          goalId: goal.id,
          label: '临时专家',
          prompt: '调研一下',
        }),
      });
      expect(badGeneric.status).toBe(400);

      // 4) PMO spawning a subagent under goal notifies task_overview with receipt
      const goodSub = await fetch(`${base}/api/subagents/spawn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-coveworker',
          parentSessionId: primary.id,
          goalId: goal.id,
          roleSlug: 'researcher',
          prompt: '只读调研一下协议栈',
        }),
      });
      expect(goodSub.status).toBe(201);
      const subJson = (await goodSub.json()) as { childSessionId: string; status: string };
      expect(subJson.status).toBe('completed');

      const overviewMsgs = (await (
        await fetch(`${base}/api/sessions/${leadJson.overviewSessionId}/messages`)
      ).json()) as Array<{ content: string }>;
      expect(overviewMsgs.some((m) => m.content.includes(subJson.childSessionId))).toBe(true);
    } finally {
      await runtime.close();
    }
  });

  it('Phase 2: supports ask_question in-chat cards without touching decisions table', async () => {
    const tmpRoot = makeTempDir('cove-phase2-ask-');
    const paths: DaemonPaths = {
      port: 0,
      dataDir: tmpRoot,
      dbPath: path.join(tmpRoot, 'test.db'),
      worktreeRoot: path.join(tmpRoot, 'worktrees'),
      snapshotRoot: path.join(tmpRoot, 'snapshots'),
      mcpConfigRoot: path.join(tmpRoot, 'mcp'),
      stallThresholdMs: 90_000,
      heartbeatIntervalMs: 30_000,
    };
    const runtime = createDaemonRuntime({
      paths,
      defaultRepoPath: tmpRoot,
      skipInitialHealthCheck: true,
    });
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', () => resolve()));
    const address = runtime.server.address() as { port: number };
    const base = `http://127.0.0.1:${address.port}`;

    try {
      const createdRes = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-coveworker',
          title: 'Grill Me Session',
          mode: 'pmo_chat',
        }),
      });
      expect(createdRes.status).toBe(201);
      const session = (await createdRes.json()) as { id: string };

      const qRes = await fetch(`${base}/api/sessions/${session.id}/questions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          questions: [
            {
              question: 'Which mode?',
              options: [
                { label: 'Canary', recommended: true },
                { label: 'Full' },
              ],
            },
          ],
        }),
      });
      expect(qRes.status).toBe(201);
      const qData = (await qRes.json()) as { questionCard: { id: string } };
      expect(qData.questionCard.id).toBeTruthy();

      const boardRes = await fetch(`${base}/api/projects/proj-coveworker/board`);
      const board = (await boardRes.json()) as { decisions: unknown[] };
      expect(board.decisions.length).toBe(0);

      const ansRes = await fetch(
        `${base}/api/sessions/${session.id}/questions/${qData.questionCard.id}/answer`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ answers: { 'qitem-1': 'Canary' } }),
        },
      );
      expect(ansRes.status).toBe(200);
      const ansData = (await ansRes.json()) as { formattedReply: string };
      expect(ansData.formattedReply).toContain('Canary');

      const msgs = (await (
        await fetch(`${base}/api/sessions/${session.id}/messages`)
      ).json()) as Array<{ metadata?: { kind?: string; questionCard?: { status?: string } } }>;
      const qMsg = msgs.find((m) => m.metadata?.kind === 'ask_question');
      expect(qMsg?.metadata?.questionCard?.status).toBe('answered');
    } finally {
      await runtime.close();
    }
  });

  it('Phase 2: manages /loop jobs via REST and LoopScheduler ticks', async () => {
    const tmpRoot = makeTempDir('cove-phase2-loop-');
    const paths: DaemonPaths = {
      port: 0,
      dataDir: tmpRoot,
      dbPath: path.join(tmpRoot, 'test.db'),
      worktreeRoot: path.join(tmpRoot, 'worktrees'),
      snapshotRoot: path.join(tmpRoot, 'snapshots'),
      mcpConfigRoot: path.join(tmpRoot, 'mcp'),
      stallThresholdMs: 90_000,
      heartbeatIntervalMs: 30_000,
    };
    const runtime = createDaemonRuntime({
      paths,
      defaultRepoPath: tmpRoot,
      skipInitialHealthCheck: true,
    });
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', () => resolve()));
    const address = runtime.server.address() as { port: number };
    const base = `http://127.0.0.1:${address.port}`;

    try {
      await fetch(`${base}/api/roles/role-pmo`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ primaryEngineId: 'mock', primaryModel: 'cove-sim-v1' }),
      });

      const sessionRes = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-coveworker',
          title: 'Loop Session',
          roleId: 'role-pmo',
          mode: 'pmo_chat',
        }),
      });
      expect(sessionRes.status).toBe(201);
      const session = (await sessionRes.json()) as { id: string };

      const createRes = await fetch(`${base}/api/loops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-coveworker',
          sessionId: session.id,
          prompt: 'Ping status check',
          intervalSec: 30,
          maxRuns: 1,
        }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { id: string; status: string; runCount: number };
      expect(created.status).toBe('active');
      expect(created.runCount).toBe(0);

      const pauseRes = await fetch(`${base}/api/loops/${created.id}/pause`, { method: 'POST' });
      expect(pauseRes.status).toBe(200);
      const paused = (await pauseRes.json()) as { status: string };
      expect(paused.status).toBe('paused');

      const resumeRes = await fetch(`${base}/api/loops/${created.id}/resume`, { method: 'POST' });
      expect(resumeRes.status).toBe(200);
      const resumed = (await resumeRes.json()) as { status: string };
      expect(resumed.status).toBe('active');

      await runtime.loopScheduler.tick(Date.now() + 60_000);

      const listRes = await fetch(`${base}/api/loops?projectId=proj-coveworker`);
      const loops = (await listRes.json()) as Array<{
        id: string;
        status: string;
        runCount: number;
      }>;
      const updated = loops.find((l) => l.id === created.id);
      expect(updated?.runCount).toBe(1);
      expect(updated?.status).toBe('completed');

      const delRes = await fetch(`${base}/api/loops/${created.id}`, { method: 'DELETE' });
      expect(delRes.status).toBe(200);
      const afterDel = (await (
        await fetch(`${base}/api/loops?projectId=proj-coveworker`)
      ).json()) as Array<{ id: string }>;
      expect(afterDel.some((l) => l.id === created.id)).toBe(false);
    } finally {
      await runtime.close();
    }
  });

  it('Phase 2: emits fine-grained trace_step events from catpaw and dsh toolCalls', async () => {
    const tmpDir = makeTempDir('cove-phase2-trace-');
    const catpawBin = path.join(tmpDir, 'catpaw-cli');
    fs.writeFileSync(
      catpawBin,
      `#!/bin/sh
echo '#XMDJ#{"toolCalls":[{"name":"read_file","arguments":{"path":"a.ts"}}]}#XMDJ#'
echo 'Assistant: done catpaw'
`,
      { mode: 0o755 },
    );

    const dshBin = path.join(tmpDir, 'dsh');
    fs.writeFileSync(
      dshBin,
      `#!/bin/sh
echo '{"type":"tool_call","toolName":"rg","command":"rg foo"}'
echo '{"type":"text","text":"done dsh"}'
`,
      { mode: 0o755 },
    );

    const adapter = new GenericCliAdapter();
    const catpawEvents: Array<{ type: string; kind?: string; label?: string; detail?: string }> = [];
    await adapter.run({
      engine: {
        id: 'catpaw',
        name: 'CatPaw CLI',
        type: 'generic',
        binaryPath: catpawBin,
        defaultModel: 'kimi-k3',
        defaultEffort: 'medium',
        availableModels: ['kimi-k3'],
        availableEfforts: ['medium'],
        argsTemplate: 'create {{prompt}} -m {{model}}',
        healthStatus: 'ok',
        healthMessage: '',
        window3hLimitTokens: 1000,
        window7dLimitTokens: 10000,
      },
      prompt: 'hi',
      cwd: tmpDir,
      model: 'kimi-k3',
      permission: 'worktree_write',
      onEvent: (ev) => {
        catpawEvents.push(ev as { type: string; kind?: string; label?: string; detail?: string });
      },
    });
    const catpawTrace = catpawEvents.find((e) => e.type === 'trace_step');
    expect(catpawTrace).toMatchObject({
      type: 'trace_step',
      kind: 'tool',
      label: '调用 read_file',
    });
    expect(catpawTrace?.detail).toContain('a.ts');

    const dshEvents: Array<{ type: string; kind?: string; label?: string; detail?: string }> = [];
    await adapter.run({
      engine: {
        id: 'dsh',
        name: 'DSH CLI',
        type: 'generic',
        binaryPath: dshBin,
        defaultModel: 'kimi-k3',
        defaultEffort: 'medium',
        availableModels: ['kimi-k3'],
        availableEfforts: ['medium'],
        argsTemplate: '--profile headless --json {{prompt}}',
        healthStatus: 'ok',
        healthMessage: '',
        window3hLimitTokens: 1000,
        window7dLimitTokens: 10000,
      },
      prompt: 'hi',
      cwd: tmpDir,
      model: 'kimi-k3',
      permission: 'worktree_write',
      onEvent: (ev) => {
        dshEvents.push(ev as { type: string; kind?: string; label?: string; detail?: string });
      },
    });
    const dshTrace = dshEvents.find((e) => e.type === 'trace_step');
    expect(dshTrace).toMatchObject({
      type: 'trace_step',
      kind: 'tool',
      label: '调用 rg',
      detail: 'rg foo',
    });
  });

  it('Phase 2: exposes ask_question and loop_schedule in /mcp tools/list', async () => {
    const tmpRoot = makeTempDir('cove-phase2-mcp-');
    const paths: DaemonPaths = {
      port: 0,
      dataDir: tmpRoot,
      dbPath: path.join(tmpRoot, 'test.db'),
      worktreeRoot: path.join(tmpRoot, 'worktrees'),
      snapshotRoot: path.join(tmpRoot, 'snapshots'),
      mcpConfigRoot: path.join(tmpRoot, 'mcp'),
      stallThresholdMs: 90_000,
      heartbeatIntervalMs: 30_000,
    };
    const runtime = createDaemonRuntime({
      paths,
      defaultRepoPath: tmpRoot,
      skipInitialHealthCheck: true,
    });
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', () => resolve()));
    const address = runtime.server.address() as { port: number };
    const base = `http://127.0.0.1:${address.port}`;

    try {
      const res = await fetch(`${base}/mcp?projectId=proj-coveworker`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      expect(res.status).toBe(200);
      const raw = await res.text();
      expect(raw).toContain('ask_question');
      expect(raw).toContain('loop_schedule');
    } finally {
      await runtime.close();
    }
  });

  it('supports uploading image/file attachments and persisting them on chat messages', async () => {
    const tmpRoot = makeTempDir('cove-upload-');
    const paths: DaemonPaths = {
      port: 0,
      dataDir: tmpRoot,
      dbPath: path.join(tmpRoot, 'test.db'),
      worktreeRoot: path.join(tmpRoot, 'worktrees'),
      snapshotRoot: path.join(tmpRoot, 'snapshots'),
      mcpConfigRoot: path.join(tmpRoot, 'mcp'),
      stallThresholdMs: 90_000,
      heartbeatIntervalMs: 30_000,
    };
    const runtime = createDaemonRuntime({
      paths,
      defaultRepoPath: tmpRoot,
      skipInitialHealthCheck: true,
    });
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', () => resolve()));
    const address = runtime.server.address() as { port: number };
    const base = `http://127.0.0.1:${address.port}`;

    try {
      await fetch(`${base}/api/roles/role-pmo`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ primaryEngineId: 'mock', primaryModel: 'cove-sim-v1' }),
      });

      const uploadRes = await fetch(`${base}/api/uploads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fileName: 'diagram.png',
          mimeType: 'image/png',
          dataBase64: `data:image/png;base64,${Buffer.from('fake-png-bytes').toString('base64')}`,
        }),
      });
      expect(uploadRes.status).toBe(201);
      const attachment = (await uploadRes.json()) as {
        id: string;
        fileName: string;
        storedName: string;
        filePath: string;
        url: string;
        isImage: boolean;
      };
      expect(attachment.isImage).toBe(true);
      expect(fs.existsSync(attachment.filePath)).toBe(true);

      const getFileRes = await fetch(`${base}${attachment.url}`);
      expect(getFileRes.status).toBe(200);
      expect(await getFileRes.text()).toBe('fake-png-bytes');

      const sessRes = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-coveworker',
          title: 'Upload Chat Session',
          roleId: 'role-pmo',
          mode: 'pmo_chat',
        }),
      });
      const sess = (await sessRes.json()) as { id: string };

      const chatRes = await fetch(`${base}/api/sessions/${sess.id}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: '请看这张图',
          attachments: [attachment],
        }),
      });
      expect(chatRes.status).toBe(200);

      const msgs = (await (
        await fetch(`${base}/api/sessions/${sess.id}/messages`)
      ).json()) as Array<{ senderType: string; metadata?: { attachments?: Array<{ id: string }> } }>;
      const userMsg = msgs.find((m) => m.senderType === 'user');
      expect(userMsg?.metadata?.attachments?.[0]?.id).toBe(attachment.id);
    } finally {
      await runtime.close();
    }
  });

  it('generates and applies Genie team recommendations based on online engines', async () => {
    const tmpRoot = makeTempDir('cove-rec-');
    const paths: DaemonPaths = {
      port: 0,
      dataDir: tmpRoot,
      dbPath: path.join(tmpRoot, 'test.db'),
      worktreeRoot: path.join(tmpRoot, 'worktrees'),
      snapshotRoot: path.join(tmpRoot, 'snapshots'),
      mcpConfigRoot: path.join(tmpRoot, 'mcp'),
      stallThresholdMs: 90_000,
      heartbeatIntervalMs: 30_000,
    };
    const runtime = createDaemonRuntime({
      paths,
      defaultRepoPath: tmpRoot,
      skipInitialHealthCheck: true,
    });
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', () => resolve()));
    const address = runtime.server.address() as { port: number };
    const base = `http://127.0.0.1:${address.port}`;

    try {
      const recRes = await fetch(`${base}/api/roles/recommendations`);
      expect(recRes.status).toBe(200);
      const recJson = (await recRes.json()) as {
        presets: Array<{
          id: string;
          assignments: Array<{
            roleId: string;
            engineId: string;
            model: string;
            effort: string;
            fallbackChain: unknown[];
          }>;
        }>;
      };
      expect(recJson.presets.length).toBeGreaterThanOrEqual(3);
      const balanced = recJson.presets.find((p) => p.id === 'balanced');
      expect(balanced?.assignments.length).toBe(9);

      const applyRes = await fetch(`${base}/api/roles/apply-recommendation`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assignments: (balanced?.assignments ?? []).map((a) => ({
            roleId: a.roleId,
            primaryEngineId: a.engineId,
            primaryModel: a.model,
            primaryEffort: a.effort,
            fallbackChain: a.fallbackChain,
          })),
        }),
      });
      expect(applyRes.status).toBe(200);
      const applyJson = (await applyRes.json()) as { ok: boolean; roles: Array<{ id: string }> };
      expect(applyJson.ok).toBe(true);
      expect(applyJson.roles.length).toBe(9);
    } finally {
      await runtime.close();
    }
  });
  it('only accepts requests from local hosts and local origins', async () => {
    expect(isAllowedHost('127.0.0.1:4321')).toBe(true);
    expect(isAllowedHost('localhost:5173')).toBe(true);
    expect(isAllowedHost('[::1]:4321')).toBe(true);
    expect(isAllowedHost('evil.example:4321')).toBe(false);
    expect(isAllowedHost(undefined)).toBe(false);
    expect(isAllowedOrigin(undefined)).toBe(true);
    expect(isAllowedOrigin('http://localhost:5173')).toBe(true);
    expect(isAllowedOrigin('tauri://localhost')).toBe(true);
    expect(isAllowedOrigin('https://evil.example')).toBe(false);
    expect(isAllowedOrigin('http://localhost.evil.example')).toBe(false);

    const tmpRoot = makeTempDir('cove-local-access-');
    const paths: DaemonPaths = {
      port: 0,
      dataDir: tmpRoot,
      dbPath: path.join(tmpRoot, 'test.db'),
      worktreeRoot: path.join(tmpRoot, 'worktrees'),
      snapshotRoot: path.join(tmpRoot, 'snapshots'),
      mcpConfigRoot: path.join(tmpRoot, 'mcp'),
      stallThresholdMs: 90_000,
      heartbeatIntervalMs: 30_000,
    };
    const runtime: DaemonRuntime = createDaemonRuntime({
      paths,
      defaultRepoPath: tmpRoot,
      skipInitialHealthCheck: true,
      seedDemoData: true,
    });
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = runtime.server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;
    const getStatus = (headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port, path: '/api/health', headers }, (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          })
          .on('error', reject);
      });
    const wsOpens = (origin: string) =>
      new Promise<boolean>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin });
        ws.on('open', () => {
          ws.close();
          resolve(true);
        });
        ws.on('error', () => resolve(false));
      });

    try {
      // Same-origin UI, the Vite dev server and clients without an Origin are accepted.
      expect((await fetch(`${base}/api/health`)).status).toBe(200);
      expect((await fetch(`${base}/api/health`, { headers: { Origin: 'http://localhost:5173' } })).status).toBe(200);
      // A page on another site is rejected, including the CORS preflight.
      expect((await fetch(`${base}/api/health`, { headers: { Origin: 'https://evil.example' } })).status).toBe(403);
      const preflight = await fetch(`${base}/api/engines`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
      });
      expect(preflight.status).toBe(403);
      // A request addressed to a non-local host name (DNS rebinding) is rejected.
      expect(await getStatus({ Host: `127.0.0.1:${port}` })).toBe(200);
      expect(await getStatus({ Host: `evil.example:${port}` })).toBe(403);
      // WebSocket handshakes are checked too, since CORS does not apply to them.
      expect(await wsOpens(`http://localhost:${port}`)).toBe(true);
      expect(await wsOpens('https://evil.example')).toBe(false);
    } finally {
      await runtime.close();
    }
  });

  it('exposes tabbit_* and desktop_* MCP tools and runs Tabbit diagnose/run via COVE_TABBIT_CLI', async () => {
    const tmpRoot = makeTempDir('cove-tabbit-mcp-');
    const mockTabbit = path.join(tmpRoot, 'tabbit-cli');
    fs.writeFileSync(
      mockTabbit,
      `#!/bin/sh
echo "TABBIT_PLAYWRIGHT_INSTANCE=ABCDEF0123456789" >&2
if [ "$1" = "diagnose" ]; then
  echo '{"ok":true,"controller":"running","available":{"tabs":[{"tabId":42,"title":"Mock Tab","url":"https://example.com"}],"groups":[]}}'
  exit 0
fi
if [ "$1" = "nodejs" ]; then
  cat >/dev/null
  echo '{"title":"Example","url":"https://example.com","instance":"'$TABBIT_PLAYWRIGHT_INSTANCE'"}'
  exit 0
fi
if [ "$1" = "finish" ]; then
  echo '{"ok":true}'
  exit 0
fi
`,
      { mode: 0o755 }
    );

    const prevTabbit = process.env.COVE_TABBIT_CLI;
    process.env.COVE_TABBIT_CLI = mockTabbit;

    const paths: DaemonPaths = {
      port: 0,
      dataDir: tmpRoot,
      dbPath: path.join(tmpRoot, 'test.db'),
      worktreeRoot: path.join(tmpRoot, 'worktrees'),
      snapshotRoot: path.join(tmpRoot, 'snapshots'),
      mcpConfigRoot: path.join(tmpRoot, 'mcp'),
      stallThresholdMs: 90_000,
      heartbeatIntervalMs: 30_000,
    };
    const runtime = createDaemonRuntime({
      paths,
      defaultRepoPath: tmpRoot,
      skipInitialHealthCheck: true,
    });
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = runtime.server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;

    try {
      const mcpRes = await fetch(`${base}/mcp?projectId=proj-coveworker`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      expect(mcpRes.status).toBe(200);
      const raw = await mcpRes.text();
      for (const toolName of [
        'tabbit_diagnose',
        'tabbit_open',
        'tabbit_run',
        'tabbit_finish',
        'desktop_status',
        'desktop_screenshot',
        'desktop_click',
        'desktop_scroll',
        'desktop_type',
        'desktop_key',
        'desktop_open_app',
      ]) {
        expect(raw).toContain(toolName);
      }

      const diagRes = await fetch(`${base}/api/tabbit/diagnose`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(diagRes.status).toBe(200);
      const diagJson = (await diagRes.json()) as {
        ok: boolean;
        instanceId?: string;
        data?: { available?: { tabs?: Array<{ tabId: number }> } };
      };
      expect(diagJson.ok).toBe(true);
      expect(diagJson.instanceId).toBe('ABCDEF0123456789');
      expect(diagJson.data?.available?.tabs?.[0]?.tabId).toBe(42);

      const runRes = await fetch(`${base}/api/tabbit/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          taskName: 'Verify Tabbit',
          script: 'return { ok: true };',
        }),
      });
      expect(runRes.status).toBe(200);
      const runJson = (await runRes.json()) as {
        ok: boolean;
        output?: { instance?: string };
      };
      expect(runJson.ok).toBe(true);
      expect(runJson.output?.instance).toBe('ABCDEF0123456789');
    } finally {
      if (prevTabbit === undefined) {
        delete process.env.COVE_TABBIT_CLI;
      } else {
        process.env.COVE_TABBIT_CLI = prevTabbit;
      }
      await runtime.close();
    }
  });

  it('guards desktop write actions when COVE_COMPUTER_USE=0 or session role is read_only', async () => {
    const tmpRoot = makeTempDir('cove-computer-guard-');
    const paths: DaemonPaths = {
      port: 0,
      dataDir: tmpRoot,
      dbPath: path.join(tmpRoot, 'test.db'),
      worktreeRoot: path.join(tmpRoot, 'worktrees'),
      snapshotRoot: path.join(tmpRoot, 'snapshots'),
      mcpConfigRoot: path.join(tmpRoot, 'mcp'),
      stallThresholdMs: 90_000,
      heartbeatIntervalMs: 30_000,
    };
    const runtime = createDaemonRuntime({
      paths,
      defaultRepoPath: tmpRoot,
      skipInitialHealthCheck: true,
    });
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = runtime.server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;
    const prevFlag = process.env.COVE_COMPUTER_USE;

    try {
      const roSessRes = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-coveworker',
          title: 'ReadOnly Reviewer',
          roleId: 'role-reviewer',
          mode: 'pmo_chat',
        }),
      });
      expect(roSessRes.status).toBe(201);
      const roSess = (await roSessRes.json()) as { id: string };

      const roClick = await fetch(`${base}/api/computer/click`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ x: 100, y: 100, sessionId: roSess.id }),
      });
      expect(roClick.status).toBe(403);

      process.env.COVE_COMPUTER_USE = '0';
      const disabledClick = await fetch(`${base}/api/computer/click`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ x: 100, y: 100 }),
      });
      expect(disabledClick.status).toBe(403);

      const disabledStatus = await (await fetch(`${base}/api/computer/status`)).json();
      expect((disabledStatus as { enabled?: boolean }).enabled).toBe(false);
    } finally {
      if (prevFlag === undefined) {
        delete process.env.COVE_COMPUTER_USE;
      } else {
        process.env.COVE_COMPUTER_USE = prevFlag;
      }
      await runtime.close();
    }
  });

  it('parses agy invoke_subagent, update_steps, update_focus, and subagent completion updates', () => {
    const events: Array<{ type: string; [k: string]: unknown }> = [];
    const parser = createAgyStepParser('/repo', (ev) => {
      events.push(ev as { type: string; [k: string]: unknown });
    });

    parser.handleStepUpdate({
      step_index: 1,
      step_type: 'update_focus',
      state: 'DONE',
      tool_name: 'update_focus',
      tool_info: { parameters: { focus: 'Inspecting agent runtime architecture' } },
    });

    parser.handleStepUpdate({
      step_index: 2,
      step_type: 'update_steps',
      state: 'RUNNING',
      tool_name: 'update_steps',
      tool_info: {
        parameters: {
          steps: [
            { title: 'Read vision doc', status: 'done' },
            { title: 'Survey runtime', status: 'in_progress' },
            { title: 'Draft proposal', status: 'pending' },
          ],
        },
      },
    });

    parser.handleStepUpdate({
      step_index: 3,
      step_type: 'invoke_subagent',
      state: 'RUNNING',
      tool_name: 'invoke_subagent',
      tool_info: {
        parameters: {
          Role: 'Agent Architecture Researcher',
          TypeName: 'research',
          Prompt: 'Analyze agent runtime, tools, and orchestration pipelines',
        },
      },
    });

    parser.handleStepUpdate({
      step_index: 3,
      step_type: 'invoke_subagent',
      state: 'DONE',
      tool_name: 'invoke_subagent',
      tool_result: '{"conversationId":"sub-conv-12345"}',
      tool_info: {
        parameters: {
          Role: 'Agent Architecture Researcher',
          TypeName: 'research',
          Prompt: 'Analyze agent runtime, tools, and orchestration pipelines',
        },
      },
    });

    parser.handleStepUpdate({
      step_index: 4,
      step_type: 'subagent_message',
      state: 'DONE',
      conversation_id: 'sub-conv-12345',
      summary: 'Completed runtime analysis report',
    });

    const focusStep = events.find((e) => e.type === 'trace_step' && e.label === '阶段聚焦');
    expect(focusStep?.detail).toBe('Inspecting agent runtime architecture');

    const planEv = events.find((e) => e.type === 'plan_update');
    expect(planEv?.items).toEqual([
      { id: 'agy-plan-0', label: 'Read vision doc', status: 'completed' },
      { id: 'agy-plan-1', label: 'Survey runtime', status: 'in_progress' },
      { id: 'agy-plan-2', label: 'Draft proposal', status: 'pending' },
    ]);

    const spawnStep = events.find(
      (e) =>
        e.type === 'trace_step' &&
        e.kind === 'subagent' &&
        String(e.label).includes('Agent Architecture Researcher')
    );
    expect(spawnStep?.label).toBe('派出子 Agent · Agent Architecture Researcher (research)');
    expect(spawnStep?.subagent).toMatchObject({
      role: 'Agent Architecture Researcher',
      typeName: 'research',
      status: 'running',
    });

    const doneStep = events.find(
      (e) =>
        e.type === 'trace_step' &&
        e.kind === 'subagent' &&
        String(e.label).startsWith('子 Agent 已回报')
    );
    expect(doneStep?.subagent).toMatchObject({
      id: 'sub-conv-12345',
      role: 'Agent Architecture Researcher',
      status: 'completed',
    });
  });

  it('supports async=true on POST /api/sessions/:id/chat and completes asynchronously', async () => {
    const tmpRoot = makeTempDir('cove-async-chat-');
    const paths: DaemonPaths = {
      port: 0,
      dataDir: tmpRoot,
      dbPath: path.join(tmpRoot, 'test.db'),
      worktreeRoot: path.join(tmpRoot, 'worktrees'),
      snapshotRoot: path.join(tmpRoot, 'snapshots'),
      mcpConfigRoot: path.join(tmpRoot, 'mcp'),
      stallThresholdMs: 90_000,
      heartbeatIntervalMs: 30_000,
    };
    const runtime = createDaemonRuntime({
      paths,
      defaultRepoPath: tmpRoot,
      skipInitialHealthCheck: true,
      seedDemoData: true,
    });
    runtime.db.prepare(`UPDATE engines SET health_status = 'missing' WHERE id != 'mock'`).run();
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = runtime.server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;

    try {
      const chatRes = await fetch(`${base}/api/sessions/sess-welcome/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: '异步长任务测试消息',
          async: true,
        }),
      });
      expect(chatRes.status).toBe(202);
      const acceptedJson = (await chatRes.json()) as { accepted: boolean; sessionId: string };
      expect(acceptedJson).toEqual({ accepted: true, sessionId: 'sess-welcome' });

      // Poll DB / REST until the async mock run finishes and session returns to idle
      let messages: Array<{ senderType: string; content: string }> = [];
      let sessionStatus = 'running';
      for (let i = 0; i < 40; i++) {
        const [msgRes, sessRes] = await Promise.all([
          fetch(`${base}/api/sessions/sess-welcome/messages`),
          fetch(`${base}/api/sessions?projectId=proj-coveworker`),
        ]);
        messages = (await msgRes.json()) as Array<{ senderType: string; content: string }>;
        const sessions = (await sessRes.json()) as Array<{ id: string; status: string }>;
        sessionStatus = sessions.find((s) => s.id === 'sess-welcome')?.status ?? 'idle';
        if (messages.some((m) => m.senderType === 'role') && sessionStatus === 'idle') {
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(messages.some((m) => m.senderType === 'user' && m.content === '异步长任务测试消息')).toBe(
        true
      );
      expect(messages.some((m) => m.senderType === 'role')).toBe(true);
      expect(sessionStatus).toBe('idle');
    } finally {
      await runtime.close();
    }
  });

  it('supports structured goal contracts, goal_dependencies with cycle detection, and cove-task-orchestrator skill', async () => {
    const tmpRoot = makeTempDir('cove-task-orch-');
    const paths: DaemonPaths = {
      port: 0,
      dataDir: tmpRoot,
      dbPath: path.join(tmpRoot, 'test.db'),
      worktreeRoot: path.join(tmpRoot, 'worktrees'),
      snapshotRoot: path.join(tmpRoot, 'snapshots'),
      mcpConfigRoot: path.join(tmpRoot, 'mcp'),
      stallThresholdMs: 90_000,
      heartbeatIntervalMs: 30_000,
    };
    const runtime = createDaemonRuntime({
      paths,
      defaultRepoPath: tmpRoot,
      skipInitialHealthCheck: true,
      seedDemoData: false,
    });
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = runtime.server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;

    try {
      // 1. Built-in cove-task-orchestrator skill is discovered and bound to role-pmo
      const skillsRes = await fetch(`${base}/api/skills?projectId=proj-coveworker`);
      expect(skillsRes.status).toBe(200);
      const skillsJson = (await skillsRes.json()) as { skills: Array<{ name: string }> };
      expect(skillsJson.skills.some((s) => s.name === 'cove-task-orchestrator')).toBe(true);

      const rolesRes = await fetch(`${base}/api/roles`);
      const roles = (await rolesRes.json()) as Array<{ id: string; skillNames: string[] }>;
      const pmoRole = roles.find((r) => r.id === 'role-pmo');
      expect(pmoRole?.skillNames).toEqual(
        expect.arrayContaining([
          'cove-task-orchestrator',
          'cove-routing',
          'cove-subagents',
          'cove-grill-me',
          'cove-loop',
          'cove-tabbit',
          'cove-computer-use',
        ])
      );
      for (const leadId of ['role-frontend', 'role-backend', 'role-tester', 'role-researcher']) {
        const leadRole = roles.find((r) => r.id === leadId);
        expect(leadRole?.skillNames).toContain('cove-task-orchestrator');
      }

      // 1b. Legacy untouched default role skills upgrade cleanly while preserving user custom skills
      runtime.db
        .prepare(`UPDATE roles SET skill_names = ? WHERE id = 'role-backend'`)
        .run(JSON.stringify(['cove-subagents']));
      runtime.db
        .prepare(`UPDATE roles SET skill_names = ? WHERE id = 'role-frontend'`)
        .run(JSON.stringify(['my-custom-skill']));
      seedDatabase(runtime.db, { defaultRepoPath: tmpRoot, seedDemoData: false });
      const upgradedRoles = (await (await fetch(`${base}/api/roles`)).json()) as Array<{
        id: string;
        skillNames: string[];
      }>;
      expect(upgradedRoles.find((r) => r.id === 'role-backend')?.skillNames).toContain(
        'cove-task-orchestrator'
      );
      expect(upgradedRoles.find((r) => r.id === 'role-frontend')?.skillNames).toEqual([
        'my-custom-skill',
      ]);

      // 2. Create goals with structured deliverables, acceptanceCriteria, checkpoints, assessment
      // and verify roleSlug / alias normalization on assignedRoleId & stageAssignments
      const g1Res = await fetch(`${base}/api/goals`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-coveworker',
          title: 'Wave 1: 数据模型升级',
          priority: 1,
          assignedRoleId: 'backend',
          stageAssignments: {
            plan: 'pmo',
            develop: 'backend',
            test: 'tester',
            accept: 'fact-checker',
          },
          deliverables: ['新增 goal_dependencies 表'],
          acceptanceCriteria: ['npm test 全量通过'],
          checkpoints: [
            { id: 'cp-1', label: 'Schema 落盘', stage: 'develop', status: 'passed' },
            { id: 'cp-2', label: '单测通过', stage: 'test', status: 'pending' },
          ],
          assessment: {
            complexity: 'M',
            priorityReason: '阻塞 Wave 2 前端视图',
            collabMode: 'relay',
            risks: ['旧库迁移兼容性'],
          },
        }),
      });
      expect(g1Res.status).toBe(201);
      const g1 = (await g1Res.json()) as {
        id: string;
        assignedRoleId: string | null;
        stageAssignments: Record<string, string | null>;
        deliverables: string[];
        checkpoints: Array<{ id: string; status: string }>;
        assessment: { complexity: string };
      };
      expect(g1.assignedRoleId).toBe('role-backend');
      expect(g1.stageAssignments).toEqual({
        plan: 'role-pmo',
        develop: 'role-backend',
        test: 'role-tester',
        accept: 'role-checker',
      });
      expect(g1.deliverables).toEqual(['新增 goal_dependencies 表']);
      expect(g1.checkpoints).toHaveLength(2);
      expect(g1.assessment.complexity).toBe('M');

      // PATCH also normalizes roleSlug / role-fact-checker alias and syncs task_overview session roleId
      const overview = runtime.pmo.ensureTaskOverviewSession(g1.id);
      expect(overview.roleId).toBe('role-backend');
      const patchG1Res = await fetch(`${base}/api/goals/${g1.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assignedRoleId: 'researcher',
          stageAssignments: {
            plan: 'role-pmo',
            develop: 'researcher',
            test: 'role-fact-checker',
            accept: 'reviewer',
          },
        }),
      });
      expect(patchG1Res.status).toBe(200);
      const patchedG1 = (await patchG1Res.json()) as {
        assignedRoleId: string | null;
        stageAssignments: Record<string, string | null>;
      };
      expect(patchedG1.assignedRoleId).toBe('role-researcher');
      expect(patchedG1.stageAssignments).toEqual({
        plan: 'role-pmo',
        develop: 'role-researcher',
        test: 'role-checker',
        accept: 'role-reviewer',
      });
      const syncedOverview = runtime.pmo.ensureTaskOverviewSession(g1.id);
      expect(syncedOverview.roleId).toBe('role-researcher');

      const g2Res = await fetch(`${base}/api/goals`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-coveworker',
          title: 'Wave 2: 依赖拓扑视图',
          priority: 2,
        }),
      });
      const g2 = (await g2Res.json()) as { id: string };

      // 3. Create blocking dependency g1 -> g2 and reject cycle g2 -> g1
      const depRes = await fetch(`${base}/api/dependencies`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-coveworker',
          fromGoalId: g1.id,
          toGoalId: g2.id,
          kind: 'blocks',
        }),
      });
      expect(depRes.status).toBe(201);
      const dep = (await depRes.json()) as { id: string; fromGoalId: string; toGoalId: string };

      const cycleRes = await fetch(`${base}/api/dependencies`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-coveworker',
          fromGoalId: g2.id,
          toGoalId: g1.id,
          kind: 'blocks',
        }),
      });
      expect(cycleRes.status).toBe(400);

      // 4. Board snapshot includes dependencies, and delete works
      const boardRes = await fetch(`${base}/api/projects/proj-coveworker/board`);
      const board = (await boardRes.json()) as { dependencies: Array<{ id: string }> };
      expect(board.dependencies.some((d) => d.id === dep.id)).toBe(true);

      const delRes = await fetch(`${base}/api/dependencies/${dep.id}`, { method: 'DELETE' });
      expect(delRes.status).toBe(200);
    } finally {
      await runtime.close();
    }
  });

  it('exposes guarded worktree_diff, worktree_merge, and delivery_trigger MCP tools with read-only and DB guards', async () => {
    const tmpRoot = makeTempDir('cove-p2-mcp-');
    const repoDir = path.join(tmpRoot, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@local'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'base\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    const paths: DaemonPaths = {
      port: 0,
      dataDir: tmpRoot,
      dbPath: path.join(tmpRoot, 'test.db'),
      worktreeRoot: path.join(tmpRoot, 'worktrees'),
      snapshotRoot: path.join(tmpRoot, 'snapshots'),
      mcpConfigRoot: path.join(tmpRoot, 'mcp'),
      stallThresholdMs: 90_000,
      heartbeatIntervalMs: 30_000,
    };
    const runtime = createDaemonRuntime({
      paths,
      defaultRepoPath: repoDir,
      skipInitialHealthCheck: true,
      seedDemoData: false,
    });
    runtime.db
      .prepare(`UPDATE roles SET primary_engine_id = 'mock', primary_model = 'cove-sim-v1'`)
      .run();
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = runtime.server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;

    try {
      // 1. /mcp tools/list exposes worktree_diff, worktree_merge, delivery_trigger
      const listRes = await fetch(`${base}/mcp?projectId=proj-coveworker`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      expect(listRes.status).toBe(200);
      const listRaw = await listRes.text();
      expect(listRaw).toContain('worktree_diff');
      expect(listRaw).toContain('worktree_merge');
      expect(listRaw).toContain('delivery_trigger');

      // 2. Create a read-only session and a writable session
      const roSess = (await (
        await fetch(`${base}/api/sessions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId: 'proj-coveworker',
            title: '只读审查会话',
            mode: 'pmo_chat',
            roleId: 'role-reviewer',
          }),
        })
      ).json()) as { id: string };

      const rwSess = (await (
        await fetch(`${base}/api/sessions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId: 'proj-coveworker',
            title: '可写开发会话',
            mode: 'pmo_chat',
            roleId: 'role-backend',
          }),
        })
      ).json()) as { id: string };

      // 3. Create worktree with a destructive SQL migration file
      const wt = await createWorktree({
        db: runtime.db,
        worktreeRoot: paths.worktreeRoot,
        projectId: 'proj-coveworker',
        repoPath: repoDir,
        baseBranch: 'main',
      });
      fs.writeFileSync(
        path.join(wt.path, 'migration.sql'),
        'DROP TABLE legacy_users;\n',
        'utf8'
      );

      // 3a. worktree_diff inspects untracked new migration file content
      const diffRes = await fetch(`${base}/api/worktrees/${wt.id}/diff`);
      expect(diffRes.status).toBe(200);
      const diffJson = (await diffRes.json()) as { diffText: string; filesChanged: number };
      expect(diffJson.filesChanged).toBeGreaterThanOrEqual(1);
      expect(diffJson.diffText).toContain('DROP TABLE legacy_users;');

      // 3b. Read-only role cannot merge worktree
      const roMergeRes = await fetch(`${base}/api/worktrees/${wt.id}/merge-local`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-cove-actor': 'agent' },
        body: JSON.stringify({ sessionId: roSess.id }),
      });
      expect(roMergeRes.status).toBe(403);

      // 3c. Writable agent is blocked by destructive DB guard without approved decisionId
      const blockedMergeRes = await fetch(`${base}/api/worktrees/${wt.id}/merge-local`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-cove-actor': 'agent' },
        body: JSON.stringify({ sessionId: rwSess.id }),
      });
      expect(blockedMergeRes.status).toBe(403);
      const blockedJson = (await blockedMergeRes.json()) as {
        error: string;
        findings: Array<{ rule: string }>;
      };
      expect(blockedJson.findings.length).toBeGreaterThan(0);

      // 3d. Once approved via decision, agent merge succeeds and lands file on main
      const dec = (await (
        await fetch(`${base}/api/decisions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId: 'proj-coveworker',
            title: '批准破坏性迁移合并',
            summary: '已备份，允许删除旧表',
            recommendation: 'opt-yes',
            options: [{ id: 'opt-yes', label: '批准合并', consequence: '执行删除' }],
            riskType: 'db_destructive',
          }),
        })
      ).json()) as { id: string };
      await fetch(`${base}/api/decisions/${dec.id}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'approved', resolvedOptionId: 'opt-yes' }),
      });

      const okMergeRes = await fetch(`${base}/api/worktrees/${wt.id}/merge-local`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-cove-actor': 'agent' },
        body: JSON.stringify({ sessionId: rwSess.id, decisionId: dec.id }),
      });
      expect(okMergeRes.status).toBe(200);
      expect(fs.existsSync(path.join(repoDir, 'migration.sql'))).toBe(true);

      // 4. delivery_trigger guards read_only for dryRun=false, allows dryRun=true
      const roDelivRes = await fetch(`${base}/api/projects/proj-coveworker/delivery/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-cove-actor': 'agent' },
        body: JSON.stringify({ sessionId: roSess.id, dryRun: false }),
      });
      expect(roDelivRes.status).toBe(403);

      const dryDelivRes = await fetch(`${base}/api/projects/proj-coveworker/delivery/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-cove-actor': 'agent' },
        body: JSON.stringify({ sessionId: roSess.id, dryRun: true }),
      });
      expect(dryDelivRes.status).toBe(200);
      const dryRun = (await dryDelivRes.json()) as { stage: string };
      expect(dryRun.stage).toBe('done');
    } finally {
      await runtime.close();
    }
  });

  it('detects Genie blocker reports and includes Codex MCP auto-approval config in exec args', () => {
    const blocked = detectGenieBlockerReport(
      '结论：本轮阻塞在浏览器接入，端到端验收未完成。\n\n阻断复现\n对 wave1-e2e-qa 调用 tabbit_diagnose，工具返回 interactive approval is unavailable in exec mode。'
    );
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toContain('阻塞');

    const passingReview = detectGenieBlockerReport(
      '### 红队代码审查结论（第 1 / 2 轮）\n\n- **阻断项（0 条）**：未发现丢数据、越权或破坏性数据库变更风险。\n\n**结论：准许推进测试与合并。**'
    );
    expect(passingReview.blocked).toBe(false);

    const codexArgs = buildCodexExecArgs({
      engine: {
        id: 'codex',
        name: 'Codex CLI',
        type: 'codex',
        binaryPath: 'codex',
        defaultModel: 'gpt-6.2-astra',
        defaultEffort: 'medium',
        availableModels: ['gpt-6.2-astra'],
        availableEfforts: ['medium'],
        healthStatus: 'ok',
        healthMessage: '',
        window3hLimitTokens: 800_000,
        window7dLimitTokens: 8_000_000,
      },
      prompt: 'run qa',
      cwd: '/tmp/repo',
      permission: 'worktree_write',
      additionalDirs: ['/tmp/cove-extra-screenshots'],
      mcpHttpUrl: 'http://127.0.0.1:4318/mcp?projectId=proj-coveworker',
      onEvent: () => {},
    });
    expect(codexArgs).toContain('approval_policy="never"');
    expect(codexArgs).toContain('mcp_servers.coveworker.default_tools_approval_mode="approve"');
    expect(codexArgs).toContain('--add-dir');
    expect(codexArgs).toContain('/tmp/cove-extra-screenshots');

    const codexSkipConfirmArgs = buildCodexExecArgs({
      engine: {
        id: 'codex',
        name: 'Codex CLI',
        type: 'codex',
        binaryPath: 'codex',
        defaultModel: 'gpt-6.2-astra',
        defaultEffort: 'medium',
        availableModels: ['gpt-6.2-astra'],
        availableEfforts: ['medium'],
        healthStatus: 'ok',
        healthMessage: '',
        window3hLimitTokens: 800_000,
        window7dLimitTokens: 8_000_000,
      },
      prompt: 'run qa',
      cwd: '/tmp/repo',
      permission: 'worktree_write',
      permissionPreset: 'skip_confirm',
      onEvent: () => {},
    });
    expect(codexSkipConfirmArgs).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(codexSkipConfirmArgs).not.toContain('--sandbox');

    const codexResumeArgs = buildCodexExecArgs(
      {
        engine: {
          id: 'codex',
          name: 'Codex CLI',
          type: 'codex',
          binaryPath: 'codex',
          defaultModel: 'gpt-6.2-astra',
          defaultEffort: 'medium',
          availableModels: ['gpt-6.2-astra'],
          availableEfforts: ['medium'],
          healthStatus: 'ok',
          healthMessage: '',
          window3hLimitTokens: 800_000,
          window7dLimitTokens: 8_000_000,
        },
        prompt: 'continue',
        cwd: '/tmp/repo',
        permission: 'worktree_write',
        additionalDirs: ['/tmp/cove-extra-screenshots'],
        onEvent: () => {},
      },
      'thread-123'
    );
    expect(codexResumeArgs).not.toContain('--add-dir');
    expect(codexResumeArgs).toContain('approval_policy="never"');

    const claudeEngine = {
      id: 'claude',
      name: 'Claude Code CLI',
      type: 'claude' as const,
      binaryPath: 'claude',
      defaultModel: 'opus',
      defaultEffort: 'medium',
      availableModels: ['opus'],
      availableEfforts: ['medium'],
      healthStatus: 'ok' as const,
      healthMessage: '',
      window3hLimitTokens: 800_000,
      window7dLimitTokens: 8_000_000,
    };

    const claudeWriteArgs = buildClaudeRunArgs({
      engine: claudeEngine,
      prompt: 'run qa',
      cwd: '/tmp/repo',
      permission: 'worktree_write',
      additionalDirs: ['/tmp/cove-extra-screenshots'],
      mcpConfigPath: '/tmp/proj.mcp.json',
      onEvent: () => {},
    });
    expect(claudeWriteArgs).toContain('--mcp-config');
    expect(claudeWriteArgs).toContain('/tmp/proj.mcp.json');
    expect(claudeWriteArgs).toContain('--add-dir');
    expect(claudeWriteArgs).toContain('/tmp/cove-extra-screenshots');
    expect(claudeWriteArgs).toContain('--dangerously-skip-permissions');
    expect(claudeWriteArgs).not.toContain('--permission-mode');
    expect(claudeWriteArgs.indexOf('--add-dir')).toBeLessThan(
      claudeWriteArgs.indexOf('--mcp-config')
    );

    const claudeReadOnlyArgs = buildClaudeRunArgs({
      engine: claudeEngine,
      prompt: 'read board',
      cwd: '/tmp/repo',
      permission: 'read_only',
      permissionPreset: 'read_only',
      additionalDirs: ['/tmp/cove-extra-screenshots'],
      mcpConfigPath: '/tmp/proj.mcp.json',
      onEvent: () => {},
    });
    expect(claudeReadOnlyArgs).toContain('--add-dir');
    expect(claudeReadOnlyArgs).toContain('/tmp/cove-extra-screenshots');
    expect(claudeReadOnlyArgs).toContain('--allowedTools');
    expect(claudeReadOnlyArgs).toContain('mcp__coveworker__*');
    expect(claudeReadOnlyArgs).toContain('Read');
    expect(claudeReadOnlyArgs).toContain('--permission-mode');
    expect(claudeReadOnlyArgs).toContain('plan');
    expect(claudeReadOnlyArgs).not.toContain('--dangerously-skip-permissions');
    expect(claudeReadOnlyArgs.indexOf('--allowedTools')).toBeLessThan(
      claudeReadOnlyArgs.indexOf('--permission-mode')
    );

    const claudeSkipConfirmArgs = buildClaudeRunArgs({
      engine: claudeEngine,
      prompt: 'run qa',
      cwd: '/tmp/repo',
      permission: 'worktree_write',
      permissionPreset: 'skip_confirm',
      mcpConfigPath: '/tmp/proj.mcp.json',
      onEvent: () => {},
    });
    expect(claudeSkipConfirmArgs).toContain('--dangerously-skip-permissions');
    expect(claudeSkipConfirmArgs).not.toContain('--allowedTools');

    const claudeNoMcpArgs = buildClaudeRunArgs({
      engine: claudeEngine,
      prompt: 'hello',
      cwd: '/tmp/repo',
      permission: 'worktree_write',
      mcpConfigPath: null,
      onEvent: () => {},
    });
    expect(claudeNoMcpArgs).not.toContain('--mcp-config');
    expect(claudeNoMcpArgs).not.toContain('--allowedTools');
    expect(claudeNoMcpArgs).toContain('--dangerously-skip-permissions');

    const claudeSandboxedArgs = buildClaudeRunArgs({
      engine: {
        ...claudeEngine,
        envVars: { COVE_SANDBOX_PROFILE_PATH: '/tmp/remote.sb' },
      },
      prompt: 'remote job',
      cwd: '/tmp/repo',
      permission: 'worktree_write',
      onEvent: () => {},
    });
    expect(claudeSandboxedArgs).not.toContain('--add-dir');
  });

  it('enforces two-tier skills (global base vs specialized) across Genies and supports policy updates', async () => {
    const tmpRoot = makeTempDir('cove-two-tier-skills-');
    const paths: DaemonPaths = {
      port: 0,
      dataDir: tmpRoot,
      dbPath: path.join(tmpRoot, 'test.db'),
      worktreeRoot: path.join(tmpRoot, 'worktrees'),
      snapshotRoot: path.join(tmpRoot, 'snapshots'),
      mcpConfigRoot: path.join(tmpRoot, 'mcp'),
      stallThresholdMs: 90_000,
      heartbeatIntervalMs: 30_000,
    };
    const runtime = createDaemonRuntime({
      paths,
      defaultRepoPath: tmpRoot,
      skipInitialHealthCheck: true,
      seedDemoData: false,
    });
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = runtime.server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;

    try {
      const skillsRes = await fetch(`${base}/api/skills?projectId=proj-coveworker`);
      expect(skillsRes.status).toBe(200);
      const skillsData = (await skillsRes.json()) as {
        skills: Array<{ name: string; tier: 'base' | 'specialized' }>;
        baseSkillNames: string[];
      };
      expect(skillsData.baseSkillNames).toEqual(
        expect.arrayContaining(['cove-tabbit', 'cove-computer-use', 'cove-subagents'])
      );
      expect(skillsData.skills.find((s) => s.name === 'cove-tabbit')?.tier).toBe('base');
      expect(skillsData.skills.find((s) => s.name === 'cove-task-orchestrator')?.tier).toBe(
        'specialized'
      );

      // role-reviewer has no specialized skillNames, yet automatically receives all base skills
      const previewRes = await fetch(
        `${base}/api/roles/role-reviewer/injection-preview?projectId=proj-coveworker`
      );
      expect(previewRes.status).toBe(200);
      const preview = (await previewRes.json()) as {
        boundSkills: Array<{ name: string; tier?: string }>;
        effectiveSystemPrompt: string;
      };
      const boundNames = preview.boundSkills.map((s) => s.name);
      expect(boundNames).toEqual(
        expect.arrayContaining(['cove-tabbit', 'cove-computer-use', 'cove-subagents'])
      );
      expect(preview.effectiveSystemPrompt).toContain('[全局基础] cove-tabbit');

      // Promote cove-loop to base -> role-reviewer immediately inherits it
      const promoteRes = await fetch(`${base}/api/skills/cove-loop/policy`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tier: 'base' }),
      });
      expect(promoteRes.status).toBe(200);

      const previewAfterPromote = (await (
        await fetch(`${base}/api/roles/role-reviewer/injection-preview?projectId=proj-coveworker`)
      ).json()) as { boundSkills: Array<{ name: string }> };
      expect(previewAfterPromote.boundSkills.some((s) => s.name === 'cove-loop')).toBe(true);

      // Demote cove-loop back to specialized -> removed from role-reviewer
      const demoteRes = await fetch(`${base}/api/skills/cove-loop/policy`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tier: 'specialized' }),
      });
      expect(demoteRes.status).toBe(200);

      const previewAfterDemote = (await (
        await fetch(`${base}/api/roles/role-reviewer/injection-preview?projectId=proj-coveworker`)
      ).json()) as { boundSkills: Array<{ name: string }> };
      expect(previewAfterDemote.boundSkills.some((s) => s.name === 'cove-loop')).toBe(false);
    } finally {
      await runtime.close();
    }
  });

  it('escalates specialist blockers, runtime failures, stalls, and pmo_report to Primary PMO and auto-wakes it', async () => {
    const tmpRoot = makeTempDir('cove-pmo-escalate-');
    const paths: DaemonPaths = {
      port: 0,
      dataDir: tmpRoot,
      dbPath: path.join(tmpRoot, 'test.db'),
      worktreeRoot: path.join(tmpRoot, 'worktrees'),
      snapshotRoot: path.join(tmpRoot, 'snapshots'),
      mcpConfigRoot: path.join(tmpRoot, 'mcp'),
      stallThresholdMs: 1000,
      heartbeatIntervalMs: 30_000,
    };
    const runtime = createDaemonRuntime({
      paths,
      defaultRepoPath: tmpRoot,
      skipInitialHealthCheck: true,
      seedDemoData: false,
    });
    runtime.db.prepare(`UPDATE engines SET health_status = 'missing' WHERE id != 'mock'`).run();
    runtime.pmo.setAutoWakeDebounceMs(40);

    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = runtime.server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;

    try {
      const primary = runtime.pmo.getPrimaryPmoSession('proj-coveworker')!;
      expect(primary).toBeTruthy();

      const goalRes = await fetch(`${base}/api/goals`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-coveworker',
          title: 'Wave 1 端到端验收',
          assignedRoleId: 'role-tester',
        }),
      });
      const goal = (await goalRes.json()) as { id: string };

      // 1. Async lead-dispatch hits a blocker report -> notifies & wakes Primary PMO
      const dispatchBlocker = await fetch(`${base}/api/goals/${goal.id}/lead-dispatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: '请执行测试 [BLOCKER_TEST]',
          parentSessionId: primary.id,
          wait: false,
        }),
      });
      expect(dispatchBlocker.status).toBe(200);

      // Wait for mock run + 40ms debounce + Primary PMO auto-wake response
      let pmoMsgs: Array<{ senderType: string; content: string; metadata?: Record<string, unknown> }> = [];
      for (let i = 0; i < 40; i += 1) {
        await new Promise((r) => setTimeout(r, 80));
        pmoMsgs = (await (
          await fetch(`${base}/api/sessions/${primary.id}/messages`)
        ).json()) as typeof pmoMsgs;
        if (pmoMsgs.some((m) => m.metadata?.kind === 'pmo_escalation_response')) {
          break;
        }
      }
      // Blocker escalation lands in dedicated session_reports inbox instead of polluting main chat stream
      expect(pmoMsgs.some((m) => m.metadata?.kind === 'pmo_escalation')).toBe(false);
      const wakeMsg = pmoMsgs.find((m) => m.metadata?.kind === 'pmo_escalation_response');
      expect(wakeMsg).toBeDefined();
      const reportsAfterWake = (await (
        await fetch(`${base}/api/sessions/${primary.id}/reports`)
      ).json()) as {
        reports: Array<{ kind: string; status: string; consumedByMessageId?: string | null }>;
        unreadCount: number;
      };
      expect(
        reportsAfterWake.reports.some((r) => r.kind === 'blocker' && r.status === 'read')
      ).toBe(true);
      expect(reportsAfterWake.unreadCount).toBe(0);

      const incidents1 = (await (
        await fetch(`${base}/api/projects/proj-coveworker/incidents`)
      ).json()) as Array<{ id: string; category: string; status: string }>;
      expect(incidents1.some((inc) => inc.category === 'self_reported_blocker')).toBe(true);
      expect(
        incidents1.find((inc) => inc.category === 'self_reported_blocker')?.status
      ).toBe('acknowledged');

      // 2. Async lead-dispatch fails at runtime -> records runtime_error and wakes PMO
      await fetch(`${base}/api/goals/${goal.id}/lead-dispatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: '请执行测试 [FAIL_TEST]',
          parentSessionId: primary.id,
          wait: false,
        }),
      });

      let incidents2: Array<{ id: string; category: string; status: string }> = [];
      for (let i = 0; i < 40; i += 1) {
        await new Promise((r) => setTimeout(r, 80));
        incidents2 = (await (
          await fetch(`${base}/api/projects/proj-coveworker/incidents`)
        ).json()) as typeof incidents2;
        if (incidents2.some((inc) => inc.category === 'runtime_error' && inc.status === 'acknowledged')) {
          break;
        }
      }
      expect(incidents2.some((inc) => inc.category === 'runtime_error')).toBe(true);

      // 3. Stalled run detected by HeartbeatWatchdog -> escalates stalled incident to PMO
      const overview = runtime.pmo.ensureTaskOverviewSession(goal.id);
      const staleTs = Date.now() - 10_000;
      runtime.db
        .prepare(
          `INSERT INTO task_runs (
            id, session_id, project_id, goal_id, role_id, worker_node_id,
            engine_id, status, started_at, last_heartbeat_at
          ) VALUES ('run-stall-esc', ?, 'proj-coveworker', ?, 'role-tester', 'local-main', 'mock', 'running', ?, ?)`
        )
        .run(overview.id, goal.id, staleTs, staleTs);
      expect(runtime.heartbeatWatchdog.checkStalledRuns(Date.now())).toBe(1);

      const boardAfterStall = (await (
        await fetch(`${base}/api/projects/proj-coveworker/board`)
      ).json()) as { openIncidents?: Array<{ category: string }> };
      expect(boardAfterStall.openIncidents?.some((inc) => inc.category === 'stalled')).toBe(true);

      // 4. MCP pmo_report tool is listed and creates an open incident
      const mcpHeaders = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      };
      const listToolsRes = await fetch(
        `${base}/mcp?projectId=proj-coveworker&sessionId=${overview.id}&goalId=${goal.id}`,
        {
          method: 'POST',
          headers: mcpHeaders,
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        }
      );
      const listToolsText = await listToolsRes.text();
      expect(listToolsText).toContain('pmo_report');

      const reportCallRes = await fetch(
        `${base}/mcp?projectId=proj-coveworker&sessionId=${overview.id}&goalId=${goal.id}`,
        {
          method: 'POST',
          headers: mcpHeaders,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: {
              name: 'pmo_report',
              arguments: {
                severity: 'warning',
                summary: 'Studio 登录态失效，需人类重新扫码登录',
                wakePmo: false,
              },
            },
          }),
        }
      );
      expect(reportCallRes.status).toBe(200);
      const reportBody = await reportCallRes.text();
      expect(reportBody).toContain('mcp_escalation');
      const allIncidentsFinal = (await (
        await fetch(`${base}/api/projects/proj-coveworker/incidents`)
      ).json()) as Array<{ category: string; summary: string }>;
      expect(
        allIncidentsFinal.some(
          (inc) =>
            inc.category === 'mcp_escalation' && inc.summary.includes('Studio 登录态失效')
        )
      ).toBe(true);
    } finally {
      await runtime.close();
    }
  });

  it('recovers interrupted tasks automatically after daemon restart with parent-child ordering, double-restart durability, and crash-loop protection', async () => {
    const tmpRoot = makeTempDir('cove-restart-recovery-');
    const paths: DaemonPaths = {
      port: 0,
      dataDir: tmpRoot,
      dbPath: path.join(tmpRoot, 'recovery.db'),
      worktreeRoot: path.join(tmpRoot, 'worktrees'),
      snapshotRoot: path.join(tmpRoot, 'snapshots'),
      mcpConfigRoot: path.join(tmpRoot, 'mcp'),
      stallThresholdMs: 90_000,
      heartbeatIntervalMs: 30_000,
    };

    // Pre-populate DB with interrupted runs from a simulated crash / SIGKILL
    {
      const db = createDatabase(paths.dbPath);
      seedDatabase(db, { defaultRepoPath: tmpRoot, seedDemoData: false });
      db.prepare(`UPDATE engines SET health_status = 'missing' WHERE id != 'mock'`).run();
      const now = Date.now();

      const insertGoal = db.prepare(
        `INSERT INTO goals (
          id, project_id, title, description, horizon, status, track, acceptance_mode,
          assigned_role_id, runtime_health, priority, sort_order, created_at, updated_at
        ) VALUES (?, 'proj-coveworker', ?, ?, 'near', ?, 'main', 'ai_auto', ?, 'active', 1, ?, ?, ?)`
      );
      insertGoal.run('goal-rec-active', '进行中的主线任务', '完成重启恢复测试', 'developing', 'role-backend', 1, now, now);
      insertGoal.run('goal-rec-done', '已完成任务', '不应重启', 'done', 'role-backend', 2, now, now);
      insertGoal.run('goal-rec-dec', '待拍板任务', '等待用户拍板', 'needs_decision', 'role-backend', 3, now, now);
      insertGoal.run('goal-rec-exhausted', '超限熔断任务', '连续失败三次', 'developing', 'role-frontend', 4, now, now);

      const insertSess = db.prepare(
        `INSERT INTO sessions (
          id, project_id, title, mode, pmo_role, role_id, goal_id, parent_session_id, status, archived, created_at, updated_at
        ) VALUES (?, 'proj-coveworker', ?, 'pmo_chat', ?, ?, ?, ?, 'running', 0, ?, ?)`
      );
      insertSess.run('sess-rec-parent', '进行中的主线任务', 'task_overview', 'role-backend', 'goal-rec-active', null, now, now);
      insertSess.run('sess-rec-child', '测试工程师 · 进行中的主线任务', 'task_genie', 'role-tester', 'goal-rec-active', 'sess-rec-parent', now, now);
      insertSess.run('sess-rec-done', '已完成任务', 'task_overview', 'role-backend', 'goal-rec-done', null, now, now);
      insertSess.run('sess-rec-dec', '待拍板任务', 'task_overview', 'role-backend', 'goal-rec-dec', null, now, now);
      insertSess.run('sess-rec-exh', '超限熔断任务', 'task_overview', 'role-frontend', 'goal-rec-exhausted', null, now, now);

      const insertMsg = db.prepare(
        `INSERT INTO messages (id, session_id, sender_type, role_id, content, mentions, created_at)
         VALUES (?, ?, 'user', NULL, ?, '[]', ?)`
      );
      insertMsg.run('msg-rec-parent', 'sess-rec-parent', '请作为后端大师继续推进主线模块开发与核验', now);
      insertMsg.run('msg-rec-child', 'sess-rec-child', '请测试工程师运行核心回归校验', now);
      insertMsg.run('msg-rec-done', 'sess-rec-done', '已完成任务旧指令', now);
      insertMsg.run('msg-rec-dec', 'sess-rec-dec', '待拍板任务旧指令', now);
      insertMsg.run('msg-rec-exh', 'sess-rec-exh', '超限熔断旧指令', now);

      const insertRun = db.prepare(
        `INSERT INTO task_runs (
          id, session_id, project_id, goal_id, role_id, worker_node_id, engine_id,
          status, origin_kind, recovery_attempt, started_at, last_heartbeat_at
        ) VALUES (?, ?, 'proj-coveworker', ?, ?, 'local-main', 'mock', 'running', ?, ?, ?, ?)`
      );
      insertRun.run('run-old-parent', 'sess-rec-parent', 'goal-rec-active', 'role-backend', 'lead_dispatch', 0, now - 5000, now - 1000);
      insertRun.run('run-old-child', 'sess-rec-child', 'goal-rec-active', 'role-tester', 'subagent_spawn', 0, now - 4000, now - 1000);
      insertRun.run('run-old-done', 'sess-rec-done', 'goal-rec-done', 'role-backend', 'chat', 0, now - 3000, now - 1000);
      insertRun.run('run-old-dec', 'sess-rec-dec', 'goal-rec-dec', 'role-backend', 'chat', 0, now - 2000, now - 1000);
      insertRun.run('run-old-exh', 'sess-rec-exh', 'goal-rec-exhausted', 'role-frontend', 'auto_resume', 3, now - 1500, now - 1000);

      db.close();
    }

    // Boot Runtime #1 and immediately shut down BEFORE auto-resume delay fires -> pending runs must stay durable
    const runtime1 = createDaemonRuntime({
      paths,
      defaultRepoPath: tmpRoot,
      skipInitialHealthCheck: true,
      seedDemoData: false,
      autoResumeDelayMs: 5000,
    });
    await new Promise<void>((resolve) => runtime1.server.listen(0, '127.0.0.1', () => resolve()));
    await new Promise((r) => setTimeout(r, 40));
    const pendingBeforeRestart = runtime1.pmo.listPendingRecoveryRuns();
    expect(pendingBeforeRestart.length).toBe(5);
    await runtime1.close();

    // Boot Runtime #2 on the same SQLite DB with short autoResumeDelayMs -> should automatically resume eligible runs
    const runtime2 = createDaemonRuntime({
      paths,
      defaultRepoPath: tmpRoot,
      skipInitialHealthCheck: true,
      seedDemoData: false,
      autoResumeDelayMs: 40,
    });
    await new Promise<void>((resolve) => runtime2.server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = runtime2.server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;

    try {
      // Wait for Tier 1 (child) and Tier 2 (parent) auto-resumes to complete
      let resumedRuns: Array<{
        id: string;
        session_id: string;
        status: string;
        origin_kind: string;
        recovery_attempt: number;
        started_at: number;
      }> = [];
      for (let i = 0; i < 60; i += 1) {
        await new Promise((r) => setTimeout(r, 100));
        resumedRuns = runtime2.db
          .prepare(
            `SELECT id, session_id, status, origin_kind, recovery_attempt, started_at
             FROM task_runs WHERE origin_kind = 'auto_resume' AND status = 'completed'
             ORDER BY started_at ASC`
          )
          .all() as typeof resumedRuns;
        if (
          resumedRuns.some((r) => r.session_id === 'sess-rec-child') &&
          resumedRuns.some((r) => r.session_id === 'sess-rec-parent')
        ) {
          break;
        }
      }

      const childRun = resumedRuns.find((r) => r.session_id === 'sess-rec-child');
      const parentRun = resumedRuns.find((r) => r.session_id === 'sess-rec-parent');
      expect(childRun).toBeTruthy();
      expect(parentRun).toBeTruthy();
      expect(childRun!.recovery_attempt).toBe(1);
      expect(parentRun!.recovery_attempt).toBe(1);
      // Leaf child subagent must resume before its parent Task Lead
      expect(childRun!.started_at).toBeLessThanOrEqual(parentRun!.started_at);

      // Verify auto_resume_notice & auto_resume_reply messages in parent session
      const parentMsgs = (await (
        await fetch(`${base}/api/sessions/sess-rec-parent/messages`)
      ).json()) as Array<{ senderType: string; metadata?: Record<string, unknown> }>;
      expect(parentMsgs.some((m) => m.metadata?.kind === 'auto_resume_notice')).toBe(true);
      expect(parentMsgs.some((m) => m.metadata?.kind === 'auto_resume_reply')).toBe(true);

      // Done & needs_decision tasks were skipped; exhausted task was marked exhausted and escalated
      const statusMap = new Map(
        (
          runtime2.db
            .prepare(`SELECT id, recovery_status FROM task_runs WHERE id LIKE 'run-old-%'`)
            .all() as Array<{ id: string; recovery_status: string }>
        ).map((r) => [r.id, r.recovery_status])
      );
      expect(statusMap.get('run-old-child')).toBe('resumed');
      expect(statusMap.get('run-old-parent')).toBe('resumed');
      expect(statusMap.get('run-old-done')).toBe('skipped');
      expect(statusMap.get('run-old-dec')).toBe('skipped');
      expect(statusMap.get('run-old-exh')).toBe('exhausted');

      // Primary PMO received restart recovery notice, completion brief, and exhausted incident escalation in its report inbox
      const primary = runtime2.pmo.getPrimaryPmoSession('proj-coveworker')!;
      const pmoReports = (await (
        await fetch(`${base}/api/sessions/${primary.id}/reports`)
      ).json()) as {
        reports: Array<{ kind: string; title: string; summary: string }>;
        unreadCount: number;
      };
      expect(pmoReports.reports.some((r) => r.title.includes('服务已重启'))).toBe(true);
      expect(pmoReports.reports.some((r) => r.kind === 'completion')).toBe(true);
      expect(pmoReports.reports.some((r) => r.kind === 'error' || r.kind === 'blocker')).toBe(true);

      // Manual resume endpoint works on an idle session
      const manualRes = await fetch(`${base}/api/sessions/sess-rec-parent/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ async: false, reason: '人工测试手动续跑' }),
      });
      expect(manualRes.status).toBe(200);
      const manualJson = (await manualRes.json()) as { status: string };
      expect(manualJson.status).toBe('completed');
    } finally {
      await runtime2.close();
    }
  });

  it('refines detectGenieBlockerReport to ignore post-mortems and detect trailing trace tool denials', () => {
    // 1. Normal bug analysis / post-mortem mentioning historical failures must NOT trigger blocker
    const postMortem = [
      '### 问题复盘报告',
      '',
      '## 失败原因',
      '此前接口返回 404 导致资产读取失败，该历史故障已修复并回归通过。',
      '',
      '## 阻塞原因',
      '已解决，不再阻塞上线。',
      '',
      '结论：验收通过。',
    ].join('\n');
    expect(detectGenieBlockerReport(postMortem).blocked).toBe(false);

    // 2. Explicit current-turn blocker & heading still trigger
    const realBlocker = [
      '结论：本轮阻塞在浏览器连接授权，端到端回归未完成。',
      '',
      '## 阻断复现',
      '执行 tabbit_diagnose 时返回拒绝。',
    ].join('\n');
    expect(detectGenieBlockerReport(realBlocker).blocked).toBe(true);

    // 3. Structured trailing trace tool denial triggers even without Chinese blocker keywords
    const hiddenBlocker = detectGenieBlockerReport('Unable to inspect live Studio tab.', {
      durationMs: 1200,
      artifactIds: [],
      steps: [
        {
          id: 's-1',
          kind: 'tool',
          label: 'tabbit_diagnose',
          detail: 'BROWSER_RUNTIME_CONNECT_DENIED',
          timestamp: Date.now(),
        },
      ],
    });
    expect(hiddenBlocker.blocked).toBe(true);
    expect(hiddenBlocker.reason).toContain('BROWSER_RUNTIME_CONNECT_DENIED');

    // 4. Recovered transient early tool failure followed by passing conclusion must NOT trigger
    const recoveredRun = detectGenieBlockerReport('## 验收汇报\n\n结论：通过，服务已正常拉起。', {
      durationMs: 2400,
      artifactIds: [],
      steps: [
        { id: 's-1', kind: 'warning', label: 'check', detail: 'connect ECONNREFUSED 127.0.0.1:4318', timestamp: 1 },
        { id: 's-2', kind: 'tool', label: 'start', detail: 'started', timestamp: 2 },
        { id: 's-3', kind: 'tool', label: 'verify', detail: 'HTTP 200 OK', timestamp: 3 },
        { id: 's-4', kind: 'tool', label: 'finish', detail: 'clean', timestamp: 4 },
        { id: 's-5', kind: 'info', label: 'done', detail: 'all checks passed', timestamp: 5 },
      ],
    });
    expect(recoveredRun.blocked).toBe(false);
  });

  it('skips auto-waking PMO on direct specialist chat and deduplicates + auto-acks open incidents on manual Primary PMO reply', async () => {
    const tmpRoot = makeTempDir('cove-direct-no-wake-');
    const paths: DaemonPaths = {
      port: 0,
      dataDir: tmpRoot,
      dbPath: path.join(tmpRoot, 'test.db'),
      worktreeRoot: path.join(tmpRoot, 'worktrees'),
      snapshotRoot: path.join(tmpRoot, 'snapshots'),
      mcpConfigRoot: path.join(tmpRoot, 'mcp'),
      stallThresholdMs: 90_000,
      heartbeatIntervalMs: 30_000,
    };
    const runtime = createDaemonRuntime({
      paths,
      defaultRepoPath: tmpRoot,
      skipInitialHealthCheck: true,
      seedDemoData: false,
    });
    runtime.db.prepare(`UPDATE engines SET health_status = 'missing' WHERE id != 'mock'`).run();
    runtime.pmo.setAutoWakeDebounceMs(25);

    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = runtime.server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;

    try {
      const goalRes = await fetch(`${base}/api/goals`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-coveworker',
          title: '直聊阻断测试任务',
          assignedRoleId: 'role-tester',
        }),
      });
      const goal = (await goalRes.json()) as { id: string };
      const overview = runtime.pmo.ensureTaskOverviewSession(goal.id);

      // Direct human chat with specialist hits [BLOCKER_TEST] -> records incident + notice, NO background PMO auto-wake
      const chatRes = await fetch(`${base}/api/sessions/${overview.id}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '帮我跑一下验证 [BLOCKER_TEST]' }),
      });
      expect(chatRes.status).toBe(200);

      await new Promise((r) => setTimeout(r, 120));

      const primary = runtime.pmo.getPrimaryPmoSession('proj-coveworker')!;
      const pmoMsgsBefore = (await (
        await fetch(`${base}/api/sessions/${primary.id}/messages`)
      ).json()) as Array<{ metadata?: Record<string, unknown> }>;
      expect(pmoMsgsBefore.some((m) => m.metadata?.kind === 'pmo_escalation')).toBe(false);
      expect(pmoMsgsBefore.some((m) => m.metadata?.kind === 'pmo_escalation_response')).toBe(false);
      const pmoReportsBefore = (await (
        await fetch(`${base}/api/sessions/${primary.id}/reports`)
      ).json()) as {
        reports: Array<{ kind: string; status: string }>;
        unreadCount: number;
      };
      expect(pmoReportsBefore.unreadCount).toBe(1);
      expect(pmoReportsBefore.reports[0]?.kind).toBe('blocker');
      expect(pmoReportsBefore.reports[0]?.status).toBe('unread');

      const openIncidentsBefore = (await (
        await fetch(`${base}/api/projects/proj-coveworker/incidents?status=open`)
      ).json()) as Array<{ id: string; status: string }>;
      expect(openIncidentsBefore.length).toBe(1);

      // Spy on Primary PMO manual chat prompt: should inject open incidents ONCE (not duplicated inside board summary) and auto-ack them
      const dispatchSpy = vi.spyOn(runtime.pmo, 'dispatchRoleTask');
      const pmoChatRes = await fetch(`${base}/api/sessions/${primary.id}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '我已知晓，先看看当前总体进展' }),
      });
      expect(pmoChatRes.status).toBe(200);

      expect(dispatchSpy).toHaveBeenCalledTimes(1);
      const sentPrompt = dispatchSpy.mock.calls[0]?.[0]?.prompt ?? '';
      expect(sentPrompt).toContain('[待关注专才异常 / 阻断事件');
      expect(sentPrompt).not.toContain('未处理专才异常/阻断：');

      const boardAfter = (await (
        await fetch(`${base}/api/projects/proj-coveworker/board`)
      ).json()) as { openIncidents?: Array<{ id: string }> };
      expect(boardAfter.openIncidents?.length ?? 0).toBe(0);

      const allIncidentsAfter = (await (
        await fetch(`${base}/api/projects/proj-coveworker/incidents`)
      ).json()) as Array<{ id: string; status: string }>;
      expect(allIncidentsAfter[0]?.status).toBe('acknowledged');
    } finally {
      await runtime.close();
    }
  });

  it(
    'recovers unrelated goals in parallel, isolates graceful shutdown from crash budget, and compacts resumed-thread prompts',
    { timeout: 15_000 },
    async () => {
      const tmpRoot = makeTempDir('cove-recovery-sweetspot-');
      const paths: DaemonPaths = {
        port: 0,
        dataDir: tmpRoot,
        dbPath: path.join(tmpRoot, 'recovery.db'),
        worktreeRoot: path.join(tmpRoot, 'worktrees'),
        snapshotRoot: path.join(tmpRoot, 'snapshots'),
        mcpConfigRoot: path.join(tmpRoot, 'mcp'),
        stallThresholdMs: 90_000,
        heartbeatIntervalMs: 30_000,
      };

      const longPrompt = 'LONG_PROMPT_HEAD_ANCHOR ' + '细节步骤'.repeat(160) + ' LONG_PROMPT_TAIL_MARKER';

      // Runtime #1: simulate running tasks when daemon gracefully closes
      const runtime1 = createDaemonRuntime({
        paths,
        defaultRepoPath: tmpRoot,
        skipInitialHealthCheck: true,
        seedDemoData: false,
        disableAutoResume: true,
      });
      runtime1.db.prepare(`UPDATE engines SET health_status = 'missing' WHERE id != 'mock'`).run();

      const now = Date.now();
      const insertGoal = runtime1.db.prepare(
        `INSERT INTO goals (
          id, project_id, title, description, horizon, status, track, acceptance_mode,
          assigned_role_id, runtime_health, priority, sort_order, created_at, updated_at
        ) VALUES (?, 'proj-coveworker', ?, '', 'near', 'developing', 'main', 'ai_auto', 'role-backend', 'active', 1, ?, ?, ?)`
      );
      insertGoal.run('goal-a', '慢子任务目标 A', 1, now, now);
      insertGoal.run('goal-b', '独立并行目标 B', 2, now, now);
      insertGoal.run('goal-cap', '频繁优雅重启目标 C', 3, now, now);

      const insertSess = runtime1.db.prepare(
        `INSERT INTO sessions (
          id, project_id, title, mode, pmo_role, role_id, goal_id, parent_session_id,
          external_session_id, status, archived, created_at, updated_at
        ) VALUES (?, 'proj-coveworker', ?, 'pmo_chat', ?, ?, ?, ?, ?, 'running', 0, ?, ?)`
      );
      insertSess.run('sess-a-child', '子专才 A', 'task_genie', 'role-tester', 'goal-a', 'sess-a-parent', null, now, now);
      insertSess.run('sess-a-parent', '主任务 A', 'task_overview', 'role-backend', 'goal-a', null, null, now, now);
      insertSess.run('sess-b-parent', '主任务 B', 'task_overview', 'role-frontend', 'goal-b', null, 'ext-thread-b', now, now);
      insertSess.run('sess-cap-parent', '高频重启任务 C', 'task_overview', 'role-backend', 'goal-cap', null, null, now, now);

      const insertMsg = runtime1.db.prepare(
        `INSERT INTO messages (id, session_id, sender_type, role_id, content, mentions, created_at)
         VALUES (?, ?, 'user', NULL, ?, '[]', ?)`
      );
      insertMsg.run('msg-a-child', 'sess-a-child', '运行慢校验 [STALL_TEST]', now);
      insertMsg.run('msg-a-parent', 'sess-a-parent', '汇总任务 A 的子任务结果', now);
      insertMsg.run('msg-b-parent', 'sess-b-parent', longPrompt, now);
      insertMsg.run('msg-cap-parent', 'sess-cap-parent', '持续任务 C', now);

      const insertRun = runtime1.db.prepare(
        `INSERT INTO task_runs (
          id, session_id, project_id, goal_id, role_id, worker_node_id, engine_id,
          status, origin_kind, recovery_attempt, started_at, last_heartbeat_at
        ) VALUES (?, ?, 'proj-coveworker', ?, ?, 'local-main', 'mock', ?, ?, ?, ?, ?)`
      );
      insertRun.run('run-a-child', 'sess-a-child', 'goal-a', 'role-tester', 'running', 'subagent_spawn', 0, now - 3000, now - 500);
      insertRun.run('run-a-parent', 'sess-a-parent', 'goal-a', 'role-backend', 'running', 'lead_dispatch', 0, now - 4000, now - 500);
      insertRun.run('run-b-parent', 'sess-b-parent', 'goal-b', 'role-frontend', 'running', 'lead_dispatch', 2, now - 2000, now - 500);
      insertRun.run('run-cap-parent', 'sess-cap-parent', 'goal-cap', 'role-backend', 'running', 'lead_dispatch', 0, now - 1000, now - 500);

      // Simulate 5 prior auto_resumes within 10 minutes for sess-cap-parent
      for (let i = 0; i < 5; i += 1) {
        insertRun.run(
          `run-cap-hist-${i}`,
          'sess-cap-parent',
          'goal-cap',
          'role-backend',
          'completed',
          'auto_resume',
          0,
          now - (i + 2) * 1000,
          now - (i + 1) * 1000
        );
      }

      // Close runtime1 -> marks active runs with GRACEFUL_SHUTDOWN_ERROR
      await runtime1.close();

      // Boot Runtime #2 on same DB (disable automatic background recovery so we can attach a spy cleanly, then trigger recoverInterruptedRuns)
      const runtime2 = createDaemonRuntime({
        paths,
        defaultRepoPath: tmpRoot,
        skipInitialHealthCheck: true,
        seedDemoData: false,
        disableAutoResume: true,
      });
      runtime2.db.prepare(`UPDATE engines SET health_status = 'missing' WHERE id != 'mock'`).run();

      try {
        const dispatchSpy = vi.spyOn(runtime2.pmo, 'dispatchRoleTask');
        const outcome = await runtime2.pmo.recoverInterruptedRuns({ maxConcurrency: 4 });

        expect(outcome.resumedSessionIds).toEqual(
          expect.arrayContaining(['sess-a-child', 'sess-a-parent', 'sess-b-parent'])
        );
        expect(outcome.exhaustedSessionIds).toContain('sess-cap-parent');

        const resumedRuns = runtime2.db
          .prepare(
            `SELECT session_id, recovery_attempt, started_at, finished_at
             FROM task_runs WHERE origin_kind = 'auto_resume' AND status = 'completed'
             ORDER BY started_at ASC`
          )
          .all() as Array<{
          session_id: string;
          recovery_attempt: number;
          started_at: number;
          finished_at: number | null;
        }>;

        const runAChild = resumedRuns.find((r) => r.session_id === 'sess-a-child')!;
        const runAParent = resumedRuns.find((r) => r.session_id === 'sess-a-parent')!;
        const runBParent = resumedRuns.find((r) => r.session_id === 'sess-b-parent')!;

        expect(runAChild).toBeTruthy();
        expect(runAParent).toBeTruthy();
        expect(runBParent).toBeTruthy();

        // Goal B has no children and resumes in parallel, finishing BEFORE Goal A's parent even starts
        expect(runBParent.started_at).toBeLessThan(runAParent.started_at);
        // Goal A's parent still waits for Goal A's slow child
        expect(runAChild.started_at).toBeLessThanOrEqual(runAParent.started_at);
        // Graceful shutdown did not consume Goal B's crash recoveryAttempt (remained 2 instead of hitting 3)
        expect(runBParent.recovery_attempt).toBe(2);

        // Resumed existing CLI thread (sess-b-parent) receives compacted summary instead of full tail
        const bCall = dispatchSpy.mock.calls.find((call) => call[0].session.id === 'sess-b-parent');
        expect(bCall).toBeTruthy();
        expect(bCall![0].prompt).toContain('LONG_PROMPT_HEAD_ANCHOR');
        expect(bCall![0].prompt).toContain('已复用原上下文线程');
        expect(bCall![0].prompt).not.toContain('LONG_PROMPT_TAIL_MARKER');
      } finally {
        await runtime2.close();
      }
    }
  );

  it('merges local NO_PROXY hosts and formats actionable agy auth errors', () => {
    expect(mergeLocalNoProxy(undefined)).toBe('localhost,127.0.0.1,::1,*.local');
    expect(mergeLocalNoProxy('internal.corp,localhost')).toBe(
      'internal.corp,localhost,127.0.0.1,::1,*.local'
    );
    expect(mergeLocalNoProxy('*')).toBe('*');

    const envWithProxy = buildEnrichedEnv({ HTTPS_PROXY: 'http://127.0.0.1:7890' });
    for (const host of ['localhost', '127.0.0.1', '::1', '*.local']) {
      expect(envWithProxy.NO_PROXY).toContain(host);
      expect(envWithProxy.no_proxy).toContain(host);
    }

    const envWithWildcard = buildEnrichedEnv({
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: '*',
    });
    expect(envWithWildcard.NO_PROXY).toBe('*');
    expect(() => invalidateDarwinProxyCache()).not.toThrow();

    expect(isAgyAuthError('authentication failed or timed out')).toBe(true);
    expect(isAgyAuthError('keyringAuth: timed out after 10s')).toBe(true);
    expect(isAgyAuthError('normal error')).toBe(false);

    const formatted = formatAgyAuthError(
      '/Applications/Gemini.app/Contents/Helpers/agy',
      'authentication failed or timed out'
    );
    expect(formatted).toContain('/Applications/Gemini.app/Contents/Helpers/agy');
    expect(formatted).toContain('4/0A...');
    expect(formatted).toContain('authentication failed or timed out');
  });

  it('normalizes git toplevel, preserves >400-char handoffs & archives >12k, matches custom Genies, pre-creates async worktrees, routes task creation vs one-shot @mentions, and persists multi-turn direct-mention CLI threads', async () => {
    // 1. resolveGitToplevelSync maps subdirectory to repo root
    const repoDir = makeTempDir('cove-fixes-repo-');
    await execFileAsync('git', ['init'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@cove.local'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'CoveTest'], { cwd: repoDir });
    const subDir = path.join(repoDir, 'packages', 'daemon');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'init\n', 'utf8');
    await execFileAsync('git', ['add', '-A'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    expect(fs.realpathSync(resolveGitToplevelSync(subDir))).toBe(fs.realpathSync(repoDir));

    // 2. Intent helpers
    expect(hasExplicitTaskCreationIntent('召唤一个@神明 专门加一个任务，帮我审阅文档')).toBe(true);
    expect(hasExplicitTaskCreationIntent('@神明 帮我看下这个报错')).toBe(false);
    expect(isReadOnlyReviewIntent('@后端大师 审阅 docs/plan.md 有啥问题')).toBe(true);
    expect(isReadOnlyReviewIntent('@后端大师 修改 src/index.ts 修复路径问题')).toBe(false);

    const dataDir = makeTempDir('cove-fixes-data-');
    const paths: DaemonPaths = {
      port: 0,
      dataDir,
      dbPath: path.join(dataDir, 'test.db'),
      worktreeRoot: path.join(dataDir, 'worktrees'),
      snapshotRoot: path.join(dataDir, 'snapshots'),
      mcpConfigRoot: path.join(dataDir, 'mcp'),
      stallThresholdMs: 90_000,
      heartbeatIntervalMs: 30_000,
    };
    const runtime = createDaemonRuntime({
      paths,
      defaultRepoPath: repoDir,
      skipInitialHealthCheck: true,
      seedDemoData: false,
    });
    runtime.db
      .prepare(`UPDATE engines SET health_status = 'missing' WHERE id != 'mock'`)
      .run();
    runtime.db
      .prepare(`UPDATE roles SET primary_engine_id = 'mock', primary_model = 'cove-sim-v1'`)
      .run();

    // Add a custom Genie matching user's real DB: slug="god", name="神明"
    runtime.db
      .prepare(
        `INSERT INTO roles (
          id, slug, name, title, avatar_key, accent_color, permission, description,
          system_prompt, primary_engine_id, primary_model, primary_effort, fallback_chain,
          skill_names, is_coordinator, sort_order
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 99)`
      )
      .run(
        'role-god',
        'god',
        '神明',
        '架构审阅者',
        'researcher',
        '#38bdf8',
        'full_write',
        '深度审阅方案',
        '你是神明。',
        'mock',
        'cove-sim-v1',
        'medium',
        '[]',
        '[]'
      );

    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', resolve));
    const { port } = runtime.server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;

    try {
      // 3. /mcp exposes genie_list and returns custom Genie
      const toolsListRes = await fetch(`${base}/mcp?projectId=proj-coveworker`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      expect(await toolsListRes.text()).toContain('genie_list');

      const genieCallRes = await fetch(`${base}/mcp?projectId=proj-coveworker`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'genie_list', arguments: {} },
        }),
      });
      const genieBody = await genieCallRes.text();
      expect(genieBody).toContain('role-god');
      expect(genieBody).toContain('神明');

      // 4. Primary console & custom Genie matching via roleSlug="神明" + sync worktree pre-creation on wait=false
      const primarySess = runtime.pmo.getPrimaryPmoSession('proj-coveworker')!;
      expect(primarySess).toBeTruthy();

      const worker = runtime.workerRegistry.getNode('local-main')!;
      const execSpy = vi.spyOn(worker, 'execute');

      const asyncSpawn = await runtime.pmo.spawnSubagent({
        projectId: 'proj-coveworker',
        parentSessionId: primarySess.id,
        roleSlug: '神明',
        prompt: '在独立工作树执行异步核对',
        workspaceMode: 'isolated_worktree',
        wait: false,
      });
      expect(asyncSpawn.roleId).toBe('role-god');
      expect(asyncSpawn.roleName).toBe('神明');
      expect(asyncSpawn.worktreeId).toBeTruthy();

      // Wait briefly for background async subagent to finish & ensure only 1 worktree was created
      await vi.waitFor(() => {
        const sRow = runtime.db
          .prepare('SELECT status FROM sessions WHERE id = ?')
          .get(asyncSpawn.childSessionId) as { status: string };
        expect(sRow.status).toBe('idle');
      });
      const wtCount = (
        runtime.db
          .prepare(`SELECT COUNT(*) AS c FROM worktrees WHERE project_id = 'proj-coveworker'`)
          .get() as { c: number }
      ).c;
      expect(wtCount).toBe(1);

      // 5. Primary PMO routes ALL @mentions to PMO first (Option A) and injects active primary subagent roster
      execSpy.mockClear();
      let callCount = 0;
      const longSpecialistReply =
        '第一条硬伤：MCP入口地址问题。'.repeat(20) +
        '第二条硬伤：Patch基线问题。'.repeat(20) +
        '第三条硬伤：pickWorker回退未隔离，需要严格限制远程节点路由！';
      expect(longSpecialistReply.length).toBeGreaterThan(500);

      execSpy.mockImplementation(async (spec, hooks) => {
        callCount += 1;
        const extId = spec.resumeSessionId || `cli-thread-${callCount}`;
        hooks.onExternalSessionId(extId);
        if (spec.roleId === 'role-god') {
          return {
            finalText: longSpecialistReply,
            handoffSummary: longSpecialistReply.slice(0, 400),
            inputTokens: 10,
            outputTokens: 20,
            externalSessionId: extId,
            artifactIds: [],
            steps: [],
          };
        }
        return {
          finalText: 'PMO已整合完整回执',
          handoffSummary: 'PMO已整合完整回执',
          inputTokens: 10,
          outputTokens: 10,
          externalSessionId: extId,
          artifactIds: [],
          steps: [],
        };
      });

      // Option A in primary console: one-shot @神明 routes to PMO first with autonomous dispatch hint + roster
      await runtime.pmo.handleChat(primarySess.id, {
        content: '派出一个@神明 帮我挑战和审核一下v2-architecture-and-dev-plan.md 的开发方案',
      });
      expect(execSpy.mock.calls.length).toBe(1);
      expect(execSpy.mock.calls[0][0].roleId).toBe('role-pmo');
      expect(execSpy.mock.calls[0][0].prompt).toContain('slug=god');
      expect(execSpy.mock.calls[0][0].prompt).toContain('无需新建支线 Goal');
      expect(execSpy.mock.calls[0][0].systemPrompt).toContain(asyncSpawn.childSessionId);
      expect(execSpy.mock.calls[0][0].systemPrompt).toContain('subagent_send');

      // Explicit task creation intent also routes to PMO first with goal_upsert guidance
      execSpy.mockClear();
      await runtime.pmo.handleChat(primarySess.id, {
        content: '召唤一个@神明 专门加一个支线任务，把刚才的问题修掉',
      });
      expect(execSpy.mock.calls.length).toBe(1);
      expect(execSpy.mock.calls[0][0].roleId).toBe('role-pmo');
      expect(execSpy.mock.calls[0][0].prompt).toContain('先调用 goal_upsert');

      // 6. On a non-primary session, direct @神明 preserves >400-char handoffs, archives >12k, and persists dm- resumeSessionId
      const directSessRes = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-coveworker',
          title: '独立协作会话',
          mode: 'pmo_chat',
          roleId: 'role-pmo',
        }),
      });
      const directSess = (await directSessRes.json()) as { id: string };

      execSpy.mockClear();
      callCount = 0;
      await runtime.pmo.handleChat(directSess.id, {
        content: '@神明 帮我审阅一下方案有没有第三条硬伤',
      });

      const godTurn1 = execSpy.mock.calls.find((c) => c[0].roleId === 'role-god')!;
      const pmoSynthTurn1 = execSpy.mock.calls.find((c) => c[0].roleId === 'role-pmo')!;
      expect(godTurn1).toBeTruthy();
      expect(godTurn1[0].cwd).toBe(repoDir); // read-only review did NOT isolate away from main workspace
      expect(godTurn1[0].resumeSessionId).toBeNull();
      expect(pmoSynthTurn1[0].prompt).toContain('第三条硬伤：pickWorker回退未隔离');

      // Turn 2: follow-up @神明 in the SAME session reuses the persisted dm- externalSessionId!
      execSpy.mockClear();
      await runtime.pmo.handleChat(directSess.id, {
        content: '@神明 继续追问一下刚才说的第三条硬伤',
      });
      const godTurn2 = execSpy.mock.calls.find((c) => c[0].roleId === 'role-god')!;
      expect(godTurn2[0].resumeSessionId).toBe('cli-thread-1');

      // >12000-char handoff archives full text to tool_artifacts and supplies artifactId to PMO
      execSpy.mockClear();
      const hugeReply = 'A'.repeat(9000) + 'MIDDLE_DETAIL' + 'Z'.repeat(4000);
      execSpy.mockImplementationOnce(async (spec, hooks) => {
        hooks.onExternalSessionId('cli-huge-1');
        return {
          finalText: hugeReply,
          handoffSummary: hugeReply.slice(0, 400),
          inputTokens: 10,
          outputTokens: 20,
          externalSessionId: 'cli-huge-1',
          artifactIds: [],
          steps: [],
        };
      });
      await runtime.pmo.handleChat(directSess.id, {
        content: '@神明 再给我一份超长分析',
      });
      const pmoHugeSynth = execSpy.mock.calls.find((c) => c[0].roleId === 'role-pmo')!;
      expect(pmoHugeSynth[0].prompt).toContain('已归档至 #art-');
      expect(pmoHugeSynth[0].prompt).toContain('ZZZZZZ');

      execSpy.mockRestore();
    } finally {
      await runtime.close();
    }
  });

  it('resolves headless additional dirs, allows CatPaw bypass by default, and returns inline MCP image from desktop_screenshot', async () => {
    const tmp = makeTempDir('cove-headless-perm-');
    const dataDir = path.join(tmp, 'data');
    const screenshotsDir = path.join(dataDir, 'screenshots');
    const uploadsDir = path.join(dataDir, 'uploads');
    const repoDir = path.join(tmp, 'repo');
    fs.mkdirSync(screenshotsDir, { recursive: true });
    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });

    const dirs = resolveHeadlessAdditionalDirs({
      cwd: repoDir,
      extraEnv: { COVE_DATA_DIR: dataDir },
      additionalDirs: ['/tmp/custom-explicit-dir'],
    });
    expect(dirs).toContain(screenshotsDir);
    expect(dirs).toContain(uploadsDir);
    expect(dirs).toContain(path.resolve('/tmp/custom-explicit-dir'));

    const sandboxedDirs = resolveHeadlessAdditionalDirs({
      cwd: repoDir,
      extraEnv: { COVE_DATA_DIR: dataDir, COVE_SANDBOX_PROFILE_PATH: '/tmp/sandbox.sb' },
    });
    expect(sandboxedDirs).not.toContain(screenshotsDir);
    expect(sandboxedDirs).not.toContain(uploadsDir);

    // Verify CatPaw defaults to unsafeBypassPermissions for write roles and plan for read_only
    const fakeCatpaw = path.join(tmp, 'catpaw-cli');
    const argsLog = path.join(tmp, 'catpaw-args.json');
    fs.writeFileSync(
      fakeCatpaw,
      `#!/usr/bin/env node
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));
console.log('Assistant: ok');
`,
      { mode: 0o755 }
    );
    const genericAdapter = new GenericCliAdapter();
    await genericAdapter.run({
      engine: {
        id: 'catpaw',
        name: 'CatPaw CLI',
        type: 'generic',
        binaryPath: fakeCatpaw,
        defaultModel: 'auto',
        defaultEffort: 'medium',
        availableModels: ['auto'],
        availableEfforts: ['medium'],
        healthStatus: 'ok',
        healthMessage: '',
        window3hLimitTokens: 1000,
        window7dLimitTokens: 10000,
        envVars: { CATPAW_COOKIE: 'ssoid=test' },
      },
      prompt: 'hi',
      cwd: repoDir,
      permission: 'worktree_write',
      onEvent: () => {},
    });
    const catpawWriteArgs = JSON.parse(fs.readFileSync(argsLog, 'utf8')) as string[];
    expect(catpawWriteArgs).toContain('--permission-mode');
    expect(catpawWriteArgs).toContain('unsafeBypassPermissions');

    await genericAdapter.run({
      engine: {
        id: 'catpaw',
        name: 'CatPaw CLI',
        type: 'generic',
        binaryPath: fakeCatpaw,
        defaultModel: 'auto',
        defaultEffort: 'medium',
        availableModels: ['auto'],
        availableEfforts: ['medium'],
        healthStatus: 'ok',
        healthMessage: '',
        window3hLimitTokens: 1000,
        window7dLimitTokens: 10000,
        envVars: { CATPAW_COOKIE: 'ssoid=test' },
      },
      prompt: 'inspect',
      cwd: repoDir,
      permission: 'read_only',
      onEvent: () => {},
    });
    const catpawReadOnlyArgs = JSON.parse(fs.readFileSync(argsLog, 'utf8')) as string[];
    expect(catpawReadOnlyArgs).toContain('plan');

    // Verify readTools exposes desktop_status & desktop_screenshot
    expect(readTools.has('desktop_status')).toBe(true);
    expect(readTools.has('desktop_screenshot')).toBe(true);

    // Verify desktop_screenshot MCP tool inlines PNG image bytes alongside JSON metadata
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64'
    );
    const mockDaemon = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/computer/screenshot') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            fileName: 'screen-test.png',
            filePath: path.join(screenshotsDir, 'screen-test.png'),
            url: '/api/screenshots/screen-test.png',
            screenWidth: 1440,
            screenHeight: 900,
          })
        );
        return;
      }
      if (req.method === 'GET' && req.url === '/api/screenshots/screen-test.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(tinyPng);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => mockDaemon.listen(0, '127.0.0.1', () => resolve()));
    const mockPort = (mockDaemon.address() as { port: number }).port;
    try {
      const mcpServer = createCoveMcpServer({
        daemonUrl: `http://127.0.0.1:${mockPort}`,
      });
      const registeredTools = (
        mcpServer as unknown as {
          _registeredTools: Record<
            string,
            { handler: (args: Record<string, unknown>, extra: unknown) => Promise<{ content: Array<Record<string, unknown>> }> }
          >;
        }
      )._registeredTools;
      const result = await registeredTools.desktop_screenshot.handler({}, {});
      expect(result.content.length).toBe(2);
      expect(result.content[0].type).toBe('text');
      expect(String(result.content[0].text)).toContain('screen-test.png');
      expect(result.content[1]).toEqual({
        type: 'image',
        mimeType: 'image/png',
        data: tinyPng.toString('base64'),
      });
    } finally {
      await new Promise<void>((resolve) => mockDaemon.close(() => resolve()));
    }
  });
});
