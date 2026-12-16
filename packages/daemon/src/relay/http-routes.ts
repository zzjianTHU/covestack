import type { AddressInfo } from 'node:net';
import type { Express, NextFunction, Response } from 'express';
import {
  ConnectPeerWorkerSchema,
  CreatePairingTicketSchema,
  type ProjectMemberRole,
  type RemoteTrustTier,
  ResolvePairingClaimSchema,
  RevokeDeviceSchema,
  SubmitPairingClaimSchema,
  UpdateCliSharePolicySchema,
  UpdateProjectCollabSettingsSchema,
  UpdateProjectMemberRoleSchema,
  UpdateRelayConfigSchema,
} from '@coveworker/shared';
import { detectLocalNetworkAddresses } from '../config.js';
import type { PeerWorkerManager } from '../workers/relay-worker.js';
import type { RemoteExecutorHost } from './remote-executor.js';
import type { AuthedRequest } from '../api/local-access.js';
import type { DbHandle } from '../db/database.js';
import {
  authorize,
  getProjectPmoCollabMode,
  listProjectMembers,
  listTrustedDevices,
  removeProjectMember,
  setProjectPmoCollabMode,
  updateProjectMemberRole,
} from './authz.js';
import {
  loadRelayConfigFromDb,
  type RelayBridgeClient,
  saveRelayConfigToDb,
} from './bridge-client.js';
import { type NodeIdentity, toPublicIdentityInfo } from './identity.js';
import type { PairingManager } from './pairing.js';

function sendZodErr(res: Response, err: unknown): void {
  res.status(400).json({
    error: err instanceof Error ? err.message : 'Invalid request payload',
  });
}

function lookupProjectForResource(
  db: DbHandle,
  path: string
): { projectId: string | null; forceOwner?: boolean; exists: boolean } | null {
  let m: RegExpMatchArray | null;

  m = path.match(/^\/api\/projects\/([^/]+)(?:\/(.*))?$/);
  if (m) {
    const projectId = m[1];
    const sub = m[2] ?? '';
    const exists = Boolean(db.prepare('SELECT 1 FROM projects WHERE id = ?').get(projectId));
    const ownerOnlySub =
      sub === '' ||
      sub === 'principles' ||
      sub === 'delivery-profile' ||
      sub === 'delivery/run' ||
      sub === 'goals/clear' ||
      sub === 'pmo/rotate' ||
      sub === 'members' ||
      sub.startsWith('members/') ||
      sub === 'collab-settings';
    return { projectId, forceOwner: ownerOnlySub, exists };
  }

  m = path.match(/^\/api\/goals\/([^/]+)(?:\/(.*))?$/);
  if (m) {
    const row = db.prepare('SELECT project_id FROM goals WHERE id = ?').get(m[1]) as
      | { project_id: string }
      | undefined;
    return { projectId: row?.project_id ?? null, exists: Boolean(row) };
  }

  m = path.match(/^\/api\/sessions\/([^/]+)(?:\/(.*))?$/);
  if (m) {
    const row = db.prepare('SELECT project_id FROM sessions WHERE id = ?').get(m[1]) as
      | { project_id: string }
      | undefined;
    return { projectId: row?.project_id ?? null, exists: Boolean(row) };
  }

  m = path.match(/^\/api\/ideas\/([^/]+)$/);
  if (m) {
    const row = db.prepare('SELECT project_id FROM ideas WHERE id = ?').get(m[1]) as
      | { project_id: string }
      | undefined;
    return { projectId: row?.project_id ?? null, exists: Boolean(row) };
  }

  m = path.match(/^\/api\/decisions\/([^/]+)\/resolve$/);
  if (m) {
    const row = db.prepare('SELECT project_id, risk_type FROM decisions WHERE id = ?').get(m[1]) as
      | { project_id: string; risk_type: string }
      | undefined;
    return {
      projectId: row?.project_id ?? null,
      forceOwner: row?.risk_type === 'destructive',
      exists: Boolean(row),
    };
  }

  m = path.match(/^\/api\/worktrees\/([^/]+)(?:\/(.*))?$/);
  if (m) {
    const sub = m[2] ?? '';
    const row = db.prepare('SELECT project_id FROM worktrees WHERE id = ?').get(m[1]) as
      | { project_id: string }
      | undefined;
    return {
      projectId: row?.project_id ?? null,
      forceOwner: sub === 'merge-local' || sub === 'cleanup',
      exists: Boolean(row),
    };
  }

  m = path.match(/^\/api\/loops\/([^/]+)(?:\/(.*))?$/);
  if (m) {
    const row = db.prepare('SELECT project_id FROM loop_jobs WHERE id = ?').get(m[1]) as
      | { project_id: string }
      | undefined;
    return { projectId: row?.project_id ?? null, exists: Boolean(row) };
  }

  m = path.match(/^\/api\/dependencies\/([^/]+)$/);
  if (m) {
    const row = db.prepare('SELECT project_id FROM goal_dependencies WHERE id = ?').get(m[1]) as
      | { project_id: string }
      | undefined;
    return { projectId: row?.project_id ?? null, exists: Boolean(row) };
  }

  m = path.match(/^\/api\/incidents\/([^/]+)$/);
  if (m) {
    const row = db.prepare('SELECT project_id FROM pmo_incidents WHERE id = ?').get(m[1]) as
      | { project_id: string }
      | undefined;
    return { projectId: row?.project_id ?? null, exists: Boolean(row) };
  }

  m = path.match(/^\/api\/subagents\/([^/]+)(?:\/(.*))?$/);
  if (m && m[1] !== 'spawn') {
    const row = db.prepare('SELECT project_id FROM sessions WHERE id = ?').get(m[1]) as
      | { project_id: string }
      | undefined;
    return { projectId: row?.project_id ?? null, exists: Boolean(row) };
  }

  return null;
}

export function createDeviceAuthzMiddleware(
  db: DbHandle
): (req: AuthedRequest, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    if (!req.path.startsWith('/api/')) {
      next();
      return;
    }

    const actor = req.coveActor ?? { kind: 'local' as const };
    if (actor.kind === 'local') {
      next();
      return;
    }

    if (
      req.path === '/api/health' ||
      req.path === '/api/relay/pair/claim' ||
      req.path === '/api/channels/feishu/callback'
    ) {
      next();
      return;
    }

    if (actor.device.isOwnerDevice) {
      next();
      return;
    }

    const isOwnerOnlyHostRoute =
      req.path.startsWith('/api/relay/') ||
      req.path.startsWith('/api/system/') ||
      req.path === '/api/engines' ||
      req.path.startsWith('/api/engines/') ||
      req.path === '/api/channels' ||
      req.path.startsWith('/api/channels/') ||
      req.path.startsWith('/api/recovery/') ||
      req.path.startsWith('/api/computer/') ||
      req.path.startsWith('/api/tabbit/') ||
      req.path === '/api/skills/content' ||
      req.path.startsWith('/api/screenshots/') ||
      req.path === '/api/roles/apply-recommendation' ||
      (req.path.startsWith('/api/roles') && req.method !== 'GET') ||
      (req.path.startsWith('/api/skills/') && req.method !== 'GET') ||
      (req.path === '/api/projects' && req.method === 'POST');

    if (isOwnerOnlyHostRoute) {
      res.status(403).json({ error: 'Owner device permission required' });
      return;
    }

    const resource = lookupProjectForResource(db, req.path);
    if (resource) {
      if (!resource.exists) {
        res.status(404).json({ error: 'Resource not found' });
        return;
      }
      const requiredRole: ProjectMemberRole =
        req.method === 'GET'
          ? 'observer'
          : req.method === 'DELETE' || resource.forceOwner
            ? 'owner'
            : 'contributor';
      const decision = authorize(db, actor, resource.projectId, requiredRole);
      if (!decision.allowed) {
        res.status(decision.status ?? 403).json({ error: decision.reason ?? 'Forbidden' });
        return;
      }
      next();
      return;
    }

    if (req.method === 'GET') {
      const qProjectId =
        typeof req.query.projectId === 'string' && req.query.projectId.trim()
          ? req.query.projectId.trim()
          : null;
      if (qProjectId) {
        const decision = authorize(db, actor, qProjectId, 'observer');
        if (!decision.allowed) {
          res.status(decision.status ?? 403).json({ error: decision.reason ?? 'Forbidden' });
          return;
        }
      }
      next();
      return;
    }

    const bodyRec = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : null;
    let bodyProjectId =
      typeof bodyRec?.projectId === 'string' && bodyRec.projectId.trim()
        ? bodyRec.projectId.trim()
        : null;
    if (!bodyProjectId && typeof bodyRec?.parentSessionId === 'string' && bodyRec.parentSessionId.trim()) {
      const sRow = db
        .prepare('SELECT project_id FROM sessions WHERE id = ?')
        .get(bodyRec.parentSessionId.trim()) as { project_id: string } | undefined;
      bodyProjectId = sRow?.project_id ?? null;
    }
    if (req.path === '/api/subagents/spawn' && !bodyProjectId) {
      res.status(403).json({ error: 'Project scope required to spawn subagent' });
      return;
    }
    if (bodyProjectId) {
      const decision = authorize(db, actor, bodyProjectId, 'contributor');
      if (!decision.allowed) {
        res.status(decision.status ?? 403).json({ error: decision.reason ?? 'Forbidden' });
        return;
      }
      next();
      return;
    }

    next();
  };
}

export function registerRelayRoutes(options: {
  app: Express;
  db: DbHandle;
  hostIdentity: NodeIdentity;
  pairingManager: PairingManager;
  relayBridge: RelayBridgeClient;
  remoteExecutor?: RemoteExecutorHost;
  peerWorkerManager?: PeerWorkerManager;
  getServerAddress?: () => string | AddressInfo | null;
}): void {
  const {
    app,
    db,
    hostIdentity,
    pairingManager,
    relayBridge,
    remoteExecutor,
    peerWorkerManager,
    getServerAddress,
  } = options;

  app.get('/api/relay/status', (_req, res) => {
    const { config } = loadRelayConfigFromDb(db);
    res.json({
      identity: toPublicIdentityInfo(hostIdentity),
      config,
      runtime: relayBridge.getStatus(),
      pendingClaims: pairingManager.listPendingClaims(),
      devices: listTrustedDevices(db),
    });
  });

  app.patch('/api/relay/config', (req, res) => {
    const parsed = UpdateRelayConfigSchema.safeParse(req.body ?? {});
    if (!parsed.success) return sendZodErr(res, parsed.error);
    const { config } = saveRelayConfigToDb(db, parsed.data);
    relayBridge.reconfigure();
    res.json({
      config,
      runtime: relayBridge.getStatus(),
    });
  });

  app.post('/api/relay/pair/ticket', (req, res) => {
    const parsed = CreatePairingTicketSchema.safeParse(req.body ?? {});
    if (!parsed.success) return sendZodErr(res, parsed.error);
    const ticket = pairingManager.createTicket(parsed.data);
    res.status(201).json(ticket);
  });

  app.post('/api/relay/pair/claim', (req, res) => {
    const parsed = SubmitPairingClaimSchema.safeParse(req.body ?? {});
    if (!parsed.success) return sendZodErr(res, parsed.error);
    const result = pairingManager.submitClaim(parsed.data);
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }
    res.status(201).json(result.claim);
  });

  app.post('/api/relay/pair/resolve', (req, res) => {
    const parsed = ResolvePairingClaimSchema.safeParse(req.body ?? {});
    if (!parsed.success) return sendZodErr(res, parsed.error);
    const result = pairingManager.resolveClaim(parsed.data);
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }
    res.json({
      ok: true,
      approved: result.approved,
      device: result.device,
      deviceToken: result.deviceToken,
    });
  });

  app.get('/api/relay/devices', (_req, res) => {
    res.json(listTrustedDevices(db));
  });

  app.post('/api/relay/devices/:id/revoke', (req, res) => {
    const parsed = RevokeDeviceSchema.safeParse(req.body ?? {});
    if (!parsed.success) return sendZodErr(res, parsed.error);
    const ok = pairingManager.revokeDevice(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Device not found' });
    res.json({ ok: true, id: req.params.id });
  });

  app.post('/api/relay/devices/revoke-all', (_req, res) => {
    const count = pairingManager.revokeAllDevices();
    res.json({ ok: true, revokedCount: count });
  });

  app.get('/api/projects/:id/members', (req, res) => {
    res.json(listProjectMembers(db, req.params.id));
  });

  app.patch('/api/projects/:id/members/:pubkey', (req, res) => {
    const parsed = UpdateProjectMemberRoleSchema.safeParse(req.body ?? {});
    if (!parsed.success) return sendZodErr(res, parsed.error);
    const ok = updateProjectMemberRole(
      db,
      req.params.id,
      decodeURIComponent(req.params.pubkey),
      parsed.data.role
    );
    if (!ok) return res.status(404).json({ error: 'Project member not found' });
    res.json({ ok: true, members: listProjectMembers(db, req.params.id) });
  });

  app.delete('/api/projects/:id/members/:pubkey', (req, res) => {
    const ok = removeProjectMember(db, req.params.id, decodeURIComponent(req.params.pubkey));
    if (!ok) return res.status(404).json({ error: 'Project member not found' });
    res.json({ ok: true, members: listProjectMembers(db, req.params.id) });
  });

  app.get('/api/projects/:id/collab-settings', (req, res) => {
    res.json({ pmoCollabMode: getProjectPmoCollabMode(db, req.params.id) });
  });

  app.patch('/api/projects/:id/collab-settings', (req, res) => {
    const parsed = UpdateProjectCollabSettingsSchema.safeParse(req.body ?? {});
    if (!parsed.success) return sendZodErr(res, parsed.error);
    const mode = setProjectPmoCollabMode(db, req.params.id, parsed.data.pmoCollabMode);
    res.json({ pmoCollabMode: mode });
  });

  app.get('/api/relay/share-policy', (_req, res) => {
    res.json(remoteExecutor?.getSharePolicy() ?? null);
  });

  app.patch('/api/relay/share-policy', (req, res) => {
    if (!remoteExecutor) return res.status(501).json({ error: 'Remote executor unavailable' });
    const parsed = UpdateCliSharePolicySchema.safeParse(req.body ?? {});
    if (!parsed.success) return sendZodErr(res, parsed.error);
    res.json(remoteExecutor.updateSharePolicy(parsed.data));
  });

  app.post('/api/relay/instant-share', (req, res) => {
    if (!remoteExecutor) return res.status(501).json({ error: 'Remote executor unavailable' });
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      trustTier?: RemoteTrustTier;
      label?: string;
      expiresInHours?: number;
    };
    const nextTier: RemoteTrustTier | undefined =
      body.trustTier === 'self_24x7' || body.trustTier === 'friend' ? body.trustTier : undefined;
    const policy = remoteExecutor.updateSharePolicy({
      enabled: true,
      ...(nextTier ? { trustTier: nextTier } : {}),
    });

    const offers = remoteExecutor.listSharableOffers(policy.trustTier);
    const runtime = relayBridge.getStatus();
    const { config } = loadRelayConfigFromDb(db);
    const addr = getServerAddress?.();
    const listenPort = addr && typeof addr === 'object' ? addr.port : Number(process.env.COVE_PORT || 4321);
    const listenHost = addr && typeof addr === 'object' ? addr.address : '127.0.0.1';
    const lanBound =
      listenHost === '0.0.0.0' ||
      listenHost === '::' ||
      (listenHost !== '127.0.0.1' && listenHost !== '::1' && listenHost !== 'localhost');
    const netAddrs = detectLocalNetworkAddresses();
    const bestIp = netAddrs.tailscaleIp || netAddrs.lanIp || '127.0.0.1';

    if (runtime.connected && config.relayUrl.trim()) {
      const ticket = pairingManager.createTicket({
        kind: 'friend_cli',
        trustTier: policy.trustTier,
        ttlSec: 300,
        dailyRunLimit: policy.defaultDailyRunLimit,
        dailyTokenLimit: policy.defaultDailyTokenLimit,
      });
      res.status(201).json({
        mode: 'relay' as const,
        shareUrl: ticket.pairUrl,
        expiresAt: ticket.expiresAt,
        offersCount: offers.length,
        policy,
        lanBound,
        detectedAddress: bestIp,
        listenPort,
      });
      return;
    }

    const baseDirectUrl = config.directUrl.trim() || `http://${bestIp}:${listenPort}`;
    const issued = pairingManager.issueInstantDirectDeviceToken({
      displayName:
        body.label?.trim() ||
        (policy.trustTier === 'self_24x7' ? '我的设备一键接入' : '好友设备一键接入'),
      trustTier: policy.trustTier,
      dailyRunLimit: policy.defaultDailyRunLimit,
      dailyTokenLimit: policy.defaultDailyTokenLimit,
      expiresInHours:
        typeof body.expiresInHours === 'number' && body.expiresInHours > 0
          ? body.expiresInHours
          : policy.trustTier === 'self_24x7'
            ? 24 * 30
            : 24,
    });
    const params = new URLSearchParams({
      url: baseDirectUrl,
      token: issued.deviceToken,
      tier: policy.trustTier,
      name: hostIdentity.displayName,
    });
    res.status(201).json({
      mode: 'direct' as const,
      shareUrl: `coveworker://direct?${params.toString()}`,
      expiresAt: issued.expiresAt,
      offersCount: offers.length,
      policy,
      lanBound,
      detectedAddress: bestIp,
      listenPort,
    });
  });

  app.get('/api/relay/hosted-jobs', (_req, res) => {
    res.json(remoteExecutor?.listHostedJobs() ?? []);
  });

  app.post('/api/relay/hosted-jobs/:runId/stop', (req, res) => {
    if (!remoteExecutor) return res.status(501).json({ error: 'Remote executor unavailable' });
    const stopped = remoteExecutor.stopHostedJob(req.params.runId);
    if (!stopped) return res.status(404).json({ error: 'Hosted job not found or not running' });
    res.json({ ok: true, runId: req.params.runId });
  });

  app.get('/api/relay/peer-workers', (_req, res) => {
    res.json(peerWorkerManager?.listPeers() ?? []);
  });

  app.post('/api/relay/peer-workers/connect', async (req, res) => {
    if (!peerWorkerManager) return res.status(501).json({ error: 'Peer worker manager unavailable' });
    const parsed = ConnectPeerWorkerSchema.safeParse(req.body ?? {});
    if (!parsed.success) return sendZodErr(res, parsed.error);
    try {
      const conn = await peerWorkerManager.connectPeer(parsed.data);
      res.status(201).json(conn);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Connect peer failed' });
    }
  });

  app.delete('/api/relay/peer-workers/:id', (req, res) => {
    if (!peerWorkerManager) return res.status(501).json({ error: 'Peer worker manager unavailable' });
    const ok = peerWorkerManager.removePeer(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Peer worker not found' });
    res.json({ ok: true, id: req.params.id });
  });
}
