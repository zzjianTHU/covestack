import type {
  PmoCollabMode,
  ProjectMemberInfo,
  ProjectMemberRole,
  TrustedDeviceInfo,
} from '@coveworker/shared';
import type { DbHandle } from '../db/database.js';
import { sha256Hex } from './identity.js';

export type RequestActor =
  | { kind: 'local' }
  | { kind: 'device'; device: TrustedDeviceInfo };

export interface AuthzDecision {
  allowed: boolean;
  role?: ProjectMemberRole;
  status?: 401 | 403;
  reason?: string;
}

const ROLE_RANK: Record<ProjectMemberRole, number> = {
  observer: 1,
  contributor: 2,
  owner: 3,
};

export function mapTrustedDeviceRow(row: Record<string, unknown>): TrustedDeviceInfo {
  let relayScopes: string[] = [];
  try {
    const parsed = JSON.parse(String(row.relay_scopes_json || '[]'));
    if (Array.isArray(parsed)) {
      relayScopes = parsed.map((v) => String(v));
    }
  } catch {
    relayScopes = [];
  }
  return {
    id: String(row.id),
    peerPubkey: String(row.peer_pubkey),
    displayName: String(row.display_name),
    isOwnerDevice: Number(row.is_owner_device ?? 0) === 1,
    relayScopes,
    expiresAt: row.expires_at != null ? Number(row.expires_at) : null,
    dailyRunLimit: row.daily_run_limit != null ? Number(row.daily_run_limit) : null,
    dailyTokenLimit: row.daily_token_limit != null ? Number(row.daily_token_limit) : null,
    active: Number(row.active ?? 0) === 1,
    lastSeenAt: row.last_seen_at != null ? Number(row.last_seen_at) : null,
    createdAt: Number(row.created_at),
  };
}

export function mapProjectMemberRow(row: Record<string, unknown>): ProjectMemberInfo {
  return {
    projectId: String(row.project_id),
    peerPubkey: String(row.peer_pubkey),
    role: (row.role as ProjectMemberRole) || 'observer',
    displayName: row.display_name != null ? String(row.display_name) : null,
    githubUsername: row.github_username != null ? String(row.github_username) : null,
    githubVerified: Number(row.github_verified ?? 0) === 1,
    githubPermission: row.github_permission != null ? String(row.github_permission) : null,
    addedByPubkey: row.added_by_pubkey != null ? String(row.added_by_pubkey) : null,
    createdAt: Number(row.created_at),
    revokedAt: row.revoked_at != null ? Number(row.revoked_at) : null,
  };
}

export function ensureProjectOwner(
  db: DbHandle,
  projectId: string,
  ownerPubkey: string
): void {
  const existing = db
    .prepare('SELECT role, revoked_at FROM project_members WHERE project_id = ? AND peer_pubkey = ?')
    .get(projectId, ownerPubkey) as { role: string; revoked_at: number | null } | undefined;
  const now = Date.now();
  if (!existing) {
    db.prepare(
      `INSERT INTO project_members (
        project_id, peer_pubkey, role, github_verified, added_by_pubkey, created_at
      ) VALUES (?, ?, 'owner', 0, ?, ?)`
    ).run(projectId, ownerPubkey, ownerPubkey, now);
    return;
  }
  if (existing.revoked_at != null || existing.role !== 'owner') {
    db.prepare(
      `UPDATE project_members SET role = 'owner', revoked_at = NULL WHERE project_id = ? AND peer_pubkey = ?`
    ).run(projectId, ownerPubkey);
  }
}

export function upsertProjectMember(
  db: DbHandle,
  input: {
    projectId: string;
    peerPubkey: string;
    role: ProjectMemberRole;
    addedByPubkey: string;
    githubUsername?: string | null;
    githubVerified?: boolean;
    githubPermission?: string | null;
  }
): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO project_members (
      project_id, peer_pubkey, role, github_username, github_verified, github_permission, added_by_pubkey, created_at, revoked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
    ON CONFLICT(project_id, peer_pubkey) DO UPDATE SET
      role = excluded.role,
      github_username = COALESCE(excluded.github_username, project_members.github_username),
      github_verified = COALESCE(excluded.github_verified, project_members.github_verified),
      github_permission = COALESCE(excluded.github_permission, project_members.github_permission),
      added_by_pubkey = excluded.added_by_pubkey,
      revoked_at = NULL`
  ).run(
    input.projectId,
    input.peerPubkey,
    input.role,
    input.githubUsername ?? null,
    input.githubVerified ? 1 : 0,
    input.githubPermission ?? null,
    input.addedByPubkey,
    now
  );
}

export function resolveDeviceById(db: DbHandle, deviceId: string): TrustedDeviceInfo | null {
  const row = db
    .prepare('SELECT * FROM trusted_devices WHERE id = ?')
    .get(deviceId) as Record<string, unknown> | undefined;
  if (!row) return null;
  const device = mapTrustedDeviceRow(row);
  if (!device.active) return null;
  if (device.expiresAt != null && device.expiresAt <= Date.now()) return null;
  return device;
}

export function resolveDeviceFromBearer(
  db: DbHandle,
  rawToken: string | undefined | null
): TrustedDeviceInfo | null {
  const trimmed = rawToken?.trim();
  if (!trimmed) return null;
  const hash = sha256Hex(trimmed);
  const row = db
    .prepare('SELECT * FROM trusted_devices WHERE token_hash = ?')
    .get(hash) as Record<string, unknown> | undefined;
  if (!row) return null;
  const device = mapTrustedDeviceRow(row);
  const now = Date.now();
  if (!device.active) return null;
  if (device.expiresAt != null && device.expiresAt <= now) return null;
  db.prepare('UPDATE trusted_devices SET last_seen_at = ? WHERE id = ?').run(now, device.id);
  return { ...device, lastSeenAt: now };
}

export function extractBearerToken(
  authHeader: string | string[] | undefined,
  queryToken?: string
): string | null {
  const header = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (header) {
    const m = header.match(/^Bearer\s+(.+)$/i);
    if (m?.[1]?.trim()) return m[1].trim();
  }
  if (queryToken?.trim()) return queryToken.trim();
  return null;
}

export function authorize(
  db: DbHandle,
  actor: RequestActor,
  projectId: string | null | undefined,
  requiredRole: ProjectMemberRole
): AuthzDecision {
  if (actor.kind === 'local') {
    return { allowed: true, role: 'owner' };
  }

  const device = actor.device;
  if (!device.active || (device.expiresAt != null && device.expiresAt <= Date.now())) {
    return { allowed: false, status: 401, reason: 'Device revoked or expired' };
  }

  if (device.isOwnerDevice) {
    return { allowed: true, role: 'owner' };
  }

  if (!projectId) {
    return {
      allowed: false,
      status: 403,
      reason: 'Owner device required for host-level operations',
    };
  }

  const memberRow = db
    .prepare(
      'SELECT role, revoked_at FROM project_members WHERE project_id = ? AND peer_pubkey = ?'
    )
    .get(projectId, device.peerPubkey) as { role: string; revoked_at: number | null } | undefined;

  if (!memberRow || memberRow.revoked_at != null) {
    return {
      allowed: false,
      status: 403,
      reason: 'No active project membership for this device',
    };
  }

  const role = (memberRow.role as ProjectMemberRole) || 'observer';
  if (ROLE_RANK[role] < ROLE_RANK[requiredRole]) {
    return {
      allowed: false,
      status: 403,
      reason: `Project role "${role}" lacks required "${requiredRole}" permission`,
    };
  }

  return { allowed: true, role };
}

export function listAccessibleProjectIds(db: DbHandle, actor: RequestActor): Set<string> | null {
  if (actor.kind === 'local' || actor.device.isOwnerDevice) {
    return null;
  }
  const rows = db
    .prepare(
      'SELECT project_id FROM project_members WHERE peer_pubkey = ? AND revoked_at IS NULL'
    )
    .all(actor.device.peerPubkey) as Array<{ project_id: string }>;
  return new Set(rows.map((r) => r.project_id));
}

export function listTrustedDevices(db: DbHandle): TrustedDeviceInfo[] {
  const rows = db
    .prepare('SELECT * FROM trusted_devices ORDER BY created_at DESC')
    .all() as Record<string, unknown>[];
  return rows.map(mapTrustedDeviceRow);
}

export function listProjectMembers(db: DbHandle, projectId: string): ProjectMemberInfo[] {
  const rows = db
    .prepare(
      `SELECT pm.*, (
         SELECT td.display_name
         FROM trusted_devices td
         WHERE td.peer_pubkey = pm.peer_pubkey AND td.active = 1
         ORDER BY td.last_seen_at DESC, td.created_at DESC
         LIMIT 1
       ) AS display_name
       FROM project_members pm
       WHERE pm.project_id = ? AND pm.revoked_at IS NULL
       ORDER BY CASE pm.role WHEN 'owner' THEN 0 WHEN 'contributor' THEN 1 ELSE 2 END, pm.created_at ASC`
    )
    .all(projectId) as Record<string, unknown>[];
  return rows.map(mapProjectMemberRow);
}

export function updateProjectMemberRole(
  db: DbHandle,
  projectId: string,
  peerPubkey: string,
  role: ProjectMemberRole
): boolean {
  const res = db
    .prepare(
      'UPDATE project_members SET role = ? WHERE project_id = ? AND peer_pubkey = ? AND revoked_at IS NULL'
    )
    .run(role, projectId, peerPubkey);
  return Number(res.changes) > 0;
}

export function removeProjectMember(
  db: DbHandle,
  projectId: string,
  peerPubkey: string
): boolean {
  const res = db
    .prepare(
      'UPDATE project_members SET revoked_at = ? WHERE project_id = ? AND peer_pubkey = ? AND revoked_at IS NULL'
    )
    .run(Date.now(), projectId, peerPubkey);
  return Number(res.changes) > 0;
}

export function getProjectPmoCollabMode(db: DbHandle, projectId: string): PmoCollabMode {
  const row = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(`pmo_collab_mode:${projectId}`) as { value: string } | undefined;
  return row?.value === 'owner_only' ? 'owner_only' : 'open_queue';
}

export function setProjectPmoCollabMode(
  db: DbHandle,
  projectId: string,
  mode: PmoCollabMode
): PmoCollabMode {
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(`pmo_collab_mode:${projectId}`, mode, Date.now());
  return mode;
}
