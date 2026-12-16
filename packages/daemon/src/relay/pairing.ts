import crypto, { randomUUID } from 'node:crypto';
import type {
  PairingTicketInfo,
  PairingTicketKind,
  PendingPairingRequest,
  ProjectMemberRole,
  RemoteTrustTier,
  ServerWsEvent,
  TrustedDeviceInfo,
} from '@coveworker/shared';
import type { DbHandle } from '../db/database.js';
import {
  listTrustedDevices,
  mapTrustedDeviceRow,
  upsertProjectMember,
} from './authz.js';
import { verifyGitHubRepoPermission } from './github-authz.js';
import {
  buildPairingSignaturePayload,
  type NodeIdentity,
  safeEqualHex,
  sha256Hex,
  verifyEd25519Signature,
} from './identity.js';

interface TicketScopeJson {
  suggestedRole?: ProjectMemberRole;
  trustTier?: RemoteTrustTier;
  dailyRunLimit?: number | null;
  dailyTokenLimit?: number | null;
}

interface InternalClaim {
  request: PendingPairingRequest;
  ticketScope: TicketScopeJson;
  onResolved?: Array<(result: { approved: boolean; deviceId?: string; deviceToken?: string }) => void>;
}

const MAX_CLOCK_SKEW_MS = 5 * 60_000;

export class PairingManager {
  private readonly pendingClaims = new Map<string, InternalClaim>();

  constructor(
    private readonly db: DbHandle,
    private readonly hostIdentity: NodeIdentity,
    private readonly broadcast?: (event: ServerWsEvent) => void,
    private readonly onDeviceRevoked?: (deviceId: string | '*') => void,
    private readonly getRelayEndpoints?: () => {
      relayUrl: string;
      directUrl: string;
      relaySecret?: string;
    }
  ) {}

  createTicket(input: {
    kind?: PairingTicketKind;
    projectId?: string | null;
    ttlSec?: number;
    suggestedRole?: ProjectMemberRole;
    dailyRunLimit?: number | null;
    dailyTokenLimit?: number | null;
    trustTier?: RemoteTrustTier;
  }): PairingTicketInfo {
    const id = `pt_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const secret = crypto.randomBytes(24).toString('base64url');
    const secretHash = sha256Hex(secret);
    const now = Date.now();
    const ttlMs = (input.ttlSec ?? 300) * 1000;
    const expiresAt = now + ttlMs;
    const kind: PairingTicketKind = input.kind ?? 'owner_device';
    const scope: TicketScopeJson = {
      suggestedRole:
        kind === 'owner_device' ? 'owner' : input.suggestedRole ?? 'contributor',
      trustTier:
        kind === 'owner_device'
          ? 'self_24x7'
          : input.trustTier === 'self_24x7'
            ? 'self_24x7'
            : 'friend',
      dailyRunLimit: input.dailyRunLimit ?? null,
      dailyTokenLimit: input.dailyTokenLimit ?? null,
    };

    this.db
      .prepare(
        `INSERT INTO pairing_tickets (
          id, kind, project_id, scope_json, secret_hash, expires_at, used_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`
      )
      .run(
        id,
        kind,
        input.projectId ?? null,
        JSON.stringify(scope),
        secretHash,
        expiresAt,
        now
      );

    const endpoints = this.getRelayEndpoints?.() ?? { relayUrl: '', directUrl: '' };
    const params = new URLSearchParams({
      room: this.hostIdentity.roomId,
      ticket: id,
      secret,
      hostPubkey: this.hostIdentity.pubkey,
    });
    if (endpoints.relayUrl) params.set('relay', endpoints.relayUrl);
    if (endpoints.relaySecret) params.set('rs', endpoints.relaySecret);
    if (endpoints.directUrl) params.set('direct', endpoints.directUrl);
    if (input.projectId) params.set('projectId', input.projectId);

    const baseHref = endpoints.directUrl
      ? `${endpoints.directUrl.replace(/^ws/, 'http').replace(/\/$/, '')}/pair`
      : `coveworker://pair`;
    const pairUrl = `${baseHref}?${params.toString()}`;

    return {
      id,
      kind,
      projectId: input.projectId ?? null,
      roomId: this.hostIdentity.roomId,
      relayUrl: endpoints.relayUrl,
      directUrl: endpoints.directUrl || undefined,
      secret,
      pairUrl,
      expiresAt,
      usedAt: null,
      createdAt: now,
    };
  }

  submitClaim(input: {
    ticketId: string;
    secret: string;
    peerPubkey: string;
    displayName: string;
    signature: string;
    timestamp: number;
    githubUsername?: string;
  }): { ok: true; claim: PendingPairingRequest } | { ok: false; status: number; error: string } {
    const now = Date.now();
    if (Math.abs(now - input.timestamp) > MAX_CLOCK_SKEW_MS) {
      return { ok: false, status: 400, error: 'Pairing claim timestamp expired' };
    }

    const row = this.db
      .prepare('SELECT * FROM pairing_tickets WHERE id = ?')
      .get(input.ticketId) as Record<string, unknown> | undefined;

    if (!row) {
      return { ok: false, status: 404, error: 'Pairing ticket not found' };
    }
    if (row.used_at != null) {
      return { ok: false, status: 409, error: 'Pairing ticket has already been used' };
    }
    if (Number(row.expires_at) <= now) {
      return { ok: false, status: 410, error: 'Pairing ticket has expired' };
    }

    const expectedHash = String(row.secret_hash);
    const providedHash = sha256Hex(input.secret);
    if (!safeEqualHex(expectedHash, providedHash)) {
      return { ok: false, status: 403, error: 'Invalid pairing ticket secret' };
    }

    const sigPayload = buildPairingSignaturePayload({
      ticketId: input.ticketId,
      secret: input.secret,
      peerPubkey: input.peerPubkey,
      displayName: input.displayName,
      timestamp: input.timestamp,
      githubUsername: input.githubUsername,
    });
    if (!verifyEd25519Signature(input.peerPubkey, sigPayload, input.signature)) {
      return { ok: false, status: 403, error: 'Invalid Ed25519 device signature' };
    }

    // Atomic single-use ticket consumption to prevent replay/race conditions
    const consumeRes = this.db
      .prepare(
        'UPDATE pairing_tickets SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?'
      )
      .run(now, input.ticketId, now);

    if (Number(consumeRes.changes) !== 1) {
      return { ok: false, status: 409, error: 'Pairing ticket already consumed or expired' };
    }

    let scope: TicketScopeJson = {};
    try {
      scope = JSON.parse(String(row.scope_json || '{}')) as TicketScopeJson;
    } catch {
      scope = {};
    }

    const kind = (row.kind as PairingTicketKind) || 'owner_device';
    const claimId = `pc_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const claim: PendingPairingRequest = {
      claimId,
      ticketId: input.ticketId,
      kind,
      projectId: (row.project_id as string | null) ?? null,
      peerPubkey: input.peerPubkey,
      displayName: input.displayName.trim(),
      suggestedRole: kind === 'owner_device' ? 'owner' : scope.suggestedRole ?? 'contributor',
      githubUsername: input.githubUsername ?? null,
      githubVerified: false,
      githubPermission: null,
      status: 'pending',
      requestedAt: now,
      expiresAt: now + 10 * 60_000,
    };

    this.pendingClaims.set(claimId, { request: claim, ticketScope: scope });
    this.broadcast?.({
      type: 'pairing:pending',
      payload: { claim },
    });

    if (claim.githubUsername && claim.projectId) {
      const projRow = this.db
        .prepare('SELECT repo_path FROM projects WHERE id = ?')
        .get(claim.projectId) as { repo_path: string } | undefined;
      if (projRow?.repo_path) {
        void verifyGitHubRepoPermission(projRow.repo_path, claim.githubUsername)
          .then((gh) => {
            const cur = this.pendingClaims.get(claimId);
            if (!cur || cur.request.status !== 'pending') return;
            if (!gh.permission) return;
            cur.request.githubVerified = gh.verified;
            cur.request.githubPermission = gh.permission;
            if (cur.request.kind === 'project_member' && gh.suggestedRole) {
              cur.request.suggestedRole = gh.suggestedRole;
            }
            this.broadcast?.({
              type: 'pairing:pending',
              payload: { claim: { ...cur.request } },
            });
          })
          .catch(() => {});
      }
    }

    return { ok: true, claim };
  }

  onClaimResolution(
    claimId: string,
    listener: (result: { approved: boolean; deviceId?: string; deviceToken?: string }) => void
  ): void {
    const entry = this.pendingClaims.get(claimId);
    if (!entry) return;
    entry.onResolved ??= [];
    entry.onResolved.push(listener);
  }

  listPendingClaims(): PendingPairingRequest[] {
    const now = Date.now();
    const out: PendingPairingRequest[] = [];
    for (const [id, entry] of this.pendingClaims.entries()) {
      if (entry.request.status === 'pending' && entry.request.expiresAt <= now) {
        entry.request.status = 'expired';
        this.pendingClaims.delete(id);
        continue;
      }
      if (entry.request.status === 'pending') {
        out.push(entry.request);
      }
    }
    return out;
  }

  resolveClaim(input: {
    claimId: string;
    approve: boolean;
    displayName?: string;
    role?: ProjectMemberRole;
    dailyRunLimit?: number | null;
    dailyTokenLimit?: number | null;
    expiresInDays?: number | null;
  }):
    | {
        ok: true;
        approved: boolean;
        device?: TrustedDeviceInfo;
        deviceToken?: string;
      }
    | { ok: false; status: number; error: string } {
    const entry = this.pendingClaims.get(input.claimId);
    if (!entry) {
      return { ok: false, status: 404, error: 'Pairing claim not found' };
    }
    const now = Date.now();
    if (entry.request.status !== 'pending' || entry.request.expiresAt <= now) {
      this.pendingClaims.delete(input.claimId);
      return { ok: false, status: 409, error: 'Pairing claim is no longer pending' };
    }

    if (!input.approve) {
      entry.request.status = 'rejected';
      this.pendingClaims.delete(input.claimId);
      for (const cb of entry.onResolved ?? []) {
        cb({ approved: false });
      }
      this.broadcast?.({
        type: 'pairing:resolved',
        payload: { claimId: input.claimId, approved: false },
      });
      return { ok: true, approved: false };
    }

    const deviceId = `dev_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const deviceToken = `cwdev_${crypto.randomBytes(32).toString('base64url')}`;
    const tokenHash = sha256Hex(deviceToken);
    const displayName = input.displayName?.trim() || entry.request.displayName;
    const isOwnerDevice = entry.request.kind === 'owner_device';
    const finalRole: ProjectMemberRole = isOwnerDevice
      ? 'owner'
      : input.role ?? entry.request.suggestedRole;

    const deviceTier: RemoteTrustTier = isOwnerDevice
      ? 'self_24x7'
      : entry.ticketScope.trustTier === 'self_24x7'
        ? 'self_24x7'
        : 'friend';
    const scopes: string[] = [entry.request.kind, `tier:${deviceTier}`];
    if (entry.request.projectId) {
      scopes.push(`project:${entry.request.projectId}:${finalRole}`);
    }

    const expiresAt =
      input.expiresInDays != null ? now + input.expiresInDays * 86_400_000 : null;
    const dailyRunLimit =
      input.dailyRunLimit !== undefined
        ? input.dailyRunLimit
        : entry.ticketScope.dailyRunLimit ?? null;
    const dailyTokenLimit =
      input.dailyTokenLimit !== undefined
        ? input.dailyTokenLimit
        : entry.ticketScope.dailyTokenLimit ?? null;

    this.db
      .prepare(
        `INSERT INTO trusted_devices (
          id, peer_pubkey, display_name, is_owner_device, token_hash, relay_scopes_json,
          expires_at, daily_run_limit, daily_token_limit, active, last_seen_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?)`
      )
      .run(
        deviceId,
        entry.request.peerPubkey,
        displayName,
        isOwnerDevice ? 1 : 0,
        tokenHash,
        JSON.stringify(scopes),
        expiresAt,
        dailyRunLimit,
        dailyTokenLimit,
        now
      );

    if (entry.request.projectId) {
      upsertProjectMember(this.db, {
        projectId: entry.request.projectId,
        peerPubkey: entry.request.peerPubkey,
        role: finalRole,
        addedByPubkey: this.hostIdentity.pubkey,
        githubUsername: entry.request.githubUsername,
        githubVerified: entry.request.githubVerified,
        githubPermission: entry.request.githubPermission,
      });
    }

    const deviceRow = this.db
      .prepare('SELECT * FROM trusted_devices WHERE id = ?')
      .get(deviceId) as Record<string, unknown>;
    const device = mapTrustedDeviceRow(deviceRow);

    entry.request.status = 'approved';
    this.pendingClaims.delete(input.claimId);

    for (const cb of entry.onResolved ?? []) {
      cb({ approved: true, deviceId, deviceToken });
    }

    this.broadcast?.({
      type: 'pairing:resolved',
      payload: { claimId: input.claimId, approved: true, deviceId },
    });
    this.broadcast?.({
      type: 'device:updated',
      payload: { devices: listTrustedDevices(this.db) },
    });

    return { ok: true, approved: true, device, deviceToken };
  }

  issueInstantDirectDeviceToken(input: {
    displayName?: string;
    trustTier?: RemoteTrustTier;
    dailyRunLimit?: number | null;
    dailyTokenLimit?: number | null;
    expiresInHours?: number | null;
  }): { device: TrustedDeviceInfo; deviceToken: string; expiresAt: number | null } {
    const now = Date.now();
    const deviceId = `dev_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const deviceToken = `cwdev_${crypto.randomBytes(32).toString('base64url')}`;
    const tokenHash = sha256Hex(deviceToken);
    const syntheticPubkey = `instant_${randomUUID().replace(/-/g, '')}`;
    const displayName = input.displayName?.trim() || `快捷接入 ${new Date(now).toLocaleTimeString()}`;
    const expiresAt =
      input.expiresInHours != null && input.expiresInHours > 0
        ? now + Math.round(input.expiresInHours * 3_600_000)
        : null;

    this.db
      .prepare(
        `INSERT INTO trusted_devices (
          id, peer_pubkey, display_name, is_owner_device, token_hash, relay_scopes_json,
          expires_at, daily_run_limit, daily_token_limit, active, last_seen_at, created_at
        ) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, 1, NULL, ?)`
      )
      .run(
        deviceId,
        syntheticPubkey,
        displayName,
        tokenHash,
        JSON.stringify([
          'friend_cli',
          `tier:${input.trustTier === 'self_24x7' ? 'self_24x7' : 'friend'}`,
        ]),
        expiresAt,
        input.dailyRunLimit ?? null,
        input.dailyTokenLimit ?? null,
        now
      );

    const deviceRow = this.db
      .prepare('SELECT * FROM trusted_devices WHERE id = ?')
      .get(deviceId) as Record<string, unknown>;
    const device = mapTrustedDeviceRow(deviceRow);

    this.broadcast?.({
      type: 'device:updated',
      payload: { devices: listTrustedDevices(this.db) },
    });

    return { device, deviceToken, expiresAt };
  }

  revokeDevice(deviceId: string): boolean {
    const existing = this.db
      .prepare('SELECT id, peer_pubkey FROM trusted_devices WHERE id = ?')
      .get(deviceId) as { id: string; peer_pubkey: string } | undefined;
    if (!existing) return false;

    this.db.prepare('UPDATE trusted_devices SET active = 0 WHERE id = ?').run(deviceId);
    this.onDeviceRevoked?.(deviceId);
    this.broadcast?.({
      type: 'device:updated',
      payload: { devices: listTrustedDevices(this.db) },
    });
    return true;
  }

  revokeAllDevices(): number {
    const res = this.db.prepare('UPDATE trusted_devices SET active = 0 WHERE active = 1').run();
    this.onDeviceRevoked?.('*');
    this.broadcast?.({
      type: 'device:updated',
      payload: { devices: listTrustedDevices(this.db) },
    });
    return Number(res.changes);
  }
}
