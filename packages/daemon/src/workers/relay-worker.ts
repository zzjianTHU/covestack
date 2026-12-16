import { randomUUID } from 'node:crypto';
import type {
  EngineConfig,
  EngineType,
  PeerWorkerConnection,
  RemoteTrustTier,
  ServerWsEvent,
  SharedCliOffer,
  TraceStep,
  WorkerNodeInfo,
} from '@coveworker/shared';
import { WebSocket } from 'ws';
import { sanitizeEnginesForClient } from '../adapters/api-to-cli.js';
import { listEngines } from '../adapters/registry.js';
import type { DbHandle } from '../db/database.js';
import { RunTokens } from '../mcp/scope.js';
import {
  applyRemotePushToWorktree,
  cleanupRemoteDispatchRefs,
  handleGitInfoRefs,
  handleGitRpc,
  prepareLocalWorktreeForRemote,
} from '../relay/git-http.js';
import {
  buildPairingSignaturePayload,
  type NodeIdentity,
  signPayload,
} from '../relay/identity.js';
import {
  getAllowedRemoteMcpTools,
  getApprovalRequiredRemoteMcpTools,
  type HostToPeerFrame,
  type PeerToHostFrame,
  resolveEffectiveTrustTier,
} from '../relay/remote-protocol.js';
import { loadRelayConfigFromDb } from '../relay/bridge-client.js';
import { normalizeWsBaseUrl } from '../relay/transport.js';
import type { WorkerRegistry } from './registry.js';
import type {
  WorkerNode,
  WorkerTaskHooks,
  WorkerTaskResult,
  WorkerTaskSpec,
} from './types.js';
import type { PersistentWorktreeLeaseManager } from './write-lock.js';

interface ActiveRemoteJob {
  spec: WorkerTaskSpec;
  hooks: WorkerTaskHooks;
  steps: TraceStep[];
  inputTokens: number;
  outputTokens: number;
  externalSessionId?: string;
  repoDir: string;
  stagingRef: string;
  isReadOnly: boolean;
  leaseKey: string | null;
  expectedFencingToken: number | null;
  leaseAbortCleanup?: () => void;
  mcpToken: string;
  resolve: (result: WorkerTaskResult) => void;
  reject: (err: Error) => void;
}

class PeerControlTunnel {
  private ws: WebSocket | null = null;
  private closed = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private connectPromise: Promise<void> | null = null;

  constructor(
    private readonly peer: {
      mode: 'relay' | 'direct';
      relayUrl?: string;
      relaySecret?: string;
      directUrl?: string;
      roomId?: string;
      deviceToken: string;
    },
    private readonly clientPeerId: string,
    private readonly onFrame: (frame: HostToPeerFrame) => void,
    private readonly onStatus: (online: boolean, err?: string) => void
  ) {}

  isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  async connect(): Promise<void> {
    if (this.isOpen()) return Promise.resolve();
    if (this.connectPromise) return this.connectPromise;
    this.closed = false;

    this.connectPromise = new Promise<void>((resolve, reject) => {
      let url = '';
      const headers: Record<string, string> = {};

      if (this.peer.mode === 'relay') {
        const base = normalizeWsBaseUrl(this.peer.relayUrl || '');
        if (!base || !this.peer.roomId) {
          this.onStatus(false, 'Missing relayUrl or roomId');
          reject(new Error('Missing relayUrl or roomId'));
          return;
        }
        url = `${base}/relay?room=${encodeURIComponent(this.peer.roomId)}&role=client&peerId=${encodeURIComponent(this.clientPeerId)}`;
        if (this.peer.relaySecret) {
          headers['x-relay-secret'] = this.peer.relaySecret;
        }
      } else {
        const base = normalizeWsBaseUrl(this.peer.directUrl || '');
        if (!base) {
          this.onStatus(false, 'Missing directUrl');
          reject(new Error('Missing directUrl'));
          return;
        }
        url = `${base}/ws/peer?token=${encodeURIComponent(this.peer.deviceToken)}`;
      }

      const ws = new WebSocket(url, { headers });
      this.ws = ws;
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.onStatus(false, 'Connection timeout');
          reject(new Error('Peer worker connection timeout'));
        }
      }, 10_000);
      timer.unref?.();

      ws.on('open', () => {
        if (this.peer.mode === 'direct' && !settled) {
          settled = true;
          clearTimeout(timer);
          this.onStatus(true);
          resolve();
        }
      });

      ws.on('message', (data) => {
        try {
          const parsed = JSON.parse(data.toString()) as Record<string, unknown>;
          if (this.peer.mode === 'relay') {
            if (parsed.type === 'welcome') {
              if (parsed.hostOnline === true && !settled) {
                settled = true;
                clearTimeout(timer);
                this.onStatus(true);
                resolve();
              } else if (parsed.hostOnline === false) {
                this.onStatus(false, 'Remote peer offline in relay room');
              }
              return;
            }
            if (parsed.type === 'host_online') {
              this.onStatus(true);
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                resolve();
              }
              return;
            }
            if (parsed.type === 'host_offline') {
              this.onStatus(false, 'Remote peer went offline');
              return;
            }
            if (parsed.type === 'forward' && parsed.payload && typeof parsed.payload === 'object') {
              const inner = parsed.payload as Record<string, unknown>;
              if (inner.kind === 'peer:frame' && inner.frame) {
                this.onFrame(inner.frame as HostToPeerFrame);
              }
              return;
            }
          } else {
            if (parsed.kind) {
              this.onFrame(parsed as unknown as HostToPeerFrame);
            }
          }
        } catch {
          // ignore malformed packet
        }
      });

      ws.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.onStatus(false, err.message);
          reject(err);
        }
      });

      ws.on('close', () => {
        if (this.ws === ws) this.ws = null;
        this.connectPromise = null;
        this.onStatus(false);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error('Peer tunnel closed'));
        }
        if (!this.closed) {
          this.reconnectTimer = setTimeout(() => {
            void this.connect().catch(() => {});
          }, 3000);
          this.reconnectTimer.unref?.();
        }
      });
    });

    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  send(frame: PeerToHostFrame): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    if (this.peer.mode === 'relay') {
      this.ws.send(
        JSON.stringify({
          kind: 'peer:frame',
          token: this.peer.deviceToken,
          frame,
        })
      );
    } else {
      this.ws.send(JSON.stringify(frame));
    }
    return true;
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.close();
      this.ws = null;
    }
  }
}

export class RelayWorkerNode implements WorkerNode {
  readonly id: string;
  readonly name: string;
  readonly kind = 'remote' as const;

  private readonly activeJobs = new Map<string, ActiveRemoteJob>();
  private readonly pendingCatalogs = new Map<
    string,
    (res: Extract<HostToPeerFrame, { kind: 'peer:catalog_res' }>) => void
  >();
  private tunnel: PeerControlTunnel | null = null;
  private offers: SharedCliOffer[] = [];
  private status: 'online' | 'offline' | 'busy' = 'offline';
  private readonly localTrustTier: RemoteTrustTier;
  private trustTier: RemoteTrustTier;
  private lastSeenAt: number | null = null;
  private lastError: string | null = null;
  private hasConnectedOnce = false;

  constructor(
    private connection: PeerWorkerConnection & { deviceToken: string; relaySecret?: string },
    private readonly localPortResolver: () => number,
    private readonly runTokens: RunTokens,
    private readonly leaseManager: PersistentWorktreeLeaseManager | null,
    private readonly onCatalogUpdate: (
      peerId: string,
      offers: SharedCliOffer[],
      trustTier: RemoteTrustTier,
      online: boolean
    ) => void
  ) {
    this.id = `peer-${connection.id}`;
    this.name = connection.name;
    this.localTrustTier = connection.trustTier;
    this.trustTier = connection.trustTier;
    this.offers = connection.offers;
  }

  getInfo(): WorkerNodeInfo {
    const caps = Array.from(new Set(this.offers.map((o) => o.type)));
    return {
      id: this.id,
      name: this.name,
      kind: 'remote',
      status: this.activeJobs.size > 0 ? 'busy' : this.status === 'online' ? 'online' : 'offline',
      capabilities: caps.length > 0 ? caps : ['generic'],
      activeRunCount: this.activeJobs.size,
      lastSeenAt: this.lastSeenAt ?? 0,
    };
  }

  getConnectionSnapshot(): PeerWorkerConnection {
    return {
      id: this.connection.id,
      name: this.name,
      mode: this.connection.mode,
      trustTier: this.trustTier,
      relayUrl: this.connection.relayUrl,
      directUrl: this.connection.directUrl,
      roomId: this.connection.roomId,
      peerPubkey: this.connection.peerPubkey,
      status: this.status === 'busy' ? 'online' : this.status,
      lastError: this.lastError,
      offers: this.offers,
      activeRunCount: this.activeJobs.size,
      lastSeenAt: this.lastSeenAt,
      createdAt: this.connection.createdAt,
    };
  }

  supportsEngine(engineType: EngineType): boolean {
    if (this.status === 'offline') return false;
    return this.offers.some((o) => o.type === engineType);
  }

  async connect(): Promise<void> {
    if (this.tunnel?.isOpen()) return;
    this.tunnel?.close();
    this.tunnel = new PeerControlTunnel(
      {
        mode: this.connection.mode,
        relayUrl: this.connection.relayUrl,
        relaySecret: this.connection.relaySecret,
        directUrl: this.connection.directUrl,
        roomId: this.connection.roomId,
        deviceToken: this.connection.deviceToken,
      },
      `worker-${this.connection.id}-${randomUUID().slice(0, 6)}`,
      (frame) => {
        void this.handleHostFrame(frame);
      },
      (online, err) => {
        const wasOffline = this.status === 'offline';
        this.status = online ? 'online' : 'offline';
        this.lastError = err ?? null;
        if (online) {
          this.lastSeenAt = Date.now();
          if (this.hasConnectedOnce && wasOffline) {
            void this.refreshCatalog().catch(() => {});
          }
        } else {
          this.onCatalogUpdate(this.connection.id, this.offers, this.trustTier, false);
        }
      }
    );
    await this.tunnel.connect();
    await this.refreshCatalog();
    this.hasConnectedOnce = true;
  }

  async refreshCatalog(): Promise<SharedCliOffer[]> {
    if (!this.tunnel?.isOpen()) return this.offers;
    const reqId = `cat_${randomUUID().slice(0, 8)}`;
    return new Promise<SharedCliOffer[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCatalogs.delete(reqId);
        reject(new Error('Timed out fetching peer CLI catalog'));
      }, 8000);
      this.pendingCatalogs.set(reqId, (res) => {
        clearTimeout(timer);
        this.offers = res.offers;
        // Remote peer can NEVER escalate local trust tier; take least-privilege intersection.
        this.trustTier = resolveEffectiveTrustTier(this.localTrustTier, res.trustTier);
        this.lastSeenAt = Date.now();
        this.onCatalogUpdate(this.connection.id, res.offers, this.trustTier, true);
        resolve(res.offers);
      });
      this.tunnel?.send({ kind: 'peer:catalog_req', id: reqId });
    });
  }

  disconnect(): void {
    this.tunnel?.close();
    this.tunnel = null;
    this.status = 'offline';
    for (const [runId, job] of this.activeJobs.entries()) {
      this.activeJobs.delete(runId);
      job.leaseAbortCleanup?.();
      this.runTokens.revoke(job.mcpToken);
      void cleanupRemoteDispatchRefs(job.repoDir, job.stagingRef);
      job.reject(new Error('Remote worker disconnected'));
    }
  }

  cancel(runId: string): boolean {
    const job = this.activeJobs.get(runId);
    if (!job) return false;
    this.tunnel?.send({ kind: 'job:cancel', runId });
    return true;
  }

  async execute(spec: WorkerTaskSpec, hooks: WorkerTaskHooks): Promise<WorkerTaskResult> {
    if (!this.tunnel?.isOpen()) {
      await this.connect();
    }
    if (!this.tunnel?.isOpen()) {
      throw new Error(`远程 CLI 节点「${this.name}」当前离线`);
    }

    const remoteEngineId =
      spec.engine.envVars?.COVE_REMOTE_ENGINE_ID ||
      this.offers.find((o) => o.type === spec.engine.type)?.engineId ||
      spec.engine.id;

    const isReadOnly =
      spec.permission === 'read_only' || spec.permissionPreset === 'read_only';
    const leaseKey = isReadOnly
      ? null
      : spec.writeLease?.key ?? (spec.worktreeId ? `wt:${spec.worktreeId}` : `cwd:${spec.cwd}`);
    let expectedFencingToken: number | null = isReadOnly
      ? null
      : spec.writeLease?.fencingToken ?? null;
    if (!isReadOnly && expectedFencingToken == null && this.leaseManager && leaseKey) {
      const fallbackLease = this.leaseManager.getLease(leaseKey);
      if (fallbackLease && fallbackLease.holderRunId === spec.runId) {
        expectedFencingToken = fallbackLease.fencingToken;
      }
    }
    if (!isReadOnly && this.leaseManager && (leaseKey == null || expectedFencingToken == null)) {
      throw new Error('Writable remote dispatch requires a valid worktree write lease');
    }

    const prepared = await prepareLocalWorktreeForRemote(spec.cwd, spec.runId);

    const mcpToken = this.runTokens.issue({
      projectId: spec.projectId,
      sessionId: spec.sessionId,
      goalId: spec.goalId ?? null,
      permission: isReadOnly ? 'read_only' : spec.permission,
      spawnDepth: 0,
      allowedTools: Array.from(getAllowedRemoteMcpTools(this.trustTier)),
      approvalRequiredTools: Array.from(getApprovalRequiredRemoteMcpTools(this.trustTier)),
      callerLabel: this.name,
      parentWriteLockKey: leaseKey,
    });

    const steps: TraceStep[] = [];
    return new Promise<WorkerTaskResult>((resolve, reject) => {
      const job: ActiveRemoteJob = {
        spec,
        hooks,
        steps,
        inputTokens: 0,
        outputTokens: 0,
        repoDir: prepared.repoDir,
        stagingRef: prepared.stagingRef,
        isReadOnly,
        leaseKey,
        expectedFencingToken,
        mcpToken,
        resolve,
        reject,
      };
      if (spec.writeLease?.signal) {
        const onLeaseLost = () => {
          if (!this.activeJobs.has(spec.runId)) return;
          this.activeJobs.delete(spec.runId);
          this.runTokens.revoke(job.mcpToken);
          this.tunnel?.send({ kind: 'job:cancel', runId: spec.runId });
          void cleanupRemoteDispatchRefs(job.repoDir, job.stagingRef);
          job.reject(new Error(`Aborted: lost worktree write lease (${leaseKey})`));
        };
        if (spec.writeLease.signal.aborted) {
          this.runTokens.revoke(job.mcpToken);
          void cleanupRemoteDispatchRefs(job.repoDir, job.stagingRef);
          reject(new Error(`Aborted: worktree write lease already lost (${leaseKey})`));
          return;
        }
        spec.writeLease.signal.addEventListener('abort', onLeaseLost, { once: true });
        job.leaseAbortCleanup = () => {
          spec.writeLease?.signal.removeEventListener('abort', onLeaseLost);
        };
      }
      this.activeJobs.set(spec.runId, job);

      const sent = this.tunnel!.send({
        kind: 'job:start',
        runId: spec.runId,
        sessionId: spec.sessionId,
        projectId: spec.projectId,
        engineId: remoteEngineId,
        model: spec.model,
        effort: spec.effort,
        permission: isReadOnly ? 'read_only' : spec.permission,
        permissionPreset: isReadOnly ? 'read_only' : spec.permissionPreset,
        branchName: prepared.branchName,
        stagingRef: prepared.stagingRef,
        prompt: spec.prompt,
        systemPrompt: spec.systemPrompt,
        resumeSessionId: spec.resumeSessionId,
        roleSlug: spec.roleSlug,
      });

      if (!sent) {
        this.activeJobs.delete(spec.runId);
        job.leaseAbortCleanup?.();
        this.runTokens.revoke(mcpToken);
        void cleanupRemoteDispatchRefs(job.repoDir, job.stagingRef);
        reject(new Error(`无法向远程节点「${this.name}」发送执行指令`));
      }
    });
  }

  private async handleHostFrame(frame: HostToPeerFrame): Promise<void> {
    if (frame.kind === 'peer:catalog_res') {
      const cb = this.pendingCatalogs.get(frame.id);
      if (cb) {
        this.pendingCatalogs.delete(frame.id);
        cb(frame);
      }
      return;
    }

    const job = this.activeJobs.get(frame.runId);
    if (!job) return;
    this.lastSeenAt = Date.now();
    job.hooks.onHeartbeat();

    switch (frame.kind) {
      case 'job:session_id':
        job.externalSessionId = frame.externalSessionId;
        job.hooks.onExternalSessionId(frame.externalSessionId);
        return;
      case 'job:delta':
        job.hooks.onTextDelta(frame.delta);
        return;
      case 'job:trace':
        job.steps.push(frame.step);
        job.hooks.onTraceStep(frame.step);
        return;
      case 'job:plan':
        job.hooks.onPlanUpdate?.(frame.items);
        return;
      case 'job:usage':
        job.inputTokens += frame.inputTokens;
        job.outputTokens += frame.outputTokens;
        return;
      case 'job:rate_limit':
        // Always map rate limit to A's virtual remote engine ID, never B's raw engineId (which would taint A's local CLI).
        job.hooks.onRateLimit(job.spec.engine.id, frame.message, frame.cooldownMs);
        return;
      case 'git:req':
        await this.handleGitRequest(job, frame);
        return;
      case 'mcp:req':
        await this.handleMcpRequest(job, frame);
        return;
      case 'job:error': {
        this.activeJobs.delete(job.spec.runId);
        job.leaseAbortCleanup?.();
        this.runTokens.revoke(job.mcpToken);
        void cleanupRemoteDispatchRefs(job.repoDir, job.stagingRef);
        const msg = frame.error || 'Remote CLI execution failed';
        job.reject(new Error(frame.aborted && !/abort/i.test(msg) ? `Aborted: ${msg}` : msg));
        return;
      }
      case 'job:done': {
        this.activeJobs.delete(job.spec.runId);
        job.leaseAbortCleanup?.();
        this.runTokens.revoke(job.mcpToken);
        try {
          if (job.isReadOnly) {
            await cleanupRemoteDispatchRefs(job.repoDir, job.stagingRef);
          } else {
            if (this.leaseManager) {
              const valid =
                job.leaseKey != null &&
                job.expectedFencingToken != null &&
                this.leaseManager.verifyFencingToken(job.leaseKey, job.expectedFencingToken);
              if (!valid) {
                throw new Error(
                  `Worktree lease fencing token invalid or expired before apply; remote edits preserved in ${job.stagingRef}`
                );
              }
            }
            const applied = await applyRemotePushToWorktree(job.repoDir, job.stagingRef);
            if (applied.updated) {
              const syncStep: TraceStep = {
                id: randomUUID().slice(0, 8),
                kind: 'handoff',
                label: `已回流远程改动 (${applied.changedFiles.length} 个文件)`,
                detail: applied.changedFiles.slice(0, 8).join(', '),
                timestamp: Date.now(),
              };
              job.steps.push(syncStep);
              job.hooks.onTraceStep(syncStep);
            }
          }
          job.resolve({
            finalText: frame.finalText,
            handoffSummary: frame.finalText.slice(0, 350),
            inputTokens: frame.inputTokens || job.inputTokens,
            outputTokens: frame.outputTokens || job.outputTokens,
            externalSessionId: frame.externalSessionId || job.externalSessionId,
            artifactIds: [],
            steps: job.steps,
          });
        } catch (err) {
          job.reject(err instanceof Error ? err : new Error(String(err)));
        }
        return;
      }
    }
  }

  private async handleGitRequest(
    job: ActiveRemoteJob,
    frame: Extract<HostToPeerFrame, { kind: 'git:req' }>
  ): Promise<void> {
    try {
      const parsed = new URL(frame.path, 'http://127.0.0.1');
      if (parsed.pathname.endsWith('/info/refs')) {
        const svc = parsed.searchParams.get('service');
        if (svc !== 'git-upload-pack' && svc !== 'git-receive-pack') {
          this.tunnel?.send({
            kind: 'git:res',
            id: frame.id,
            status: 400,
            headers: {},
            bodyBase64: Buffer.from('Unsupported git service').toString('base64'),
          });
          return;
        }
        const out = await handleGitInfoRefs(job.repoDir, svc);
        this.tunnel?.send({
          kind: 'git:res',
          id: frame.id,
          status: out.status,
          headers: { 'content-type': out.contentType },
          bodyBase64: out.body.toString('base64'),
        });
        return;
      }

      if (parsed.pathname.endsWith('/git-upload-pack')) {
        const reqBody = frame.bodyBase64 ? Buffer.from(frame.bodyBase64, 'base64') : Buffer.alloc(0);
        const out = await handleGitRpc(
          job.repoDir,
          'git-upload-pack',
          reqBody,
          undefined,
          frame.headers['content-encoding']
        );
        this.tunnel?.send({
          kind: 'git:res',
          id: frame.id,
          status: out.status,
          headers: { 'content-type': out.contentType },
          bodyBase64: out.body.toString('base64'),
        });
        return;
      }

      if (parsed.pathname.endsWith('/git-receive-pack')) {
        if (job.isReadOnly) {
          this.tunnel?.send({
            kind: 'git:res',
            id: frame.id,
            status: 403,
            headers: { 'content-type': 'application/json' },
            bodyBase64: Buffer.from(
              JSON.stringify({ error: 'Read-only remote run cannot push git changes' })
            ).toString('base64'),
          });
          return;
        }
        if (this.leaseManager) {
          const valid =
            job.leaseKey != null &&
            job.expectedFencingToken != null &&
            this.leaseManager.verifyFencingToken(job.leaseKey, job.expectedFencingToken);
          if (!valid) {
            this.tunnel?.send({
              kind: 'git:res',
              id: frame.id,
              status: 403,
              headers: { 'content-type': 'application/json' },
              bodyBase64: Buffer.from(
                JSON.stringify({ error: 'Worktree lease fencing token invalid or expired' })
              ).toString('base64'),
            });
            return;
          }
        }

        const reqBody = frame.bodyBase64 ? Buffer.from(frame.bodyBase64, 'base64') : Buffer.alloc(0);
        const out = await handleGitRpc(
          job.repoDir,
          'git-receive-pack',
          reqBody,
          job.stagingRef,
          frame.headers['content-encoding']
        );
        this.tunnel?.send({
          kind: 'git:res',
          id: frame.id,
          status: out.status,
          headers: { 'content-type': out.contentType },
          bodyBase64: out.body.toString('base64'),
        });
        return;
      }

      this.tunnel?.send({
        kind: 'git:res',
        id: frame.id,
        status: 404,
        headers: {},
        bodyBase64: '',
      });
    } catch (err) {
      this.tunnel?.send({
        kind: 'git:res',
        id: frame.id,
        status: 500,
        headers: { 'content-type': 'application/json' },
        bodyBase64: Buffer.from(
          JSON.stringify({ error: err instanceof Error ? err.message : 'Git RPC failed' })
        ).toString('base64'),
      });
    }
  }

  private async handleMcpRequest(
    job: ActiveRemoteJob,
    frame: Extract<HostToPeerFrame, { kind: 'mcp:req' }>
  ): Promise<void> {
    if (frame.body) {
      try {
        const rpc = JSON.parse(frame.body) as {
          method?: string;
          params?: { name?: string };
          id?: unknown;
        };
        if (rpc.method === 'tools/call') {
          const toolName = String(rpc.params?.name || '');
          if (!getAllowedRemoteMcpTools(this.trustTier).has(toolName)) {
            this.tunnel?.send({
              kind: 'mcp:res',
              id: frame.id,
              status: 403,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: rpc.id ?? null,
                error: { code: -32003, message: `Remote MCP tool denied: ${toolName}` },
              }),
            });
            return;
          }
        }
      } catch {
        // pass through
      }
    }

    const port = this.localPortResolver();
    const qs = new URLSearchParams({
      projectId: job.spec.projectId,
      sessionId: job.spec.sessionId,
      ...(job.spec.goalId ? { goalId: job.spec.goalId } : {}),
    });
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/mcp?${qs.toString()}`, {
        method: frame.method || 'POST',
        headers: {
          'content-type': frame.headers['content-type'] || 'application/json',
          accept: frame.headers.accept || 'application/json, text/event-stream',
          authorization: `Bearer ${job.mcpToken}`,
        },
        body: frame.body,
      });
      const text = await resp.text();
      this.tunnel?.send({
        kind: 'mcp:res',
        id: frame.id,
        status: resp.status,
        headers: { 'content-type': resp.headers.get('content-type') || 'application/json' },
        body: text,
      });
    } catch (err) {
      this.tunnel?.send({
        kind: 'mcp:res',
        id: frame.id,
        status: 502,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          error: err instanceof Error ? err.message : 'Local MCP dispatch error',
        }),
      });
    }
  }
}

export class PeerWorkerManager {
  private readonly nodes = new Map<string, RelayWorkerNode>();

  constructor(
    private readonly db: DbHandle,
    private readonly hostIdentity: NodeIdentity,
    private readonly workerRegistry: WorkerRegistry,
    private readonly runTokens: RunTokens,
    private readonly leaseManager: PersistentWorktreeLeaseManager | null,
    private readonly localPortResolver: () => number,
    private readonly broadcast?: (event: ServerWsEvent) => void
  ) {}

  start(): void {
    const rows = this.db
      .prepare('SELECT * FROM peer_workers WHERE active = 1 ORDER BY created_at DESC')
      .all() as Record<string, unknown>[];
    for (const row of rows) {
      const id = String(row.id);
      const node = this.createNodeFromRecord({
        id,
        name: String(row.name),
        mode: row.mode === 'direct' ? 'direct' : 'relay',
        trustTier: row.trust_tier === 'self_24x7' ? 'self_24x7' : 'friend',
        relayUrl: String(row.relay_url || ''),
        relaySecret: String(row.relay_secret || ''),
        directUrl: String(row.direct_url || ''),
        roomId: String(row.room_id || ''),
        peerPubkey: (row.peer_pubkey as string | null) ?? null,
        deviceToken: String(row.device_token),
        createdAt: Number(row.created_at),
      });
      this.nodes.set(id, node);
      this.workerRegistry.registerNode(node);
      void node.connect().catch(() => {});
    }
  }

  stopAll(): void {
    for (const [id, node] of this.nodes.entries()) {
      node.disconnect();
      this.workerRegistry.unregisterNode(`peer-${id}`);
    }
    this.nodes.clear();
  }

  listPeers(): PeerWorkerConnection[] {
    return Array.from(this.nodes.values()).map((n) => n.getConnectionSnapshot());
  }

  async connectPeer(input: {
    name: string;
    mode: 'relay' | 'direct';
    trustTier: RemoteTrustTier;
    relayUrl?: string;
    relaySecret?: string;
    directUrl?: string;
    roomId?: string;
    deviceToken?: string;
    pairUrl?: string;
  }): Promise<PeerWorkerConnection> {
    let mode = input.mode;
    let relayUrl = input.relayUrl?.trim() || '';
    let effectiveRelaySecret = input.relaySecret?.trim() || '';
    let directUrl = input.directUrl?.trim() || '';
    let roomId = input.roomId?.trim() || '';
    let deviceToken = input.deviceToken?.trim() || '';
    let peerPubkey: string | null = null;

    let effectiveName = input.name;
    let effectiveTier = input.trustTier;

    if (input.pairUrl?.trim()) {
      const url = new URL(input.pairUrl.trim());
      const directParamUrl = url.searchParams.get('url') || '';
      const directParamToken = url.searchParams.get('token') || '';
      if (
        (url.protocol === 'coveworker:' && url.hostname === 'direct') ||
        (directParamUrl && directParamToken.startsWith('cwdev_'))
      ) {
        if (!directParamUrl || !directParamToken) {
          throw new Error('Direct share URL must contain url and token parameters');
        }
        mode = 'direct';
        directUrl = directParamUrl;
        deviceToken = directParamToken;
        const urlTier = url.searchParams.get('tier');
        if (urlTier === 'self_24x7' || urlTier === 'friend') {
          effectiveTier = urlTier;
        }
        const urlName = url.searchParams.get('name')?.trim();
        if (urlName && (!effectiveName || effectiveName === '好友的 Mac' || effectiveName === '远程 CLI 节点')) {
          effectiveName = urlName;
        }
      } else {
        const ticketId = url.searchParams.get('ticket') || '';
        const secret = url.searchParams.get('secret') || '';
        roomId = url.searchParams.get('room') || roomId;
        relayUrl = url.searchParams.get('relay') || relayUrl;
        effectiveRelaySecret = url.searchParams.get('rs')?.trim() || effectiveRelaySecret;
        directUrl = url.searchParams.get('direct') || directUrl;
        peerPubkey = url.searchParams.get('hostPubkey');
        if (!effectiveRelaySecret && relayUrl) {
          const localRelay = loadRelayConfigFromDb(this.db);
          if (
            localRelay.relaySecret &&
            normalizeWsBaseUrl(localRelay.config.relayUrl) === normalizeWsBaseUrl(relayUrl)
          ) {
            effectiveRelaySecret = localRelay.relaySecret;
          }
        }
        if (!ticketId || !secret || (!relayUrl && !directUrl)) {
          throw new Error('Pair URL must contain ticket, secret, and either relay(+room) or direct address');
        }
        if (relayUrl && roomId && !(input.mode === 'direct' && directUrl)) {
          mode = 'relay';
          deviceToken = await this.performRelayPairingClaim({
            relayUrl,
            relaySecret: effectiveRelaySecret || undefined,
            roomId,
            ticketId,
            secret,
          });
        } else if (directUrl) {
          if (relayUrl && roomId && !deviceToken) {
            deviceToken = await this.performRelayPairingClaim({
              relayUrl,
              relaySecret: effectiveRelaySecret || undefined,
              roomId,
              ticketId,
              secret,
            });
            mode = 'direct';
          } else {
            await this.submitDirectPairingClaim({
              directUrl,
              ticketId,
              secret,
            });
            throw new Error(
              '已向对端直连提交配对请求，请让对方在「设置 → 远程与中继」批准后，复制一次性 Device Token 并使用「已有 Token 直连」接入'
            );
          }
        } else {
          throw new Error('Pair URL with relay must include room parameter');
        }
      }
    }

    if (!effectiveRelaySecret && relayUrl) {
      const localRelay = loadRelayConfigFromDb(this.db);
      if (
        localRelay.relaySecret &&
        normalizeWsBaseUrl(localRelay.config.relayUrl) === normalizeWsBaseUrl(relayUrl)
      ) {
        effectiveRelaySecret = localRelay.relaySecret;
      }
    }

    if (!deviceToken) {
      throw new Error('deviceToken or pairUrl is required');
    }

    const id = `pw_${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO peer_workers (
          id, name, mode, trust_tier, relay_url, relay_secret, direct_url, room_id, peer_pubkey, device_token, active, last_seen_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
      )
      .run(
        id,
        effectiveName,
        mode,
        effectiveTier,
        relayUrl,
        effectiveRelaySecret,
        directUrl,
        roomId,
        peerPubkey,
        deviceToken,
        now,
        now
      );

    const node = this.createNodeFromRecord({
      id,
      name: effectiveName,
      mode,
      trustTier: effectiveTier,
      relayUrl,
      relaySecret: effectiveRelaySecret || undefined,
      directUrl,
      roomId,
      peerPubkey,
      deviceToken,
      createdAt: now,
    });
    this.nodes.set(id, node);
    this.workerRegistry.registerNode(node);
    await node.connect();
    this.broadcastPeers();
    return node.getConnectionSnapshot();
  }

  removePeer(id: string): boolean {
    const node = this.nodes.get(id);
    if (!node) return false;
    node.disconnect();
    this.nodes.delete(id);
    this.workerRegistry.unregisterNode(`peer-${id}`);
    this.db.prepare('DELETE FROM peer_workers WHERE id = ?').run(id);
    this.db.prepare('DELETE FROM engines WHERE id LIKE ?').run(`remote-${id}-%`);
    this.broadcast?.({
      type: 'engine:health',
      payload: { engines: sanitizeEnginesForClient(listEngines(this.db)) },
    });
    this.broadcastPeers();
    return true;
  }

  private createNodeFromRecord(rec: {
    id: string;
    name: string;
    mode: 'relay' | 'direct';
    trustTier: RemoteTrustTier;
    relayUrl?: string;
    relaySecret?: string;
    directUrl?: string;
    roomId?: string;
    peerPubkey?: string | null;
    deviceToken: string;
    createdAt: number;
  }): RelayWorkerNode {
    return new RelayWorkerNode(
      {
        id: rec.id,
        name: rec.name,
        mode: rec.mode,
        trustTier: rec.trustTier,
        relayUrl: rec.relayUrl,
        relaySecret: rec.relaySecret,
        directUrl: rec.directUrl,
        roomId: rec.roomId,
        peerPubkey: rec.peerPubkey,
        deviceToken: rec.deviceToken,
        status: 'offline',
        offers: [],
        activeRunCount: 0,
        createdAt: rec.createdAt,
      },
      this.localPortResolver,
      this.runTokens,
      this.leaseManager,
      (peerId, offers, trustTier, online) => {
        this.syncRemoteEngines(peerId, rec.name, offers, trustTier, online);
        this.broadcastPeers();
      }
    );
  }

  private syncRemoteEngines(
    peerId: string,
    peerName: string,
    offers: SharedCliOffer[],
    trustTier: RemoteTrustTier,
    online: boolean
  ): void {
    const workerId = `peer-${peerId}`;
    const prefix = `remote-${peerId}-`;
    const activeIds = new Set(offers.map((o) => `${prefix}${o.engineId}`));

    const existing = this.db
      .prepare('SELECT id FROM engines WHERE id LIKE ?')
      .all(`${prefix}%`) as Array<{ id: string }>;
    for (const row of existing) {
      if (!activeIds.has(row.id)) {
        this.db.prepare('DELETE FROM engines WHERE id = ?').run(row.id);
      }
    }

    const now = Date.now();
    for (const offer of offers) {
      const id = `${prefix}${offer.engineId}`;
      const envVars = JSON.stringify({
        COVE_REMOTE_WORKER_ID: workerId,
        COVE_REMOTE_ENGINE_ID: offer.engineId,
        COVE_REMOTE_NODE_NAME: peerName,
        COVE_REMOTE_TRUST_TIER: trustTier,
      });
      const badgeLabel = trustTier === 'self_24x7' ? '24×7' : '好友';
      const displayName = `${offer.name} · ${peerName} (${badgeLabel})`;
      const healthStatus: EngineConfig['healthStatus'] = online ? 'ok' : 'broken';
      const healthMessage = online
        ? `已连接远程节点 ${peerName}`
        : `远程节点 ${peerName} 离线`;

      this.db
        .prepare(
          `INSERT INTO engines (
            id, name, type, binary_path, default_model, default_effort,
            available_models, available_efforts, env_vars, health_status, health_message,
            window_3h_limit_tokens, window_7d_limit_tokens, last_checked_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1000000, 10000000, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            type = excluded.type,
            default_model = excluded.default_model,
            available_models = excluded.available_models,
            available_efforts = excluded.available_efforts,
            env_vars = excluded.env_vars,
            health_status = excluded.health_status,
            health_message = excluded.health_message,
            last_checked_at = excluded.last_checked_at`
        )
        .run(
          id,
          displayName,
          offer.type,
          `remote://${peerId}/${offer.engineId}`,
          offer.defaultModel,
          offer.availableEfforts[0] || 'medium',
          JSON.stringify(offer.availableModels),
          JSON.stringify(offer.availableEfforts),
          envVars,
          healthStatus,
          healthMessage,
          now
        );
    }

    this.broadcast?.({
      type: 'engine:health',
      payload: { engines: sanitizeEnginesForClient(listEngines(this.db)) },
    });
  }

  private broadcastPeers(): void {
    this.broadcast?.({
      type: 'peer_workers:updated',
      payload: { peers: this.listPeers() },
    });
  }

  private async submitDirectPairingClaim(opts: {
    directUrl: string;
    ticketId: string;
    secret: string;
  }): Promise<void> {
    const httpBase = opts.directUrl
      .trim()
      .replace(/^wss:/i, 'https:')
      .replace(/^ws:/i, 'http:')
      .replace(/\/+$/, '');
    const ts = Date.now();
    const sig = signPayload(
      this.hostIdentity.privkeyPem,
      buildPairingSignaturePayload({
        ticketId: opts.ticketId,
        secret: opts.secret,
        peerPubkey: this.hostIdentity.pubkey,
        displayName: this.hostIdentity.displayName,
        timestamp: ts,
      })
    );
    const res = await fetch(`${httpBase}/api/relay/pair/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ticketId: opts.ticketId,
        secret: opts.secret,
        peerPubkey: this.hostIdentity.pubkey,
        displayName: this.hostIdentity.displayName,
        signature: sig,
        timestamp: ts,
      }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error || `Direct pair claim failed (${res.status})`);
    }
  }

  private async performRelayPairingClaim(opts: {
    relayUrl: string;
    relaySecret?: string;
    roomId: string;
    ticketId: string;
    secret: string;
  }): Promise<string> {
    const base = normalizeWsBaseUrl(opts.relayUrl);
    const url = `${base}/relay?room=${encodeURIComponent(opts.roomId)}&role=client&peerId=pair-${randomUUID().slice(0, 8)}`;
    const ws = new WebSocket(url, {
      headers: opts.relaySecret ? { 'x-relay-secret': opts.relaySecret } : {},
    });
    const reqId = `claim_${randomUUID().slice(0, 8)}`;
    const ts = Date.now();
    const sig = signPayload(
      this.hostIdentity.privkeyPem,
      buildPairingSignaturePayload({
        ticketId: opts.ticketId,
        secret: opts.secret,
        peerPubkey: this.hostIdentity.pubkey,
        displayName: this.hostIdentity.displayName,
        timestamp: ts,
      })
    );

    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('Timed out waiting for peer pairing approval'));
      }, 60_000);
      timer.unref?.();

      ws.on('open', () => {
        ws.send(
          JSON.stringify({
            kind: 'pair:claim',
            id: reqId,
            ticketId: opts.ticketId,
            secret: opts.secret,
            peerPubkey: this.hostIdentity.pubkey,
            displayName: this.hostIdentity.displayName,
            signature: sig,
            timestamp: ts,
          })
        );
      });

      ws.on('message', (data) => {
        try {
          const msg = JSON.parse(data.toString()) as {
            type?: string;
            payload?: { kind?: string; id?: string; approved?: boolean; deviceToken?: string; error?: string };
          };
          if (msg.type === 'forward' && msg.payload?.kind === 'pair:result' && msg.payload.id === reqId) {
            clearTimeout(timer);
            ws.close();
            if (!msg.payload.approved || !msg.payload.deviceToken) {
              reject(new Error(msg.payload.error || 'Peer rejected pairing request'));
            } else {
              resolve(msg.payload.deviceToken);
            }
          }
        } catch {
          // ignore
        }
      });

      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }
}
