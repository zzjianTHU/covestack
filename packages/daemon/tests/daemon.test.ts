import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { GenericCliAdapter } from '../src/adapters/generic.js';
import { checkAllEngines } from '../src/adapters/registry.js';
import { isAllowedHost, isAllowedOrigin } from '../src/api/local-access.js';
import { createDaemonRuntime, type DaemonRuntime } from '../src/api/server.js';
import type { DaemonPaths } from '../src/config.js';
import { createDatabase, mapRoleRow } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { scanDestructiveDbChanges } from '../src/delivery/db-guard.js';
import { ContextManager } from '../src/orchestrator/context.js';
import { HeartbeatWatchdog } from '../src/orchestrator/heartbeat.js';
import {
  buildBlindAdvisorPrompt,
  buildCliInjectionPreview,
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
    expect(claudeReadOnly.permissionFlags).toEqual(['--permission-mode', 'plan']);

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
    expect(codexWritable.permissionFlags).toEqual(['--sandbox', 'workspace-write', "-c 'notify=[]'"]);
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
    expect(agyReadOnly.permissionFlags).toEqual(['--mode', 'auto', '--settings:deny-writes']);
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
});
