import type { TransportMode } from '@coveworker/shared';
import { WebSocket } from 'ws';

export interface RelayTransportStatus {
  connected: boolean;
  mode: TransportMode;
  lastConnectedAt: number | null;
  lastError: string | null;
}

export interface RemoteTransport {
  readonly mode: TransportMode;
  connect(): void;
  disconnect(): void;
  sendToPeer(toPeerId: string, payload: unknown): boolean;
  broadcastToPeers(payload: unknown): boolean;
  isConnected(): boolean;
  onMessage(handler: (fromPeerId: string, payload: unknown) => void): void;
  onPeerEvent(handler: (event: 'joined' | 'left', peerId: string) => void): void;
  onStatusChange(handler: (status: RelayTransportStatus) => void): void;
}

/**
 * Normalizes a user-supplied relay base URL or direct host URL into a clean ws:// or wss:// endpoint.
 * Note: direct mode works seamlessly over LAN IPs, public TLS domains, or an existing Tailscale IP/MagicDNS.
 */
export function normalizeWsBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  let candidate = trimmed;
  if (candidate.startsWith('http://')) {
    candidate = `ws://${candidate.slice('http://'.length)}`;
  } else if (candidate.startsWith('https://')) {
    candidate = `wss://${candidate.slice('https://'.length)}`;
  } else if (!candidate.startsWith('ws://') && !candidate.startsWith('wss://')) {
    candidate = `wss://${candidate}`;
  }
  return candidate.replace(/\/+$/, '');
}

export class RelayWssTransport implements RemoteTransport {
  readonly mode: TransportMode = 'relay';
  private ws: WebSocket | null = null;
  private stopped = true;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private backoffMs = 1000;
  private lastConnectedAt: number | null = null;
  private lastError: string | null = null;

  private messageHandler?: (fromPeerId: string, payload: unknown) => void;
  private peerEventHandler?: (event: 'joined' | 'left', peerId: string) => void;
  private statusHandler?: (status: RelayTransportStatus) => void;

  constructor(
    private readonly options: {
      relayUrl: string;
      roomId: string;
      secret?: string;
      reconnect?: boolean;
    }
  ) {}

  onMessage(handler: (fromPeerId: string, payload: unknown) => void): void {
    this.messageHandler = handler;
  }

  onPeerEvent(handler: (event: 'joined' | 'left', peerId: string) => void): void {
    this.peerEventHandler = handler;
  }

  onStatusChange(handler: (status: RelayTransportStatus) => void): void {
    this.statusHandler = handler;
  }

  isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  private emitStatus(connected: boolean): void {
    this.statusHandler?.({
      connected,
      mode: this.mode,
      lastConnectedAt: this.lastConnectedAt,
      lastError: this.lastError,
    });
  }

  connect(): void {
    const base = normalizeWsBaseUrl(this.options.relayUrl);
    if (!base) {
      this.lastError = 'Relay URL is empty';
      this.emitStatus(false);
      return;
    }

    this.stopped = false;
    this.openSocket(base);
  }

  private openSocket(base: string): void {
    if (this.stopped) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.terminate();
      this.ws = null;
    }

    const endpoint = `${base}/relay?room=${encodeURIComponent(this.options.roomId)}&role=host&peerId=host`;
    const headers: Record<string, string> = {};
    if (this.options.secret) {
      headers['x-relay-secret'] = this.options.secret;
    }

    const ws = new WebSocket(endpoint, { headers });
    this.ws = ws;

    ws.on('open', () => {
      if (this.stopped) {
        ws.close();
        return;
      }
      this.backoffMs = 1000;
      this.lastConnectedAt = Date.now();
      this.lastError = null;
      this.emitStatus(true);
    });

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString()) as {
          type?: string;
          peerId?: string;
          fromPeerId?: string;
          payload?: unknown;
        };
        if (msg.type === 'client_joined' && msg.peerId) {
          this.peerEventHandler?.('joined', msg.peerId);
          return;
        }
        if (msg.type === 'client_left' && msg.peerId) {
          this.peerEventHandler?.('left', msg.peerId);
          return;
        }
        if (msg.type === 'forward' && msg.fromPeerId) {
          this.messageHandler?.(msg.fromPeerId, msg.payload);
        }
      } catch {
        // ignore malformed relay frames
      }
    });

    ws.on('error', (err) => {
      this.lastError = err.message;
      this.emitStatus(false);
    });

    ws.on('close', (code, reason) => {
      const reasonStr = reason.toString();
      if (code === 1008 || code === 4001 || code === 4003) {
        this.lastError = reasonStr || `Relay rejected connection (${code})`;
      }
      this.ws = null;
      this.emitStatus(false);
      if (!this.stopped && this.options.reconnect !== false) {
        const delay = this.backoffMs;
        this.backoffMs = Math.min(this.backoffMs * 2, 30_000);
        this.reconnectTimer = setTimeout(() => this.openSocket(base), delay);
        this.reconnectTimer.unref?.();
      }
    });
  }

  disconnect(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.close();
      this.ws = null;
    }
    this.emitStatus(false);
  }

  sendToPeer(toPeerId: string, payload: unknown): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify({ type: 'relay', toPeerId, payload }));
    return true;
  }

  broadcastToPeers(payload: unknown): boolean {
    return this.sendToPeer('*', payload);
  }
}
