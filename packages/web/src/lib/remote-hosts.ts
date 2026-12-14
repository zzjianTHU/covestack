import type { PendingPairingRequest, ServerWsEvent } from '@coveworker/shared';

export interface RemoteHostProfile {
  id: string;
  name: string;
  mode: 'direct' | 'relay';
  directUrl?: string;
  relayUrl?: string;
  relaySecret?: string;
  roomId?: string;
  deviceToken: string;
  hostPubkey?: string;
  addedAt: number;
}

export interface ParsedPairLink {
  roomId: string;
  ticketId: string;
  secret: string;
  relayUrl?: string;
  relaySecret?: string;
  directUrl?: string;
  hostPubkey?: string;
  projectId?: string;
}

interface StoredBrowserIdentity {
  pubkey: string;
  jwkPrivate: JsonWebKey;
}

const HOSTS_KEY = 'covestack-remote-hosts';
const ACTIVE_HOST_KEY = 'covestack-active-host';
const BROWSER_IDENTITY_KEY = 'covestack-browser-identity';
const PEER_ID_KEY = 'covestack-browser-peer-id';

export function listRemoteHosts(): RemoteHostProfile[] {
  try {
    const raw = localStorage.getItem(HOSTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as RemoteHostProfile[]) : [];
  } catch {
    return [];
  }
}

export function saveRemoteHost(profile: RemoteHostProfile): RemoteHostProfile[] {
  const current = listRemoteHosts().filter((h) => h.id !== profile.id);
  const next = [profile, ...current];
  localStorage.setItem(HOSTS_KEY, JSON.stringify(next));
  return next;
}

export function removeRemoteHost(id: string): RemoteHostProfile[] {
  const next = listRemoteHosts().filter((h) => h.id !== id);
  localStorage.setItem(HOSTS_KEY, JSON.stringify(next));
  if (getActiveHostId() === id) {
    setActiveHostId('local');
  }
  return next;
}

export function getActiveHostId(): string {
  return localStorage.getItem(ACTIVE_HOST_KEY) || 'local';
}

export function setActiveHostId(id: string): void {
  localStorage.setItem(ACTIVE_HOST_KEY, id || 'local');
}

export function getActiveRemoteHost(): RemoteHostProfile | null {
  const id = getActiveHostId();
  if (!id || id === 'local') return null;
  return listRemoteHosts().find((h) => h.id === id) ?? null;
}

export function getBrowserPeerId(): string {
  let id = localStorage.getItem(PEER_ID_KEY);
  if (!id) {
    id = `web_${crypto.randomUUID().slice(0, 12)}`;
    localStorage.setItem(PEER_ID_KEY, id);
  }
  return id;
}

export function normalizeHttpBase(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (trimmed.startsWith('ws://')) return `http://${trimmed.slice(5)}`;
  if (trimmed.startsWith('wss://')) return `https://${trimmed.slice(6)}`;
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) return trimmed;
  return `https://${trimmed}`;
}

export function normalizeWsBase(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (trimmed.startsWith('http://')) return `ws://${trimmed.slice(7)}`;
  if (trimmed.startsWith('https://')) return `wss://${trimmed.slice(8)}`;
  if (trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) return trimmed;
  return `wss://${trimmed}`;
}

export function parsePairUrl(rawInput: string): ParsedPairLink | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;
  try {
    const normalized = trimmed.startsWith('?')
      ? `https://pair.local/pair${trimmed}`
      : trimmed;
    const url = new URL(normalized);
    const ticketId = url.searchParams.get('ticket') || '';
    const secret = url.searchParams.get('secret') || '';
    const roomId = url.searchParams.get('room') || '';
    if (!ticketId || !secret || !roomId) return null;
    return {
      roomId,
      ticketId,
      secret,
      relayUrl: url.searchParams.get('relay') || undefined,
      relaySecret: url.searchParams.get('rs') || undefined,
      directUrl: url.searchParams.get('direct') || undefined,
      hostPubkey: url.searchParams.get('hostPubkey') || undefined,
      projectId: url.searchParams.get('projectId') || undefined,
    };
  } catch {
    return null;
  }
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export async function getOrCreateBrowserIdentity(): Promise<{
  pubkey: string;
  sign: (payload: string) => Promise<string>;
}> {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('浏览器签名需要 HTTPS 或 localhost 安全上下文');
  }

  let stored: StoredBrowserIdentity | null = null;
  try {
    const raw = localStorage.getItem(BROWSER_IDENTITY_KEY);
    if (raw) stored = JSON.parse(raw) as StoredBrowserIdentity;
  } catch {
    stored = null;
  }

  let privateKey: CryptoKey | null = null;
  if (stored?.pubkey && stored?.jwkPrivate) {
    try {
      privateKey = await crypto.subtle.importKey(
        'jwk',
        stored.jwkPrivate,
        { name: 'Ed25519' },
        false,
        ['sign']
      );
    } catch {
      privateKey = null;
    }
  }

  if (!privateKey || !stored) {
    let pair: CryptoKeyPair;
    try {
      pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
        'sign',
        'verify',
      ])) as CryptoKeyPair;
    } catch {
      throw new Error('当前浏览器不支持 Ed25519 WebCrypto，请升级浏览器或改用手动直连 Token');
    }
    const spkiBuf = await crypto.subtle.exportKey('spki', pair.publicKey);
    const jwkPrivate = await crypto.subtle.exportKey('jwk', pair.privateKey);
    const pubkey = bytesToBase64Url(new Uint8Array(spkiBuf));
    localStorage.setItem(BROWSER_IDENTITY_KEY, JSON.stringify({ pubkey, jwkPrivate }));
    stored = { pubkey, jwkPrivate };
    privateKey = pair.privateKey;
  }

  const signingKey = privateKey;
  return {
    pubkey: stored.pubkey,
    sign: async (payload: string) => {
      const encoded = new TextEncoder().encode(payload);
      const sigBuf = await crypto.subtle.sign({ name: 'Ed25519' }, signingKey, encoded);
      return bytesToBase64Url(new Uint8Array(sigBuf));
    },
  };
}

export function buildBrowserPairingPayload(params: {
  ticketId: string;
  secret: string;
  peerPubkey: string;
  displayName: string;
  timestamp: number;
  githubUsername?: string;
}): string {
  return [
    'coveworker-pair-v1',
    params.ticketId,
    params.secret,
    params.peerPubkey,
    params.displayName,
    String(params.timestamp),
    params.githubUsername ?? '',
  ].join('\n');
}

interface PendingHttpCall {
  resolve: (res: { status: number; body: string }) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

class RelayBrowserTunnel {
  private ws: WebSocket | null = null;
  private connectPromise: Promise<WebSocket> | null = null;
  private endpointKey = '';
  private readonly pendingHttp = new Map<string, PendingHttpCall>();

  private buildWsUrl(relayUrl: string, roomId: string, relaySecret?: string): string {
    const base = normalizeWsBase(relayUrl);
    const params = new URLSearchParams({
      room: roomId,
      role: 'client',
      peerId: getBrowserPeerId(),
    });
    if (relaySecret?.trim()) {
      params.set('secret', relaySecret.trim());
    }
    return `${base}/relay?${params.toString()}`;
  }

  async ensureConnected(
    relayUrl: string,
    roomId: string,
    relaySecret?: string
  ): Promise<WebSocket> {
    const endpoint = this.buildWsUrl(relayUrl, roomId, relaySecret);
    if (this.ws?.readyState === WebSocket.OPEN && this.endpointKey === endpoint) {
      return this.ws;
    }
    if (this.connectPromise && this.endpointKey === endpoint) {
      return this.connectPromise;
    }

    this.close();
    this.endpointKey = endpoint;
    this.connectPromise = new Promise<WebSocket>((resolve, reject) => {
      const sock = new WebSocket(endpoint);
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          sock.close();
          reject(new Error('连接中继服务器超时'));
        }
      }, 10_000);

      sock.onopen = () => {
        this.ws = sock;
      };

      sock.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as {
            type?: string;
            hostOnline?: boolean;
            payload?: Record<string, unknown>;
          };
          if (msg.type === 'welcome' && !settled) {
            settled = true;
            clearTimeout(timer);
            resolve(sock);
            return;
          }
          if (msg.type === 'forward' && msg.payload) {
            const payload = msg.payload;
            if (payload.kind === 'http:res' && typeof payload.id === 'string') {
              const pending = this.pendingHttp.get(payload.id);
              if (pending) {
                clearTimeout(pending.timer);
                this.pendingHttp.delete(payload.id);
                pending.resolve({
                  status: Number(payload.status ?? 200),
                  body: String(payload.body ?? ''),
                });
              }
            }
          }
        } catch {
          // ignore malformed frame
        }
      };

      sock.onerror = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error('无法连接到中继 WebSocket'));
        }
      };

      sock.onclose = () => {
        if (this.ws === sock) {
          this.ws = null;
          this.connectPromise = null;
        }
        for (const [id, item] of this.pendingHttp.entries()) {
          clearTimeout(item.timer);
          item.reject(new Error('中继连接已断开'));
          this.pendingHttp.delete(id);
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error('中继连接已关闭'));
        }
      };
    });

    try {
      return await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  async requestHttp(
    host: RemoteHostProfile,
    method: string,
    path: string,
    body?: string
  ): Promise<{ status: number; body: string }> {
    if (!host.relayUrl || !host.roomId) {
      throw new Error('远程节点缺少 Relay URL 或 Room ID');
    }
    const sock = await this.ensureConnected(host.relayUrl, host.roomId, host.relaySecret);
    const id = `req_${crypto.randomUUID().slice(0, 12)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingHttp.delete(id);
        reject(new Error(`远程请求超时: ${path}`));
      }, 20_000);
      this.pendingHttp.set(id, { resolve, reject, timer });
      sock.send(
        JSON.stringify({
          kind: 'http:req',
          id,
          method,
          path,
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${host.deviceToken}`,
          },
          body,
        })
      );
    });
  }

  close(): void {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.connectPromise = null;
  }
}

export const sharedRelayTunnel = new RelayBrowserTunnel();

export async function submitRelayPairingClaim(params: {
  relayUrl: string;
  roomId: string;
  relaySecret?: string;
  ticketId: string;
  secret: string;
  peerPubkey: string;
  displayName: string;
  signature: string;
  timestamp: number;
  githubUsername?: string;
  onPendingApproval?: (claimId: string) => void;
}): Promise<{ approved: boolean; deviceId?: string; deviceToken?: string }> {
  const base = normalizeWsBase(params.relayUrl);
  const query = new URLSearchParams({
    room: params.roomId,
    role: 'client',
    peerId: getBrowserPeerId(),
  });
  if (params.relaySecret?.trim()) query.set('secret', params.relaySecret.trim());
  const ws = new WebSocket(`${base}/relay?${query.toString()}`);
  const id = `claim_${crypto.randomUUID().slice(0, 10)}`;

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error('等待宿主机审批超时（请确认宿主机已点击批准）'));
    }, 120_000);

    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          kind: 'pair:claim',
          id,
          ticketId: params.ticketId,
          secret: params.secret,
          peerPubkey: params.peerPubkey,
          displayName: params.displayName,
          signature: params.signature,
          timestamp: params.timestamp,
          ...(params.githubUsername?.trim() ? { githubUsername: params.githubUsername.trim() } : {}),
        })
      );
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          type?: string;
          error?: string;
          payload?: Record<string, unknown>;
        };
        if (msg.type === 'error' && msg.error === 'host_offline') {
          clearTimeout(timer);
          ws.close();
          reject(new Error('目标宿主机当前未接入中继房间'));
          return;
        }
        if (msg.type === 'forward' && msg.payload) {
          const p = msg.payload;
          if (p.kind === 'pair:pending_ack' && p.id === id) {
            params.onPendingApproval?.(String(p.claimId ?? ''));
          } else if (p.kind === 'pair:result' && p.id === id) {
            clearTimeout(timer);
            ws.close();
            if (p.ok === false && p.error) {
              reject(new Error(String(p.error)));
              return;
            }
            resolve({
              approved: Boolean(p.approved),
              deviceId: p.deviceId ? String(p.deviceId) : undefined,
              deviceToken: p.deviceToken ? String(p.deviceToken) : undefined,
            });
          }
        }
      } catch {
        // ignore
      }
    };

    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error('连接中继失败，请检查 Relay URL 或 Secret'));
    };
  });
}

export function subscribeRelayEvents(options: {
  host: RemoteHostProfile;
  onOpen: () => void;
  onClose: () => void;
  onEvent: (event: ServerWsEvent) => void;
  onRevoked: (reason: string) => void;
}): () => void {
  const { host, onOpen, onClose, onEvent, onRevoked } = options;
  let closed = false;
  let ws: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSeq = 0;

  const connect = () => {
    if (closed || !host.relayUrl || !host.roomId) return;
    const base = normalizeWsBase(host.relayUrl);
    const query = new URLSearchParams({
      room: host.roomId,
      role: 'client',
      peerId: `${getBrowserPeerId()}-sub`,
    });
    if (host.relaySecret?.trim()) query.set('secret', host.relaySecret.trim());
    ws = new WebSocket(`${base}/relay?${query.toString()}`);

    ws.onopen = () => {
      ws?.send(
        JSON.stringify({
          kind: 'ws:subscribe',
          token: host.deviceToken,
          lastSeq,
        })
      );
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          type?: string;
          hostOnline?: boolean;
          payload?: Record<string, unknown>;
        };
        if (msg.type === 'host_online') {
          ws?.send(
            JSON.stringify({
              kind: 'ws:subscribe',
              token: host.deviceToken,
              lastSeq,
            })
          );
          return;
        }
        if (msg.type === 'host_offline') {
          onClose();
          return;
        }
        if (msg.type !== 'forward' || !msg.payload) return;
        const p = msg.payload;
        if (p.kind === 'ws:subscribed') {
          if (typeof p.currentSeq === 'number') {
            lastSeq = Math.max(lastSeq, p.currentSeq);
          }
          onOpen();
          if (Array.isArray(p.replay)) {
            for (const item of p.replay as Array<{ seq?: number; event?: ServerWsEvent }>) {
              if (typeof item.seq === 'number') lastSeq = Math.max(lastSeq, item.seq);
              if (item.event) onEvent(item.event);
            }
          }
          return;
        }
        if (p.kind === 'ws:event' && p.event) {
          if (typeof p.seq === 'number') lastSeq = Math.max(lastSeq, p.seq);
          onEvent(p.event as ServerWsEvent);
          return;
        }
        if (p.kind === 'ws:revoked') {
          closed = true;
          onRevoked(String(p.reason || '设备权限已被宿主机吊销'));
          ws?.close();
        }
      } catch {
        // ignore
      }
    };

    ws.onclose = () => {
      if (!closed) {
        onClose();
        reconnectTimer = setTimeout(connect, 2500);
      }
    };
  };

  connect();
  return () => {
    closed = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    ws?.close();
  };
}

export type ClaimWaiterHandle = PendingPairingRequest;
