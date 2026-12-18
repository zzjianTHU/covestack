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
import {
  type AuthedRequest,
  createAccessControlGuard,
  isAllowedOrigin,
  resolveWsRequestActor,
} from './local-access.js';
import {
  AnswerQuestionCardSchema,
  ApplyAppUpdateSchema,
  AutoConnectCliApiSchema,
  type ChatAttachment,
  ChatRequestSchema,
  ClearGoalsSchema,
  CreateDecisionSchema,
  CreateGenericEngineSchema,
  CreateGoalDependencySchema,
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
  ProbeCliApiSchema,
  ReportPmoIncidentSchema,
  ResolveDecisionSchema,
  SendSubagentSchema,
  SpawnSubagentSchema,
  SummonGenieSchema,
  TriggerDeliverySchema,
  UpdateAppUpdaterConfigSchema,
  UpdateChannelSchema,
  UpdateEngineSchema,
  UpdateGoalSchema,
  UpdateIdeaSchema,
  UpdatePmoIncidentSchema,
  UpdatePrinciplesSchema,
  UpdateProjectSchema,
  UpdateRoleSchema,
  UpdateSessionSchema,
  UpdateSkillPolicySchema,
  MemoryDomainSchema,
  UpdateDomainMemorySchema,
  UpdateTaskCapsuleSchema,
  UploadFileSchema,
  type ProjectBoardSnapshot,
  type RemoteChannelId,
  type ServerWsEvent,
} from '@coveworker/shared';
import {
  discoverCliApiConfig,
  isSecretEnvKey,
  materializeCliApiProfile,
  sanitizeEngineForClient,
  sanitizeEnginesForClient,
} from '../adapters/api-to-cli.js';
import {
  checkAllEngines,
  getEngineById,
  listEngines,
  refreshEngineModels,
} from '../adapters/registry.js';
import { RemoteChannelManager } from '../channels/manager.js';
import { buildEnrichedEnv, type DaemonPaths } from '../config.js';
import {
  createDatabase,
  getSkillPolicyMap,
  mapDecisionRow,
  mapGoalRow,
  mapIdeaRow,
  mapMessageRow,
  mapProjectRow,
  mapRoleRow,
  mapSessionRow,
  mapTaskRunRow,
  mapWorktreeRow,
  upsertSkillPolicy,
  type DbHandle,
} from '../db/database.js';
import { seedDatabase } from '../db/seed.js';
import {
  isComputerUseEnabled,
  openDesktopApp,
  runDesktopHelper,
  takeDesktopScreenshot,
} from '../computer/desktop.js';
import {
  runTabbitDiagnose,
  runTabbitFinish,
  runTabbitNodejs,
  runTabbitOpen,
} from '../computer/tabbit.js';
import { scanDestructiveDbChanges } from '../delivery/db-guard.js';
import {
  collectDeliveryDiagnostics,
  normalizeGithubRepoSlug,
} from '../delivery/diagnostics.js';
import { DeliveryEngine } from '../delivery/engine.js';
import { readTools } from '../mcp/scope.js';
import { createCoveMcpServer } from '../mcp/tools.js';
import { exportProjectBoardMarkdown } from '../orchestrator/board-export.js';
import { ContextManager } from '../orchestrator/context.js';
import { createDecisionRecord, resolveDecisionRecord } from '../orchestrator/decisions.js';
import {
  deleteProjectDomainMemory,
  getProjectDomainMemory,
  listProjectDomainMemories,
  upsertProjectDomainMemory,
} from '../orchestrator/domainMemory.js';
import {
  applyRsiProposal,
  deleteProjectRsiRule,
  listProjectRsiRules,
  setProjectRsiRuleEnabled,
} from '../orchestrator/rsi.js';
import { buildGoalCommsGraph } from '../orchestrator/goalComms.js';
import {
  createGoalDependency,
  deleteGoalDependency,
  listGoalDependencies,
} from '../orchestrator/dependencies.js';
import { buildGenieRecommendations } from '../orchestrator/genie-recommender.js';
import { HeartbeatWatchdog } from '../orchestrator/heartbeat.js';
import { LoopScheduler } from '../orchestrator/loop-scheduler.js';
import { buildCliInjectionPreview, PmoOrchestrator } from '../orchestrator/pmo.js';
import { ProgressCircuitBreaker } from '../orchestrator/progress-circuit.js';
import { QuotaTracker } from '../orchestrator/quota.js';
import {
  authorize,
  ensureProjectOwner,
  getProjectPmoCollabMode,
  listAccessibleProjectIds,
  type RequestActor,
} from '../relay/authz.js';
import { loadRelayConfigFromDb, RelayBridgeClient } from '../relay/bridge-client.js';
import { createDeviceAuthzMiddleware, registerRelayRoutes } from '../relay/http-routes.js';
import { loadOrCreateNodeIdentity, type NodeIdentity } from '../relay/identity.js';
import { PairingManager } from '../relay/pairing.js';
import { RemoteExecutorHost } from '../relay/remote-executor.js';
import type { PeerToHostFrame } from '../relay/remote-protocol.js';
import { readDiscoveredSkillFile, scanSkills } from '../skills/scanner.js';
import { AppAutoUpdater } from '../updater/auto-updater.js';
import { LocalWorkerNode } from '../workers/local-worker.js';
import { WorkerRegistry } from '../workers/registry.js';
import { PeerWorkerManager } from '../workers/relay-worker.js';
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
  hostIdentity: NodeIdentity;
  pairingManager: PairingManager;
  relayBridge: RelayBridgeClient;
  remoteExecutor: RemoteExecutorHost;
  peerWorkerManager: PeerWorkerManager;
  progressCircuit: ProgressCircuitBreaker;
  contextManager: ContextManager;
  quotaTracker: QuotaTracker;
  heartbeatWatchdog: HeartbeatWatchdog;
  workerRegistry: WorkerRegistry;
  pmo: PmoOrchestrator;
  loopScheduler: LoopScheduler;
  deliveryEngine: DeliveryEngine;
  remoteChannels: RemoteChannelManager;
  autoUpdater: AppAutoUpdater;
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

export const SCRATCH_PROJECT_ID = 'proj-scratch';

function ensureScratchProject(db: DbHandle, dataDir: string): void {
  const scratchDir = path.join(dataDir, 'scratch');
  fs.mkdirSync(scratchDir, { recursive: true });
  const now = Date.now();
  const profile = JSON.stringify({
    autoCreatePr: false,
    maxReviewRounds: 1,
    autoMergeLowRisk: false,
    autoCleanupWorktree: false,
    blockDestructiveDb: true,
  });
  db.prepare(
    `INSERT OR IGNORE INTO projects (id, name, repo_path, default_branch, first_principles, delivery_profile, created_at, updated_at)
     VALUES (?, '独立对话', ?, 'main', '', ?, ?, ?)`
  ).run(SCRATCH_PROJECT_ID, scratchDir, profile, now, now);
}

export function createDaemonRuntime(options: {
  paths: DaemonPaths;
  defaultRepoPath?: string;
  skipInitialHealthCheck?: boolean;
  seedDemoData?: boolean;
  autoResumeDelayMs?: number;
  disableAutoResume?: boolean;
  disableRelayAutoStart?: boolean;
  appRepoDir?: string | null;
  disableAutoUpdateCheck?: boolean;
  autoUpdateSkipBuild?: boolean;
}): DaemonRuntime {
  const db = createDatabase(options.paths.dbPath);
  seedDatabase(db, {
    defaultRepoPath: options.defaultRepoPath,
    seedDemoData: options.seedDemoData,
  });
  ensureScratchProject(db, options.paths.dataDir);

  const hostIdentity = loadOrCreateNodeIdentity(options.paths.dataDir);
  const existingProjRows = db
    .prepare('SELECT id FROM projects WHERE id != ?')
    .all(SCRATCH_PROJECT_ID) as Array<{ id: string }>;
  for (const pr of existingProjRows) {
    ensureProjectOwner(db, pr.id, hostIdentity.pubkey);
  }

  const progressCircuit = new ProgressCircuitBreaker();
  const wsActors = new WeakMap<WebSocket, RequestActor>();
  let relayBridge: RelayBridgeClient | undefined;
  let disconnectLocalDevice: (deviceId: string | '*') => void = () => {};

  const app = express();
  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  const peerWss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const pathname = (req.url || '/').split('?')[0];
    const actor = resolveWsRequestActor(req, db);
    if (pathname === '/ws') {
      if (!actor) {
        socket.on('error', () => socket.destroy());
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wsActors.set(ws, actor);
        wss.emit('connection', ws, req);
      });
      return;
    }
    if (pathname === '/ws/peer') {
      if (actor?.kind !== 'device') {
        socket.on('error', () => socket.destroy());
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
      peerWss.handleUpgrade(req, socket, head, (ws) => {
        wsActors.set(ws, actor);
        peerWss.emit('connection', ws, req);
      });
      return;
    }
    socket.destroy();
  });

  let remoteExecutorRef: RemoteExecutorHost | undefined;
  disconnectLocalDevice = (deviceId: string | '*') => {
    for (const client of wss.clients) {
      const actor = wsActors.get(client);
      if (
        actor?.kind === 'device' &&
        (deviceId === '*' || actor.device.id === deviceId)
      ) {
        client.close(4001, 'Device revoked');
      }
    }
    for (const client of peerWss.clients) {
      const actor = wsActors.get(client);
      if (
        actor?.kind === 'device' &&
        (deviceId === '*' || actor.device.id === deviceId)
      ) {
        client.close(4001, 'Device revoked');
      }
    }
    remoteExecutorRef?.stopJobsForDevice(deviceId);
  };

  const canSocketReceive = (ws: WebSocket, event: ServerWsEvent): boolean => {
    const actor = wsActors.get(ws) ?? { kind: 'local' as const };
    if (actor.kind === 'local' || actor.device.isOwnerDevice) return true;
    if (
      event.type === 'relay:status' ||
      event.type === 'pairing:pending' ||
      event.type === 'pairing:resolved' ||
      event.type === 'device:updated'
    ) {
      return false;
    }
    const projectId =
      event.type === 'run:status'
        ? event.payload.run.projectId
        : event.type === 'session:updated'
          ? event.payload.session.projectId
          : event.type === 'run:delta' || event.type === 'run:trace' || event.type === 'run:plan'
            ? event.payload.projectId ?? null
            : event.type === 'board:updated' ||
                event.type === 'idea:updated' ||
                event.type === 'delivery:updated' ||
                event.type === 'loop:updated'
              ? event.payload.projectId
              : event.type === 'decision:created' || event.type === 'decision:resolved'
                ? event.payload.decision.projectId
                : null;
    if (!projectId) {
      return event.type === 'roles:updated' || event.type === 'engine:health';
    }
    return authorize(db, actor, projectId, 'observer').allowed;
  };

  const pendingToolApprovals = new Map<string, (decision: { status: string; resolvedOptionId?: string | null }) => void>();
  const notifyPendingToolApproval = (decision: { id: string; status: string; resolvedOptionId?: string | null }) => {
    const resolver = pendingToolApprovals.get(decision.id);
    if (resolver) {
      pendingToolApprovals.delete(decision.id);
      resolver(decision);
    }
  };

  const broadcast = (event: ServerWsEvent) => {
    const safeEvent: ServerWsEvent =
      event.type === 'engine:health'
        ? {
            type: 'engine:health',
            payload: { engines: sanitizeEnginesForClient(event.payload.engines) },
          }
        : event;
    const raw = JSON.stringify(safeEvent);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN && canSocketReceive(client, safeEvent)) {
        client.send(raw);
      }
    }
    relayBridge?.publishServerEvent(safeEvent);
  };

  const pairingManager = new PairingManager(
    db,
    hostIdentity,
    broadcast,
    (deviceId) => {
      relayBridge?.disconnectDevice(deviceId);
      disconnectLocalDevice(deviceId);
    },
    () => {
      const { config, relaySecret } = loadRelayConfigFromDb(db);
      return { relayUrl: config.relayUrl, directUrl: config.directUrl, relaySecret };
    }
  );
  relayBridge = new RelayBridgeClient(
    db,
    hostIdentity,
    pairingManager,
    broadcast,
    disconnectLocalDevice
  );
  relayBridge.setLocalPortResolver(() => {
    const addr = server.address();
    return addr && typeof addr === 'object' ? addr.port : options.paths.port;
  });

  app.use(createAccessControlGuard({ db, bridgeNonce: relayBridge.internalNonce }));
  app.use((req, res, next) =>
    cors({
      origin: (origin, callback) => {
        if (
          isAllowedOrigin(origin) ||
          req.headers.authorization?.toLowerCase().startsWith('bearer cwdev_') ||
          req.method === 'OPTIONS' ||
          (req.method === 'POST' && req.path === '/api/relay/pair/claim')
        ) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
    })(req, res, next)
  );
  app.use(express.json({ limit: '25mb' }));
  app.use(createDeviceAuthzMiddleware(db));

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

  const remoteExecutor = new RemoteExecutorHost(db, options.paths.dataDir, hostIdentity, broadcast);
  remoteExecutorRef = remoteExecutor;
  relayBridge.setRemoteExecutor(remoteExecutor);

  peerWss.on('connection', (ws, req) => {
    const actor = resolveWsRequestActor(req, db);
    if (actor?.kind !== 'device') {
      ws.close(4001, 'Unauthorized peer');
      return;
    }
    wsActors.set(ws, actor);
    const directPeerId = `direct-${actor.device.id}-${randomUUID().slice(0, 6)}`;
    ws.on('message', (data) => {
      try {
        const frame = JSON.parse(data.toString()) as PeerToHostFrame;
        void remoteExecutor.handlePeerFrame(directPeerId, actor.device, frame, (_pid, reply) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(reply));
          }
        });
      } catch {
        // ignore malformed peer frame
      }
    });
  });

  const peerWorkerManager = new PeerWorkerManager(
    db,
    hostIdentity,
    workerRegistry,
    pmo.runTokens,
    pmo.getWriteLock().getLeaseManager(),
    () => {
      const addr = server.address();
      return addr && typeof addr === 'object' ? addr.port : options.paths.port;
    },
    broadcast
  );
  heartbeatWatchdog.setOnRunStalled((run) => {
    pmo.handleRunStalled(run);
  });
  // Persist interrupted running/stalled tasks as 'pending' recovery before clearing orphaned locks
  pmo.markInterruptedRunsForRecovery(Date.now());
  const remoteChannels = new RemoteChannelManager(db, pmo, options.paths.port, broadcast);
  const loopScheduler = new LoopScheduler(db, pmo, broadcast, 5_000, progressCircuit);
  const deliveryEngine = new DeliveryEngine(
    db,
    options.paths,
    pmo,
    broadcast,
    (decision) => {
      void remoteChannels.notifyDecision(decision);
    }
  );
  const autoUpdater = new AppAutoUpdater({
    dataDir: options.paths.dataDir,
    repoDir: options.appRepoDir,
    broadcast,
    skipAutoStart: options.disableAutoUpdateCheck,
    skipBuild: options.autoUpdateSkipBuild,
  });

  // Health
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      uptimeSec: Math.round(process.uptime()),
      workers: workerRegistry.listWorkers(),
      timestamp: Date.now(),
    });
  });

  // Native OS Folder Picker (macOS Finder)
  app.post('/api/system/pick-folder', async (_req, res) => {
    if (process.platform !== 'darwin') {
      return res.status(501).json({
        error: '当前系统暂不支持原生文件夹选择器，请手动输入路径',
      });
    }
    try {
      const { stdout } = await execFileAsync(
        'osascript',
        ['-e', 'POSIX path of (choose folder with prompt "选择项目文件夹")'],
        { timeout: 120_000 }
      );
      let folderPath = stdout.trim();
      if (folderPath.length > 1 && folderPath.endsWith('/')) {
        folderPath = folderPath.slice(0, -1);
      }
      if (!folderPath) {
        return res.json({ cancelled: true, path: null });
      }
      const name = path.basename(folderPath) || folderPath;
      const gitOk = await isGitRepo(folderPath);
      const branch = gitOk ? await getCurrentBranch(folderPath) : null;
      return res.json({
        cancelled: false,
        path: folderPath,
        name,
        defaultBranch: branch || 'main',
      });
    } catch (err) {
      const errText =
        err instanceof Error
          ? `${err.message} ${String((err as { stderr?: string }).stderr || '')}`
          : String(err);
      if (errText.includes('-128') || /User cancel/i.test(errText)) {
        return res.json({ cancelled: true, path: null });
      }
      return res.status(500).json({
        error: err instanceof Error ? err.message : '打开系统文件夹选择器失败',
      });
    }
  });

  // App Auto-Update (GitHub)
  app.get('/api/system/update', (_req, res) => {
    res.json(autoUpdater.getState());
  });

  app.post('/api/system/update/check', async (_req, res) => {
    const state = await autoUpdater.checkForUpdates();
    res.json(state);
  });

  app.post('/api/system/update/apply', async (req, res) => {
    const parsed = ApplyAppUpdateSchema.safeParse(req.body ?? {});
    if (!parsed.success) return sendZodError(res, parsed.error);
    const current = autoUpdater.getState();
    if (current.phase === 'updating' || current.phase === 'restarting') {
      return res.status(409).json({ error: '更新正在进行中，请稍候' });
    }
    if (parsed.data.wait) {
      try {
        const result = await autoUpdater.applyUpdate({ autoStash: parsed.data.autoStash });
        return res.json(result);
      } catch (err) {
        const statusCode =
          err && typeof err === 'object' && 'statusCode' in err
            ? Number((err as { statusCode?: number }).statusCode) || 500
            : 500;
        return res.status(statusCode).json({
          error: err instanceof Error ? err.message : '应用更新失败',
        });
      }
    }
    void autoUpdater.applyUpdate({ autoStash: parsed.data.autoStash }).catch(() => {});
    return res.status(202).json(autoUpdater.getState());
  });

  app.patch('/api/system/update/config', (req, res) => {
    const parsed = UpdateAppUpdaterConfigSchema.safeParse(req.body ?? {});
    if (!parsed.success) return sendZodError(res, parsed.error);
    res.json(autoUpdater.updateConfig(parsed.data));
  });

  // Relay, Pairing, Remote CLI & Project Membership
  registerRelayRoutes({
    app,
    db,
    hostIdentity,
    pairingManager,
    relayBridge,
    remoteExecutor,
    peerWorkerManager,
    getServerAddress: () => server.address(),
  });

  // Projects
  app.get('/api/projects', (req, res) => {
    const actor = (req as AuthedRequest).coveActor ?? { kind: 'local' as const };
    const accessible = listAccessibleProjectIds(db, actor);
    const rows = db
      .prepare('SELECT * FROM projects WHERE id != ? ORDER BY created_at ASC')
      .all(SCRATCH_PROJECT_ID) as Record<string, unknown>[];
    const items = rows.map(mapProjectRow);
    res.json(accessible ? items.filter((p) => accessible.has(p.id)) : items);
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
    ensureProjectOwner(db, id, hostIdentity.pubkey);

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
    if (req.params.id === SCRATCH_PROJECT_ID) {
      return res.status(400).json({ error: '内置独立对话草稿区不可删除' });
    }
    const countRow = db
      .prepare('SELECT COUNT(*) as c FROM projects WHERE id != ?')
      .get(SCRATCH_PROJECT_ID) as { c: number };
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
    const diagnostics = await collectDeliveryDiagnostics(project);
    res.json({
      profile: project.deliveryProfile,
      diagnostics,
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
    const sanitized = { ...parsed.data };
    if (sanitized.githubRepo !== undefined) {
      const trimmed = sanitized.githubRepo.trim();
      sanitized.githubRepo = trimmed ? normalizeGithubRepoSlug(trimmed) || trimmed : '';
    }
    if (sanitized.deployCommand !== undefined) {
      sanitized.deployCommand = sanitized.deployCommand.trim();
    }
    if (sanitized.previewUrl !== undefined) {
      sanitized.previewUrl = sanitized.previewUrl.trim();
    }
    if (sanitized.healthcheckUrl !== undefined) {
      sanitized.healthcheckUrl = sanitized.healthcheckUrl.trim();
    }
    const merged = { ...existing.deliveryProfile, ...sanitized };
    db.prepare('UPDATE projects SET delivery_profile = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify(merged),
      Date.now(),
      req.params.id
    );
    const updated = db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(req.params.id) as Record<string, unknown>;
    broadcast({ type: 'board:updated', payload: { projectId: req.params.id } });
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
      dependencies: listGoalDependencies(db, req.params.id),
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
      openIncidents: pmo.listOpenIncidents(req.params.id),
      unreadReportCounts: pmo.getUnreadReportCountsByProject(req.params.id),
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
    const created = mapRoleRow(row);
    broadcast({ type: 'roles:updated', payload: { roles: pmo.listRoles() } });
    res.status(201).json(created);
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
    const updated = mapRoleRow(row);
    broadcast({ type: 'roles:updated', payload: { roles: pmo.listRoles() } });
    res.json(updated);
  });

  app.delete('/api/roles/:id', (req, res) => {
    const existing = db
      .prepare('SELECT * FROM roles WHERE id = ?')
      .get(req.params.id) as Record<string, unknown> | undefined;
    if (!existing) return res.status(404).json({ error: 'Genie not found' });
    const role = mapRoleRow(existing);
    if (role.isCoordinator || role.id === 'role-pmo') {
      return res.status(400).json({ error: '不能删除总控项目经理 Genie' });
    }
    const fallbackRoleId =
      (
        db.prepare('SELECT id FROM roles WHERE is_coordinator = 1 LIMIT 1').get() as
          | { id: string }
          | undefined
      )?.id || 'role-pmo';
    db.prepare('UPDATE sessions SET role_id = ? WHERE role_id = ?').run(fallbackRoleId, role.id);
    db.prepare('UPDATE goals SET assigned_role_id = NULL WHERE assigned_role_id = ?').run(role.id);
    db.prepare('DELETE FROM roles WHERE id = ?').run(role.id);
    const roles = pmo.listRoles();
    broadcast({ type: 'roles:updated', payload: { roles } });
    res.json({ ok: true, deletedId: role.id, roles });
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

    const scan = scanSkills(project.repoPath, {
      policyMap: getSkillPolicyMap(db),
    });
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

  function normalizeRoleRef(ref: string | null | undefined): string | null | undefined {
    if (ref === undefined || ref === null) return ref;
    const trimmed = ref.trim();
    if (!trimmed) return null;
    const roles = pmo.listRoles();
    const lower = trimmed.toLowerCase();
    const matched =
      roles.find((r) => r.id === trimmed) ||
      roles.find((r) => r.slug.toLowerCase() === lower) ||
      roles.find((r) => `role-${r.slug.toLowerCase()}` === lower) ||
      roles.find((r) => r.name === trimmed);
    return matched ? matched.id : trimmed;
  }

  function normalizeStageAssignments(
    stages: Record<string, string | null> | undefined
  ): Record<string, string | null> | undefined {
    if (stages === undefined) return undefined;
    const out: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(stages)) {
      out[k] = normalizeRoleRef(v) ?? null;
    }
    return out;
  }

  // Goals
  app.post('/api/goals', (req, res) => {
    const parsed = CreateGoalSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const id = `goal-${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const assignedRoleId = normalizeRoleRef(parsed.data.assignedRoleId) ?? null;
    const stageAssignments = normalizeStageAssignments(parsed.data.stageAssignments) ?? {};
    const maxSort = (
      db
        .prepare('SELECT COALESCE(MAX(sort_order), 0) as m FROM goals WHERE project_id = ?')
        .get(parsed.data.projectId) as { m: number }
    ).m;
    db.prepare(
      `INSERT INTO goals (
        id, project_id, title, description, horizon, status, track, parent_goal_id,
        acceptance_mode, assigned_role_id, stage_assignments, stale_stages,
        deliverables, acceptance_criteria, checkpoints, assessment,
        runtime_health, priority, sort_order, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', ?, ?, ?, ?)`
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
      assignedRoleId,
      JSON.stringify(stageAssignments),
      JSON.stringify(parsed.data.staleStages ?? []),
      JSON.stringify(parsed.data.deliverables ?? []),
      JSON.stringify(parsed.data.acceptanceCriteria ?? []),
      JSON.stringify(parsed.data.checkpoints ?? []),
      parsed.data.assessment ? JSON.stringify(parsed.data.assessment) : null,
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
    const nextAssignedRoleId =
      d.assignedRoleId !== undefined ? normalizeRoleRef(d.assignedRoleId) ?? null : prev.assignedRoleId ?? null;
    const nextStageAssignments =
      d.stageAssignments !== undefined
        ? normalizeStageAssignments(d.stageAssignments) ?? {}
        : prev.stageAssignments ?? {};
    db.prepare(
      `UPDATE goals SET
        title = ?, description = ?, horizon = ?, status = ?, track = ?, parent_goal_id = ?,
        acceptance_mode = ?, assigned_role_id = ?, stage_assignments = ?, stale_stages = ?,
        deliverables = ?, acceptance_criteria = ?, checkpoints = ?, assessment = ?,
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
      nextAssignedRoleId,
      JSON.stringify(nextStageAssignments),
      JSON.stringify(d.staleStages !== undefined ? d.staleStages : prev.staleStages ?? []),
      JSON.stringify(d.deliverables !== undefined ? d.deliverables : prev.deliverables ?? []),
      JSON.stringify(
        d.acceptanceCriteria !== undefined ? d.acceptanceCriteria : prev.acceptanceCriteria ?? []
      ),
      JSON.stringify(d.checkpoints !== undefined ? d.checkpoints : prev.checkpoints ?? []),
      d.assessment !== undefined
        ? d.assessment
          ? JSON.stringify(d.assessment)
          : null
        : prev.assessment
          ? JSON.stringify(prev.assessment)
          : null,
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
    if (nextAssignedRoleId && nextAssignedRoleId !== prev.assignedRoleId) {
      pmo.syncGoalLeadSession(goal.id, nextAssignedRoleId);
    }
    broadcast({ type: 'board:updated', payload: { projectId: goal.projectId, goal } });
    res.json(goal);
  });

  // Goal Dependencies (DAG / Wave Topology)
  app.get('/api/projects/:id/dependencies', (req, res) => {
    res.json(listGoalDependencies(db, req.params.id));
  });

  app.post('/api/dependencies', (req, res) => {
    const parsed = CreateGoalDependencySchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    try {
      const dep = createGoalDependency(db, parsed.data);
      broadcast({ type: 'board:updated', payload: { projectId: dep.projectId } });
      res.status(201).json(dep);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete('/api/dependencies/:id', (req, res) => {
    const removed = deleteGoalDependency(db, req.params.id);
    if (!removed) return res.status(404).json({ error: 'Dependency not found' });
    broadcast({ type: 'board:updated', payload: { projectId: removed.projectId } });
    res.json({ ok: true, id: removed.id });
  });

  app.get('/api/projects/:id/domain-memories', (req, res) => {
    const projectId = String(req.params.id);
    const exists = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId);
    if (!exists) return res.status(404).json({ error: 'Project not found' });
    const domainParam = req.query.domain ? String(req.query.domain) : '';
    if (domainParam) {
      const parsedDomain = MemoryDomainSchema.safeParse(domainParam);
      if (!parsedDomain.success) return sendZodError(res, parsedDomain.error);
      const mem = getProjectDomainMemory(db, projectId, parsedDomain.data);
      return res.json(
        mem || {
          projectId,
          domain: parsedDomain.data,
          architecture: '',
          keyFiles: [],
          verifiedCommands: [],
          pitfalls: [],
          updatedBySessionId: null,
          updatedByRole: null,
          updatedAt: 0,
        }
      );
    }
    res.json({ projectId, memories: listProjectDomainMemories(db, projectId) });
  });

  app.put('/api/projects/:id/domain-memories/:domain', (req, res) => {
    const projectId = String(req.params.id);
    const exists = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId);
    if (!exists) return res.status(404).json({ error: 'Project not found' });
    const parsedDomain = MemoryDomainSchema.safeParse(req.params.domain);
    if (!parsedDomain.success) return sendZodError(res, parsedDomain.error);
    const parsedBody = UpdateDomainMemorySchema.safeParse(req.body);
    if (!parsedBody.success) return sendZodError(res, parsedBody.error);
    const updated = upsertProjectDomainMemory(db, projectId, parsedDomain.data, parsedBody.data);
    broadcast({ type: 'board:updated', payload: { projectId } });
    res.json(updated);
  });

  app.delete('/api/projects/:id/domain-memories/:domain', (req, res) => {
    const projectId = String(req.params.id);
    const exists = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId);
    if (!exists) return res.status(404).json({ error: 'Project not found' });
    const parsedDomain = MemoryDomainSchema.safeParse(req.params.domain);
    if (!parsedDomain.success) return sendZodError(res, parsedDomain.error);
    const deleted = deleteProjectDomainMemory(db, projectId, parsedDomain.data);
    broadcast({ type: 'board:updated', payload: { projectId } });
    res.json({ ok: true, deleted, domain: parsedDomain.data });
  });

  app.get('/api/projects/:id/rsi-rules', (req, res) => {
    const projectId = String(req.params.id);
    const exists = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId);
    if (!exists) return res.status(404).json({ error: 'Project not found' });
    res.json({ projectId, rules: listProjectRsiRules(db, projectId) });
  });

  app.post('/api/projects/:id/rsi/apply', (req, res) => {
    const projectId = String(req.params.id);
    const exists = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId);
    if (!exists) return res.status(404).json({ error: 'Project not found' });
    const body = req.body as { proposal?: unknown; sourceGoalId?: string | null } | null;
    const proposal = body?.proposal as import('@coveworker/shared').RsiProposal | undefined;
    if (!proposal || typeof proposal !== 'object' || !proposal.kind || !proposal.payload) {
      return res.status(400).json({ error: 'Invalid RSI proposal payload' });
    }
    const result = applyRsiProposal(db, projectId, proposal, body?.sourceGoalId ?? null);
    broadcast({ type: 'board:updated', payload: { projectId } });
    res.json(result);
  });

  app.patch('/api/projects/:id/rsi-rules/:ruleId', (req, res) => {
    const projectId = String(req.params.id);
    const ruleId = String(req.params.ruleId);
    const enabled = Boolean((req.body as { enabled?: boolean } | null)?.enabled);
    const updated = setProjectRsiRuleEnabled(db, projectId, ruleId, enabled);
    if (!updated) return res.status(404).json({ error: 'RSI rule not found' });
    broadcast({ type: 'board:updated', payload: { projectId } });
    res.json({ rule: updated, rules: listProjectRsiRules(db, projectId) });
  });

  app.delete('/api/projects/:id/rsi-rules/:ruleId', (req, res) => {
    const projectId = String(req.params.id);
    const ruleId = String(req.params.ruleId);
    const deleted = deleteProjectRsiRule(db, projectId, ruleId);
    broadcast({ type: 'board:updated', payload: { projectId } });
    res.json({ ok: true, deleted, rules: listProjectRsiRules(db, projectId) });
  });

  app.get('/api/goals/:id/comms', (req, res) => {
    const graph = buildGoalCommsGraph(db, req.params.id);
    if (!graph) return res.status(404).json({ error: 'Goal not found' });
    res.json(graph);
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
    const actor = (req as AuthedRequest).coveActor ?? { kind: 'local' as const };
    const accessible = listAccessibleProjectIds(db, actor);
    const projectId = String(req.query.projectId || '');
    const rows = projectId
      ? (db
          .prepare('SELECT * FROM ideas WHERE project_id = ? ORDER BY created_at DESC')
          .all(projectId) as Record<string, unknown>[])
      : (db.prepare('SELECT * FROM ideas ORDER BY created_at DESC').all() as Record<string, unknown>[]);
    const items = rows.map(mapIdeaRow);
    res.json(accessible ? items.filter((i) => accessible.has(i.projectId)) : items);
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
    const actor = (req as AuthedRequest).coveActor ?? { kind: 'local' as const };
    const accessible = listAccessibleProjectIds(db, actor);
    const projectId = String(req.query.projectId || '');
    const rows = projectId
      ? (db
          .prepare('SELECT * FROM decisions WHERE project_id = ? ORDER BY created_at DESC')
          .all(projectId) as Record<string, unknown>[])
      : (db.prepare('SELECT * FROM decisions ORDER BY created_at DESC').all() as Record<string, unknown>[]);
    const items = rows.map(mapDecisionRow);
    res.json(accessible ? items.filter((d) => accessible.has(d.projectId)) : items);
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
    notifyPendingToolApproval(decision);
    const loops = db
      .prepare('SELECT id FROM loop_jobs WHERE project_id = ?')
      .all(decision.projectId) as Array<{ id: string }>;
    for (const lp of loops) {
      progressCircuit.recordHumanConfirmation(`loop:${lp.id}`);
    }
    if (parsed.data.status === 'approved' && decision.goalId) {
      pmo.archiveGoalChildSessions(decision.goalId);
    }
    res.json(decision);
  });

  // Sessions & Chat
  app.get('/api/sessions', (req, res) => {
    const actor = (req as AuthedRequest).coveActor ?? { kind: 'local' as const };
    const accessible = listAccessibleProjectIds(db, actor);
    const projectId = String(req.query.projectId || '');
    const rows = projectId
      ? (db
          .prepare('SELECT * FROM sessions WHERE project_id = ? ORDER BY updated_at DESC')
          .all(projectId) as Record<string, unknown>[])
      : (db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC').all() as Record<string, unknown>[]);
    const items = rows.map(mapSessionRow);
    res.json(accessible ? items.filter((s) => accessible.has(s.projectId)) : items);
  });

  app.post('/api/sessions', (req, res) => {
    const parsed = CreateSessionSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    if (parsed.data.projectId === SCRATCH_PROJECT_ID) {
      ensureScratchProject(db, options.paths.dataDir);
    }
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

  app.post('/api/projects/:id/pmo/rotate', async (req, res) => {
    try {
      const result = await pmo.rotatePrimaryPmoWithAgent(req.params.id);
      res.status(201).json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'PMO rotation failed';
      const status = msg.includes('正在执行') ? 409 : msg.includes('not found') ? 404 : 400;
      res.status(status).json({ error: msg });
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

  app.post('/api/sessions/:id/chat', async (req: AuthedRequest, res: Response) => {
    const parsed = ChatRequestSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const sessionId = String(req.params.id);
    const sessRow = db
      .prepare('SELECT id, project_id, pmo_role FROM sessions WHERE id = ?')
      .get(sessionId) as { id: string; project_id: string; pmo_role?: string } | undefined;
    if (sessRow?.pmo_role === 'archived_readonly') {
      return res.status(400).json({
        error: '该 PMO 班次已换班归档为只读，请切换到当前「PMO 指挥台」继续对话。',
      });
    }
    const chatPayload = { ...parsed.data };
    if (
      sessRow?.pmo_role === 'primary' &&
      req.coveActor?.kind === 'device' &&
      !req.coveActor.device.isOwnerDevice
    ) {
      const memberAuth = authorize(db, req.coveActor, sessRow.project_id, 'owner');
      const collabMode = getProjectPmoCollabMode(db, sessRow.project_id);
      if (collabMode === 'owner_only' && !memberAuth.allowed) {
        return res.status(403).json({
          error: '当前项目 PMO 指挥台已设为仅 Owner 可控，请在具体任务会话或新建任务中协作。',
        });
      }
      if (!memberAuth.allowed) {
        chatPayload.content = `[协作者 ${req.coveActor.device.displayName}] ${chatPayload.content}`;
      }
    }
    const loopsForSession = db
      .prepare('SELECT id FROM loop_jobs WHERE session_id = ?')
      .all(sessionId) as Array<{ id: string }>;
    for (const lp of loopsForSession) {
      progressCircuit.recordHumanConfirmation(`loop:${lp.id}`);
    }
    const isAsync = chatPayload.async === true || req.query.async === '1';
    if (isAsync) {
      if (!sessRow) {
        return res.status(404).json({ error: `Session not found: ${sessionId}` });
      }
      if (pmo.isSessionBusy(sessionId)) {
        const item = pmo.enqueueChatMessage(sessionId, chatPayload);
        return res.status(202).json({ accepted: true, queued: true, sessionId, item });
      }
      void pmo.handleChat(sessionId, chatPayload).catch((err) => {
        console.error('[CoveWorker Daemon] async chat failed:', err);
      });
      return res.status(202).json({ accepted: true, sessionId });
    }
    try {
      const result = await pmo.handleChat(sessionId, chatPayload);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Chat execution failed' });
    }
  });

  app.get('/api/sessions/:id/queue', (req, res) => {
    res.json({ items: pmo.listQueuedMessages(String(req.params.id)) });
  });

  app.get('/api/sessions/:id/reports', (req, res) => {
    const sessionId = String(req.params.id);
    const exists = db.prepare('SELECT id FROM sessions WHERE id = ?').get(sessionId);
    if (!exists) return res.status(404).json({ error: `Session not found: ${sessionId}` });
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const reports = pmo.listSessionReports(sessionId, limit);
    const unreadCount = reports.filter((r) => r.status === 'unread').length;
    res.json({ sessionId, reports, unreadCount });
  });

  app.post('/api/sessions/:id/queue', (req: AuthedRequest, res: Response) => {
    const parsed = ChatRequestSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const sessionId = String(req.params.id);
    const sessRow = db
      .prepare('SELECT id, project_id, pmo_role FROM sessions WHERE id = ?')
      .get(sessionId) as { id: string; project_id: string; pmo_role?: string } | undefined;
    if (!sessRow) return res.status(404).json({ error: `Session not found: ${sessionId}` });
    if (sessRow.pmo_role === 'archived_readonly') {
      return res.status(400).json({
        error: '该 PMO 班次已换班归档为只读，请切换到当前「PMO 指挥台」继续对话。',
      });
    }
    const chatPayload = { ...parsed.data };
    if (
      sessRow.pmo_role === 'primary' &&
      req.coveActor?.kind === 'device' &&
      !req.coveActor.device.isOwnerDevice
    ) {
      const memberAuth = authorize(db, req.coveActor, sessRow.project_id, 'owner');
      const collabMode = getProjectPmoCollabMode(db, sessRow.project_id);
      if (collabMode === 'owner_only' && !memberAuth.allowed) {
        return res.status(403).json({
          error: '当前项目 PMO 指挥台已设为仅 Owner 可控，请在具体任务会话或新建任务中协作。',
        });
      }
      if (!memberAuth.allowed) {
        chatPayload.content = `[协作者 ${req.coveActor.device.displayName}] ${chatPayload.content}`;
      }
    }
    try {
      const item = pmo.enqueueChatMessage(sessionId, chatPayload);
      res.status(201).json({ queued: true, item, items: pmo.listQueuedMessages(sessionId) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Enqueue failed' });
    }
  });

  app.delete('/api/sessions/:id/queue/:queueId', (req, res) => {
    const sessionId = String(req.params.id);
    const queueId = String(req.params.queueId);
    const items = pmo.removeQueuedMessage(sessionId, queueId);
    res.json({ ok: true, items });
  });

  app.post('/api/sessions/:id/steer', (req: AuthedRequest, res: Response) => {
    const sessionId = String(req.params.id);
    const sessRow = db
      .prepare('SELECT id, project_id, pmo_role FROM sessions WHERE id = ?')
      .get(sessionId) as { id: string; project_id: string; pmo_role?: string } | undefined;
    if (!sessRow) return res.status(404).json({ error: `Session not found: ${sessionId}` });
    if (sessRow.pmo_role === 'archived_readonly') {
      return res.status(400).json({
        error: '该 PMO 班次已换班归档为只读，请切换到当前「PMO 指挥台」继续对话。',
      });
    }
    const rawBody = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const queueId = typeof rawBody.queueId === 'string' && rawBody.queueId.trim() ? rawBody.queueId.trim() : undefined;
    if (
      sessRow.pmo_role === 'primary' &&
      req.coveActor?.kind === 'device' &&
      !req.coveActor.device.isOwnerDevice
    ) {
      const memberAuth = authorize(db, req.coveActor, sessRow.project_id, 'owner');
      const collabMode = getProjectPmoCollabMode(db, sessRow.project_id);
      if (collabMode === 'owner_only' && !memberAuth.allowed) {
        return res.status(403).json({
          error: '当前项目 PMO 指挥台已设为仅 Owner 可控，请在具体任务会话或新建任务中协作。',
        });
      }
      if (!memberAuth.allowed && typeof rawBody.content === 'string' && rawBody.content.trim()) {
        rawBody.content = `[协作者 ${req.coveActor.device.displayName}] ${rawBody.content}`;
      }
    }
    try {
      const result = pmo.steerChatMessage(sessionId, {
        queueId,
        content: typeof rawBody.content === 'string' ? rawBody.content : undefined,
        roleId: typeof rawBody.roleId === 'string' ? rawBody.roleId : undefined,
        modelOverride: typeof rawBody.modelOverride === 'string' ? rawBody.modelOverride : undefined,
        effortOverride: typeof rawBody.effortOverride === 'string' ? rawBody.effortOverride : undefined,
        permissionPreset:
          rawBody.permissionPreset === 'auto' ||
          rawBody.permissionPreset === 'skip_confirm' ||
          rawBody.permissionPreset === 'read_only'
            ? rawBody.permissionPreset
            : undefined,
        goalId: typeof rawBody.goalId === 'string' ? rawBody.goalId : undefined,
        attachments: Array.isArray(rawBody.attachments) ? (rawBody.attachments as ChatAttachment[]) : undefined,
      });
      res.status(202).json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Steer failed' });
    }
  });

  app.post('/api/sessions/:id/compact', async (req, res) => {
    try {
      const result = await pmo.compactSessionWithAgent(req.params.id, { trigger: 'manual' });
      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Compact failed';
      const status =
        msg.includes('正在执行') || msg.includes('正在生成')
          ? 409
          : msg.includes('not found')
            ? 404
            : 400;
      res.status(status).json({ error: msg });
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
      .prepare('SELECT project_id, goal_id FROM sessions WHERE id = ?')
      .get(req.params.id) as { project_id: string; goal_id: string | null } | undefined;
    broadcast({
      type: 'run:plan',
      payload: {
        sessionId: req.params.id,
        projectId: sessRow?.project_id ?? null,
        goalId: sessRow?.goal_id ?? null,
        items,
      },
    });
    res.json({ ok: true, count: items.length });
  });

  app.post('/api/sessions/:id/cancel', (req, res) => {
    pmo.clearPendingRecoveryForSession(req.params.id);
    const runs = db
      .prepare(`SELECT id FROM task_runs WHERE session_id = ? AND status IN ('running', 'stalled')`)
      .all(req.params.id) as { id: string }[];
    let cancelled = 0;
    for (const r of runs) {
      if (workerRegistry.cancelRunAnywhere(r.id)) cancelled += 1;
    }
    res.json({ ok: true, cancelled });
  });

  app.post('/api/sessions/:id/resume', async (req, res) => {
    const sessRow = db
      .prepare('SELECT id, pmo_role FROM sessions WHERE id = ?')
      .get(req.params.id) as { id: string; pmo_role?: string } | undefined;
    if (!sessRow) return res.status(404).json({ error: 'Session not found' });
    if (sessRow.pmo_role === 'archived_readonly') {
      return res.status(400).json({ error: '该 PMO 班次已换班归档为只读，无法续跑' });
    }
    const reason =
      typeof req.body?.reason === 'string' && req.body.reason.trim()
        ? req.body.reason.trim()
        : '用户手动触发续跑中断任务';
    const isAsync = req.body?.async === true || req.query.async === '1';
    if (isAsync) {
      void pmo.resumeSessionTurn(req.params.id, { reason }).catch((err) => {
        console.error('[CoveWorker Daemon] manual resume failed:', err);
      });
      return res.status(202).json({ accepted: true, sessionId: req.params.id });
    }
    try {
      const result = await pmo.resumeSessionTurn(req.params.id, { reason });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Resume failed' });
    }
  });

  app.get('/api/recovery/pending', (_req, res) => {
    res.json(pmo.listPendingRecoveryRuns());
  });

  app.post('/api/recovery/run', async (_req, res) => {
    try {
      const result = await pmo.recoverInterruptedRuns();
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Recovery run failed' });
    }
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
    const scan = scanSkills(repoPath, {
      policyMap: getSkillPolicyMap(db),
    });
    res.json({
      ...scan,
      baseSkillNames: scan.skills.filter((s) => s.tier === 'base').map((s) => s.name),
    });
  });

  app.patch('/api/skills/:name/policy', (req, res) => {
    const parsed = UpdateSkillPolicySchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const skillName = String(req.params.name || '').trim();
    if (!skillName) return res.status(400).json({ error: 'Skill name is required' });
    const policy = upsertSkillPolicy(db, skillName, parsed.data.tier);
    res.json({ ok: true, ...policy });
  });

  // PMO Incidents & Escalations
  app.get('/api/projects/:id/incidents', (req, res) => {
    res.json(pmo.listIncidents(req.params.id));
  });

  app.post('/api/projects/:id/incidents', (req, res) => {
    const parsed = ReportPmoIncidentSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const projectId = req.params.id;
    const projRow = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId);
    if (!projRow) return res.status(404).json({ error: 'Project not found' });

    const d = parsed.data;
    let roleId = d.roleId ?? null;
    let roleName = d.roleName?.trim() || '';
    if ((!roleId || !roleName) && d.sessionId) {
      const sessRow = db
        .prepare('SELECT role_id, title FROM sessions WHERE id = ?')
        .get(d.sessionId) as { role_id: string; title: string } | undefined;
      if (sessRow) {
        if (!roleId) roleId = sessRow.role_id;
        if (!roleName) {
          const matchedRole = pmo.listRoles().find((r) => r.id === sessRow.role_id);
          roleName = matchedRole?.name || sessRow.title.split(' · ')[0]?.trim() || sessRow.role_id;
        }
      }
    }
    if (!roleName) {
      const matchedRole = roleId ? pmo.listRoles().find((r) => r.id === roleId) : undefined;
      roleName = matchedRole?.name || '专才 Genie';
    }

    const incident = pmo.reportIncidentToPmo({
      projectId,
      goalId: d.goalId ?? null,
      sessionId: d.sessionId ?? null,
      runId: d.runId ?? null,
      roleId,
      roleName,
      severity: d.severity,
      category: d.category,
      summary: d.summary,
      detail: d.detail ?? null,
      wakePmo: d.wakePmo,
    });
    res.status(201).json(incident);
  });

  app.patch('/api/incidents/:id', (req, res) => {
    const parsed = UpdatePmoIncidentSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const updated = pmo.updateIncidentStatus(req.params.id, parsed.data.status);
    if (!updated) return res.status(404).json({ error: 'Incident not found' });
    res.json(updated);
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
    const actor = (req as AuthedRequest).coveActor ?? { kind: 'local' as const };
    const accessible = listAccessibleProjectIds(db, actor);
    const projectId = String(req.query.projectId || '');
    const rows = projectId
      ? (db
          .prepare('SELECT * FROM worktrees WHERE project_id = ? ORDER BY created_at DESC')
          .all(projectId) as Record<string, unknown>[])
      : (db.prepare('SELECT * FROM worktrees ORDER BY created_at DESC').all() as Record<string, unknown>[]);
    const items = rows.map(mapWorktreeRow);
    res.json(accessible ? items.filter((w) => accessible.has(w.projectId)) : items);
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

  app.post('/api/worktrees/:id/merge-local', async (req: AuthedRequest, res) => {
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

    const body = (req.body || {}) as {
      commitMessage?: string;
      decisionId?: string;
      sessionId?: string;
    };
    const isAgentActor = req.headers['x-cove-actor'] === 'agent';

    if (body.sessionId) {
      const roleRow = db
        .prepare(
          `SELECT r.permission FROM sessions s JOIN roles r ON s.role_id = r.id WHERE s.id = ?`
        )
        .get(body.sessionId) as { permission?: string } | undefined;
      if (roleRow?.permission === 'read_only') {
        return res.status(403).json({ error: '只读角色不允许合并 Worktree 分支' });
      }
    }

    if (isAgentActor && project.deliveryProfile.blockDestructiveDb) {
      const previewDiff = await getWorktreeDiff(wt);
      const dbFindings = scanDestructiveDbChanges(previewDiff.diffText);
      if (dbFindings.length > 0) {
        const check = verifyApprovedDecision(db, project.id, body.decisionId);
        if (!check.ok) {
          return res.status(check.status).json({
            error: `检测到 ${dbFindings.length} 处破坏性数据库变更，合并前须先通过 decision_create 取得人类批准的 decisionId。${check.error}`,
            findings: dbFindings,
          });
        }
      }
    }

    try {
      let coAuthor: { displayName: string; email?: string | null } | null = null;
      if (req.coveActor?.kind === 'device') {
        const ghRow = db
          .prepare(
            'SELECT github_username FROM project_members WHERE project_id = ? AND peer_pubkey = ? AND revoked_at IS NULL'
          )
          .get(project.id, req.coveActor.device.peerPubkey) as { github_username?: string | null } | undefined;
        const ghUser = ghRow?.github_username?.trim();
        coAuthor = {
          displayName: req.coveActor.device.displayName,
          email: ghUser ? `${ghUser}@users.noreply.github.com` : 'collaborator@covestack.local',
        };
      }
      const result = await pmo.getWriteLock().withLock(`git-wt:${project.id}`, () =>
        mergeWorktreeToLocal({
          db,
          snapshotRoot: options.paths.snapshotRoot,
          worktreeId: wtId,
          repoPath: project.repoPath,
          commitMessage: typeof body.commitMessage === 'string' ? body.commitMessage : undefined,
          coAuthor,
        })
      );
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

  const BUILTIN_ENGINE_IDS = new Set(['claude', 'codex', 'gemini', 'catpaw', 'dsh', 'mock']);

  // Engines & Quota
  app.get('/api/engines', (_req, res) => {
    res.json(sanitizeEnginesForClient(listEngines(db)));
  });

  app.post('/api/engines/check', async (_req, res) => {
    const engines = await checkAllEngines(db, broadcast, { resetCooldown: true });
    res.json(sanitizeEnginesForClient(engines));
  });

  app.post('/api/engines/:id/refresh-models', async (req, res) => {
    const result = await refreshEngineModels(db, req.params.id, broadcast);
    if (!result) return res.status(404).json({ error: 'Engine not found' });
    res.json({
      engine: sanitizeEngineForClient(result.engine),
      engines: sanitizeEnginesForClient(result.engines),
      addedModels: result.addedModels,
      removedModels: result.removedModels,
    });
  });

  app.post('/api/engines/probe-cli-api', async (req, res) => {
    const parsed = ProbeCliApiSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const discovered = await discoverCliApiConfig(parsed.data);
    res.json({
      ...discovered,
      apiKey: undefined,
    });
  });

  app.post('/api/engines/autoconnect-cli', async (req, res) => {
    const parsed = AutoConnectCliApiSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);

    const discovered = await discoverCliApiConfig(parsed.data);
    if (
      !discovered.ok ||
      !discovered.protocol ||
      !discovered.baseUrl ||
      !discovered.defaultModel ||
      !discovered.apiKey
    ) {
      return res.json({
        ok: false,
        needBaseUrl: Boolean(discovered.needBaseUrl),
        latencyMs: discovered.latencyMs,
        message: discovered.message,
      });
    }

    const requestedId = parsed.data.engineId?.trim() || '';
    const existing = requestedId ? getEngineById(db, requestedId) : null;
    let targetId = existing?.id || '';

    if (!targetId) {
      const baseId = (discovered.idPrefix || 'cli-api')
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 36);
      targetId = baseId || 'cli-api';
      let suffix = 1;
      while (getEngineById(db, targetId)) {
        suffix += 1;
        targetId = `${baseId}-${suffix}`;
      }
    }

    const materialized = materializeCliApiProfile({
      dataDir: options.paths.dataDir,
      engineId: targetId,
      protocol: discovered.protocol,
      baseUrl: discovered.baseUrl,
      apiKey: discovered.apiKey,
      defaultModel: discovered.defaultModel,
    });

    const models =
      discovered.availableModels && discovered.availableModels.length > 0
        ? discovered.availableModels
        : [discovered.defaultModel];
    const displayName =
      parsed.data.alias?.trim() ||
      existing?.name ||
      discovered.providerName ||
      'CLI API 分身';
    const efforts =
      materialized.targetCliType === 'codex'
        ? ['low', 'medium', 'high', 'xhigh']
        : ['low', 'medium', 'high'];

    if (existing) {
      db.prepare(
        `UPDATE engines SET
          name = ?, type = ?, binary_path = ?, default_model = ?, available_models = ?,
          available_efforts = ?, env_vars = ?
         WHERE id = ?`
      ).run(
        displayName,
        materialized.targetCliType,
        materialized.binaryPath,
        discovered.defaultModel,
        JSON.stringify(models),
        JSON.stringify(efforts),
        JSON.stringify(materialized.envVars),
        targetId
      );
    } else {
      db.prepare(
        `INSERT INTO engines (
          id, name, type, binary_path, default_model, default_effort,
          available_models, available_efforts, args_template, env_vars,
          health_status, health_message, window_3h_limit_tokens, window_7d_limit_tokens
        ) VALUES (?, ?, ?, ?, ?, 'medium', ?, ?, NULL, ?, 'missing', '待检测', 500000, 5000000)`
      ).run(
        targetId,
        displayName,
        materialized.targetCliType,
        materialized.binaryPath,
        discovered.defaultModel,
        JSON.stringify(models),
        JSON.stringify(efforts),
        JSON.stringify(materialized.envVars)
      );
    }

    const engines = await checkAllEngines(db, broadcast);
    const saved = getEngineById(db, targetId);
    const cliInstalled = Boolean(saved && saved.healthStatus !== 'missing');
    const installHint =
      !cliInstalled && materialized.targetCliType in INSTALLABLE_COMMANDS
        ? INSTALLABLE_COMMANDS[materialized.targetCliType].label
        : undefined;

    res.json({
      ok: true,
      engine: saved ? sanitizeEngineForClient(saved) : null,
      engines: sanitizeEnginesForClient(engines),
      cliInstalled,
      installHint,
      latencyMs: discovered.latencyMs,
      message: cliInstalled
        ? discovered.message
        : `${discovered.message}（本机暂未安装 ${materialized.binaryPath} CLI，可执行 ${installHint || materialized.binaryPath}）`,
    });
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
    const created = getEngineById(db, d.id);
    res.status(201).json(created ? sanitizeEngineForClient(created) : null);
  });

  app.patch('/api/engines/:id', async (req, res) => {
    const parsed = UpdateEngineSchema.safeParse(req.body);
    if (!parsed.success) return sendZodError(res, parsed.error);
    const existing = getEngineById(db, req.params.id);
    if (!existing) return res.status(404).json({ error: 'Engine not found' });
    const d = parsed.data;

    let mergedEnv: Record<string, string> = { ...(existing.envVars || {}) };
    if (d.envVars !== undefined) {
      const nextEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(d.envVars)) {
        if (k === 'COVE_API_KEY_SET' || k === 'COVE_API_KEY_HINT') continue;
        nextEnv[k] = v;
      }
      for (const [k, v] of Object.entries(existing.envVars || {})) {
        if (isSecretEnvKey(k) && !(k in nextEnv) && v) {
          nextEnv[k] = v;
        }
      }
      mergedEnv = nextEnv;
    }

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
      JSON.stringify(mergedEnv),
      d.window3hLimitTokens ?? existing.window3hLimitTokens,
      d.window7dLimitTokens ?? existing.window7dLimitTokens,
      req.params.id
    );
    await checkAllEngines(db, broadcast);
    const updated = getEngineById(db, req.params.id);
    res.json(updated ? sanitizeEngineForClient(updated) : null);
  });

  app.delete('/api/engines/:id', async (req, res) => {
    const targetId = String(req.params.id);
    if (BUILTIN_ENGINE_IDS.has(targetId)) {
      return res.status(400).json({ error: '内置默认引擎不可删除' });
    }
    const existing = getEngineById(db, targetId);
    if (!existing) return res.status(404).json({ error: 'Engine not found' });

    const activeRun = db
      .prepare(
        `SELECT 1 FROM task_runs WHERE engine_id = ? AND status IN ('queued', 'running', 'stalled') LIMIT 1`
      )
      .get(targetId);
    if (activeRun) {
      return res.status(409).json({ error: '该引擎仍有运行中的任务，请先等待结束或停止任务' });
    }

    const fallbackRow = db
      .prepare(
        `SELECT id, default_model FROM engines
         WHERE id != ? AND type != 'mock'
         ORDER BY CASE WHEN health_status = 'ok' THEN 0 ELSE 1 END, rowid ASC
         LIMIT 1`
      )
      .get(targetId) as { id: string; default_model: string } | undefined;

    const fallbackEngineId = fallbackRow?.id || 'gemini';
    const fallbackModel = fallbackRow?.default_model || 'gemini-4-neon-medium';

    db.prepare(
      `UPDATE roles SET primary_engine_id = ?, primary_model = ? WHERE primary_engine_id = ?`
    ).run(fallbackEngineId, fallbackModel, targetId);
    db.prepare('DELETE FROM engines WHERE id = ?').run(targetId);

    const profilesRoot = path.resolve(options.paths.dataDir, 'cli-profiles');
    const safeProfileId = targetId.replace(/[^a-zA-Z0-9_-]/g, '-');
    const profileDir = path.resolve(profilesRoot, safeProfileId);
    if (profileDir.startsWith(profilesRoot + path.sep) && fs.existsSync(profileDir)) {
      fs.rmSync(profileDir, { recursive: true, force: true });
    }

    const engines = await checkAllEngines(db, broadcast);
    broadcast({ type: 'roles:updated', payload: { roles: pmo.listRoles() } });
    res.json({ ok: true, id: targetId, engines: sanitizeEnginesForClient(engines) });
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
        engines: sanitizeEnginesForClient(engines),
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
    const roles = pmo.listRoles();
    broadcast({ type: 'roles:updated', payload: { roles } });
    res.json({ ok: true, roles });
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
    if (!parsed.data.dryRun && parsed.data.sessionId) {
      const roleRow = db
        .prepare(
          `SELECT r.permission FROM sessions s JOIN roles r ON s.role_id = r.id WHERE s.id = ?`
        )
        .get(parsed.data.sessionId) as { permission?: string } | undefined;
      if (roleRow?.permission === 'read_only') {
        return res
          .status(403)
          .json({ error: '只读角色仅允许以 dryRun=true 运行交付门禁预检，不允许执行正式合并或部署' });
      }
    }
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
      if (updated) notifyPendingToolApproval(updated);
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

  // Tabbit Browser Automation (/api/tabbit/*)
  app.post('/api/tabbit/diagnose', async (req, res) => {
    const taskName = typeof req.body?.taskName === 'string' ? req.body.taskName : undefined;
    const instanceId = typeof req.body?.instanceId === 'string' ? req.body.instanceId : undefined;
    const result = await runTabbitDiagnose({ taskName, instanceId });
    res.status(result.ok ? 200 : 502).json(result);
  });

  app.post('/api/tabbit/open', async (req, res) => {
    const result = await runTabbitOpen({
      url: typeof req.body?.url === 'string' ? req.body.url : undefined,
      taskName: typeof req.body?.taskName === 'string' ? req.body.taskName : undefined,
      claimTabId: typeof req.body?.claimTabId === 'number' ? req.body.claimTabId : undefined,
      observe: typeof req.body?.observe === 'boolean' ? req.body.observe : true,
      maxChars: typeof req.body?.maxChars === 'number' ? req.body.maxChars : undefined,
      group: Boolean(req.body?.group),
      instanceId: typeof req.body?.instanceId === 'string' ? req.body.instanceId : undefined,
    });
    res.status(result.ok ? 200 : 502).json(result);
  });

  app.post('/api/tabbit/run', async (req, res) => {
    const taskName = typeof req.body?.taskName === 'string' ? req.body.taskName.trim() : '';
    const script = typeof req.body?.script === 'string' ? req.body.script : '';
    if (!taskName || !script.trim()) {
      return res.status(400).json({ error: 'taskName and script are required' });
    }
    const result = await runTabbitNodejs({
      taskName,
      script,
      claimTabId: typeof req.body?.claimTabId === 'number' ? req.body.claimTabId : undefined,
      group: Boolean(req.body?.group),
      instanceId: typeof req.body?.instanceId === 'string' ? req.body.instanceId : undefined,
      timeoutMs: typeof req.body?.timeoutMs === 'number' ? req.body.timeoutMs : undefined,
    });
    res.status(result.ok ? 200 : 502).json(result);
  });

  app.post('/api/tabbit/finish', async (req, res) => {
    const taskName = typeof req.body?.taskName === 'string' ? req.body.taskName.trim() : '';
    if (!taskName) {
      return res.status(400).json({ error: 'taskName is required' });
    }
    const result = await runTabbitFinish({
      taskName,
      discard: Boolean(req.body?.discard),
      instanceId: typeof req.body?.instanceId === 'string' ? req.body.instanceId : undefined,
    });
    res.status(result.ok ? 200 : 502).json(result);
  });

  // macOS Desktop Computer Use (/api/computer/*)
  const screenshotDir = path.join(options.paths.dataDir, 'screenshots');
  fs.mkdirSync(screenshotDir, { recursive: true });

  const assertDesktopWriteAllowed = (
    sessionId?: string
  ): { ok: true } | { ok: false; status: number; error: string } => {
    if (!isComputerUseEnabled()) {
      return {
        ok: false,
        status: 403,
        error: 'Computer Use 已被服务端环境变量 COVE_COMPUTER_USE=0 禁用。',
      };
    }
    if (sessionId) {
      const row = db
        .prepare(
          `SELECT r.permission FROM sessions s JOIN roles r ON s.role_id = r.id WHERE s.id = ?`
        )
        .get(sessionId) as { permission?: string } | undefined;
      if (row?.permission === 'read_only') {
        return {
          ok: false,
          status: 403,
          error: '只读角色不允许执行桌面点击/输入操作',
        };
      }
    }
    return { ok: true };
  };

  app.get('/api/computer/status', async (_req, res) => {
    if (!isComputerUseEnabled()) {
      return res.json({ ok: false, enabled: false, error: 'COVE_COMPUTER_USE=0' });
    }
    try {
      const status = await runDesktopHelper(options.paths.dataDir, ['status']);
      res.json({ enabled: true, ...status });
    } catch (err) {
      res.status(500).json({
        ok: false,
        enabled: true,
        error: err instanceof Error ? err.message : 'Desktop status check failed',
      });
    }
  });

  app.post('/api/computer/screenshot', async (req, res) => {
    if (!isComputerUseEnabled()) {
      return res.status(403).json({ error: 'COVE_COMPUTER_USE=0' });
    }
    try {
      const r = req.body?.region as
        | { x?: number; y?: number; width?: number; height?: number }
        | undefined;
      const region =
        r &&
        typeof r.x === 'number' &&
        typeof r.y === 'number' &&
        typeof r.width === 'number' &&
        typeof r.height === 'number'
          ? { x: r.x, y: r.y, width: r.width, height: r.height }
          : undefined;
      const result = await takeDesktopScreenshot(options.paths.dataDir, { region });
      res.status(result.ok ? 200 : 500).json(result);
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Screenshot failed',
      });
    }
  });

  app.get('/api/screenshots/:fileName', (req, res) => {
    const cleanName = path.basename(req.params.fileName);
    const filePath = path.join(screenshotDir, cleanName);
    if (!filePath.startsWith(screenshotDir + path.sep) || !fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Screenshot not found' });
    }
    res.sendFile(filePath);
  });

  app.post('/api/computer/click', async (req, res) => {
    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : undefined;
    const guard = assertDesktopWriteAllowed(sessionId);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });
    const x = Number(req.body?.x);
    const y = Number(req.body?.y);
    const mode = req.body?.mode === 'right' || req.body?.mode === 'double' ? req.body.mode : 'left';
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return res.status(400).json({ error: 'x and y numbers are required' });
    }
    try {
      const result = await runDesktopHelper(options.paths.dataDir, [
        'click',
        String(x),
        String(y),
        mode,
      ]);
      res.status(result.ok ? 200 : 403).json(result);
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'Click failed' });
    }
  });

  app.post('/api/computer/move', async (req, res) => {
    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : undefined;
    const guard = assertDesktopWriteAllowed(sessionId);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });
    const x = Number(req.body?.x);
    const y = Number(req.body?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return res.status(400).json({ error: 'x and y numbers are required' });
    }
    try {
      const result = await runDesktopHelper(options.paths.dataDir, ['move', String(x), String(y)]);
      res.status(result.ok ? 200 : 403).json(result);
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'Move failed' });
    }
  });

  app.post('/api/computer/scroll', async (req, res) => {
    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : undefined;
    const guard = assertDesktopWriteAllowed(sessionId);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });
    const x = Number(req.body?.x);
    const y = Number(req.body?.y);
    const dx = Number(req.body?.dx ?? 0);
    const dy = Number(req.body?.dy ?? -120);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return res.status(400).json({ error: 'x and y numbers are required' });
    }
    try {
      const result = await runDesktopHelper(options.paths.dataDir, [
        'scroll',
        String(x),
        String(y),
        String(Math.round(dx)),
        String(Math.round(dy)),
      ]);
      res.status(result.ok ? 200 : 403).json(result);
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'Scroll failed' });
    }
  });

  app.post('/api/computer/type', async (req, res) => {
    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : undefined;
    const guard = assertDesktopWriteAllowed(sessionId);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });
    const text = typeof req.body?.text === 'string' ? req.body.text : '';
    if (!text) {
      return res.status(400).json({ error: 'text is required' });
    }
    try {
      const b64 = Buffer.from(text, 'utf8').toString('base64');
      const result = await runDesktopHelper(options.paths.dataDir, ['type', b64]);
      res.status(result.ok ? 200 : 403).json(result);
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'Type failed' });
    }
  });

  app.post('/api/computer/key', async (req, res) => {
    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : undefined;
    const guard = assertDesktopWriteAllowed(sessionId);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });
    const combo = typeof req.body?.combo === 'string' ? req.body.combo.trim() : '';
    if (!combo) {
      return res.status(400).json({ error: 'combo is required' });
    }
    try {
      const result = await runDesktopHelper(options.paths.dataDir, ['key', combo]);
      res.status(result.ok ? 200 : 403).json(result);
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'Key failed' });
    }
  });

  app.post('/api/computer/open-app', async (req, res) => {
    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : undefined;
    const guard = assertDesktopWriteAllowed(sessionId);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });
    const appName = typeof req.body?.appName === 'string' ? req.body.appName.trim() : '';
    if (!appName) {
      return res.status(400).json({ error: 'appName is required' });
    }
    try {
      const result = await openDesktopApp(appName);
      res.json(result);
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'Open app failed' });
    }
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
    const actor = (req as AuthedRequest).coveActor ?? { kind: 'local' as const };
    const accessible = listAccessibleProjectIds(db, actor);
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined;
    const items = loopScheduler.listLoops(sessionId);
    res.json(accessible ? items.filter((lp) => accessible.has(lp.projectId)) : items);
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
    progressCircuit.recordHumanConfirmation(`loop:${req.params.id}`);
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
  app.get('/api/subagents', (req: AuthedRequest, res: Response) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId.trim() : '';
    const parentSessionId =
      typeof req.query.parentSessionId === 'string' && req.query.parentSessionId.trim()
        ? req.query.parentSessionId.trim()
        : undefined;
    const goalId =
      typeof req.query.goalId === 'string' && req.query.goalId.trim()
        ? req.query.goalId.trim()
        : undefined;
    const rawLimit = Number(req.query.limit ?? 20);
    const limit = Number.isFinite(rawLimit) ? Math.min(50, Math.max(1, Math.trunc(rawLimit))) : 20;
    if (!projectId && !parentSessionId && !goalId) {
      return res.status(400).json({ error: 'projectId, parentSessionId, or goalId is required' });
    }
    try {
      const items = pmo.listSubagentSessions({
        projectId: projectId || undefined,
        parentSessionId,
        goalId,
        limit,
      });
      res.json({ subagents: items });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to list subagents';
      res.status(400).json({ error: msg });
    }
  });

  app.get('/api/subagents/:id', (req, res) => {
    const result = pmo.getSubagentSessionResult(req.params.id);
    if (!result) {
      return res.status(404).json({ error: `Subagent session not found: ${req.params.id}` });
    }
    res.json(result);
  });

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

  app.post('/api/subagents/close', (req, res) => {
    const rawIds = Array.isArray(req.body?.childSessionIds)
      ? (req.body.childSessionIds as unknown[])
      : typeof req.body?.childSessionId === 'string'
        ? [req.body.childSessionId]
        : [];
    const ids = Array.from(
      new Set(rawIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0))
    );
    if (ids.length === 0) {
      return res.status(400).json({ error: 'childSessionIds is required' });
    }
    const result = pmo.closeSubagentSessions(ids);
    res.json(result);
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

    const authHeader = req.headers.authorization;
    const rawToken =
      typeof req.query.mcpToken === 'string'
        ? req.query.mcpToken
        : authHeader === undefined
          ? undefined
          : /^Bearer\s+(cove_run_\S+)$/i.exec(authHeader)?.[1] ?? '';
    const scope = typeof rawToken === 'string' ? pmo.runTokens.active.get(rawToken) : undefined;
    if (rawToken !== undefined ? !scope : process.env.COVE_STRICT_MCP_AUTH === '1') {
      res.status(401).json({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Unauthorized MCP token' },
        id: null,
      });
      return;
    }

    const scopeAllowed = scope?.allowedTools ? new Set(scope.allowedTools) : undefined;
    const allowedTools =
      scope && scope.permission === 'read_only'
        ? scopeAllowed
          ? new Set([...readTools].filter((t) => scopeAllowed.has(t)))
          : readTools
        : scopeAllowed;
    if (scope) {
      const forbidden = () =>
        res.status(403).json({
          jsonrpc: '2.0',
          id: !Array.isArray(req.body) ? (req.body?.id ?? null) : null,
          error: { code: -32003, message: 'Outside run scope' },
        });
      if (Array.isArray(req.body)) return forbidden();
      const args = (req.body?.params?.arguments || {}) as Record<string, unknown>;
      const toolName = String(req.body?.params?.name || '');
      for (const value of [req.query.projectId, req.headers['x-cove-project-id'], args.projectId]) {
        if (value !== undefined && value !== scope.projectId) return forbidden();
      }
      for (const value of [
        req.query.sessionId,
        req.headers['x-cove-session-id'],
        args.sessionId,
        args.parentSessionId,
      ]) {
        if (value !== undefined && value !== scope.sessionId) return forbidden();
      }
      if (scope.goalId) {
        if (
          (args.goalId !== undefined && args.goalId !== scope.goalId) ||
          (args.linkedGoalId !== undefined && args.linkedGoalId !== scope.goalId)
        ) {
          return forbidden();
        }
      } else {
        // Project-level sessions (e.g. Primary PMO) have no fixed goalId; validate that any
        // referenced existing goal belongs to the same project instead of blocking on undefined.
        for (const candidateGoalId of [args.goalId, args.linkedGoalId]) {
          if (candidateGoalId !== undefined && candidateGoalId !== null) {
            const gRow = db
              .prepare('SELECT project_id FROM goals WHERE id = ?')
              .get(String(candidateGoalId)) as { project_id: string } | undefined;
            if (gRow && gRow.project_id !== scope.projectId) {
              return forbidden();
            }
          }
        }
      }
      if (req.body?.method === 'tools/call' && allowedTools && !allowedTools.has(toolName)) {
        return forbidden();
      }
      if (args.artifactId !== undefined) {
        const cleanArtifactId = String(args.artifactId).replace(/^#/, '');
        const artifactAllowed = scope.goalId
          ? db
              .prepare(
                `SELECT 1 FROM tool_artifacts a
                 JOIN task_runs r ON a.run_id = r.id
                 LEFT JOIN sessions s ON r.session_id = s.id
                 WHERE a.id = ? AND r.project_id = ?
                   AND (r.session_id = ? OR s.parent_session_id = ? OR r.goal_id = ?)`
              )
              .get(cleanArtifactId, scope.projectId, scope.sessionId, scope.sessionId, scope.goalId)
          : db
              .prepare(
                `SELECT 1 FROM tool_artifacts a
                 JOIN task_runs r ON a.run_id = r.id
                 WHERE a.id = ? AND r.project_id = ?`
              )
              .get(cleanArtifactId, scope.projectId);
        if (!artifactAllowed) {
          return forbidden();
        }
      }
      if (args.childSessionId !== undefined || Array.isArray(args.childSessionIds)) {
        const idsToCheck = [
          ...(args.childSessionId !== undefined ? [String(args.childSessionId)] : []),
          ...(Array.isArray(args.childSessionIds)
            ? (args.childSessionIds as unknown[]).map((x) => String(x))
            : []),
        ];
        const allowProjectScopedChild =
          toolName === 'subagent_read' || toolName === 'subagent_close';
        for (const childId of idsToCheck) {
          const childAllowed = allowProjectScopedChild
            ? scope.goalId
              ? db
                  .prepare(
                    `SELECT 1 FROM sessions
                     WHERE id = ? AND project_id = ? AND pmo_role = 'task_genie'
                       AND (parent_session_id = ? OR goal_id = ?)`
                  )
                  .get(childId, scope.projectId, scope.sessionId, scope.goalId)
              : (scope.spawnDepth ?? 0) === 0
                ? db
                    .prepare(
                      `SELECT 1 FROM sessions
                       WHERE id = ? AND project_id = ? AND pmo_role = 'task_genie'`
                    )
                    .get(childId, scope.projectId)
                : db
                    .prepare(
                      'SELECT 1 FROM sessions WHERE id = ? AND parent_session_id = ? AND project_id = ?'
                    )
                    .get(childId, scope.sessionId, scope.projectId)
            : db
                .prepare('SELECT 1 FROM sessions WHERE id = ? AND parent_session_id = ? AND project_id = ?')
                .get(childId, scope.sessionId, scope.projectId);
          if (!childAllowed) {
            return forbidden();
          }
        }
      }
      if (
        args.loopId !== undefined &&
        !db
          .prepare('SELECT 1 FROM loop_jobs WHERE id = ? AND session_id = ?')
          .get(String(args.loopId), scope.sessionId)
      ) {
        return forbidden();
      }
      if (
        args.ideaId !== undefined &&
        !db
          .prepare('SELECT 1 FROM ideas WHERE id = ? AND project_id = ?')
          .get(String(args.ideaId), scope.projectId)
      ) {
        return forbidden();
      }
      if (
        args.worktreeId !== undefined &&
        !db
          .prepare('SELECT 1 FROM worktrees WHERE id = ? AND project_id = ?')
          .get(String(args.worktreeId), scope.projectId)
      ) {
        return forbidden();
      }

      if (
        req.body?.method === 'tools/call' &&
        toolName === 'loop_schedule' &&
        scope.isLoopTick &&
        args.action === 'create'
      ) {
        res.status(403).json({
          jsonrpc: '2.0',
          id: req.body?.id ?? null,
          error: {
            code: -32003,
            message:
              'Cannot create a new loop from inside a loop tick; async subagents and Task Leads automatically wake PMO on completion.',
          },
        });
        return;
      }

      if (
        req.body?.method === 'tools/call' &&
        toolName === 'subagent_spawn' &&
        scope.parentWriteLockKey &&
        args.wait !== false &&
        (args.worktreeMode === 'inherit' || args.workspaceMode === 'inherit') &&
        args.permission !== 'read_only'
      ) {
        res.status(409).json({
          jsonrpc: '2.0',
          id: req.body?.id ?? null,
          error: {
            code: -32004,
            message:
              'Cannot synchronously wait on a subagent sharing the parent write lock; set wait=false or worktreeMode=isolated.',
          },
        });
        return;
      }

      if (
        req.body?.method === 'tools/call' &&
        scope.approvalRequiredTools?.includes(toolName)
      ) {
        const caller = scope.callerLabel || '好友设备';
        const previewLines: string[] = [];
        if (toolName === 'tabbit_run') {
          const scriptText = String(args.code ?? args.script ?? args.command ?? JSON.stringify(args, null, 2));
          previewLines.push(`工具: tabbit_run\n${scriptText.slice(0, 3000)}`);
        } else {
          previewLines.push(`工具: ${toolName}\n${JSON.stringify(args, null, 2).slice(0, 3000)}`);
        }
        const approvalDecision = createDecisionRecord(db, broadcast, {
          projectId: scope.projectId,
          goalId: null,
          title: `${caller} 请求执行 ${toolName}`,
          summary: `来自远端好友设备（${caller}）的 CLI 请求在本机执行 ${toolName}，请确认参数与脚本安全后再批准。`,
          recommendation: '仅在确认脚本或子任务内容符合预期时批准本次执行。',
          options: [
            {
              id: 'approve',
              label: '批准执行一次',
              consequence: `允许本次 ${toolName} 调用在本机运行`,
            },
            {
              id: 'reject',
              label: '拒绝',
              consequence: '拦截该调用并将拒绝结果返回给远端 CLI',
            },
          ],
          riskType: 'high_risk_guard',
          diffPreview: previewLines.join('\n'),
        });

        const approved = await new Promise<boolean>((resolveApproval) => {
          let settled = false;
          const finish = (ok: boolean) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            pendingToolApprovals.delete(approvalDecision.id);
            resolveApproval(ok);
          };
          const timer = setTimeout(() => {
            resolveDecisionRecord(db, broadcast, approvalDecision.id, {
              status: 'dismissed',
              resolutionNote: '等待本机用户审批超时（5 分钟）',
            });
            finish(false);
          }, 300_000);
          timer.unref?.();
          res.on('close', () => {
            if (!settled && !res.writableEnded) {
              resolveDecisionRecord(db, broadcast, approvalDecision.id, {
                status: 'dismissed',
                resolutionNote: '远端请求连接已断开',
              });
              finish(false);
            }
          });
          pendingToolApprovals.set(approvalDecision.id, (resolved) => {
            const ok = resolved.status === 'approved' && resolved.resolvedOptionId !== 'reject';
            finish(ok);
          });
        });

        if (!approved) {
          if (!res.headersSent) {
            res.status(403).json({
              jsonrpc: '2.0',
              id: req.body?.id ?? null,
              error: {
                code: -32003,
                message: `User rejected or timed out remote ${toolName} approval request`,
              },
            });
          }
          return;
        }
      }
    }

    const addr = server.address();
    const activePort = addr && typeof addr === 'object' ? addr.port : options.paths.port;
    const rawDepth = Number(req.query.spawnDepth || req.headers['x-cove-spawn-depth'] || '0');
    const mcpServer = createCoveMcpServer({
      daemonUrl: `http://127.0.0.1:${activePort}`,
      allowedTools,
      defaultProjectId:
        scope?.projectId ||
        (typeof req.query.projectId === 'string' && req.query.projectId) ||
        (typeof req.headers['x-cove-project-id'] === 'string' ? req.headers['x-cove-project-id'] : undefined),
      defaultSessionId:
        scope?.sessionId ||
        (typeof req.query.sessionId === 'string' && req.query.sessionId) ||
        (typeof req.headers['x-cove-session-id'] === 'string' ? req.headers['x-cove-session-id'] : undefined),
      defaultGoalId:
        scope !== undefined
          ? scope.goalId || undefined
          : (typeof req.query.goalId === 'string' && req.query.goalId) ||
            (typeof req.headers['x-cove-goal-id'] === 'string' ? req.headers['x-cove-goal-id'] : undefined),
      spawnDepth: scope ? (scope.spawnDepth ?? 0) : Number.isFinite(rawDepth) ? rawDepth : 0,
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
  autoUpdater.start();
  if (!options.disableRelayAutoStart) {
    relayBridge.start();
    peerWorkerManager.start();
  }
  const initialHealthCheckPromise = options.skipInitialHealthCheck
    ? Promise.resolve()
    : checkAllEngines(db, broadcast).catch(() => undefined);

  if (!options.disableAutoResume && process.env.COVE_AUTO_RESUME !== '0') {
    server.once('listening', () => {
      pmo.scheduleStartupRecovery({
        delayMs: options.autoResumeDelayMs ?? 1200,
        waitFor: initialHealthCheckPromise,
      });
    });
  }

  return {
    db,
    app,
    server,
    wss,
    broadcast,
    hostIdentity,
    pairingManager,
    relayBridge,
    remoteExecutor,
    peerWorkerManager,
    progressCircuit,
    contextManager,
    quotaTracker,
    heartbeatWatchdog,
    workerRegistry,
    pmo,
    loopScheduler,
    deliveryEngine,
    remoteChannels,
    autoUpdater,
    close: async () => {
      peerWorkerManager.stopAll();
      remoteExecutor.stopAllJobs();
      relayBridge?.stop();
      pmo.dispose();
      pmo.markGracefulShutdownInterruptedRuns();
      heartbeatWatchdog.stop();
      remoteChannels.stop();
      loopScheduler.stop();
      autoUpdater.stop();
      for (const client of wss.clients) {
        client.terminate();
      }
      for (const client of peerWss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => peerWss.close(() => resolve()));
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      db.close();
    },
  };
}
