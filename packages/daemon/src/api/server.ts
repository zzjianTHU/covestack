import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import cors from 'cors';
import express, { type Request, type Response } from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { isAllowedLocalRequest, isAllowedOrigin, localAccessGuard } from './local-access.js';
import {
  AnswerQuestionCardSchema,
  ChatRequestSchema,
  ClearGoalsSchema,
  CreateDecisionSchema,
  CreateGenericEngineSchema,
  CreateGoalSchema,
  CreateIdeaSchema,
  CreateLoopJobSchema,
  CreateProjectSchema,
  CreateQuestionCardSchema,
  CreateRoleSchema,
  CreateSessionSchema,
  DeliveryProfileSchema,
  LaunchTaskSchema,
  LeadDispatchSchema,
  ResolveDecisionSchema,
  SendSubagentSchema,
  SpawnSubagentSchema,
  SummonGenieSchema,
  TriggerDeliverySchema,
  UpdateChannelSchema,
  UpdateEngineSchema,
  UpdateGoalSchema,
  UpdateIdeaSchema,
  UpdatePrinciplesSchema,
  UpdateProjectSchema,
  UpdateRoleSchema,
  UpdateSessionSchema,
  UpdateTaskCapsuleSchema,
  UploadFileSchema,
  type ProjectBoardSnapshot,
  type RemoteChannelId,
  type ServerWsEvent,
} from '@coveworker/shared';
import { checkAllEngines, getEngineById, listEngines } from '../adapters/registry.js';
import { RemoteChannelManager } from '../channels/manager.js';
import { buildEnrichedEnv, type DaemonPaths } from '../config.js';
import {
  createDatabase,
  mapDecisionRow,
  mapGoalRow,
  mapIdeaRow,
  mapMessageRow,
  mapProjectRow,
  mapRoleRow,
  mapSessionRow,
  mapTaskRunRow,
  mapWorktreeRow,
  type DbHandle,
} from '../db/database.js';
import { seedDatabase } from '../db/seed.js';
import { DeliveryEngine } from '../delivery/engine.js';
import { createCoveMcpServer } from '../mcp/tools.js';
import { exportProjectBoardMarkdown } from '../orchestrator/board-export.js';
import { ContextManager } from '../orchestrator/context.js';
import { createDecisionRecord, resolveDecisionRecord } from '../orchestrator/decisions.js';
import { buildGenieRecommendations } from '../orchestrator/genie-recommender.js';
import { HeartbeatWatchdog } from '../orchestrator/heartbeat.js';
import { LoopScheduler } from '../orchestrator/loop-scheduler.js';
import { buildCliInjectionPreview, PmoOrchestrator } from '../orchestrator/pmo.js';
import { QuotaTracker } from '../orchestrator/quota.js';
import { readDiscoveredSkillFile, scanSkills } from '../skills/scanner.js';
import { LocalWorkerNode } from '../workers/local-worker.js';
import { WorkerRegistry } from '../workers/registry.js';
import {
  archiveAndRemoveWorktree,
  createWorktree,
  getCurrentBranch,
  getWorktreeDiff,
  isGitRepo,
  mergeWorktreeToLocal,
} from '../workers/worktree.js';

const execFileAsync = promisify(execFile);

export interface DaemonRuntime {
  db: DbHandle;
  app: express.Express;
  server: http.Server;
  wss: WebSocketServer;
  broadcast: (event: ServerWsEvent) => void;
  contextManager: ContextManager;
  quotaTracker: QuotaTracker;
  heartbeatWatchdog: HeartbeatWatchdog;
  workerRegistry: WorkerRegistry;
  pmo: PmoOrchestrator;
  loopScheduler: LoopScheduler;
  deliveryEngine: DeliveryEngine;
  remoteChannels: RemoteChannelManager;
  close: () => Promise<void>;
}

function sendZodError(res: Response, err: unknown): void {
  res.status(400).json({
    error: err instanceof Error ? err.message : 'Invalid request payload',
  });
}

function verifyApprovedDecision(
  db: DbHandle,
  projectId: string,
  decisionId: string | undefined
): { ok: true; decisionId: string } | { ok: false; status: number; error: string } {
  if (!decisionId) {
    return {
      ok: false,
      status: 403,
      error:
        '该危险/批量操作受服务端审批守卫保护，必须先调用 decision_create 创建决策卡并由用户拍板 approved 后，再传入 decisionId。',
    };
  }
  const decRow = db
    .prepare('SELECT id, project_id, status FROM decisions WHERE id = ?')
    .get(decisionId) as { id: string; project_id: string; status: string } | undefined;
  if (!decRow) {
    return { ok: false, status: 404, error: `Decision not found: ${decisionId}` };
  }
  if (decRow.project_id !== projectId) {
    return { ok: false, status: 403, error: 'Decision does not belong to target project' };
  }
  if (decRow.status !== 'approved') {
    return {
      ok: false,
      status: 403,
      error: `Decision ${decisionId} current status is "${decRow.status}", must be "approved" before execution.`,
    };
  }
  return { ok: true, decisionId };
}

function resolveWebDistDir(): string | null {
  const candidates = [
    path.resolve(process.cwd(), 'packages/web/dist'),
    path.resolve(process.cwd(), '../web/dist'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.html'))) {
      return dir;
    }
  }
  return null;
}

export function createDaemonRuntime(options: {
  paths: DaemonPaths;
  defaultRepoPath?: string;
  skipInitialHealthCheck?: boolean;
  seedDemoData?: boolean;
}): DaemonRuntime {
  const db = createDatabase(options.paths.dbPath);
  seedDatabase(db, {
    defaultRepoPath: options.defaultRepoPath,
    seedDemoData: options.seedDemoData,
  });

  // Clean up any orphaned running states left behind if a previous Daemon terminated mid-run
  const startupNow = Date.now();
  db.prepare(`UPDATE sessions SET status = 'idle', updated_at = ? WHERE status = 'running'`).run(
    startupNow
  );
  db.prepare(
    `UPDATE task_runs SET status = 'cancelled', finished_at = ?, error = COALESCE(error, 'Daemon restarted') WHERE status IN ('running', 'queued', 'stalled')`
  ).run(startupNow);
  db.prepare(
    `UPDATE goals SET active_run_id = NULL, runtime_health = 'idle', updated_at = ? WHERE active_run_id IS NOT NULL OR runtime_health != 'idle'`
  ).run(startupNow);

  const app = express();
  app.use(localAccessGuard);
  app.use(cors({ origin: (origin, callback) => callback(null, isAllowedOrigin(origin)) }));
  app.use(express.json({ limit: '25mb' }));

  const server = http.createServer(app);
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    verifyClient: (info: { req: http.IncomingMessage }) => isAllowedLocalRequest(info.req),
  });

  const broadcast = (event: ServerWsEvent) => {
    const raw = JSON.stringify(event);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(raw);
      }
    }
  };

  const contextManager = new ContextManager(db, broadcast);
  const quotaTracker = new QuotaTracker(db, broadcast);
  const heartbeatWatchdog = new HeartbeatWatchdog(
    db,
    options.paths.stallThresholdMs,
    options.paths.heartbeatIntervalMs,
    broadcast
  );
  const workerRegistry = new WorkerRegistry(broadcast);
  workerRegistry.registerNode(new LocalWorkerNode(contextManager));

  const pmo = new PmoOrchestrator(
    db,
    options.paths,
    workerRegistry,
    quotaTracker,
    contextManager,
    heartbeatWatchdog,
    broadcast
  );
  pmo.setPortResolver(() => {
    const addr = server.address();
    return addr && typeof addr === 'object' ? addr.port : options.paths.port;
  });
  const remoteChannels = new RemoteChannelManager(db, pmo, options.paths.port, broadcast);
  const loopScheduler = new LoopScheduler(db, pmo, broadcast);
  const deliveryEngine = new DeliveryEngine(
    db,
    options.paths,
    pmo,
    broadcast,
    (decision) => {
      void remoteChannels.notifyDecision(decision);
    }
  );

  // Health
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      uptimeSec: Math.round(process.uptime()),
      workers: workerRegistry.listWorkers(),
      timestamp: Date.now(),
    });
  });

  // Projects
  app.get('/api/projects', (_req, res) => {
    const rows = db
      .prepare('SELECT * FROM projects ORDER BY created_at ASC')
      .all() as Record<string, unknown>[];
    res.json(rows.map(mapProjectRow));
  });

  app.post('/api/projects', (req, res) => {
    const parsed = CreateProjectSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const id = `proj-${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const defaultProfile = {
      autoCreatePr: true,
      maxReviewRounds: 2,
      autoMergeLowRisk: true,
      autoCleanupWorktree: true,
      blockDestructiveDb: true,
      ...(parsed.data.deliveryProfile || {}),
    };
    db.prepare(
      `INSERT INTO projects (id, name, repo_path, default_branch, first_principles, delivery_profile, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      parsed.data.name,
      parsed.data.repoPath,
      parsed.data.defaultBranch,
      parsed.data.firstPrinciples,
      JSON.stringify(defaultProfile),
      now,
      now
    );

    const sessId = `sess-pmo-${id}`;
    db.prepare(
      `INSERT INTO sessions (id, project_id, title, mode, pmo_role, role_id, status, created_at, updated_at)
       VALUES (?, ?, 'PMO 指挥台', 'pmo_chat', 'primary', 'role-pmo', 'idle', ?, ?)`
    ).run(sessId, id, now, now);

    const row = db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(id) as Record<string, unknown>;
    res.status(201).json(mapProjectRow(row));
  });

  app.patch('/api/projects/:id', (req, res) => {
    const parsed = UpdateProjectSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const existing = db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(req.params.id) as Record<string, unknown> | undefined;
    if (!existing) return res.status(404).json({ error: 'Project not found' });
    const prev = mapProjectRow(existing);
    const d = parsed.data;
    const now = Date.now();
    const nextProfile = d.deliveryProfile
      ? { ...prev.deliveryProfile, ...d.deliveryProfile }
      : prev.deliveryProfile;
    db.prepare(
      `UPDATE projects SET
        name = ?, repo_path = ?, default_branch = ?, first_principles = ?, delivery_profile = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      d.name ?? prev.name,
      d.repoPath ?? prev.repoPath,
      d.defaultBranch ?? prev.defaultBranch,
      d.firstPrinciples ?? prev.firstPrinciples,
      JSON.stringify(nextProfile),
      now,
      req.params.id
    );
    const row = db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(req.params.id) as Record<string, unknown>;
    broadcast({ type: 'board:updated', payload: { projectId: req.params.id } });
    res.json(mapProjectRow(row));
  });

  app.delete('/api/projects/:id', (req, res) => {
    const countRow = db.prepare('SELECT COUNT(*) as c FROM projects').get() as { c: number };
    if (countRow.c <= 1) {
      return res.status(400).json({ error: '至少保留一个项目组，不能删除最后一个项目组' });
    }
    const info = db.prepare('DELETE FROM projects WHERE id = ?').run(req.params.id);
    if (Number(info.changes) === 0) return res.status(404).json({ error: 'Project not found' });
    res.json({ ok: true });
  });

  app.patch('/api/projects/:id/principles', (req, res) => {
    const parsed = UpdatePrinciplesSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const now = Date.now();
    const info = db
      .prepare('UPDATE projects SET first_principles = ?, updated_at = ? WHERE id = ?')
      .run(parsed.data.firstPrinciples, now, req.params.id);
    if (Number(info.changes) === 0) return res.status(404).json({ error: 'Project not found' });
    const row = db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(req.params.id) as Record<string, unknown>;
    broadcast({ type: 'board:updated', payload: { projectId: req.params.id } });
    res.json(mapProjectRow(row));
  });

  app.get('/api/projects/:id/delivery-profile', async (req, res) => {
    const row = db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(req.params.id) as Record<string, unknown> | undefined;
    if (!row) return res.status(404).json({ error: 'Project not found' });
    const project = mapProjectRow(row);
    const repoOk = await isGitRepo(project.repoPath);
    const branch = repoOk ? await getCurrentBranch(project.repoPath) : null;
    let ghAuthed = false;
    try {
      await execFileAsync('gh', ['auth', 'status'], { env: buildEnrichedEnv(), timeout: 3000 });
      ghAuthed = true;
    } catch {
      ghAuthed = false;
    }
    res.json({
      profile: project.deliveryProfile,
      diagnostics: {
        repoExists: fs.existsSync(project.repoPath),
        isGitRepo: repoOk,
        currentBranch: branch,
        ghCliAuthed: ghAuthed,
      },
    });
  });

  app.patch('/api/projects/:id/delivery-profile', (req, res) => {
    const parsed = DeliveryProfileSchema.partial().safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const row = db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(req.params.id) as Record<string, unknown> | undefined;
    if (!row) return res.status(404).json({ error: 'Project not found' });
    const existing = mapProjectRow(row);
    const merged = { ...existing.deliveryProfile, ...parsed.data };
    db.prepare('UPDATE projects SET delivery_profile = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify(merged),
      Date.now(),
      req.params.id
    );
    const updated = db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(req.params.id) as Record<string, unknown>;
    res.json(mapProjectRow(updated));
  });

  app.post('/api/projects/:id/export-board', (req, res) => {
    try {
      const markdown = exportProjectBoardMarkdown(db, req.params.id);
      res.json({ ok: true, markdown });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Export failed' });
    }
  });

  app.get('/api/projects/:id/board', (req, res) => {
    const projRow = db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(req.params.id) as Record<string, unknown> | undefined;
    if (!projRow) return res.status(404).json({ error: 'Project not found' });

    const snapshot: ProjectBoardSnapshot = {
      project: mapProjectRow(projRow),
      goals: (
        db
          .prepare('SELECT * FROM goals WHERE project_id = ? ORDER BY sort_order ASC, created_at ASC')
          .all(req.params.id) as Record<string, unknown>[]
      ).map(mapGoalRow),
      ideas: (
        db
          .prepare('SELECT * FROM ideas WHERE project_id = ? ORDER BY created_at DESC')
          .all(req.params.id) as Record<string, unknown>[]
      ).map(mapIdeaRow),
      decisions: (
        db
          .prepare('SELECT * FROM decisions WHERE project_id = ? ORDER BY created_at DESC')
          .all(req.params.id) as Record<string, unknown>[]
      ).map(mapDecisionRow),
      worktrees: (
        db
          .prepare('SELECT * FROM worktrees WHERE project_id = ? ORDER BY created_at DESC')
          .all(req.params.id) as Record<string, unknown>[]
      ).map(mapWorktreeRow),
      activeRuns: (
        db
          .prepare(
            `SELECT * FROM task_runs WHERE project_id = ? AND status IN ('running', 'stalled') ORDER BY started_at DESC`
          )
          .all(req.params.id) as Record<string, unknown>[]
      ).map(mapTaskRunRow),
    };
    res.json(snapshot);
  });

  // Roles
  app.get('/api/roles', (_req, res) => {
    res.json(pmo.listRoles());
  });

  app.post('/api/roles', (req, res) => {
    const parsed = CreateRoleSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const id = `role-${randomUUID().slice(0, 8)}`;
    const maxSort = (
      db.prepare('SELECT COALESCE(MAX(sort_order), 0) as m FROM roles').get() as { m: number }
    ).m;
    db.prepare(
      `INSERT INTO roles (
        id, slug, name, title, avatar_key, accent_color, permission, description,
        system_prompt, primary_engine_id, primary_model, primary_effort,
        fallback_chain, skill_names, is_coordinator, sort_order
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      parsed.data.slug,
      parsed.data.name,
      parsed.data.title,
      parsed.data.avatarKey,
      parsed.data.accentColor,
      parsed.data.permission,
      parsed.data.description,
      parsed.data.systemPrompt,
      parsed.data.primaryEngineId,
      parsed.data.primaryModel,
      parsed.data.primaryEffort,
      JSON.stringify(parsed.data.fallbackChain),
      JSON.stringify(parsed.data.skillNames ?? []),
      parsed.data.isCoordinator ? 1 : 0,
      maxSort + 1
    );
    const row = db
      .prepare('SELECT * FROM roles WHERE id = ?')
      .get(id) as Record<string, unknown>;
    res.status(201).json(mapRoleRow(row));
  });

  app.patch('/api/roles/:id', (req, res) => {
    const parsed = UpdateRoleSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const existing = db
      .prepare('SELECT * FROM roles WHERE id = ?')
      .get(req.params.id) as Record<string, unknown> | undefined;
    if (!existing) return res.status(404).json({ error: 'Role not found' });
    const prev = mapRoleRow(existing);
    const d = parsed.data;
    db.prepare(
      `UPDATE roles SET
        slug = ?, name = ?, title = ?, avatar_key = ?, accent_color = ?,
        permission = ?, description = ?, system_prompt = ?,
        primary_engine_id = ?, primary_model = ?, primary_effort = ?,
        fallback_chain = ?, skill_names = ?, is_coordinator = ?
       WHERE id = ?`
    ).run(
      d.slug ?? prev.slug,
      d.name ?? prev.name,
      d.title ?? prev.title,
      d.avatarKey ?? prev.avatarKey,
      d.accentColor ?? prev.accentColor,
      d.permission ?? prev.permission,
      d.description ?? prev.description,
      d.systemPrompt ?? prev.systemPrompt,
      d.primaryEngineId ?? prev.primaryEngineId,
      d.primaryModel ?? prev.primaryModel,
      d.primaryEffort ?? prev.primaryEffort,
      JSON.stringify(d.fallbackChain ?? prev.fallbackChain),
      JSON.stringify(d.skillNames ?? prev.skillNames ?? []),
      (d.isCoordinator ?? prev.isCoordinator) ? 1 : 0,
      req.params.id
    );
    const row = db
      .prepare('SELECT * FROM roles WHERE id = ?')
      .get(req.params.id) as Record<string, unknown>;
    res.json(mapRoleRow(row));
  });

  app.get('/api/roles/:id/injection-preview', (req, res) => {
    const roleRow = db
      .prepare('SELECT * FROM roles WHERE id = ?')
      .get(req.params.id) as Record<string, unknown> | undefined;
    if (!roleRow) return res.status(404).json({ error: 'Genie not found' });
    const role = mapRoleRow(roleRow);

    const requestedProjectId = String(req.query.projectId || '');
    const projectRow = (
      requestedProjectId
        ? db.prepare('SELECT * FROM projects WHERE id = ?').get(requestedProjectId)
        : db.prepare('SELECT * FROM projects ORDER BY created_at ASC LIMIT 1').get()
    ) as Record<string, unknown> | undefined;
    if (!projectRow) return res.status(404).json({ error: 'Project not found' });
    const project = mapProjectRow(projectRow);

    const engine = getEngineById(db, role.primaryEngineId) || listEngines(db)[0];
    if (!engine) return res.status(404).json({ error: 'Engine not found' });

    const scan = scanSkills(project.repoPath);
    res.json(
      buildCliInjectionPreview({
        role,
        engine,
        project,
        allSkills: scan.skills,
        ruleFiles: scan.ruleFiles,
      })
    );
  });

  // Goals
  app.post('/api/goals', (req, res) => {
    const parsed = CreateGoalSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const id = `goal-${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const maxSort = (
      db
        .prepare('SELECT COALESCE(MAX(sort_order), 0) as m FROM goals WHERE project_id = ?')
        .get(parsed.data.projectId) as { m: number }
    ).m;
    db.prepare(
      `INSERT INTO goals (
        id, project_id, title, description, horizon, status, track, parent_goal_id,
        acceptance_mode, assigned_role_id, stage_assignments, stale_stages,
        runtime_health, priority, sort_order, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', ?, ?, ?, ?)`
    ).run(
      id,
      parsed.data.projectId,
      parsed.data.title,
      parsed.data.description,
      parsed.data.horizon,
      parsed.data.status,
      parsed.data.track,
      parsed.data.parentGoalId ?? null,
      parsed.data.acceptanceMode,
      parsed.data.assignedRoleId ?? null,
      JSON.stringify(parsed.data.stageAssignments ?? {}),
      JSON.stringify(parsed.data.staleStages ?? []),
      parsed.data.priority,
      maxSort + 1,
      now,
      now
    );
    const goal = mapGoalRow(
      db.prepare('SELECT * FROM goals WHERE id = ?').get(id) as Record<string, unknown>
    );
    if (goal.track === 'side') {
      pmo.notifyPrimaryPmo(
        goal.projectId,
        `🌿 新增支线任务「${goal.title}」（已进入独立协作舱，将在完成合并或冲突时向你短报备）`,
        { goalId: goal.id, event: 'side_created' }
      );
    }
    broadcast({ type: 'board:updated', payload: { projectId: goal.projectId, goal } });
    res.status(201).json(goal);
  });

  app.patch('/api/goals/:id', (req, res) => {
    const parsed = UpdateGoalSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const row = db
      .prepare('SELECT * FROM goals WHERE id = ?')
      .get(req.params.id) as Record<string, unknown> | undefined;
    if (!row) return res.status(404).json({ error: 'Goal not found' });
    const prev = mapGoalRow(row);
    const d = parsed.data;
    const now = Date.now();
    const nextTrack = d.track ?? prev.track;
    db.prepare(
      `UPDATE goals SET
        title = ?, description = ?, horizon = ?, status = ?, track = ?, parent_goal_id = ?,
        acceptance_mode = ?, assigned_role_id = ?, stage_assignments = ?, stale_stages = ?,
        worktree_id = ?, pr_url = ?, runtime_health = ?, priority = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      d.title ?? prev.title,
      d.description ?? prev.description,
      d.horizon ?? prev.horizon,
      d.status ?? prev.status,
      nextTrack,
      d.parentGoalId !== undefined ? d.parentGoalId : prev.parentGoalId ?? null,
      d.acceptanceMode ?? prev.acceptanceMode,
      d.assignedRoleId !== undefined ? d.assignedRoleId : prev.assignedRoleId ?? null,
      JSON.stringify(
        d.stageAssignments !== undefined ? d.stageAssignments : prev.stageAssignments ?? {}
      ),
      JSON.stringify(d.staleStages !== undefined ? d.staleStages : prev.staleStages ?? []),
      d.worktreeId !== undefined ? d.worktreeId : prev.worktreeId ?? null,
      d.prUrl !== undefined ? d.prUrl : prev.prUrl ?? null,
      d.runtimeHealth ?? prev.runtimeHealth,
      d.priority ?? prev.priority,
      now,
      req.params.id
    );
    const goal = mapGoalRow(
      db.prepare('SELECT * FROM goals WHERE id = ?').get(req.params.id) as Record<string, unknown>
    );
    if (d.track && d.track !== prev.track) {
      pmo.notifyPrimaryPmo(
        goal.projectId,
        d.track === 'main'
          ? `⬆️ 支线任务「${goal.title}」已升级为主线任务，纳入 4 阶段交付门禁。`
          : `⬇️ 主线任务「${goal.title}」已转为支线任务自主推进。`,
        { goalId: goal.id, event: 'track_changed', track: d.track }
      );
    }
    if (goal.status === 'done' && prev.status !== 'done') {
      pmo.archiveGoalChildSessions(goal.id);
    }
    if (d.assignedRoleId && d.assignedRoleId !== prev.assignedRoleId) {
      pmo.syncGoalLeadSession(goal.id, d.assignedRoleId);
    }
    broadcast({ type: 'board:updated', payload: { projectId: goal.projectId, goal } });
    res.json(goal);
  });

  app.get('/api/goals/:id/capsule', (req, res) => {
    const row = db
      .prepare('SELECT id, project_id FROM goals WHERE id = ?')
      .get(req.params.id) as { id: string; project_id: string } | undefined;
    if (!row) return res.status(404).json({ error: 'Goal not found' });
    const mode = req.query.mode === 'facts_only' ? 'facts_only' : 'full';
    const capsule = pmo.getTaskCapsule(req.params.id, mode);
    res.json(
      capsule || {
        goalId: row.id,
        projectId: row.project_id,
        factsLayer: '',
        handoffLayer: '',
        fileMap: [],
        verifiedCommands: [],
        updatedBySessionId: null,
        updatedAt: 0,
      }
    );
  });

  app.put('/api/goals/:id/capsule', (req, res) => {
    const parsed = UpdateTaskCapsuleSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    try {
      const capsule = pmo.upsertTaskCapsule(req.params.id, parsed.data);
      res.json(capsule);
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Goal not found' });
    }
  });

  app.post('/api/goals/:id/summon-genie', (req, res) => {
    const parsed = SummonGenieSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    try {
      const session = pmo.summonTaskGenie(req.params.id, parsed.data.roleId);
      res.status(201).json(session);
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Summon Genie failed' });
    }
  });

  app.post('/api/goals/:id/handoff-next', async (req, res) => {
    try {
      const result = await pmo.handoffNextStage(req.params.id);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Stage handoff failed' });
    }
  });

  app.post('/api/goals/:id/lead-dispatch', async (req, res) => {
    const parsed = LeadDispatchSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    try {
      const result = await pmo.leadDispatch(req.params.id, parsed.data);
      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Lead dispatch failed';
      res.status(msg.includes('not found') ? 404 : 400).json({ error: msg });
    }
  });

  app.delete('/api/goals/:id', (req, res) => {
    const row = db
      .prepare('SELECT project_id FROM goals WHERE id = ?')
      .get(req.params.id) as { project_id: string } | undefined;
    if (!row) return res.status(404).json({ error: 'Goal not found' });
    const isAgentActor = req.headers['x-cove-actor'] === 'agent';
    const decisionId = typeof req.query.decisionId === 'string' ? req.query.decisionId : undefined;
    if (isAgentActor || decisionId !== undefined) {
      const check = verifyApprovedDecision(db, row.project_id, decisionId);
      if (!check.ok) {
        return res.status(check.status).json({ error: check.error });
      }
    }
    pmo.archiveGoalChildSessions(req.params.id);
    db.prepare('DELETE FROM goals WHERE id = ?').run(req.params.id);
    broadcast({ type: 'board:updated', payload: { projectId: row.project_id } });
    res.json({ ok: true });
  });

  app.post('/api/projects/:id/goals/clear', (req, res) => {
    const parsed = ClearGoalsSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const projectId = req.params.id;
    const projRow = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId);
    if (!projRow) return res.status(404).json({ error: 'Project not found' });

    const check = verifyApprovedDecision(db, projectId, parsed.data.decisionId);
    if (!check.ok) {
      return res.status(check.status).json({ error: check.error });
    }

    const conditions = ['project_id = ?'];
    const queryParams: unknown[] = [projectId];
    if (parsed.data.horizon) {
      conditions.push('horizon = ?');
      queryParams.push(parsed.data.horizon);
    }
    if (parsed.data.includeDoneOnly) {
      conditions.push(`status = 'done'`);
    }

    const whereClause = conditions.join(' AND ');
    const targetGoals = db
      .prepare(`SELECT id FROM goals WHERE ${whereClause}`)
      .all(...queryParams) as Array<{ id: string }>;
    for (const g of targetGoals) {
      pmo.archiveGoalChildSessions(g.id);
    }
    const info = db.prepare(`DELETE FROM goals WHERE ${whereClause}`).run(...queryParams);
    broadcast({ type: 'board:updated', payload: { projectId } });
    res.json({ ok: true, deletedCount: Number(info.changes) });
  });

  // Ideas
  app.get('/api/ideas', (req, res) => {
    const projectId = String(req.query.projectId || '');
    const rows = projectId
      ? (db
          .prepare('SELECT * FROM ideas WHERE project_id = ? ORDER BY created_at DESC')
          .all(projectId) as Record<string, unknown>[])
      : (db.prepare('SELECT * FROM ideas ORDER BY created_at DESC').all() as Record<string, unknown>[]);
    res.json(rows.map(mapIdeaRow));
  });

  app.post('/api/ideas', (req, res) => {
    const parsed = CreateIdeaSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const id = `idea-${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    db.prepare(
      `INSERT INTO ideas (id, project_id, content, status, created_at, updated_at)
       VALUES (?, ?, ?, 'inbox', ?, ?)`
    ).run(id, parsed.data.projectId, parsed.data.content, now, now);
    const idea = mapIdeaRow(
      db.prepare('SELECT * FROM ideas WHERE id = ?').get(id) as Record<string, unknown>
    );
    broadcast({ type: 'idea:updated', payload: { projectId: idea.projectId, idea } });
    res.status(201).json(idea);
  });

  app.patch('/api/ideas/:id', (req, res) => {
    const parsed = UpdateIdeaSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const row = db
      .prepare('SELECT * FROM ideas WHERE id = ?')
      .get(req.params.id) as Record<string, unknown> | undefined;
    if (!row) return res.status(404).json({ error: 'Idea not found' });
    const prev = mapIdeaRow(row);
    const d = parsed.data;
    db.prepare(
      `UPDATE ideas SET content = ?, status = ?, linked_goal_id = ?, pmo_note = ?, conflict_reason = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      d.content ?? prev.content,
      d.status ?? prev.status,
      d.linkedGoalId !== undefined ? d.linkedGoalId : prev.linkedGoalId ?? null,
      d.pmoNote !== undefined ? d.pmoNote : prev.pmoNote ?? null,
      d.conflictReason !== undefined ? d.conflictReason : prev.conflictReason ?? null,
      Date.now(),
      req.params.id
    );
    const idea = mapIdeaRow(
      db.prepare('SELECT * FROM ideas WHERE id = ?').get(req.params.id) as Record<string, unknown>
    );
    broadcast({ type: 'idea:updated', payload: { projectId: idea.projectId, idea } });
    res.json(idea);
  });

  app.post('/api/projects/:id/ideas/triage', async (req, res) => {
    try {
      const result = await pmo.triageIdeasWithPmo(req.params.id);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Triage failed' });
    }
  });

  // Decisions
  app.get('/api/decisions', (req, res) => {
    const projectId = String(req.query.projectId || '');
    const rows = projectId
      ? (db
          .prepare('SELECT * FROM decisions WHERE project_id = ? ORDER BY created_at DESC')
          .all(projectId) as Record<string, unknown>[])
      : (db.prepare('SELECT * FROM decisions ORDER BY created_at DESC').all() as Record<string, unknown>[]);
    res.json(rows.map(mapDecisionRow));
  });

  app.post('/api/decisions', (req, res) => {
    const parsed = CreateDecisionSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const decision = createDecisionRecord(
      db,
      broadcast,
      parsed.data,
      (created) => {
        void remoteChannels.notifyDecision(created);
      }
    );
    if (parsed.data.sessionId) {
      pmo.notifyDecisionOnSession(parsed.data.sessionId, decision);
    }
    res.status(201).json(decision);
  });

  app.post('/api/decisions/:id/resolve', (req, res) => {
    const parsed = ResolveDecisionSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const decision = resolveDecisionRecord(db, broadcast, req.params.id, parsed.data);
    if (!decision) return res.status(404).json({ error: 'Decision not found' });
    if (parsed.data.status === 'approved' && decision.goalId) {
      pmo.archiveGoalChildSessions(decision.goalId);
    }
    res.json(decision);
  });

  // Sessions & Chat
  app.get('/api/sessions', (req, res) => {
    const projectId = String(req.query.projectId || '');
    const rows = projectId
      ? (db
          .prepare('SELECT * FROM sessions WHERE project_id = ? ORDER BY updated_at DESC')
          .all(projectId) as Record<string, unknown>[])
      : (db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC').all() as Record<string, unknown>[]);
    res.json(rows.map(mapSessionRow));
  });

  app.post('/api/sessions', (req, res) => {
    const parsed = CreateSessionSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const id = `sess-${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const pmoRole =
      parsed.data.pmoRole || (parsed.data.mode === 'side_ask' ? 'side_ask' : 'task_overview');
    db.prepare(
      `INSERT INTO sessions (id, project_id, title, mode, pmo_role, role_id, goal_id, parent_session_id, spawn_depth, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', ?, ?)`
    ).run(
      id,
      parsed.data.projectId,
      parsed.data.title,
      parsed.data.mode,
      pmoRole,
      parsed.data.roleId || 'role-pmo',
      parsed.data.goalId ?? null,
      parsed.data.parentSessionId ?? null,
      parsed.data.spawnDepth ?? 0,
      now,
      now
    );
    const session = mapSessionRow(
      db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Record<string, unknown>
    );
    broadcast({ type: 'session:updated', payload: { session } });
    res.status(201).json(session);
  });

  app.post('/api/projects/:id/pmo/rotate', (req, res) => {
    try {
      const result = pmo.rotatePrimaryPmo(req.params.id);
      res.status(201).json(result);
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'PMO rotation failed' });
    }
  });

  app.post('/api/projects/:id/tasks/launch', async (req, res) => {
    const parsed = LaunchTaskSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    try {
      const result = await pmo.launchTaskFromPrompt(req.params.id, parsed.data);
      res.status(201).json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Launch task failed' });
    }
  });

  app.get('/api/sessions/:id/messages', (req, res) => {
    const rows = db
      .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC')
      .all(req.params.id) as Record<string, unknown>[];
    res.json(rows.map(mapMessageRow));
  });

  app.post('/api/sessions/:id/chat', async (req: Request, res: Response) => {
    const parsed = ChatRequestSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const sessRow = db
      .prepare('SELECT pmo_role FROM sessions WHERE id = ?')
      .get(req.params.id) as { pmo_role?: string } | undefined;
    if (sessRow?.pmo_role === 'archived_readonly') {
      return res.status(400).json({
        error: '该 PMO 班次已换班归档为只读，请切换到当前「PMO 指挥台」继续对话。',
      });
    }
    try {
      const result = await pmo.handleChat(String(req.params.id), parsed.data);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Chat execution failed' });
    }
  });

  app.post('/api/sessions/:id/compact', (req, res) => {
    try {
      const result = contextManager.compactSession(req.params.id);
      res.json(result);
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Compact failed' });
    }
  });

  app.post('/api/sessions/:id/plan', (req, res) => {
    const rawItems = Array.isArray(req.body?.items)
      ? (req.body.items as Record<string, unknown>[])
      : [];
    const items = rawItems
      .map((item, idx) => {
        const label = typeof item?.label === 'string' ? item.label.trim() : '';
        if (!label) return null;
        const rawStatus = String(item?.status || 'pending').toLowerCase();
        const status: 'pending' | 'in_progress' | 'completed' =
          rawStatus === 'completed'
            ? 'completed'
            : rawStatus === 'in_progress'
              ? 'in_progress'
              : 'pending';
        return {
          id: typeof item?.id === 'string' && item.id.trim() ? item.id.trim() : `plan-${idx}`,
          label,
          status,
        };
      })
      .filter(
        (x): x is { id: string; label: string; status: 'pending' | 'in_progress' | 'completed' } =>
          Boolean(x)
      );
    const sessRow = db
      .prepare('SELECT goal_id FROM sessions WHERE id = ?')
      .get(req.params.id) as { goal_id: string | null } | undefined;
    broadcast({
      type: 'run:plan',
      payload: {
        sessionId: req.params.id,
        goalId: sessRow?.goal_id ?? null,
        items,
      },
    });
    res.json({ ok: true, count: items.length });
  });

  app.post('/api/sessions/:id/cancel', (req, res) => {
    const runs = db
      .prepare(`SELECT id FROM task_runs WHERE session_id = ? AND status IN ('running', 'stalled')`)
      .all(req.params.id) as { id: string }[];
    let cancelled = 0;
    for (const r of runs) {
      if (workerRegistry.cancelRunAnywhere(r.id)) cancelled += 1;
    }
    res.json({ ok: true, cancelled });
  });

  app.patch('/api/sessions/:id', (req, res) => {
    const parsed = UpdateSessionSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const existing = db
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(req.params.id) as Record<string, unknown> | undefined;
    if (!existing) return res.status(404).json({ error: 'Session not found' });
    const prev = mapSessionRow(existing);
    const d = parsed.data;
    const now = Date.now();
    db.prepare('UPDATE sessions SET title = ?, archived = ?, updated_at = ? WHERE id = ?').run(
      d.title ?? prev.title,
      (d.archived ?? prev.archived) ? 1 : 0,
      now,
      req.params.id
    );
    const session = mapSessionRow(
      db.prepare('SELECT * FROM sessions WHERE id = ?').get(req.params.id) as Record<string, unknown>
    );
    broadcast({ type: 'session:updated', payload: { session } });
    res.json(session);
  });

  app.delete('/api/sessions/:id', (req, res) => {
    const existing = db
      .prepare('SELECT id, project_id FROM sessions WHERE id = ?')
      .get(req.params.id) as { id: string; project_id: string } | undefined;
    if (!existing) return res.status(404).json({ error: 'Session not found' });
    const runs = db
      .prepare(`SELECT id FROM task_runs WHERE session_id = ? AND status IN ('running', 'stalled')`)
      .all(req.params.id) as { id: string }[];
    for (const r of runs) {
      workerRegistry.cancelRunAnywhere(r.id);
    }
    db.prepare('DELETE FROM sessions WHERE id = ?').run(req.params.id);
    res.json({ ok: true, id: existing.id, projectId: existing.project_id });
  });

  app.post('/api/projects/:id/sessions/cleanup-empty', (req, res) => {
    const projectId = req.params.id;
    const rows = db
      .prepare(
        `SELECT s.id, s.title, s.archived, s.updated_at,
                (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) as msg_count
         FROM sessions s
         WHERE s.project_id = ? AND s.mode = 'pmo_chat'
         ORDER BY s.updated_at DESC`
      )
      .all(projectId) as Array<{
      id: string;
      title: string;
      archived: number;
      updated_at: number;
      msg_count: number;
    }>;

    const nonEmptyCount = rows.filter((r) => r.msg_count > 0 && !r.archived).length;
    const emptyCandidates = rows.filter(
      (r) => r.msg_count === 0 && !r.archived && (r.title === '新任务' || r.title === '项目启动对话')
    );

    // If project already has active conversations with messages, clean all empty drafts;
    // otherwise preserve the single newest empty draft so the project isn't left empty.
    const toDelete = nonEmptyCount > 0 ? emptyCandidates : emptyCandidates.slice(1);
    const delStmt = db.prepare('DELETE FROM sessions WHERE id = ?');
    const deletedIds: string[] = [];
    for (const item of toDelete) {
      delStmt.run(item.id);
      deletedIds.push(item.id);
    }
    res.json({ ok: true, deletedIds });
  });

  // Skills & Project Rule Files
  app.get('/api/skills', (req, res) => {
    const projectId = String(req.query.projectId || '');
    const projectRow = (
      projectId
        ? db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId)
        : db.prepare('SELECT * FROM projects ORDER BY created_at ASC LIMIT 1').get()
    ) as Record<string, unknown> | undefined;
    const repoPath = projectRow ? mapProjectRow(projectRow).repoPath : process.cwd();
    res.json(scanSkills(repoPath));
  });

  app.get('/api/skills/content', (req, res) => {
    const filePath = String(req.query.path || '');
    const projectId = String(req.query.projectId || '');
    const projectRow = (
      projectId
        ? db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId)
        : db.prepare('SELECT * FROM projects ORDER BY created_at ASC LIMIT 1').get()
    ) as Record<string, unknown> | undefined;
    const repoPath = projectRow ? mapProjectRow(projectRow).repoPath : process.cwd();
    try {
      res.json(readDiscoveredSkillFile(filePath, repoPath));
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to read skill file';
      const status = msg.includes('not found') ? 404 : 403;
      res.status(status).json({ error: msg });
    }
  });

  // Worktrees
  app.get('/api/worktrees', (req, res) => {
    const projectId = String(req.query.projectId || '');
    const rows = projectId
      ? (db
          .prepare('SELECT * FROM worktrees WHERE project_id = ? ORDER BY created_at DESC')
          .all(projectId) as Record<string, unknown>[])
      : (db.prepare('SELECT * FROM worktrees ORDER BY created_at DESC').all() as Record<string, unknown>[]);
    res.json(rows.map(mapWorktreeRow));
  });

  app.post('/api/worktrees', async (req, res) => {
    const { projectId, goalId, branchName } = (req.body || {}) as {
      projectId?: string;
      goalId?: string;
      branchName?: string;
    };
    if (!projectId) return res.status(400).json({ error: 'projectId is required' });
    const projRow = db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(projectId) as Record<string, unknown> | undefined;
    if (!projRow) return res.status(404).json({ error: 'Project not found' });
    const project = mapProjectRow(projRow);

    try {
      const wt = await createWorktree({
        db,
        worktreeRoot: options.paths.worktreeRoot,
        projectId,
        repoPath: project.repoPath,
        goalId: goalId ?? null,
        branchName,
        baseBranch: project.defaultBranch,
      });
      res.status(201).json(wt);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create worktree' });
    }
  });

  app.get('/api/worktrees/:id/diff', async (req, res) => {
    const row = db
      .prepare('SELECT * FROM worktrees WHERE id = ?')
      .get(req.params.id) as Record<string, unknown> | undefined;
    if (!row) return res.status(404).json({ error: 'Worktree not found' });
    try {
      const diff = await getWorktreeDiff(mapWorktreeRow(row));
      res.json(diff);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to inspect diff' });
    }
  });

  app.post('/api/worktrees/:id/cleanup', async (req, res) => {
    const row = db
      .prepare('SELECT * FROM worktrees WHERE id = ?')
      .get(req.params.id) as Record<string, unknown> | undefined;
    if (!row) return res.status(404).json({ error: 'Worktree not found' });
    const wt = mapWorktreeRow(row);
    const projRow = db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(wt.projectId) as Record<string, unknown>;
    const project = mapProjectRow(projRow);

    try {
      const cleaned = await archiveAndRemoveWorktree({
        db,
        snapshotRoot: options.paths.snapshotRoot,
        worktreeId: wt.id,
        repoPath: project.repoPath,
        deleteBranch: Boolean((req.body as { deleteBranch?: boolean })?.deleteBranch),
        reason: String((req.body as { reason?: string })?.reason || 'manual_cleanup'),
      });
      const now = Date.now();
      db.prepare('UPDATE goals SET worktree_id = NULL, updated_at = ? WHERE worktree_id = ?').run(
        now,
        wt.id
      );
      db.prepare('UPDATE sessions SET worktree_id = NULL, updated_at = ? WHERE worktree_id = ?').run(
        now,
        wt.id
      );
      broadcast({ type: 'board:updated', payload: { projectId: project.id } });
      res.json(cleaned);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Cleanup failed' });
    }
  });

  app.post('/api/worktrees/:id/merge-local', async (req, res) => {
    const wtId = String(req.params.id);
    const row = db
      .prepare('SELECT * FROM worktrees WHERE id = ?')
      .get(wtId) as Record<string, unknown> | undefined;
    if (!row) return res.status(404).json({ error: 'Worktree not found' });
    const wt = mapWorktreeRow(row);
    const projRow = db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(wt.projectId) as Record<string, unknown>;
    const project = mapProjectRow(projRow);

    try {
      const result = await mergeWorktreeToLocal({
        db,
        snapshotRoot: options.paths.snapshotRoot,
        worktreeId: wtId,
        repoPath: project.repoPath,
        commitMessage: typeof req.body?.commitMessage === 'string' ? req.body.commitMessage : undefined,
      });
      pmo.notifyPrimaryPmo(
        project.id,
        `✅ Worktree 分支 \`${result.mergedBranch}\` 已合并回本地 \`${result.targetBranch}\` (${result.commitSha})。`,
        { worktreeId: wtId, goalId: wt.goalId ?? null, event: 'worktree_merged' }
      );
      broadcast({ type: 'board:updated', payload: { projectId: project.id } });
      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Merge failed';
      pmo.notifyPrimaryPmo(
        project.id,
        `⚠️ Worktree 分支 \`${wt.branchName}\` 合并到本地失败或出现冲突：${msg}`,
        { worktreeId: wtId, goalId: wt.goalId ?? null, event: 'worktree_conflict' }
      );
      res.status(409).json({ error: msg });
    }
  });

  // Engines & Quota
  app.get('/api/engines', (_req, res) => {
    res.json(listEngines(db));
  });

  app.post('/api/engines/check', async (_req, res) => {
    const engines = await checkAllEngines(db, broadcast);
    res.json(engines);
  });

  app.post('/api/engines', async (req, res) => {
    const parsed = CreateGenericEngineSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const d = parsed.data;
    db.prepare(
      `INSERT INTO engines (
        id, name, type, binary_path, default_model, default_effort,
        available_models, available_efforts, args_template, env_vars,
        health_status, health_message, window_3h_limit_tokens, window_7d_limit_tokens
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'missing', '待检测', ?, ?)`
    ).run(
      d.id,
      d.name,
      d.type,
      d.binaryPath,
      d.defaultModel,
      d.defaultEffort,
      JSON.stringify(d.availableModels),
      JSON.stringify(d.availableEfforts),
      d.argsTemplate ?? null,
      JSON.stringify(d.envVars ?? {}),
      d.window3hLimitTokens,
      d.window7dLimitTokens
    );
    await checkAllEngines(db, broadcast);
    res.status(201).json(getEngineById(db, d.id));
  });

  app.patch('/api/engines/:id', async (req, res) => {
    const parsed = UpdateEngineSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const existing = getEngineById(db, req.params.id);
    if (!existing) return res.status(404).json({ error: 'Engine not found' });
    const d = parsed.data;
    db.prepare(
      `UPDATE engines SET
        name = ?, binary_path = ?, default_model = ?, default_effort = ?,
        available_models = ?, available_efforts = ?, args_template = ?, env_vars = ?,
        window_3h_limit_tokens = ?, window_7d_limit_tokens = ?
       WHERE id = ?`
    ).run(
      d.name ?? existing.name,
      d.binaryPath ?? existing.binaryPath,
      d.defaultModel ?? existing.defaultModel,
      d.defaultEffort ?? existing.defaultEffort,
      JSON.stringify(d.availableModels ?? existing.availableModels),
      JSON.stringify(d.availableEfforts ?? existing.availableEfforts),
      d.argsTemplate !== undefined ? d.argsTemplate : existing.argsTemplate ?? null,
      JSON.stringify(d.envVars ?? existing.envVars ?? {}),
      d.window3hLimitTokens ?? existing.window3hLimitTokens,
      d.window7dLimitTokens ?? existing.window7dLimitTokens,
      req.params.id
    );
    await checkAllEngines(db, broadcast);
    res.json(getEngineById(db, req.params.id));
  });

  app.get('/api/quota', (_req, res) => {
    res.json(quotaTracker.getQuotaSummaries());
  });

  const INSTALLABLE_COMMANDS: Record<string, { cmd: string; args: string[]; label: string }> = {
    claude: {
      cmd: 'npm',
      args: ['install', '-g', '@anthropic-ai/claude-code'],
      label: 'npm install -g @anthropic-ai/claude-code',
    },
    codex: {
      cmd: 'npm',
      args: ['install', '-g', '@openai/codex'],
      label: 'npm install -g @openai/codex',
    },
    gemini: {
      cmd: 'npm',
      args: ['install', '-g', '@google/gemini-cli'],
      label: 'npm install -g @google/gemini-cli',
    },
  };

  app.post('/api/engines/:id/install', async (req, res) => {
    const spec = INSTALLABLE_COMMANDS[req.params.id];
    if (!spec) {
      return res.status(400).json({
        error: '该 CLI 为内部或自定义工具，请按页面指引手动安装/登录后点击重新检测。',
      });
    }
    try {
      const { stdout, stderr } = await execFileAsync(spec.cmd, spec.args, {
        env: buildEnrichedEnv(),
        timeout: 120_000,
      });
      const engines = await checkAllEngines(db, broadcast);
      res.json({
        ok: true,
        command: spec.label,
        output: [stdout, stderr].filter(Boolean).join('\n').slice(0, 2000),
        engines,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '安装失败';
      res.status(500).json({ error: `执行 ${spec.label} 失败：${msg}` });
    }
  });

  app.get('/api/roles/recommendations', (_req, res) => {
    const engines = listEngines(db);
    const roles = pmo.listRoles();
    res.json(buildGenieRecommendations(engines, roles));
  });

  app.post('/api/roles/apply-recommendation', (req, res) => {
    const items = Array.isArray(req.body?.assignments)
      ? (req.body.assignments as Array<{
          roleId: string;
          primaryEngineId: string;
          primaryModel: string;
          primaryEffort?: string;
          fallbackChain?: unknown[];
        }>)
      : [];
    if (items.length === 0) {
      return res.status(400).json({ error: 'assignments must be a non-empty array' });
    }
    const updateStmt = db.prepare(
      `UPDATE roles
       SET primary_engine_id = ?, primary_model = ?, primary_effort = ?, fallback_chain = ?
       WHERE id = ?`
    );
    for (const item of items) {
      if (!item.roleId || !item.primaryEngineId || !item.primaryModel) continue;
      updateStmt.run(
        item.primaryEngineId,
        item.primaryModel,
        item.primaryEffort || 'high',
        JSON.stringify(Array.isArray(item.fallbackChain) ? item.fallbackChain : []),
        item.roleId
      );
    }
    res.json({ ok: true, roles: pmo.listRoles() });
  });

  app.get('/api/workers', (_req, res) => {
    res.json(workerRegistry.listWorkers());
  });

  app.get('/api/artifacts/:id', (req, res) => {
    const art = contextManager.getArtifact(req.params.id);
    if (!art) return res.status(404).json({ error: 'Artifact not found' });
    res.json(art);
  });

  // Delivery Engine Pipeline
  app.get('/api/projects/:id/delivery-runs', (req, res) => {
    res.json(deliveryEngine.listRuns(req.params.id));
  });

  app.post('/api/projects/:id/delivery/run', async (req, res) => {
    const parsed = TriggerDeliverySchema.safeParse(req.body || {});
    if (!parsed.success) return sendZodError(res, parsed.error);
    try {
      const run = await deliveryEngine.runPipeline({
        projectId: req.params.id,
        goalId: parsed.data.goalId,
        worktreeId: parsed.data.worktreeId,
        dryRun: parsed.data.dryRun,
      });
      res.json(run);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Delivery run failed' });
    }
  });

  // Remote Bidirectional Approval Channels (Telegram / Feishu)
  app.get('/api/channels', (_req, res) => {
    res.json(remoteChannels.listChannels());
  });

  app.patch('/api/channels/:id', (req, res) => {
    const id = req.params.id as RemoteChannelId;
    if (id !== 'telegram' && id !== 'feishu') {
      return res.status(404).json({ error: 'Channel not found' });
    }
    const parsed = UpdateChannelSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    res.json(remoteChannels.updateChannel(id, parsed.data));
  });

  app.post('/api/channels/:id/test', async (req, res) => {
    const id = req.params.id as RemoteChannelId;
    if (id !== 'telegram' && id !== 'feishu') {
      return res.status(404).json({ error: 'Channel not found' });
    }
    const result = await remoteChannels.sendTestMessage(id);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/channels/feishu/callback', (req, res) => {
    const body = (req.body || {}) as {
      challenge?: string;
      action?: { value?: { decisionId?: string; status?: 'approved' | 'revised' | 'rejected' } };
    };
    if (body.challenge) {
      return res.json({ challenge: body.challenge });
    }
    const val = body.action?.value;
    if (val?.decisionId && val?.status) {
      const updated = resolveDecisionRecord(db, broadcast, val.decisionId, { status: val.status });
      return res.json({ ok: true, decision: updated });
    }
    res.json({ ok: true });
  });

  // Uploads (images & files for chat composer)
  const uploadDir = path.join(options.paths.dataDir, 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });

  app.post('/api/uploads', (req, res) => {
    const parsed = UploadFileSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);

    const rawBase64 = parsed.data.dataBase64.includes(',')
      ? parsed.data.dataBase64.split(',').pop() || ''
      : parsed.data.dataBase64;
    const buf = Buffer.from(rawBase64, 'base64');
    if (!buf.length) {
      return res.status(400).json({ error: 'Empty file payload' });
    }
    if (buf.length > 15 * 1024 * 1024) {
      return res.status(413).json({ error: '单个附件不能超过 15 MB' });
    }

    const id = `att-${randomUUID().slice(0, 8)}`;
    const safeBase = path
      .basename(parsed.data.fileName)
      .replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_')
      .slice(0, 120) || 'file';
    const storedName = `${id}-${safeBase}`;
    const filePath = path.join(uploadDir, storedName);
    fs.writeFileSync(filePath, buf);

    const isImage = parsed.data.mimeType.startsWith('image/');
    res.status(201).json({
      id,
      fileName: parsed.data.fileName,
      storedName,
      filePath,
      url: `/api/uploads/${encodeURIComponent(storedName)}`,
      mimeType: parsed.data.mimeType,
      size: buf.length,
      isImage,
    });
  });

  app.get('/api/uploads/:storedName', (req, res) => {
    const cleanName = path.basename(req.params.storedName);
    const filePath = path.join(uploadDir, cleanName);
    if (!filePath.startsWith(uploadDir + path.sep) || !fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Attachment not found' });
    }
    res.sendFile(filePath);
  });

  // Questions (/grill-me) & Loop Scheduler (/loop)
  app.post('/api/sessions/:id/questions', (req, res) => {
    const parsed = CreateQuestionCardSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const sessRow = db.prepare('SELECT id FROM sessions WHERE id = ?').get(req.params.id);
    if (!sessRow) return res.status(404).json({ error: 'Session not found' });

    const now = Date.now();
    const card = {
      id: `q-${randomUUID().slice(0, 8)}`,
      sessionId: req.params.id,
      questions: parsed.data.questions.map((q, qi) => ({
        id: q.id || `qitem-${qi + 1}`,
        question: q.question,
        options: q.options.map((o, oi) => ({
          id: o.id || `opt-${oi + 1}`,
          label: o.label,
          recommended: o.recommended,
        })),
      })),
      status: 'pending' as const,
      createdAt: now,
    };

    const msgId = `msg-${randomUUID().slice(0, 8)}`;
    db.prepare(
      `INSERT INTO messages (id, session_id, sender_type, role_id, content, mentions, metadata, created_at)
       VALUES (?, ?, 'system', NULL, ?, '[]', ?, ?)`
    ).run(
      msgId,
      req.params.id,
      '❓ 请确认以下澄清问题：',
      JSON.stringify({ kind: 'ask_question', questionCard: card }),
      now
    );

    broadcast({ type: 'message:created', payload: { sessionId: req.params.id, messageId: msgId } });
    res.status(201).json({ questionCard: card, messageId: msgId });
  });

  app.post('/api/sessions/:id/questions/:qid/answer', (req, res) => {
    const parsed = AnswerQuestionCardSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const rows = db
      .prepare(`SELECT id, metadata FROM messages WHERE session_id = ? AND sender_type = 'system'`)
      .all(req.params.id) as Array<{ id: string; metadata: string | null }>;

    for (const r of rows) {
      if (!r.metadata) continue;
      try {
        const meta = JSON.parse(r.metadata) as {
          kind?: string;
          questionCard?: { id: string; questions: Array<{ id: string; question: string }>; status: string; answers?: Record<string, string> };
        };
        if (meta.kind === 'ask_question' && meta.questionCard?.id === req.params.qid) {
          const updatedCard = {
            ...meta.questionCard,
            status: 'answered' as const,
            answers: parsed.data.answers,
          };
          db.prepare('UPDATE messages SET metadata = ? WHERE id = ?').run(
            JSON.stringify({ ...meta, questionCard: updatedCard }),
            r.id
          );
          broadcast({
            type: 'message:created',
            payload: { sessionId: req.params.id, messageId: r.id },
          });
          const formattedReply = updatedCard.questions
            .map((q) => `- ${q.question}：${parsed.data.answers[q.id] || '未填写'}`)
            .join('\n');
          return res.json({ ok: true, questionCard: updatedCard, formattedReply });
        }
      } catch {
        // ignore invalid json
      }
    }
    return res.status(404).json({ error: 'Question card not found' });
  });

  app.get('/api/loops', (req, res) => {
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined;
    res.json(loopScheduler.listLoops(sessionId));
  });

  app.post('/api/loops', (req, res) => {
    const parsed = CreateLoopJobSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const job = loopScheduler.createLoop(parsed.data);
    res.status(201).json(job);
  });

  app.post('/api/loops/:id/pause', (req, res) => {
    const job = loopScheduler.setLoopStatus(req.params.id, 'paused');
    if (!job) return res.status(404).json({ error: 'Loop job not found' });
    res.json(job);
  });

  app.post('/api/loops/:id/resume', (req, res) => {
    const job = loopScheduler.setLoopStatus(req.params.id, 'active');
    if (!job) return res.status(404).json({ error: 'Loop job not found' });
    res.json(job);
  });

  app.delete('/api/loops/:id', (req, res) => {
    const ok = loopScheduler.deleteLoop(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Loop job not found' });
    res.json({ ok: true });
  });

  // Subagent Mesh & Native Streamable HTTP MCP
  app.post('/api/subagents/spawn', async (req, res) => {
    const parsed = SpawnSubagentSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    try {
      const result = await pmo.spawnSubagent(parsed.data);
      res.status(201).json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Subagent spawn failed';
      res.status(400).json({ error: msg });
    }
  });

  app.post('/api/subagents/:id/send', async (req, res) => {
    const parsed = SendSubagentSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    try {
      const result = await pmo.sendToSubagent(req.params.id, parsed.data);
      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Subagent send failed';
      res.status(msg.includes('not found') ? 404 : 400).json({ error: msg });
    }
  });

  app.all('/mcp', async (req, res) => {
    if (req.method !== 'POST') {
      res.status(405).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed; use POST /mcp (stateless Streamable HTTP).' },
        id: null,
      });
      return;
    }
    const addr = server.address();
    const activePort = addr && typeof addr === 'object' ? addr.port : options.paths.port;
    const rawDepth = Number(req.query.spawnDepth || req.headers['x-cove-spawn-depth'] || '0');
    const mcpServer = createCoveMcpServer({
      daemonUrl: `http://127.0.0.1:${activePort}`,
      defaultProjectId:
        (typeof req.query.projectId === 'string' && req.query.projectId) ||
        (typeof req.headers['x-cove-project-id'] === 'string' ? req.headers['x-cove-project-id'] : undefined),
      defaultSessionId:
        (typeof req.query.sessionId === 'string' && req.query.sessionId) ||
        (typeof req.headers['x-cove-session-id'] === 'string' ? req.headers['x-cove-session-id'] : undefined),
      defaultGoalId:
        (typeof req.query.goalId === 'string' && req.query.goalId) ||
        (typeof req.headers['x-cove-goal-id'] === 'string' ? req.headers['x-cove-goal-id'] : undefined),
      spawnDepth: Number.isFinite(rawDepth) ? rawDepth : 0,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    res.on('close', () => {
      void transport.close();
      void mcpServer.close();
    });
    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : 'MCP internal error',
          },
          id: null,
        });
      }
    }
  });

  // Static Web UI serving when built
  const webDistDir = resolveWebDistDir();
  if (webDistDir) {
    app.use(express.static(webDistDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/') || req.path === '/ws' || req.path === '/mcp') return next();
      res.sendFile(path.join(webDistDir, 'index.html'));
    });
  }

  heartbeatWatchdog.start();
  remoteChannels.start();
  loopScheduler.start();
  if (!options.skipInitialHealthCheck) {
    void checkAllEngines(db, broadcast);
  }

  return {
    db,
    app,
    server,
    wss,
    broadcast,
    contextManager,
    quotaTracker,
    heartbeatWatchdog,
    workerRegistry,
    pmo,
    loopScheduler,
    deliveryEngine,
    remoteChannels,
    close: async () => {
      heartbeatWatchdog.stop();
      remoteChannels.stop();
      loopScheduler.stop();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    },
  };
}
