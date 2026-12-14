import crypto from 'node:crypto';
import type http from 'node:http';
import type {
  RelayConfig,
  RelayRuntimeStatus,
  ServerWsEvent,
  TrustedDeviceInfo,
} from '@coveworker/shared';
import type { DbHandle } from '../db/database.js';
import {
  authorize,
  listAccessibleProjectIds,
  resolveDeviceById,
  resolveDeviceFromBearer,
} from './authz.js';
import type { NodeIdentity } from './identity.js';
import type { PairingManager } from './pairing.js';
import type { RemoteExecutorHost } from './remote-executor.js';
import type { PeerToHostFrame } from './remote-protocol.js';
import { RelayWssTransport, type RelayTransportStatus } from './transport.js';

export const INTERNAL_BRIDGE_NONCE_HEADER = 'x-cove-bridge-nonce';
export const INTERNAL_BRIDGE_DEVICE_HEADER = 'x-cove-bridge-device-id';

interface SequencedEvent {
  seq: number;
  event: ServerWsEvent;
  projectId: string | null;
}

interface SubscribedPeer {
  peerId: string;
  deviceId: string;
}

interface BridgeHttpRequestFrame {
  kind: 'http:req';
  id: string;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}

interface BridgeWsSubscribeFrame {
  kind: 'ws:subscribe';
  token: string;
  lastSeq?: number;
}

interface BridgePairClaimFrame {
  kind: 'pair:claim';
  id: string;
  ticketId: string;
  secret: string;
  peerPubkey: string;
  displayName: string;
  signature: string;
  timestamp: number;
  githubUsername?: string;
}

interface BridgePeerExecFrame {
  kind: 'peer:frame';
  token: string;
  frame: PeerToHostFrame;
}

type IncomingRelayFrame =
  | BridgeHttpRequestFrame
  | BridgeWsSubscribeFrame
  | BridgePairClaimFrame
  | BridgePeerExecFrame
  | { kind: 'ping'; id?: string };

function extractEventProjectId(event: ServerWsEvent): string | null {
  switch (event.type) {
    case 'run:delta':
    case 'run:trace':
    case 'run:plan':
      return event.payload.projectId ?? null;
    case 'session:updated':
      return event.payload.session.projectId;
    case 'run:status':
      return event.payload.run.projectId;
    case 'board:updated':
      return event.payload.projectId;
    case 'idea:updated':
      return event.payload.projectId;
    case 'decision:created':
    case 'decision:resolved':
      return event.payload.decision.projectId;
    case 'delivery:updated':
      return event.payload.projectId;
    case 'loop:updated':
      return event.payload.projectId;
    default:
      return null;
  }
}

function getBearerFromHeaders(headers?: Record<string, string>): string | null {
  if (!headers) return null;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'authorization') {
      const m = v.match(/^Bearer\s+(.+)$/i);
      if (m?.[1]?.trim()) return m[1].trim();
    }
  }
  return null;
}

export function loadRelayConfigFromDb(db: DbHandle): {
  config: RelayConfig;
  relaySecret: string;
} {
  const rows = db
    .prepare(
      `SELECT key, value, updated_at FROM app_settings WHERE key IN ('relay_config', 'relay_secret')`
    )
    .all() as Array<{ key: string; value: string; updated_at: number }>;
  const byKey = new Map(rows.map((r) => [r.key, r]));
  let parsed: Partial<RelayConfig> = {};
  const cfgRow = byKey.get('relay_config');
  if (cfgRow) {
    try {
      parsed = JSON.parse(cfgRow.value) as Partial<RelayConfig>;
    } catch {
      parsed = {};
    }
  }
  const relaySecret = byKey.get('relay_secret')?.value ?? '';
  const relaySecretSet = relaySecret.length > 0;
  const relaySecretHint = relaySecretSet
    ? `${relaySecret.slice(0, Math.min(3, relaySecret.length))}***`
    : undefined;
  return {
    config: {
      enabled: Boolean(parsed.enabled),
      mode: parsed.mode === 'direct' ? 'direct' : 'relay',
      relayUrl: typeof parsed.relayUrl === 'string' ? parsed.relayUrl : '',
      relaySecretSet,
      relaySecretHint,
      directUrl: typeof parsed.directUrl === 'string' ? parsed.directUrl : '',
      updatedAt: cfgRow?.updated_at ?? 0,
    },
    relaySecret,
  };
}

export function saveRelayConfigToDb(
  db: DbHandle,
  patch: {
    enabled?: boolean;
    mode?: 'relay' | 'direct';
    relayUrl?: string;
    relaySecret?: string | null;
    directUrl?: string;
  }
): { config: RelayConfig; relaySecret: string } {
  const current = loadRelayConfigFromDb(db);
  const now = Date.now();
  const nextRelayUrl =
    patch.relayUrl !== undefined ? patch.relayUrl.trim() : current.config.relayUrl;
  const nextDirectUrl =
    patch.directUrl !== undefined ? patch.directUrl.trim() : current.config.directUrl;
  const nextMode = patch.mode ?? current.config.mode;
  const nextEnabled = patch.enabled !== undefined ? patch.enabled : current.config.enabled;

  if (patch.relaySecret !== undefined) {
    if (patch.relaySecret === null || patch.relaySecret === '') {
      db.prepare(`DELETE FROM app_settings WHERE key = 'relay_secret'`).run();
    } else {
      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ('relay_secret', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).run(patch.relaySecret.trim(), now);
    }
  }

  const nextStored = {
    enabled: nextEnabled,
    mode: nextMode,
    relayUrl: nextRelayUrl,
    directUrl: nextDirectUrl,
  };
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('relay_config', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(JSON.stringify(nextStored), now);

  return loadRelayConfigFromDb(db);
}

export class RelayBridgeClient {
  readonly internalNonce = crypto.randomBytes(24).toString('base64url');
  private transport: RelayWssTransport | null = null;
  private transportStatus: RelayTransportStatus = {
    connected: false,
    mode: 'relay',
    lastConnectedAt: null,
    lastError: null,
  };
  private seqCounter = 0;
  private readonly eventRing: SequencedEvent[] = [];
  private readonly maxRingSize = 500;
  private readonly peers = new Set<string>();
  private readonly subscribers = new Map<string, SubscribedPeer>();
  private localPortResolver: () => number = () => 4310;
  private remoteExecutor: RemoteExecutorHost | null = null;

  constructor(
    private readonly db: DbHandle,
    private readonly hostIdentity: NodeIdentity,
    private readonly pairingManager: PairingManager,
    private readonly broadcastLocal?: (event: ServerWsEvent) => void,
    private readonly onLocalDeviceDisconnect?: (deviceId: string | '*') => void
  ) {}

  setLocalPortResolver(resolver: () => number): void {
    this.localPortResolver = resolver;
  }

  setRemoteExecutor(executor: RemoteExecutorHost): void {
    this.remoteExecutor = executor;
  }

  getStatus(): RelayRuntimeStatus {
    const { config } = loadRelayConfigFromDb(this.db);
    return {
      connected: this.transport?.isConnected() ?? false,
      mode: config.mode,
      relayUrl: config.relayUrl,
      directUrl: config.directUrl,
      roomId: this.hostIdentity.roomId,
      connectedPeers: this.peers.size,
      lastConnectedAt: this.transportStatus.lastConnectedAt,
      lastError: this.transportStatus.lastError,
      seq: this.seqCounter,
    };
  }

  start(): void {
    this.reconfigure();
  }

  stop(): void {
    if (this.transport) {
      this.transport.disconnect();
      this.transport = null;
    }
    this.peers.clear();
    this.subscribers.clear();
    this.transportStatus = {
      connected: false,
      mode: this.transportStatus.mode,
      lastConnectedAt: this.transportStatus.lastConnectedAt,
      lastError: null,
    };
  }

  reconfigure(): void {
    this.stop();
    const { config, relaySecret } = loadRelayConfigFromDb(this.db);
    this.transportStatus = {
      connected: false,
      mode: config.mode,
      lastConnectedAt: this.transportStatus.lastConnectedAt,
      lastError: null,
    };
    if (!config.enabled || !config.relayUrl.trim()) {
      this.emitRelayStatus();
      return;
    }

    const transport = new RelayWssTransport({
      relayUrl: config.relayUrl,
      roomId: this.hostIdentity.roomId,
      secret: relaySecret || undefined,
    });
    this.transport = transport;

    transport.onPeerEvent((event, peerId) => {
      if (event === 'joined') {
        this.peers.add(peerId);
      } else {
        this.peers.delete(peerId);
        this.subscribers.delete(peerId);
      }
      this.emitRelayStatus();
    });

    transport.onStatusChange((status) => {
      this.transportStatus = status;
      this.emitRelayStatus();
    });

    transport.onMessage((fromPeerId, payload) => {
      void this.handlePeerMessage(fromPeerId, payload);
    });

    transport.connect();
  }

  private emitRelayStatus(): void {
    this.broadcastLocal?.({
      type: 'relay:status',
      payload: { status: this.getStatus() },
    });
  }

  disconnectDevice(deviceId: string | '*'): void {
    for (const [peerId, sub] of this.subscribers.entries()) {
      if (deviceId === '*' || sub.deviceId === deviceId) {
        this.transport?.sendToPeer(peerId, {
          kind: 'ws:revoked',
          reason: 'Device access has been revoked by host',
        });
        this.subscribers.delete(peerId);
      }
    }
    this.onLocalDeviceDisconnect?.(deviceId);
  }

  /**
   * Records an outbound ServerWsEvent into the monotonic seq buffer and forwards
   * authorized events to subscribed remote peers over the active relay transport.
   */
  publishServerEvent(event: ServerWsEvent): void {
    const seq = ++this.seqCounter;
    const projectId = extractEventProjectId(event);
    this.eventRing.push({ seq, event, projectId });
    if (this.eventRing.length > this.maxRingSize) {
      this.eventRing.shift();
    }

    if (!this.transport?.isConnected() || this.subscribers.size === 0) return;

    for (const [peerId, sub] of this.subscribers.entries()) {
      const device = resolveDeviceById(this.db, sub.deviceId);
      if (!device) {
        this.subscribers.delete(peerId);
        this.transport.sendToPeer(peerId, {
          kind: 'ws:revoked',
          reason: 'Device revoked or expired',
        });
        continue;
      }
      if (!this.canDeviceReceiveEvent(device, event, projectId)) continue;
      this.transport.sendToPeer(peerId, {
        kind: 'ws:event',
        seq,
        event,
      });
    }
  }

  private canDeviceReceiveEvent(
    device: TrustedDeviceInfo,
    event: ServerWsEvent,
    projectId: string | null
  ): boolean {
    if (device.isOwnerDevice) return true;
    if (
      event.type === 'relay:status' ||
      event.type === 'pairing:pending' ||
      event.type === 'pairing:resolved' ||
      event.type === 'device:updated'
    ) {
      return false;
    }
    if (!projectId) {
      // Session/global broadcasts: allow non-sensitive global events or restrict when projectId absent
      return event.type === 'roles:updated' || event.type === 'engine:health';
    }
    return authorize(this.db, { kind: 'device', device }, projectId, 'observer').allowed;
  }

  private async handlePeerMessage(fromPeerId: string, payload: unknown): Promise<void> {
    if (!payload || typeof payload !== 'object') return;
    const frame = payload as Partial<IncomingRelayFrame>;

    if (frame.kind === 'ping') {
      this.transport?.sendToPeer(fromPeerId, { kind: 'pong', id: frame.id });
      return;
    }

    if (frame.kind === 'peer:frame') {
      if (!this.remoteExecutor || !frame.frame || !frame.token) return;
      const device = resolveDeviceFromBearer(this.db, frame.token);
      if (!device) {
        const innerRunId =
          frame.frame && 'runId' in frame.frame ? frame.frame.runId : '';
        this.transport?.sendToPeer(fromPeerId, {
          kind: 'peer:frame',
          frame: {
            kind: 'job:error',
            runId: innerRunId,
            error: 'Unauthorized or revoked peer device token',
          },
        });
        return;
      }
      await this.remoteExecutor.handlePeerFrame(
        fromPeerId,
        device,
        frame.frame,
        (targetPeerId, replyFrame) => {
          this.transport?.sendToPeer(targetPeerId, {
            kind: 'peer:frame',
            frame: replyFrame,
          });
        }
      );
      return;
    }

    if (frame.kind === 'pair:claim') {
      if (!frame.id || !frame.ticketId || !frame.secret || !frame.peerPubkey || !frame.displayName || !frame.signature || !frame.timestamp) {
        this.transport?.sendToPeer(fromPeerId, {
          kind: 'pair:result',
          id: frame.id,
          ok: false,
          error: 'Malformed pairing claim',
        });
        return;
      }
      const res = this.pairingManager.submitClaim({
        ticketId: frame.ticketId,
        secret: frame.secret,
        peerPubkey: frame.peerPubkey,
        displayName: frame.displayName,
        signature: frame.signature,
        timestamp: frame.timestamp,
        githubUsername: frame.githubUsername,
      });
      if (!res.ok) {
        this.transport?.sendToPeer(fromPeerId, {
          kind: 'pair:result',
          id: frame.id,
          ok: false,
          status: res.status,
          error: res.error,
        });
        return;
      }
      this.pairingManager.onClaimResolution(res.claim.claimId, (resolved) => {
        this.transport?.sendToPeer(fromPeerId, {
          kind: 'pair:result',
          id: frame.id,
          claimId: res.claim.claimId,
          ok: resolved.approved,
          approved: resolved.approved,
          deviceId: resolved.deviceId,
          deviceToken: resolved.deviceToken,
        });
      });
      this.transport?.sendToPeer(fromPeerId, {
        kind: 'pair:pending_ack',
        id: frame.id,
        claimId: res.claim.claimId,
      });
      return;
    }

    if (frame.kind === 'ws:subscribe') {
      const device = resolveDeviceFromBearer(this.db, frame.token);
      if (!device) {
        this.transport?.sendToPeer(fromPeerId, {
          kind: 'ws:error',
          status: 401,
          error: 'Invalid or revoked device token',
        });
        return;
      }
      this.subscribers.set(fromPeerId, { peerId: fromPeerId, deviceId: device.id });
      const lastSeq = typeof frame.lastSeq === 'number' ? frame.lastSeq : 0;
      const accessible = listAccessibleProjectIds(this.db, { kind: 'device', device });
      const replay: Array<{ seq: number; event: ServerWsEvent }> = [];
      for (const item of this.eventRing) {
        if (item.seq <= lastSeq) continue;
        if (item.projectId && accessible && !accessible.has(item.projectId)) continue;
        if (!this.canDeviceReceiveEvent(device, item.event, item.projectId)) continue;
        replay.push({ seq: item.seq, event: item.event });
      }
      this.transport?.sendToPeer(fromPeerId, {
        kind: 'ws:subscribed',
        currentSeq: this.seqCounter,
        replay,
      });
      return;
    }

    if (frame.kind === 'http:req') {
      await this.handleHttpForward(fromPeerId, frame as BridgeHttpRequestFrame);
    }
  }

  private async handleHttpForward(
    fromPeerId: string,
    frame: BridgeHttpRequestFrame
  ): Promise<void> {
    let parsedPath: URL | null = null;
    if (frame.path && !frame.path.includes('..')) {
      try {
        parsedPath = new URL(frame.path, 'http://127.0.0.1');
      } catch {
        parsedPath = null;
      }
    }
    if (!frame.id || !frame.method || !parsedPath || !parsedPath.pathname.startsWith('/api/')) {
      this.transport?.sendToPeer(fromPeerId, {
        kind: 'http:res',
        id: frame.id,
        status: 400,
        body: JSON.stringify({ error: 'Relay HTTP proxy only permits /api/* paths' }),
      });
      return;
    }

    const token = getBearerFromHeaders(frame.headers);
    const device = resolveDeviceFromBearer(this.db, token);
    if (!device) {
      this.transport?.sendToPeer(fromPeerId, {
        kind: 'http:res',
        id: frame.id,
        status: 401,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'Unauthorized or revoked device token' }),
      });
      return;
    }

    const port = this.localPortResolver();
    const targetUrl = `http://127.0.0.1:${port}${parsedPath.pathname}${parsedPath.search}`;
    const forwardHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(frame.headers ?? {})) {
      const lower = k.toLowerCase();
      if (
        lower === 'host' ||
        lower === 'content-length' ||
        lower === INTERNAL_BRIDGE_NONCE_HEADER ||
        lower === INTERNAL_BRIDGE_DEVICE_HEADER
      ) {
        continue;
      }
      forwardHeaders[k] = v;
    }
    forwardHeaders[INTERNAL_BRIDGE_NONCE_HEADER] = this.internalNonce;
    forwardHeaders[INTERNAL_BRIDGE_DEVICE_HEADER] = device.id;

    try {
      const method = frame.method.toUpperCase();
      const response = await fetch(targetUrl, {
        method,
        headers: forwardHeaders,
        body: method === 'GET' || method === 'HEAD' ? undefined : frame.body,
      });
      const text = await response.text();
      const respHeaders: Record<string, string> = {};
      const ct = response.headers.get('content-type');
      if (ct) respHeaders['content-type'] = ct;
      this.transport?.sendToPeer(fromPeerId, {
        kind: 'http:res',
        id: frame.id,
        status: response.status,
        headers: respHeaders,
        body: text,
      });
    } catch (err) {
      this.transport?.sendToPeer(fromPeerId, {
        kind: 'http:res',
        id: frame.id,
        status: 502,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          error: err instanceof Error ? err.message : 'Local bridge dispatch failed',
        }),
      });
    }
  }
}

export function verifyInternalBridgeRequest(
  req: http.IncomingMessage,
  expectedNonce: string,
  db: DbHandle
): TrustedDeviceInfo | null {
  const nonceHeader = req.headers[INTERNAL_BRIDGE_NONCE_HEADER];
  const deviceHeader = req.headers[INTERNAL_BRIDGE_DEVICE_HEADER];
  const nonce = Array.isArray(nonceHeader) ? nonceHeader[0] : nonceHeader;
  const deviceId = Array.isArray(deviceHeader) ? deviceHeader[0] : deviceHeader;
  if (!nonce || !deviceId) return null;
  const bufA = Buffer.from(nonce, 'utf8');
  const bufB = Buffer.from(expectedNonce, 'utf8');
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    return null;
  }
  return resolveDeviceById(db, deviceId);
}
