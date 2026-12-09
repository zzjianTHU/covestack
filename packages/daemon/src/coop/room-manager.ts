import type { LocalWorkerNode } from '../workers/local-worker.js';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createRelayServer, type RelayServerHandle } from '@coveworker/relay';
import type {
  CoopApprovalRequest,
  CoopFileCollision,
  CoopGeniePermission,
  CoopPeerInfo,
  CoopRoomRole,
  CoopRoomState,
  CoopSharedEngineOffer,
  CoopTaskAssignment,
  Decision,
  EngineConfig,
  Goal,
  ProjectBoardSnapshot,
  ServerWsEvent,
} from '@coveworker/shared';
import WebSocket from 'ws';
import { resolveBinary } from '../adapters/base.js';
import { getCliAdapter, getEngineById, listEngines } from '../adapters/registry.js';
import {
  mapDecisionRow,
  mapGoalRow,
  mapIdeaRow,
  mapProjectRow,
  mapTaskRunRow,
  mapWorktreeRow,
  type DbHandle,
} from '../db/database.js';
import { createDecisionRecord, resolveDecisionRecord } from '../orchestrator/decisions.js';
import { listGoalDependencies } from '../orchestrator/dependencies.js';
import type { PmoOrchestrator } from '../orchestrator/pmo.js';
import { mergeWorktreeToLocal } from '../workers/worktree.js';
import {
  startZeroConfigPublicTunnel,
  type PublicRelayTunnelHandle,
} from './public-tunnel.js';
import {
  applyPatchToHostWorktree,
  cleanupSandbox,
  extractSandboxPatch,
  listSandboxTouchedFiles,
  packWorkspaceSnapshot,
  unpackToSandbox,
  type WorkspaceSnapshotArchive,
} from './snapshot.js';

interface TaskDispatchWirePayload {
  runId: string;
  goalId: string;
  sessionId: string;
  taskTitle: string;
  prompt: string;
  firstPrinciples: string;
  offerId: string;
  engineId: string;
  modelOverride?: string;
  requesterName: string;
  archive: WorkspaceSnapshotArchive;
}

interface TaskEventWirePayload {
  runId: string;
  goalId: string;
  sessionId: string;
  roleId: string;
  delta?: string;
  filesTouched?: string[];
  status?: 'pending_approval' | 'running';
}

interface TaskPatchBundleWirePayload {
  runId: string;
  goalId: string;
  sessionId: string;
  taskTitle: string;
  offerId: string;
  engineName: string;
  engineType: EngineConfig['type'];
  patchText: string;
  filesChanged: string[];
  finalText: string;
  inputTokens: number;
  outputTokens: number;
  error?: string;
}

function detectLanIp(): string {
  const nets = os.networkInterfaces();
  for (const addrs of Object.values(nets)) {
    for (const addr of addrs || []) {
      if (addr.internal || addr.family !== 'IPv4') continue;
      const octs = addr.address.split('.').map(Number);
      if (
        (octs[0] === 198 && (octs[1] === 18 || octs[1] === 19)) ||
        (octs[0] === 169 && octs[1] === 254)
      ) {
        continue;
      }
      return addr.address;
    }
  }
  return '127.0.0.1';
}

function normalizeWsUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (/^wss?:\/\//i.test(trimmed)) return trimmed;
  if (/^https:\/\//i.test(trimmed)) return `wss://${trimmed.slice('https://'.length)}`;
  if (/^http:\/\//i.test(trimmed)) return `ws://${trimmed.slice('http://'.length)}`;
  return `ws://${trimmed}`;
}

export class CoopRoomManager {
  private mode: CoopRoomRole = 'offline';
  private connected = false;
  private ws: WebSocket | null = null;
  private embeddedRelay: RelayServerHandle | null = null;
  private publicTunnel: PublicRelayTunnelHandle | null = null;
  private embeddedRelayUrl: string | null = null;
  private relayUrl: string | null = null;
  private roomCode: string | null = null;
  private hostSecret: string | null = null;
  private passcode = '';
  private projectId: string | null = null;
  private projectName: string | null = null;
  private selfPeerId: string | null = null;
  private selfName = os.userInfo().username || 'Developer';
  private hostName: string | null = null;
  private hostOnline = false;
  private peers: CoopPeerInfo[] = [];
  private localPermissions: Record<string, CoopGeniePermission> = {};
  private localDailyRunLimit = 80;
  private usageTimestampsByEngine = new Map<string, number[]>();
  private assignments = new Map<string, CoopTaskAssignment>();
  private pendingApprovals = new Map<
    string,
    {
      request: CoopApprovalRequest;
      resolve: (approved: boolean) => void;
    }
  >();
  private activeGuestAborts = new Map<string, AbortController>();
  private remoteBoardSnapshot: ProjectBoardSnapshot | null = null;
  private lastError: string | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private intentionalClose = false;

  constructor(
    private readonly opts: {
      localWorker: LocalWorkerNode;
      db: DbHandle;
      dataDir: string;
      worktreeRoot: string;
      snapshotRoot: string;
      pmo: PmoOrchestrator;
      broadcast: (event: ServerWsEvent) => void;
      notifyDecision?: (decision: Decision) => void;
    }
  ) {}

  private get sandboxRoot(): string {
    return path.join(this.opts.dataDir, 'sandboxes');
  }

  private recordEngineRun(engineId: string): void {
    const now = Date.now();
    const list = (this.usageTimestampsByEngine.get(engineId) || []).filter(
      (t) => now - t < 86_400_000
    );
    list.push(now);
    this.usageTimestampsByEngine.set(engineId, list);
  }

  private getRemainingRuns24h(engineId: string): number {
    const now = Date.now();
    const used = (this.usageTimestampsByEngine.get(engineId) || []).filter(
      (t) => now - t < 86_400_000
    ).length;
    return Math.max(0, this.localDailyRunLimit - used);
  }

  private buildLocalOffers(): CoopSharedEngineOffer[] {
    const engines = listEngines(this.opts.db);
    const offers: CoopSharedEngineOffer[] = [];
    for (const eng of engines) {
      if (eng.envVars?.COVE_PEER_AGENT === '1') continue;
      const perm = this.localPermissions[eng.id] || 'off';
      if (perm === 'off') continue;
      if (eng.healthStatus !== 'ok' && eng.type !== 'mock') continue;
      const isSubscriptionCli = eng.type !== 'api';
      const models =
        eng.availableModels && eng.availableModels.length > 0
          ? eng.availableModels
          : [eng.defaultModel || 'default'];
      offers.push({
        offerId: `${this.selfPeerId || 'local'}:${eng.id}`,
        peerId: this.selfPeerId || 'local',
        peerName: this.selfName,
        engineId: eng.id,
        engineName: eng.name,
        engineType: eng.type,
        isSubscriptionCli,
        defaultModel: eng.defaultModel || models[0] || 'default',
        availableModels: models,
        permission: perm,
        dailyRunLimit: this.localDailyRunLimit,
        remainingRuns24h: this.getRemainingRuns24h(eng.id),
      });
    }
    return offers;
  }

  private computeCollisions(): CoopFileCollision[] {
    const fileMap = new Map<string, { goalIds: Set<string>; owners: Set<string> }>();
    for (const a of this.assignments.values()) {
      if (a.status !== 'running' && a.status !== 'patch_ready') continue;
      for (const fp of a.filesTouched) {
        if (!fp) continue;
        let bucket = fileMap.get(fp);
        if (!bucket) {
          bucket = { goalIds: new Set(), owners: new Set() };
          fileMap.set(fp, bucket);
        }
        bucket.goalIds.add(a.goalId);
        bucket.owners.add(`${a.assigneeName} (${a.taskTitle})`);
      }
    }
    const collisions: CoopFileCollision[] = [];
    const now = Date.now();
    for (const [filePath, bucket] of fileMap.entries()) {
      if (bucket.goalIds.size >= 2) {
        collisions.push({
          filePath,
          goalIds: Array.from(bucket.goalIds),
          owners: Array.from(bucket.owners),
          detectedAt: now,
        });
      }
    }
    return collisions;
  }

  public getState(): CoopRoomState {
    return {
      mode: this.mode,
      connected: this.connected,
      roomCode: this.roomCode,
      relayUrl: this.relayUrl,
      embeddedRelayUrl: this.embeddedRelayUrl,
      projectId: this.projectId,
      projectName: this.projectName,
      selfPeerId: this.selfPeerId,
      selfName: this.selfName,
      hostName: this.hostName,
      hostOnline: this.hostOnline,
      peers: this.peers,
      localPermissions: { ...this.localPermissions },
      localDailyRunLimit: this.localDailyRunLimit,
      assignments: Array.from(this.assignments.values()).sort(
        (a, b) => b.updatedAt - a.updatedAt
      ),
      collisions: this.computeCollisions(),
      pendingApprovals: Array.from(this.pendingApprovals.values()).map((x) => x.request),
      remoteBoardSnapshot: this.mode === 'peer' ? this.remoteBoardSnapshot : null,
      lastError: this.lastError,
    };
  }

  private emitState(): void {
    this.opts.broadcast({
      type: 'coop:state',
      payload: { state: this.getState() },
    });
  }

  private buildHostBoardSnapshot(projectId: string): ProjectBoardSnapshot | null {
    const projRow = this.opts.db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(projectId) as Record<string, unknown> | undefined;
    if (!projRow) return null;
    const project = mapProjectRow(projRow);
    const goals = (
      this.opts.db
        .prepare('SELECT * FROM goals WHERE project_id = ? ORDER BY sort_order ASC, created_at ASC')
        .all(projectId) as Record<string, unknown>[]
    ).map(mapGoalRow);
    const ideas = (
      this.opts.db
        .prepare('SELECT * FROM ideas WHERE project_id = ? ORDER BY created_at DESC')
        .all(projectId) as Record<string, unknown>[]
    ).map(mapIdeaRow);
    const decisions = (
      this.opts.db
        .prepare('SELECT * FROM decisions WHERE project_id = ? ORDER BY created_at DESC')
        .all(projectId) as Record<string, unknown>[]
    ).map(mapDecisionRow);
    const worktrees = (
      this.opts.db
        .prepare("SELECT * FROM worktrees WHERE project_id = ? AND status = 'active'")
        .all(projectId) as Record<string, unknown>[]
    )
      .map(mapWorktreeRow)
      .map((w) => ({ ...w, path: '', snapshotPath: null }));
    const activeRuns = (
      this.opts.db
        .prepare(
          "SELECT * FROM task_runs WHERE project_id = ? AND status IN ('queued', 'running', 'stalled')"
        )
        .all(projectId) as Record<string, unknown>[]
    ).map(mapTaskRunRow);
    return {
      project: { ...project, repoPath: '' },
      goals,
      dependencies: listGoalDependencies(this.opts.db, projectId),
      ideas,
      decisions,
      worktrees,
      activeRuns,
    };
  }

  public syncLocalOffersIfConnected(): void {
    if (!this.connected) return;
    this.sendWs({
      type: 'peer:update_offers',
      offers: this.buildLocalOffers(),
    });
    this.emitState();
  }

  public broadcastBoardToRoomIfHost(projectId?: string): void {
    if (this.mode !== 'host' || !this.connected || !this.projectId) return;
    if (projectId && projectId !== this.projectId) return;
    const snapshot = this.buildHostBoardSnapshot(this.projectId);
    if (!snapshot) return;
    this.sendWs({
      type: 'relay:send',
      to: '*',
      event: 'board:snapshot',
      payload: {
        snapshot,
        assignments: Array.from(this.assignments.values()),
      },
    });
  }

  private sendWs(payload: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  public async hostRoom(input: {
    projectId: string;
    hostName: string;
    relayUrl?: string;
    enablePublicTunnel?: boolean;
    passcode?: string;
    roomCode?: string;
  }): Promise<CoopRoomState> {
    await this.leaveRoom(false);

    const projRow = this.opts.db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(input.projectId) as Record<string, unknown> | undefined;
    if (!projRow) {
      throw new Error('未找到要开启联机的项目组');
    }
    const project = mapProjectRow(projRow);

    let targetRelayUrl =
      (input.relayUrl || '').trim() || (process.env.COVE_DEFAULT_RELAY_URL || '').trim();
    if (!targetRelayUrl) {
      this.embeddedRelay = createRelayServer({ host: '0.0.0.0', port: 0 });
      const port = await this.embeddedRelay.listen(0, '0.0.0.0');
      const lanIp = detectLanIp();
      this.embeddedRelayUrl = `ws://${lanIp}:${port}`;
      if (input.enablePublicTunnel) {
        this.publicTunnel = await startZeroConfigPublicTunnel({
          dataDir: this.opts.dataDir,
          localPort: port,
        });
        this.embeddedRelayUrl = this.publicTunnel.publicWsUrl;
      }
      targetRelayUrl = `ws://127.0.0.1:${port}`;
    } else {
      targetRelayUrl = normalizeWsUrl(targetRelayUrl);
      this.embeddedRelayUrl = null;
    }

    this.mode = 'host';
    this.projectId = project.id;
    this.projectName = project.name;
    this.selfName = input.hostName.trim() || 'Host';
    this.hostName = this.selfName;
    this.relayUrl = this.embeddedRelayUrl || targetRelayUrl;
    this.passcode = input.passcode?.trim() || '';
    this.roomCode = input.roomCode?.trim().toUpperCase() || null;
    this.hostSecret = null;
    this.intentionalClose = false;
    this.lastError = null;

    await this.openRelayConnection(targetRelayUrl, true);
    this.broadcastBoardToRoomIfHost(project.id);
    return this.getState();
  }

  public async joinRoom(input: {
    roomCode: string;
    peerName: string;
    relayUrl: string;
    passcode?: string;
    permissions?: Record<string, CoopGeniePermission>;
    dailyRunLimit?: number;
  }): Promise<CoopRoomState> {
    await this.leaveRoom(false);

    if (input.permissions) {
      this.localPermissions = { ...input.permissions };
    }
    if (input.dailyRunLimit) {
      this.localDailyRunLimit = input.dailyRunLimit;
    }

    const wsUrl = normalizeWsUrl(input.relayUrl);
    this.mode = 'peer';
    this.roomCode = input.roomCode.trim().toUpperCase();
    this.selfName = input.peerName.trim() || '协作成员';
    this.relayUrl = wsUrl;
    this.embeddedRelayUrl = null;
    this.passcode = input.passcode?.trim() || '';
    this.intentionalClose = false;
    this.lastError = null;

    await this.openRelayConnection(wsUrl, true);
    return this.getState();
  }

  private openRelayConnection(connectUrl: string, failFast: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(connectUrl);
      this.ws = ws;

      const finishOk = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      const finishErr = (err: Error) => {
        if (!settled) {
          settled = true;
          if (failFast) reject(err);
          else resolve();
        }
      };

      ws.once('open', () => {
        if (this.mode === 'host') {
          this.sendWs({
            type: 'host:create',
            roomCode: this.roomCode ?? undefined,
            hostSecret: this.hostSecret ?? undefined,
            hostName: this.selfName,
            passcode: this.passcode || undefined,
            projectId: this.projectId,
            projectName: this.projectName,
            offers: this.buildLocalOffers(),
          });
        } else if (this.mode === 'peer') {
          this.sendWs({
            type: 'peer:join',
            roomCode: this.roomCode,
            peerId: this.selfPeerId ?? undefined,
            peerName: this.selfName,
            passcode: this.passcode || undefined,
            offers: this.buildLocalOffers(),
          });
        }
      });

      ws.on('message', (buf) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
        } catch {
          return;
        }
        const mType = String(msg.type || '');

        if (mType === 'host:created') {
          this.connected = true;
          this.hostOnline = true;
          this.roomCode = String(msg.roomCode);
          this.hostSecret = String(msg.hostSecret);
          this.selfPeerId = String(msg.peerId);
          this.peers = Array.isArray(msg.peers) ? (msg.peers as CoopPeerInfo[]) : [];
          // Re-send offers with finalized selfPeerId
          this.sendWs({ type: 'peer:update_offers', offers: this.buildLocalOffers() });
          this.emitState();
          finishOk();
          return;
        }

        if (mType === 'peer:joined') {
          this.connected = true;
          this.roomCode = String(msg.roomCode);
          this.selfPeerId = String(msg.peerId);
          this.projectId = String(msg.projectId || '');
          this.projectName = String(msg.projectName || '联机项目');
          this.hostName = String(msg.hostName || '房主');
          this.hostOnline = Boolean(msg.hostOnline);
          this.peers = Array.isArray(msg.peers) ? (msg.peers as CoopPeerInfo[]) : [];
          this.sendWs({ type: 'peer:update_offers', offers: this.buildLocalOffers() });
          // Ask host for latest board snapshot
          this.sendWs({ type: 'relay:send', to: 'host', event: 'board:request_snapshot', payload: {} });
          this.emitState();
          finishOk();
          return;
        }

        if (mType === 'room:peers') {
          this.hostOnline = Boolean(msg.hostOnline);
          this.hostName = String(msg.hostName || this.hostName || '房主');
          this.projectName = String(msg.projectName || this.projectName || '联机项目');
          this.peers = Array.isArray(msg.peers) ? (msg.peers as CoopPeerInfo[]) : [];

          // Mark running tasks on offline peers as node_offline
          if (this.mode === 'host') {
            const onlineSet = new Set(this.peers.filter((p) => p.online).map((p) => p.peerId));
            for (const a of this.assignments.values()) {
              if (
                (a.status === 'running' || a.status === 'pending_approval') &&
                !onlineSet.has(a.assigneePeerId)
              ) {
                a.status = 'node_offline';
                a.updatedAt = Date.now();
              }
            }
          }
          this.emitState();
          return;
        }

        if (mType === 'room:closed') {
          this.lastError = String(msg.reason || '房间已关闭');
          void this.leaveRoom(false);
          return;
        }

        if (mType === 'host:promoted') {
          this.mode = 'host';
          this.hostSecret = String(msg.hostSecret);
          this.hostName = this.selfName;
          this.hostOnline = true;
          this.emitState();
          return;
        }

        if (mType === 'relay:error') {
          const errText = String(msg.message || '联机中继错误');
          this.lastError = errText;
          this.emitState();
          finishErr(new Error(errText));
          return;
        }

        if (mType === 'relay:event') {
          const fromPeerId = String(msg.fromPeerId || '');
          const fromPeerName = String(msg.fromPeerName || '协作成员');
          const event = String(msg.event || '');
          const payload = (msg.payload || {}) as Record<string, unknown>;
          void this.handleRelayEvent(fromPeerId, fromPeerName, event, payload);
        }
      });

      ws.on('error', (err) => {
        this.lastError = err.message;
        finishErr(err);
      });

      ws.on('close', () => {
        if (this.ws === ws) {
          this.connected = false;
          this.ws = null;
          this.emitState();
          if (!this.intentionalClose && this.mode !== 'offline') {
            const target = this.embeddedRelay ? this.embeddedRelay.url() : connectUrl;
            this.reconnectTimer = setTimeout(() => {
              void this.openRelayConnection(target, false);
            }, 2000);
            this.reconnectTimer.unref?.();
          }
        }
      });
    });
  }

  public async updatePermissions(input: {
    permissions: Record<string, CoopGeniePermission>;
    dailyRunLimit?: number;
  }): Promise<CoopRoomState> {
    this.localPermissions = {
      ...this.localPermissions,
      ...input.permissions,
    };
    if (input.dailyRunLimit !== undefined) {
      this.localDailyRunLimit = input.dailyRunLimit;
    }
    if (this.connected) {
      this.sendWs({
        type: 'peer:update_offers',
        offers: this.buildLocalOffers(),
      });
    }
    this.emitState();
    return this.getState();
  }

  public respondApproval(requestId: string, approved: boolean): CoopRoomState {
    const entry = this.pendingApprovals.get(requestId);
    if (!entry) {
      throw new Error('该唤起审批请求不存在或已过期');
    }
    this.pendingApprovals.delete(requestId);
    entry.resolve(approved);
    this.emitState();
    return this.getState();
  }

  public async dispatchTaskToPeer(input: {
    projectId: string;
    goalId?: string;
    title?: string;
    prompt: string;
    targetPeerId: string;
    offerId: string;
    modelOverride?: string;
  }): Promise<{ goal: Goal; assignment: CoopTaskAssignment }> {
    if (this.mode !== 'host' || !this.connected) {
      throw new Error('当前不是在线房主，无法向联机成员派发任务');
    }
    const targetPeer = this.peers.find((p) => p.peerId === input.targetPeerId && p.online);
    if (!targetPeer) {
      throw new Error('目标成员当前不在线');
    }
    const offer = targetPeer.offers.find((o) => o.offerId === input.offerId);
    if (!offer || offer.permission === 'off') {
      throw new Error('目标成员未开放该订阅或 API 引擎');
    }

    const projRow = this.opts.db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(input.projectId) as Record<string, unknown> | undefined;
    if (!projRow) {
      throw new Error('未找到当前项目');
    }
    const project = mapProjectRow(projRow);

    const now = Date.now();
    let goal: Goal;
    if (input.goalId) {
      const existingGoalRow = this.opts.db
        .prepare('SELECT * FROM goals WHERE id = ? AND project_id = ?')
        .get(input.goalId, project.id) as Record<string, unknown> | undefined;
      if (!existingGoalRow) {
        throw new Error('未找到对应的任务卡');
      }
      const existingLock = this.assignments.get(input.goalId);
      if (existingLock && existingLock.status === 'running') {
        throw new Error(`该任务正由 ${existingLock.assigneeName} 执行中，已阻止重复改写`);
      }
      this.opts.db
        .prepare(
          "UPDATE goals SET status = 'developing', runtime_health = 'active', last_heartbeat_at = ?, updated_at = ? WHERE id = ?"
        )
        .run(now, now, input.goalId);
      goal = mapGoalRow(
        this.opts.db.prepare('SELECT * FROM goals WHERE id = ?').get(input.goalId) as Record<
          string,
          unknown
        >
      );
    } else {
      const goalId = `goal-${randomUUID().slice(0, 8)}`;
      const title =
        (input.title || '').trim() ||
        input.prompt.replace(/\s+/g, ' ').trim().slice(0, 48) ||
        '联机协作任务';
      this.opts.db
        .prepare(
          `INSERT INTO goals (
            id, project_id, title, description, horizon, status, track,
            acceptance_mode, runtime_health, last_heartbeat_at, priority, sort_order, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'near', 'developing', 'main', 'human', 'active', ?, 2, 0, ?, ?)`
        )
        .run(goalId, project.id, title, input.prompt, now, now, now);
      goal = mapGoalRow(
        this.opts.db.prepare('SELECT * FROM goals WHERE id = ?').get(goalId) as Record<
          string,
          unknown
        >
      );
    }

    const archive = await packWorkspaceSnapshot(project.repoPath);
    const runId = `coop-run-${randomUUID().slice(0, 8)}`;
    const assignment: CoopTaskAssignment = {
      goalId: goal.id,
      taskTitle: goal.title,
      assigneePeerId: targetPeer.peerId,
      assigneeName: targetPeer.name,
      offerId: offer.offerId,
      engineName: offer.engineName,
      engineType: offer.engineType,
      status: offer.permission === 'ask' ? 'pending_approval' : 'running',
      filesTouched: [],
      updatedAt: now,
    };
    this.assignments.set(goal.id, assignment);

    const wirePayload: TaskDispatchWirePayload = {
      runId,
      goalId: goal.id,
      sessionId: `coop-sess-${goal.id}`,
      taskTitle: goal.title,
      prompt: input.prompt,
      firstPrinciples: project.firstPrinciples || '',
      offerId: offer.offerId,
      engineId: offer.engineId,
      modelOverride: input.modelOverride,
      requesterName: this.selfName,
      archive,
    };

    this.sendWs({
      type: 'relay:send',
      to: targetPeer.peerId,
      event: 'task:dispatch',
      payload: wirePayload,
    });

    this.opts.broadcast({
      type: 'board:updated',
      payload: { projectId: project.id, goal },
    });
    this.broadcastBoardToRoomIfHost(project.id);
    this.emitState();

    return { goal, assignment };
  }

  public async claimGoalAsPeer(input: {
    goalId: string;
    engineId: string;
    prompt?: string;
    modelOverride?: string;
  }): Promise<{ ok: true }> {
    if (this.mode !== 'peer' || !this.connected) {
      throw new Error('仅联机成员可在共享看板认领任务');
    }
    const engine = getEngineById(this.opts.db, input.engineId);
    if (!engine) {
      throw new Error('未找到你选择的本机引擎');
    }
    // Ensure this engine is at least enabled for self-claimed task execution
    if (!this.localPermissions[engine.id] || this.localPermissions[engine.id] === 'off') {
      this.localPermissions[engine.id] = 'auto';
      this.sendWs({
        type: 'peer:update_offers',
        offers: this.buildLocalOffers(),
      });
    }

    this.sendWs({
      type: 'relay:send',
      to: 'host',
      event: 'task:claim_request',
      payload: {
        goalId: input.goalId,
        engineId: engine.id,
        offerId: `${this.selfPeerId}:${engine.id}`,
        prompt: input.prompt,
        modelOverride: input.modelOverride,
      },
    });
    return { ok: true };
  }

  public async mergeAssignmentWorktree(goalId: string): Promise<{
    mergedBranch: string;
    targetBranch: string;
    commitSha: string;
  }> {
    if (!this.projectId) {
      throw new Error('当前无关联项目');
    }
    const assignment = this.assignments.get(goalId);
    const goalRow = this.opts.db
      .prepare('SELECT * FROM goals WHERE id = ?')
      .get(goalId) as Record<string, unknown> | undefined;
    if (!goalRow) {
      throw new Error('未找到该联机任务');
    }
    const goal = mapGoalRow(goalRow);
    const wtId = assignment?.worktreeId || goal.worktreeId;
    if (!wtId) {
      throw new Error('该任务尚无待合并的隔离 Worktree');
    }

    const projRow = this.opts.db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(goal.projectId) as Record<string, unknown>;
    const project = mapProjectRow(projRow);

    const merged = await this.opts.pmo.getWriteLock().withLock(`git-wt:${project.id}`, () =>
      mergeWorktreeToLocal({
        db: this.opts.db,
        snapshotRoot: this.opts.snapshotRoot,
        worktreeId: wtId,
        repoPath: project.repoPath,
        commitMessage: `Merge coop task "${goal.title}" (${assignment?.assigneeName || 'peer'})`,
      })
    );

    const now = Date.now();
    this.opts.db
      .prepare("UPDATE goals SET status = 'done', runtime_health = 'idle', updated_at = ? WHERE id = ?")
      .run(now, goal.id);

    if (assignment?.decisionId) {
      resolveDecisionRecord(this.opts.db, this.opts.broadcast, assignment.decisionId, {
        status: 'approved',
        resolvedOptionId: 'merge_main',
        resolutionNote: `已由主机 PMO 审核并合并至 ${merged.targetBranch} (${merged.commitSha})`,
      });
    }

    if (assignment) {
      assignment.status = 'merged';
      assignment.updatedAt = now;
    }

    this.opts.pmo.notifyPrimaryPmo(
      project.id,
      `✅ 主机 PMO 已审核并合入联机任务「${goal.title}」（由 ${assignment?.assigneeName || '队友'} 的 ${assignment?.engineName || 'Agent'} 执行，Commit \`${merged.commitSha}\`）`,
      { goalId: goal.id, worktreeId: wtId, event: 'coop_merged' }
    );

    this.opts.broadcast({ type: 'board:updated', payload: { projectId: project.id } });
    this.broadcastBoardToRoomIfHost(project.id);
    this.emitState();
    return {
      mergedBranch: merged.mergedBranch,
      targetBranch: merged.targetBranch,
      commitSha: merged.commitSha,
    };
  }

  public handoffHost(targetPeerId: string): CoopRoomState {
    if (this.mode !== 'host' || !this.connected || !this.projectId) {
      throw new Error('仅在线房主可移交主控权');
    }
    const snapshot = this.buildHostBoardSnapshot(this.projectId);
    this.sendWs({
      type: 'host:promote',
      targetPeerId,
      snapshot,
    });
    this.mode = 'peer';
    this.hostSecret = null;
    this.remoteBoardSnapshot = snapshot;
    this.emitState();
    return this.getState();
  }

  private async handleRelayEvent(
    fromPeerId: string,
    fromPeerName: string,
    event: string,
    payload: Record<string, unknown>
  ): Promise<void> {
    if (this.mode === 'host') {
      if (event === 'board:request_snapshot') {
        if (!this.projectId) return;
        const snapshot = this.buildHostBoardSnapshot(this.projectId);
        if (!snapshot) return;
        this.sendWs({
          type: 'relay:send',
          to: fromPeerId,
          event: 'board:snapshot',
          payload: {
            snapshot,
            assignments: Array.from(this.assignments.values()),
          },
        });
        return;
      }

      if (event === 'task:claim_request' && this.projectId) {
        const goalId = String(payload.goalId || '');
        const offerId = String(payload.offerId || '');
        const goalRow = this.opts.db
          .prepare('SELECT * FROM goals WHERE id = ? AND project_id = ?')
          .get(goalId, this.projectId) as Record<string, unknown> | undefined;
        if (!goalRow) return;
        const goal = mapGoalRow(goalRow);
        const prompt =
          String(payload.prompt || '').trim() ||
          `请完成任务「${goal.title}」：\n${goal.description || goal.title}`;
        try {
          await this.dispatchTaskToPeer({
            projectId: this.projectId,
            goalId: goal.id,
            prompt,
            targetPeerId: fromPeerId,
            offerId,
            modelOverride:
              typeof payload.modelOverride === 'string' ? payload.modelOverride : undefined,
          });
        } catch (err) {
          this.lastError = err instanceof Error ? err.message : '派发认领任务失败';
          this.emitState();
        }
        return;
      }

      if (event === 'task:event') {
        const ev = payload as unknown as TaskEventWirePayload;
        const assignment = this.assignments.get(ev.goalId);
        if (assignment) {
          if (ev.status) assignment.status = ev.status;
          if (Array.isArray(ev.filesTouched)) {
            assignment.filesTouched = ev.filesTouched;
          }
          assignment.updatedAt = Date.now();
        }
        if (this.projectId) {
          this.opts.db
            .prepare('UPDATE goals SET last_heartbeat_at = ?, updated_at = ? WHERE id = ?')
            .run(Date.now(), Date.now(), ev.goalId);
        }
        if (ev.delta) {
          this.opts.broadcast({
            type: 'run:delta',
            payload: {
              runId: ev.runId,
              sessionId: ev.sessionId,
              goalId: ev.goalId,
              roleId: ev.roleId || 'role-backend',
              delta: ev.delta,
            },
          });
        }
        this.broadcastBoardToRoomIfHost();
        this.emitState();
        return;
      }

      if (event === 'task:patch_bundle' && this.projectId) {
        await this.receiveCompletedPatchBundle(
          fromPeerId,
          fromPeerName,
          payload as unknown as TaskPatchBundleWirePayload
        );
        return;
      }
    }

    if (this.mode === 'peer') {
      if (event === 'board:snapshot') {
        if (payload.snapshot) {
          this.remoteBoardSnapshot = payload.snapshot as ProjectBoardSnapshot;
        }
        if (Array.isArray(payload.assignments)) {
          this.assignments.clear();
          for (const item of payload.assignments as CoopTaskAssignment[]) {
            this.assignments.set(item.goalId, item);
          }
        }
        this.emitState();
        return;
      }

      if (event === 'task:dispatch') {
        void this.executeIncomingGuestTask(
          fromPeerId,
          payload as unknown as TaskDispatchWirePayload
        );
      }
    }
  }

  private async executeIncomingGuestTask(
    hostPeerId: string,
    spec: TaskDispatchWirePayload
  ): Promise<void> {
    const engine = getEngineById(this.opts.db, spec.engineId);
    const perm = this.localPermissions[spec.engineId] || 'off';

    const failBack = (errMsg: string) => {
      const bundle: TaskPatchBundleWirePayload = {
        runId: spec.runId,
        goalId: spec.goalId,
        sessionId: spec.sessionId,
        taskTitle: spec.taskTitle,
        offerId: spec.offerId,
        engineName: engine?.name || spec.engineId,
        engineType: engine?.type || 'claude',
        patchText: '',
        filesChanged: [],
        finalText: '',
        inputTokens: 0,
        outputTokens: 0,
        error: errMsg,
      };
      this.sendWs({
        type: 'relay:send',
        to: 'host',
        event: 'task:patch_bundle',
        payload: bundle,
      });
    };

    if (!engine || perm === 'off') {
      failBack('目标节点未开放该引擎执行权限');
      return;
    }

    if (this.getRemainingRuns24h(engine.id) <= 0) {
      failBack(`已达该节点设定的 24 小时共享上限 (${this.localDailyRunLimit} 次)`);
      return;
    }

    if (perm === 'ask') {
      const requestId = `apr-${randomUUID().slice(0, 8)}`;
      const approvalReq: CoopApprovalRequest = {
        requestId,
        roomCode: this.roomCode || '',
        requesterName: spec.requesterName,
        goalId: spec.goalId,
        taskTitle: spec.taskTitle,
        promptPreview: spec.prompt.slice(0, 220),
        offerId: spec.offerId,
        engineId: engine.id,
        engineName: engine.name,
        createdAt: Date.now(),
      };
      this.opts.broadcast({
        type: 'coop:approval_request',
        payload: { request: approvalReq },
      });
      const approved = await new Promise<boolean>((resolve) => {
        this.pendingApprovals.set(requestId, { request: approvalReq, resolve });
        this.emitState();
      });
      if (!approved) {
        failBack(`${this.selfName} 拒绝了本次远程算力调用`);
        return;
      }
    }

    this.recordEngineRun(engine.id);
    this.sendWs({
      type: 'peer:update_offers',
      offers: this.buildLocalOffers(),
    });
    this.sendWs({
      type: 'relay:send',
      to: hostPeerId,
      event: 'task:event',
      payload: {
        runId: spec.runId,
        goalId: spec.goalId,
        sessionId: spec.sessionId,
        roleId: 'role-backend',
        status: 'running',
      } satisfies TaskEventWirePayload,
    });

    const handle = await unpackToSandbox({
      sandboxRoot: this.sandboxRoot,
      runId: spec.runId,
      archive: spec.archive,
    });
    const abortController = new AbortController();
    this.activeGuestAborts.set(spec.runId, abortController);

    let inputTokens = 0;
    let outputTokens = 0;

    try {
      const principlesContract = spec.firstPrinciples.trim()
        ? `【主机 PMO 第一性原理与项目约束（必须严格遵守，严禁越界）】\n${spec.firstPrinciples.trim()}`
        : '';
      const systemPrompt = [
        '你正在隔离任务沙箱内完成协作工单。只修改与当前任务直接相关的文件，保持代码干净且不破坏无关模块。',
        principlesContract,
      ]
        .filter(Boolean)
        .join('\n\n');

      // Use native `--restricted` sandbox flag for genuine Claude subscription CLI
      const isGenuineClaudeCli =
        engine.type === 'claude' &&
        path.basename(engine.binaryPath || 'claude') === 'claude' &&
        engine.envVars?.COVE_SKIP_RESTRICTED_FLAG !== '1';

      const finalText = await this.opts.localWorker.runGuestAdapter({
        engine,
        cwd: handle.sandboxDir,
        prompt: spec.prompt,
        systemPrompt,
        model: spec.modelOverride || engine.defaultModel,
        effort: engine.defaultEffort || 'medium',
        permission: 'worktree_write',
        permissionPreset: 'auto',
        extraCliFlags: isGenuineClaudeCli
          ? ['--restricted', '--exclude-dynamic-system-prompt-sections']
          : undefined,
        abortSignal: abortController.signal,
        onEvent: (ev) => {
          if (ev.type === 'usage') {
            inputTokens += ev.inputTokens || 0;
            outputTokens += ev.outputTokens || 0;
          } else if (ev.type === 'text_delta') {
            this.sendWs({
              type: 'relay:send',
              to: 'host',
              event: 'task:event',
              payload: {
                runId: spec.runId,
                goalId: spec.goalId,
                sessionId: spec.sessionId,
                roleId: 'role-backend',
                delta: ev.delta,
              } satisfies TaskEventWirePayload,
            });
          } else if (ev.type === 'trace_step' && ev.kind === 'tool') {
            void listSandboxTouchedFiles(handle.sandboxDir).then((touched) => {
              if (touched.length > 0) {
                this.sendWs({
                  type: 'relay:send',
                  to: 'host',
                  event: 'task:event',
                  payload: {
                    runId: spec.runId,
                    goalId: spec.goalId,
                    sessionId: spec.sessionId,
                    roleId: 'role-backend',
                    filesTouched: touched,
                  } satisfies TaskEventWirePayload,
                });
              }
            });
          }
        },
      });

      const extracted = await extractSandboxPatch(handle.sandboxDir);
      const bundle: TaskPatchBundleWirePayload = {
        runId: spec.runId,
        goalId: spec.goalId,
        sessionId: spec.sessionId,
        taskTitle: spec.taskTitle,
        offerId: spec.offerId,
        engineName: engine.name,
        engineType: engine.type,
        patchText: extracted.patchText,
        filesChanged: extracted.filesChanged,
        finalText,
        inputTokens,
        outputTokens,
      };

      this.sendWs({
        type: 'relay:send',
        to: 'host',
        event: 'task:patch_bundle',
        payload: bundle,
      });
    } catch (err) {
      failBack(err instanceof Error ? err.message : '远端引擎执行失败');
    } finally {
      this.activeGuestAborts.delete(spec.runId);
      const claudeBin =
        engine.type === 'claude'
          ? resolveBinary(engine.binaryPath || 'claude', engine.envVars)
          : null;
      await cleanupSandbox({
        handle,
        engineType: engine.type,
        claudeBinary: claudeBin,
      });
    }
  }

  private async receiveCompletedPatchBundle(
    fromPeerId: string,
    fromPeerName: string,
    bundle: TaskPatchBundleWirePayload
  ): Promise<void> {
    if (!this.projectId) return;
    const projRow = this.opts.db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(this.projectId) as Record<string, unknown> | undefined;
    if (!projRow) return;
    const project = mapProjectRow(projRow);

    const now = Date.now();
    const assignment =
      this.assignments.get(bundle.goalId) ||
      ({
        goalId: bundle.goalId,
        taskTitle: bundle.taskTitle,
        assigneePeerId: fromPeerId,
        assigneeName: fromPeerName,
        offerId: bundle.offerId,
        engineName: bundle.engineName,
        engineType: bundle.engineType,
        status: 'running',
        filesTouched: [],
        updatedAt: now,
      } satisfies CoopTaskAssignment);

    if (bundle.error) {
      assignment.status = 'failed';
      assignment.error = bundle.error;
      assignment.updatedAt = now;
      this.assignments.set(bundle.goalId, assignment);

      this.opts.db
        .prepare("UPDATE goals SET runtime_health = 'stalled', updated_at = ? WHERE id = ?")
        .run(now, bundle.goalId);
      this.opts.pmo.notifyPrimaryPmo(
        project.id,
        `⚠️ 联机任务「${bundle.taskTitle}」（${fromPeerName} · ${bundle.engineName}）执行未完成：${bundle.error}`,
        { goalId: bundle.goalId, event: 'coop_failed' }
      );
      this.opts.broadcast({ type: 'board:updated', payload: { projectId: project.id } });
      this.broadcastBoardToRoomIfHost(project.id);
      this.emitState();
      return;
    }

    if (!bundle.patchText.trim()) {
      // Pure analysis / read-only response without file edits
      assignment.status = 'merged';
      assignment.summary = bundle.finalText.slice(0, 500);
      assignment.updatedAt = now;
      this.assignments.set(bundle.goalId, assignment);

      this.opts.db
        .prepare("UPDATE goals SET status = 'done', runtime_health = 'idle', updated_at = ? WHERE id = ?")
        .run(now, bundle.goalId);
      this.opts.pmo.notifyPrimaryPmo(
        project.id,
        `💬 联机成员 **${fromPeerName}**（\`${bundle.engineName}\`）完成了任务「${bundle.taskTitle}」（无代码文件改动）：\n\n${bundle.finalText}`,
        { goalId: bundle.goalId, event: 'coop_completed_no_diff' }
      );
      this.opts.broadcast({ type: 'board:updated', payload: { projectId: project.id } });
      this.broadcastBoardToRoomIfHost(project.id);
      this.emitState();
      return;
    }

    // Apply patch strictly into an isolated Host Git Worktree (NEVER mutating Host main checkout!)
    const { worktree, diff } = await applyPatchToHostWorktree({
      db: this.opts.db,
      worktreeRoot: this.opts.worktreeRoot,
      projectId: project.id,
      repoPath: project.repoPath,
      goalId: bundle.goalId,
      assigneeName: fromPeerName,
      patchText: bundle.patchText,
    });

    const collisions = this.computeCollisions().filter((c) => c.goalIds.includes(bundle.goalId));
    const collisionNote =
      collisions.length > 0
        ? `\n⚠️ 注意：检测到与并行任务重叠修改文件：${collisions.map((c) => c.filePath).join(', ')}，请仔细核对 Diff。`
        : '';

    const adviceNote =
      collisions.length > 0
        ? '建议：存在并行文件重叠，请先在右侧审阅栏核查 Diff 后再合并。'
        : '建议：补丁已干净落入本机隔离 Worktree，主工作区未受污染，可审阅 Diff 后一键合并至主分支。';

    const decision = createDecisionRecord(
      this.opts.db,
      this.opts.broadcast,
      {
        projectId: project.id,
        goalId: bundle.goalId,
        title: `PMO 合并审核：${bundle.taskTitle}（${fromPeerName} · ${bundle.engineName}）`,
        summary: `联机节点 **${fromPeerName}** 使用 \`${bundle.engineName}\` 在隔离沙箱完成了该任务（共变更 ${bundle.filesChanged.length} 个文件：${bundle.filesChanged.slice(0, 6).join(', ')}）。${collisionNote}\n${adviceNote}\n\n执行摘要：${(bundle.finalText || '已完成代码修改').slice(0, 360)}`,
        recommendation: collisions.length > 0 ? 'keep_worktree' : 'merge_main',
        riskType: collisions.length > 0 ? 'high_risk_guard' : 'normal',
        diffPreview: diff.diffText.slice(0, 12_000),
        options: [
          {
            id: 'merge_main',
            label: '审核通过并合并到主分支',
            consequence: `将隔离分支 ${worktree.branchName} 合并回本机当前分支并清理临时工作树`,
          },
          {
            id: 'keep_worktree',
            label: '暂不合并，保留在审阅工作树',
            consequence: '保留隔离分支供后续手工比对或继续修改',
          },
        ],
      },
      this.opts.notifyDecision
    );

    this.opts.db
      .prepare(
        "UPDATE goals SET status = 'needs_decision', runtime_health = 'idle', worktree_id = ?, updated_at = ? WHERE id = ?"
      )
      .run(worktree.id, now, bundle.goalId);

    assignment.status = 'patch_ready';
    assignment.worktreeId = worktree.id;
    assignment.decisionId = decision.id;
    assignment.filesTouched = bundle.filesChanged;
    assignment.summary = bundle.finalText.slice(0, 400);
    assignment.updatedAt = now;
    this.assignments.set(bundle.goalId, assignment);

    this.opts.pmo.notifyPrimaryPmo(
      project.id,
      `📦 联机任务「${bundle.taskTitle}」补丁已回传并落入隔离分支 \`${worktree.branchName}\`（执行者：**${fromPeerName}** · \`${bundle.engineName}\`，变更 ${bundle.filesChanged.length} 个文件）。请由主机 PMO 审核 Diff 后确认合并。`,
      {
        goalId: bundle.goalId,
        worktreeId: worktree.id,
        decisionId: decision.id,
        event: 'coop_patch_ready',
      }
    );

    this.opts.broadcast({ type: 'board:updated', payload: { projectId: project.id } });
    this.broadcastBoardToRoomIfHost(project.id);
    this.emitState();
  }

  public async leaveRoom(broadcastUpdate = true): Promise<CoopRoomState> {
    this.intentionalClose = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const ctrl of this.activeGuestAborts.values()) {
      ctrl.abort();
    }
    this.activeGuestAborts.clear();
    for (const pending of this.pendingApprovals.values()) {
      pending.resolve(false);
    }
    this.pendingApprovals.clear();

    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.mode === 'host') {
      try {
        this.ws.send(JSON.stringify({ type: 'room:close' }));
      } catch {
        // ignore
      }
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    if (this.publicTunnel) {
      await this.publicTunnel.close();
      this.publicTunnel = null;
    }
    if (this.embeddedRelay) {
      await this.embeddedRelay.close();
      this.embeddedRelay = null;
    }

    this.mode = 'offline';
    this.connected = false;
    this.roomCode = null;
    this.hostSecret = null;
    this.relayUrl = null;
    this.embeddedRelayUrl = null;
    this.projectId = null;
    this.projectName = null;
    this.selfPeerId = null;
    this.hostName = null;
    this.hostOnline = false;
    this.peers = [];
    this.assignments.clear();
    this.remoteBoardSnapshot = null;

    if (broadcastUpdate) {
      this.emitState();
    }
    return this.getState();
  }
}
