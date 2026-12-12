import type { Express, NextFunction, Response } from 'express';
import {
  ConnectPeerWorkerSchema,
  CreatePairingTicketSchema,
  type ProjectMemberRole,
  ResolvePairingClaimSchema,
  RevokeDeviceSchema,
  SubmitPairingClaimSchema,
  UpdateCliSharePolicySchema,
  UpdateRelayConfigSchema,
} from '@coveworker/shared';
import type { PeerWorkerManager } from '../workers/relay-worker.js';
import type { RemoteExecutorHost } from './remote-executor.js';
import type { AuthedRequest } from '../api/local-access.js';
import type { DbHandle } from '../db/database.js';
import {
  authorize,
  listProjectMembers,
  listTrustedDevices,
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
      sub === 'pmo/rotate';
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
      (req.path === '/api/projects' && req.method === 'POST') ||
      req.path.startsWith('/api/subagents/');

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

    const bodyProjectId =
      req.body && typeof req.body === 'object' && typeof (req.body as { projectId?: unknown }).projectId === 'string'
        ? String((req.body as { projectId: string }).projectId)
        : null;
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
}): void {
  const {
    app,
    db,
    hostIdentity,
    pairingManager,
    relayBridge,
    remoteExecutor,
    peerWorkerManager,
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

  app.get('/api/relay/share-policy', (_req, res) => {
    res.json(remoteExecutor?.getSharePolicy() ?? null);
  });

  app.patch('/api/relay/share-policy', (req, res) => {
    if (!remoteExecutor) return res.status(501).json({ error: 'Remote executor unavailable' });
    const parsed = UpdateCliSharePolicySchema.safeParse(req.body ?? {});
    if (!parsed.success) return sendZodErr(res, parsed.error);
    res.json(remoteExecutor.updateSharePolicy(parsed.data));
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
