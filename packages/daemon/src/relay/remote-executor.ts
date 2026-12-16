import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type {
  CliSharePolicy,
  EngineConfig,
  RemoteHostedJobInfo,
  RemoteTrustTier,
  ServerWsEvent,
  SharedCliOffer,
  TraceStep,
  TrustedDeviceInfo,
} from '@coveworker/shared';
import { getCliAdapter, listEngines } from '../adapters/registry.js';
import type { DbHandle } from '../db/database.js';
import { type ApiKeyProxyHandle, startApiKeyInjectionProxy } from './api-key-proxy.js';
import {
  pushChangesToRemoteStagingRef,
  syncRepoFromRemoteProxy,
} from './git-http.js';
import type { NodeIdentity } from './identity.js';
import {
  getAllowedRemoteMcpTools,
  type HostToPeerFrame,
  type PeerToHostFrame,
} from './remote-protocol.js';
import {
  assessEngineSandboxCompatibility,
  getEngineSandboxRuntimeOptions,
  writeTempSandboxProfile,
} from './sandbox.js';

export type PeerReplySender = (peerId: string, frame: HostToPeerFrame) => void;

interface ActiveHostedJob {
  info: RemoteHostedJobInfo;
  controller: AbortController;
  worktreeDir: string;
  stagingRef: string;
  pendingGit: Map<string, (res: Extract<PeerToHostFrame, { kind: 'git:res' }>) => void>;
  pendingMcp: Map<string, (res: Extract<PeerToHostFrame, { kind: 'mcp:res' }>) => void>;
  flushPushLock: Promise<void>;
}

const DEFAULT_SHARE_POLICY: CliSharePolicy = {
  enabled: false,
  trustTier: 'friend',
  sharedEngineIds: [],
  maxConcurrentJobs: 1,
  defaultDailyRunLimit: 50,
  defaultDailyTokenLimit: 2_000_000,
  updatedAt: 0,
};

export class RemoteExecutorHost {
  private readonly activeJobs = new Map<string, ActiveHostedJob>();
  private readonly recentJobs: RemoteHostedJobInfo[] = [];
  private readonly dirLocks = new Map<string, Promise<void>>();
  private readonly runtimeDir: string;

  constructor(
    private readonly db: DbHandle,
    private readonly dataDir: string,
    private readonly hostIdentity: NodeIdentity,
    private readonly broadcastLocal?: (event: ServerWsEvent) => void
  ) {
    // Keep remote execution dirs physically separate from ~/.coveworker (which stores DB and host private keys)
    // so Seatbelt deny-read on ~/.coveworker never blocks remote worktrees or caches.
    this.runtimeDir = `${path.resolve(dataDir)}-runtime`;
  }

  private resolveDeviceTrustTier(device: TrustedDeviceInfo): RemoteTrustTier {
    if (device.isOwnerDevice || device.relayScopes.includes('tier:self_24x7')) {
      return 'self_24x7';
    }
    return 'friend';
  }

  private hasCliShareScope(device: TrustedDeviceInfo): boolean {
    if (device.isOwnerDevice) return true;
    return device.relayScopes.some(
      (s) => s === 'friend_cli' || s === 'direct_cli' || s === 'tier:friend' || s === 'tier:self_24x7'
    );
  }

  private async acquireDirLock(dirKey: string): Promise<() => void> {
    const prev = this.dirLocks.get(dirKey);
    let releaseCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    this.dirLocks.set(dirKey, current);
    await prev;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.dirLocks.get(dirKey) === current) {
        this.dirLocks.delete(dirKey);
      }
      releaseCurrent();
    };
  }

  getSharePolicy(): CliSharePolicy {
    const row = this.db
      .prepare(`SELECT value, updated_at FROM app_settings WHERE key = 'cli_share_policy'`)
      .get() as { value: string; updated_at: number } | undefined;
    if (!row) return { ...DEFAULT_SHARE_POLICY };
    try {
      const parsed = JSON.parse(row.value) as Partial<CliSharePolicy>;
      return {
        enabled: Boolean(parsed.enabled),
        trustTier: parsed.trustTier === 'self_24x7' ? 'self_24x7' : 'friend',
        sharedEngineIds: Array.isArray(parsed.sharedEngineIds)
          ? parsed.sharedEngineIds.map(String)
          : [],
        maxConcurrentJobs: Number(parsed.maxConcurrentJobs) || 1,
        defaultDailyRunLimit: Number(parsed.defaultDailyRunLimit) || 50,
        defaultDailyTokenLimit: Number(parsed.defaultDailyTokenLimit) || 2_000_000,
        updatedAt: row.updated_at ?? 0,
      };
    } catch {
      return { ...DEFAULT_SHARE_POLICY };
    }
  }

  updateSharePolicy(patch: Partial<CliSharePolicy>): CliSharePolicy {
    const cur = this.getSharePolicy();
    const next: CliSharePolicy = {
      enabled: patch.enabled ?? cur.enabled,
      trustTier: patch.trustTier ?? cur.trustTier,
      sharedEngineIds: patch.sharedEngineIds ?? cur.sharedEngineIds,
      maxConcurrentJobs: patch.maxConcurrentJobs ?? cur.maxConcurrentJobs,
      defaultDailyRunLimit: patch.defaultDailyRunLimit ?? cur.defaultDailyRunLimit,
      defaultDailyTokenLimit: patch.defaultDailyTokenLimit ?? cur.defaultDailyTokenLimit,
      updatedAt: Date.now(),
    };
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ('cli_share_policy', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(JSON.stringify(next), next.updatedAt);
    return next;
  }

  listHostedJobs(): RemoteHostedJobInfo[] {
    return [
      ...Array.from(this.activeJobs.values()).map((j) => ({ ...j.info })),
      ...this.recentJobs.map((j) => ({ ...j })),
    ];
  }

  stopHostedJob(runId: string): boolean {
    const job = this.activeJobs.get(runId);
    if (!job) return false;
    job.info.status = 'stopped';
    job.controller.abort();
    return true;
  }

  stopAllJobs(): void {
    for (const job of this.activeJobs.values()) {
      job.info.status = 'stopped';
      job.controller.abort();
    }
  }

  stopJobsForDevice(deviceId: string | '*'): void {
    for (const job of this.activeJobs.values()) {
      if (deviceId === '*' || job.info.callerDeviceId === deviceId) {
        job.info.status = 'stopped';
        job.controller.abort();
      }
    }
  }

  listSharableOffers(trustTierOverride?: RemoteTrustTier): SharedCliOffer[] {
    const policy = this.getSharePolicy();
    const trustTier: RemoteTrustTier = trustTierOverride ?? policy.trustTier;
    const explicitAll = policy.sharedEngineIds.length === 0;
    const engines = listEngines(this.db).filter(
      (e) =>
        !e.envVars?.COVE_REMOTE_WORKER_ID &&
        !e.binaryPath.startsWith('remote://') &&
        (explicitAll ? e.id !== 'mock' : policy.sharedEngineIds.includes(e.id))
    );

    const offers: SharedCliOffer[] = [];
    for (const eng of engines) {
      if (eng.healthStatus === 'missing' || eng.healthStatus === 'broken') continue;
      const assess = assessEngineSandboxCompatibility(eng);
      if (trustTier === 'friend' && !assess.sandboxSupported) continue;
      offers.push({
        engineId: eng.id,
        name: eng.name,
        type: eng.type,
        defaultModel: eng.defaultModel,
        availableModels: eng.availableModels,
        availableEfforts: eng.availableEfforts,
        sandboxSupported: assess.sandboxSupported,
        sandboxReason: assess.reason,
      });
    }
    return offers;
  }

  buildCatalog(callerDevice: TrustedDeviceInfo): {
    offers: SharedCliOffer[];
    trustTier: RemoteTrustTier;
    nodeName: string;
  } {
    const policy = this.getSharePolicy();
    const trustTier = this.resolveDeviceTrustTier(callerDevice);

    if ((!policy.enabled && !callerDevice.isOwnerDevice) || !this.hasCliShareScope(callerDevice)) {
      return { offers: [], trustTier, nodeName: this.hostIdentity.displayName };
    }

    const offers = this.listSharableOffers(trustTier);
    return {
      offers,
      trustTier,
      nodeName: this.hostIdentity.displayName,
    };
  }

  async handlePeerFrame(
    peerId: string,
    device: TrustedDeviceInfo,
    frame: PeerToHostFrame,
    sendReply: PeerReplySender
  ): Promise<void> {
    switch (frame.kind) {
      case 'peer:catalog_req': {
        const catalog = this.buildCatalog(device);
        sendReply(peerId, {
          kind: 'peer:catalog_res',
          id: frame.id,
          offers: catalog.offers,
          trustTier: catalog.trustTier,
          nodeName: catalog.nodeName,
        });
        return;
      }
      case 'git:res': {
        for (const job of this.activeJobs.values()) {
          const cb = job.pendingGit.get(frame.id);
          if (cb) {
            job.pendingGit.delete(frame.id);
            cb(frame);
            return;
          }
        }
        return;
      }
      case 'mcp:res': {
        for (const job of this.activeJobs.values()) {
          const cb = job.pendingMcp.get(frame.id);
          if (cb) {
            job.pendingMcp.delete(frame.id);
            cb(frame);
            return;
          }
        }
        return;
      }
      case 'job:cancel': {
        const job = this.activeJobs.get(frame.runId);
        if (job && job.info.callerDeviceId === device.id) {
          this.stopHostedJob(frame.runId);
        }
        return;
      }
      case 'job:start': {
        await this.startRemoteJob(peerId, device, frame, sendReply);
        return;
      }
    }
  }

  private async startRemoteJob(
    peerId: string,
    device: TrustedDeviceInfo,
    msg: Extract<PeerToHostFrame, { kind: 'job:start' }>,
    sendReply: PeerReplySender
  ): Promise<void> {
    const failBeforeStart = (error: string) => {
      sendReply(peerId, { kind: 'job:error', runId: msg.runId, error });
    };

    const policy = this.getSharePolicy();
    if (!device.active || (device.expiresAt != null && device.expiresAt <= Date.now())) {
      return failBeforeStart('设备授权已过期或被吊销');
    }
    if (!this.hasCliShareScope(device)) {
      return failBeforeStart('该设备未获得远端 CLI 调用授权');
    }
    if (!policy.enabled && !device.isOwnerDevice) {
      return failBeforeStart('宿主机未开启共享算力');
    }
    if (
      policy.sharedEngineIds.length > 0 &&
      !policy.sharedEngineIds.includes(msg.engineId) &&
      !device.isOwnerDevice
    ) {
      return failBeforeStart(`引擎 ${msg.engineId} 未列入共享白名单`);
    }

    const rawEngine = listEngines(this.db).find((e) => e.id === msg.engineId);
    if (!rawEngine) {
      return failBeforeStart(`宿主机不存在引擎 ${msg.engineId}`);
    }

    const trustTier = this.resolveDeviceTrustTier(device);
    const assess = assessEngineSandboxCompatibility(rawEngine);
    if (trustTier === 'friend' && !assess.sandboxSupported) {
      return failBeforeStart(
        assess.reason || `引擎 ${rawEngine.name} 不满足好友隔离要求`
      );
    }

    // Guardrail 3: 24h daily run & token quota limits
    const since24h = Date.now() - 86_400_000;
    const usageRow = this.db
      .prepare(
        `SELECT COALESCE(SUM(is_run), 0) AS runs, COALESCE(SUM(tokens), 0) AS tokens
         FROM peer_usage_logs WHERE device_id = ? AND created_at >= ?`
      )
      .get(device.id, since24h) as { runs: number; tokens: number };

    const runLimit = device.dailyRunLimit ?? policy.defaultDailyRunLimit;
    const tokenLimit = device.dailyTokenLimit ?? policy.defaultDailyTokenLimit;
    if (!device.isOwnerDevice) {
      if (Number(usageRow.runs) >= runLimit) {
        return failBeforeStart(`已达今日最大调用次数上限 (${runLimit})`);
      }
      if (Number(usageRow.tokens) >= tokenLimit) {
        return failBeforeStart(`已达今日最大 Token 配额上限 (${tokenLimit})`);
      }
    }

    // Guardrail 4: Concurrency limit
    if (this.activeJobs.size >= policy.maxConcurrentJobs) {
      return failBeforeStart(`宿主机并发已满 (${this.activeJobs.size}/${policy.maxConcurrentJobs})`);
    }

    // Log run start immediately for quota counting
    this.db
      .prepare(
        `INSERT INTO peer_usage_logs (id, device_id, project_id, session_id, is_run, tokens, created_at)
         VALUES (?, ?, ?, ?, 1, 0, ?)`
      )
      .run(`pul_${randomUUID().slice(0, 12)}`, device.id, msg.projectId, msg.sessionId, Date.now());

    const isReadOnly = msg.permission === 'read_only' || msg.permissionPreset === 'read_only';
    const dirKey = createHash('sha256')
      .update(`${device.id}:${msg.projectId}:${msg.sessionId}:${msg.roleSlug || 'default'}`)
      .digest('hex')
      .slice(0, 20);
    const worktreeDir = path.join(this.runtimeDir, 'peer-wt', dirKey);
    const useDarwinSeatbelt =
      trustTier === 'friend' &&
      process.platform === 'darwin' &&
      rawEngine.id !== 'mock' &&
      fs.existsSync('/usr/bin/sandbox-exec');

    const jobInfo: RemoteHostedJobInfo = {
      runId: msg.runId,
      callerDeviceId: device.id,
      callerName: device.displayName,
      engineId: rawEngine.id,
      model: msg.model || rawEngine.defaultModel,
      projectId: msg.projectId,
      branchName: msg.branchName,
      trustTier,
      status: 'running',
      sandboxed: useDarwinSeatbelt,
      tokensUsed: 0,
      startedAt: Date.now(),
    };

    const jobState: ActiveHostedJob = {
      info: jobInfo,
      controller: new AbortController(),
      worktreeDir,
      stagingRef: msg.stagingRef,
      pendingGit: new Map(),
      pendingMcp: new Map(),
      flushPushLock: Promise.resolve(),
    };
    this.activeJobs.set(msg.runId, jobState);
    this.broadcastLocal?.({ type: 'remote_job:updated', payload: { job: { ...jobInfo } } });

    const releaseDirLock = await this.acquireDirLock(dirKey);
    let gitProxyServer: http.Server | null = null;
    let mcpProxyServer: http.Server | null = null;
    let apiKeyProxy: ApiKeyProxyHandle | null = null;
    let sandboxCleanup: (() => void) | null = null;
    let sandboxCacheDir: string | null = null;
    let syncVerified = false;

    try {
      const { server: gitSrv, baseUrl: gitProxyUrl } = await this.startGitHttpBridgeServer(
        jobState,
        peerId,
        sendReply
      );
      gitProxyServer = gitSrv;

      await syncRepoFromRemoteProxy({
        proxyUrl: gitProxyUrl,
        targetDir: worktreeDir,
        branchName: msg.branchName,
      });
      syncVerified = true;

      const { server: mcpSrv, mcpUrl } = await this.startMcpBridgeServer(
        jobState,
        peerId,
        worktreeDir,
        msg.stagingRef,
        sendReply
      );
      mcpProxyServer = mcpSrv;

      let execEngine: EngineConfig = {
        ...rawEngine,
        envVars: {
          ...(rawEngine.envVars ?? {}),
          COVE_DISABLE_GLOBAL_MCP_MUTATION: '1',
        },
      };

      const internalRunId = randomUUID().slice(0, 12);
      // Prepare isolated runtime cache & API key proxy on ALL platforms in friend mode.
      if (trustTier === 'friend' && rawEngine.id !== 'mock') {
        sandboxCacheDir = path.join(this.runtimeDir, 'peer-worktrees', `${internalRunId}.cache`);
        fs.mkdirSync(sandboxCacheDir, { recursive: true });
        execEngine.envVars = {
          ...execEngine.envVars,
          COVE_ISOLATED_ENV: '1',
          npm_config_cache: path.join(sandboxCacheDir, 'npm'),
          XDG_CACHE_HOME: path.join(sandboxCacheDir, 'xdg'),
          COREPACK_HOME: path.join(sandboxCacheDir, 'corepack'),
          TMPDIR: path.join(sandboxCacheDir, 'tmp'),
        };
        fs.mkdirSync(execEngine.envVars.TMPDIR, { recursive: true });

        if (assess.authMode === 'api_key') {
          const proxyPrep = await this.prepareApiKeyProxy(execEngine, sandboxCacheDir);
          if (!proxyPrep) {
            throw new Error(`无法为引擎 ${rawEngine.name} 初始化好友模式 API Key 隔离代理`);
          }
          apiKeyProxy = proxyPrep.proxy;
          execEngine = proxyPrep.engine;
        }

        if (useDarwinSeatbelt) {
          const sandboxDir = path.join(this.runtimeDir, 'peer-sandbox');
          const runtimeOpts = getEngineSandboxRuntimeOptions(rawEngine);
          const extraProfileDirs = [
            execEngine.envVars?.CLAUDE_CONFIG_DIR,
            execEngine.envVars?.CODEX_HOME,
          ].filter((d): d is string => Boolean(d));
          const allowedWriteDirs = [
            ...(isReadOnly ? [] : [worktreeDir]),
            sandboxCacheDir,
            ...runtimeOpts.allowedWriteDirs,
            ...extraProfileDirs,
          ];
          const allowedReadDirs = [
            worktreeDir,
            sandboxCacheDir,
            ...runtimeOpts.allowedWriteDirs,
            ...extraProfileDirs,
          ];
          const profile = writeTempSandboxProfile(sandboxDir, {
            allowedWriteDirs,
            allowedReadDirs,
            allowedWriteLiterals: runtimeOpts.allowedWriteLiterals,
            allowedWriteRegexes: runtimeOpts.allowedWriteRegexes,
            allowUserKeychain: runtimeOpts.allowUserKeychain,
            readOnly: isReadOnly,
          });
          sandboxCleanup = profile.cleanup;
          execEngine.envVars = {
            ...execEngine.envVars,
            COVE_SANDBOX_PROFILE_PATH: profile.profilePath,
          };
        }
      }

      const adapter = getCliAdapter(execEngine.type);
      let inputTokens = 0;
      let outputTokens = 0;
      let externalSessionId: string | undefined;

      const finalText = await adapter.run({
        engine: execEngine,
        prompt: msg.prompt,
        systemPrompt: msg.systemPrompt,
        cwd: worktreeDir,
        model: msg.model || execEngine.defaultModel,
        effort: msg.effort || execEngine.defaultEffort,
        permission: msg.permission,
        permissionPreset: msg.permissionPreset as 'auto' | 'skip_confirm' | 'read_only' | undefined,
        resumeSessionId: msg.resumeSessionId,
        mcpHttpUrl: mcpUrl,
        roleSlug: msg.roleSlug,
        abortSignal: jobState.controller.signal,
        onEvent: (event) => {
          switch (event.type) {
            case 'session_id':
              externalSessionId = event.sessionId;
              sendReply(peerId, { kind: 'job:session_id', runId: msg.runId, externalSessionId: event.sessionId });
              break;
            case 'text_delta':
              sendReply(peerId, { kind: 'job:delta', runId: msg.runId, delta: event.delta });
              this.broadcastLocal?.({ type: 'remote_job:delta', payload: { runId: msg.runId, delta: event.delta } });
              break;
            case 'trace_step': {
              const step: TraceStep = {
                id: randomUUID().slice(0, 8),
                kind: event.kind || 'info',
                label: event.label,
                detail: event.detail,
                ...(event.subagent ? { subagent: event.subagent } : {}),
                timestamp: Date.now(),
              };
              sendReply(peerId, { kind: 'job:trace', runId: msg.runId, step });
              this.broadcastLocal?.({ type: 'remote_job:delta', payload: { runId: msg.runId, trace: step } });
              break;
            }
            case 'plan_update':
              sendReply(peerId, { kind: 'job:plan', runId: msg.runId, items: event.items });
              break;
            case 'usage':
              inputTokens += event.inputTokens;
              outputTokens += event.outputTokens;
              jobInfo.tokensUsed = inputTokens + outputTokens;
              sendReply(peerId, {
                kind: 'job:usage',
                runId: msg.runId,
                inputTokens: event.inputTokens,
                outputTokens: event.outputTokens,
              });
              break;
            case 'rate_limit':
              sendReply(peerId, {
                kind: 'job:rate_limit',
                runId: msg.runId,
                engineId: rawEngine.id,
                message: event.message,
                cooldownMs: event.cooldownMs,
              });
              break;
          }
        },
      });

      if (jobState.controller.signal.aborted || jobInfo.status === 'stopped') {
        throw new Error('Aborted: 宿主机已中止该远程任务');
      }

      const pushRes =
        !isReadOnly && syncVerified
          ? await this.flushPushChanges(jobState)
          : { pushed: false, commitSha: null };
      const totalTokens = inputTokens + outputTokens;
      if (totalTokens > 0) {
        this.db
          .prepare(
            `INSERT INTO peer_usage_logs (id, device_id, project_id, session_id, is_run, tokens, created_at)
             VALUES (?, ?, ?, ?, 0, ?, ?)`
          )
          .run(`pul_${randomUUID().slice(0, 12)}`, device.id, msg.projectId, msg.sessionId, totalTokens, Date.now());
      }

      jobInfo.status = 'completed';
      jobInfo.finishedAt = Date.now();
      sendReply(peerId, {
        kind: 'job:done',
        runId: msg.runId,
        finalText,
        externalSessionId,
        inputTokens,
        outputTokens,
        pushed: pushRes.pushed,
        commitSha: pushRes.commitSha,
      });
    } catch (err) {
      const stopped = jobInfo.status === 'stopped' || jobState.controller.signal.aborted;
      if (!stopped && syncVerified && !isReadOnly) {
        // Only sync partial edits if initial repo sync succeeded and run is writable
        await this.flushPushChanges(jobState).catch(() => {});
      }
      const errMsg = stopped
        ? '宿主机已中止该远程任务'
        : err instanceof Error
          ? err.message
          : String(err);
      if (!stopped) jobInfo.status = 'failed';
      jobInfo.error = errMsg;
      jobInfo.finishedAt = Date.now();
      sendReply(peerId, {
        kind: 'job:error',
        runId: msg.runId,
        error: errMsg,
        aborted: stopped,
      });
    } finally {
      this.activeJobs.delete(msg.runId);
      this.recentJobs.unshift({ ...jobInfo });
      if (this.recentJobs.length > 20) this.recentJobs.length = 20;
      this.broadcastLocal?.({ type: 'remote_job:updated', payload: { job: { ...jobInfo } } });

      sandboxCleanup?.();
      if (sandboxCacheDir) {
        fs.rmSync(sandboxCacheDir, { recursive: true, force: true });
      }
      await apiKeyProxy?.close().catch(() => {});
      gitProxyServer?.closeAllConnections?.();
      await new Promise<void>((r) => (gitProxyServer ? gitProxyServer.close(() => r()) : r()));
      mcpProxyServer?.closeAllConnections?.();
      await new Promise<void>((r) => (mcpProxyServer ? mcpProxyServer.close(() => r()) : r()));
      releaseDirLock();
    }
  }

  private async prepareApiKeyProxy(
    engine: EngineConfig,
    tempRoot?: string
  ): Promise<{ proxy: ApiKeyProxyHandle; engine: EngineConfig } | null> {
    const env = engine.envVars ?? {};
    if (engine.type === 'claude' && (env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY)) {
      const targetBaseUrl = env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com';
      const token = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY;
      const injectHeaders: Record<string, string> = env.ANTHROPIC_AUTH_TOKEN
        ? { authorization: `Bearer ${token}`, 'x-api-key': token }
        : { 'x-api-key': token };
      const proxy = await startApiKeyInjectionProxy({
        targetBaseUrl,
        injectHeaders,
        stripHeaders: ['authorization', 'x-api-key'],
      });
      return {
        proxy,
        engine: {
          ...engine,
          envVars: {
            ...env,
            ANTHROPIC_BASE_URL: proxy.proxyBaseUrl,
            ...(env.ANTHROPIC_AUTH_TOKEN ? { ANTHROPIC_AUTH_TOKEN: 'cove-proxy-placeholder' } : {}),
            ...(env.ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY: 'cove-proxy-placeholder' } : {}),
          },
        },
      };
    }

    if (engine.type === 'codex' && env.OPENAI_API_KEY) {
      const targetBaseUrl = env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
      const proxy = await startApiKeyInjectionProxy({
        targetBaseUrl,
        injectHeaders: { authorization: `Bearer ${env.OPENAI_API_KEY}` },
        stripHeaders: ['authorization'],
      });
      let nextCodexHome = env.CODEX_HOME;
      if (env.CODEX_HOME && tempRoot) {
        const isolatedCodexHome = path.join(tempRoot, 'codex-home');
        fs.mkdirSync(isolatedCodexHome, { recursive: true });
        const srcConfig = path.join(env.CODEX_HOME, 'config.toml');
        if (fs.existsSync(srcConfig)) {
          const originalToml = fs.readFileSync(srcConfig, 'utf8');
          const rewritten = originalToml.replace(
            /^(\s*base_url\s*=\s*)(["']).*?\2/gm,
            `$1${JSON.stringify(proxy.proxyBaseUrl)}`
          );
          fs.writeFileSync(path.join(isolatedCodexHome, 'config.toml'), rewritten, { mode: 0o600 });
        }
        nextCodexHome = isolatedCodexHome;
      }
      return {
        proxy,
        engine: {
          ...engine,
          envVars: {
            ...env,
            ...(nextCodexHome ? { CODEX_HOME: nextCodexHome } : {}),
            OPENAI_BASE_URL: proxy.proxyBaseUrl,
            OPENAI_API_KEY: 'cove-proxy-placeholder',
          },
        },
      };
    }

    if (engine.type === 'gemini' && env.GEMINI_API_KEY) {
      const targetBaseUrl =
        env.GOOGLE_GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com';
      const proxy = await startApiKeyInjectionProxy({
        targetBaseUrl,
        injectHeaders: { 'x-goog-api-key': env.GEMINI_API_KEY },
        stripHeaders: ['x-goog-api-key'],
      });
      return {
        proxy,
        engine: {
          ...engine,
          envVars: {
            ...env,
            GOOGLE_GEMINI_BASE_URL: proxy.proxyBaseUrl,
            GEMINI_API_KEY: 'cove-proxy-placeholder',
          },
        },
      };
    }

    return null;
  }

  private async flushPushChanges(
    job: ActiveHostedJob
  ): Promise<{ pushed: boolean; commitSha: string | null }> {
    let result: { pushed: boolean; commitSha: string | null } = {
      pushed: false,
      commitSha: null,
    };
    const next = job.flushPushLock.then(async () => {
      result = await pushChangesToRemoteStagingRef({
        targetDir: job.worktreeDir,
        stagingRef: job.stagingRef,
        commitMessage: `[cove-remote:${job.info.runId}] Changes from ${this.hostIdentity.displayName}`,
      });
    });
    job.flushPushLock = next.catch(() => {});
    await next;
    return result;
  }

  private async startGitHttpBridgeServer(
    job: ActiveHostedJob,
    peerId: string,
    sendReply: PeerReplySender
  ): Promise<{ server: http.Server; baseUrl: string }> {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const reqId = `git_${randomUUID().slice(0, 10)}`;
        const bodyBuf = Buffer.concat(chunks);
        const timer = setTimeout(() => {
          job.pendingGit.delete(reqId);
          if (!res.headersSent) {
            res.writeHead(504).end('Git tunnel timeout');
          }
        }, 45_000);
        job.pendingGit.set(reqId, (gitRes) => {
          clearTimeout(timer);
          const replyBuf = Buffer.from(gitRes.bodyBase64 || '', 'base64');
          res.writeHead(gitRes.status || 200, gitRes.headers);
          res.end(replyBuf);
        });

        const cleanHeaders: Record<string, string> = {};
        if (req.headers['content-type']) {
          cleanHeaders['content-type'] = String(req.headers['content-type']);
        }
        if (req.headers['content-encoding']) {
          cleanHeaders['content-encoding'] = String(req.headers['content-encoding']);
        }
        sendReply(peerId, {
          kind: 'git:req',
          id: reqId,
          runId: job.info.runId,
          method: req.method || 'GET',
          path: req.url || '/',
          headers: cleanHeaders,
          ...(bodyBuf.length > 0 ? { bodyBase64: bodyBuf.toString('base64') } : {}),
        });
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as { port: number };
    return { server, baseUrl: `http://127.0.0.1:${port}/repo.git` };
  }

  private async startMcpBridgeServer(
    job: ActiveHostedJob,
    peerId: string,
    _worktreeDir: string,
    _stagingRef: string,
    sendReply: PeerReplySender
  ): Promise<{ server: http.Server; mcpUrl: string }> {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', async () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        try {
          const rpc = rawBody ? (JSON.parse(rawBody) as { method?: string; params?: { name?: string }; id?: unknown }) : {};
          if (rpc.method === 'tools/call') {
            const toolName = String(rpc.params?.name || '');
            const allowedTools = getAllowedRemoteMcpTools(job.info.trustTier);
            if (!allowedTools.has(toolName)) {
              res.writeHead(403, { 'content-type': 'application/json' });
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: rpc.id ?? null,
                  error: { code: -32003, message: `Remote CLI is not allowed to call tool: ${toolName}` },
                })
              );
              return;
            }
          }
        } catch {
          // forward JSON parsing/validation errors cleanly
        }

        const reqId = `mcp_${randomUUID().slice(0, 10)}`;
        // Generous 5.5m timeout so Human-in-the-Loop approval modals on A have time to be confirmed.
        const timer = setTimeout(() => {
          job.pendingMcp.delete(reqId);
          if (!res.headersSent) {
            res.writeHead(504).end('MCP tunnel timeout');
          }
        }, 330_000);
        job.pendingMcp.set(reqId, (mcpRes) => {
          clearTimeout(timer);
          res.writeHead(mcpRes.status || 200, mcpRes.headers);
          res.end(mcpRes.body);
        });

        const forwardHeaders: Record<string, string> = {};
        if (req.headers['content-type']) {
          forwardHeaders['content-type'] = String(req.headers['content-type']);
        }
        if (req.headers.accept) {
          forwardHeaders.accept = String(req.headers.accept);
        }
        sendReply(peerId, {
          kind: 'mcp:req',
          id: reqId,
          runId: job.info.runId,
          method: req.method || 'POST',
          path: req.url || '/mcp',
          headers: forwardHeaders,
          ...(rawBody ? { body: rawBody } : {}),
        });
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as { port: number };
    return { server, mcpUrl: `http://127.0.0.1:${port}/mcp` };
  }
}
