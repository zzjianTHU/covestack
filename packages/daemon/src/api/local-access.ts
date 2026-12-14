import type { IncomingMessage } from 'node:http';
import type { NextFunction, Request, Response } from 'express';
import type { DbHandle } from '../db/database.js';
import {
  extractBearerToken,
  type RequestActor,
  resolveDeviceFromBearer,
} from '../relay/authz.js';
import { verifyInternalBridgeRequest } from '../relay/bridge-client.js';

/**
 * The daemon can start CLI agents and run commands, so unauthenticated requests
 * are restricted to local clients. Remote devices may access the daemon either
 * via the internal authenticated WSS relay bridge or directly (e.g. Tailscale/LAN/TLS)
 * with an active Bearer deviceToken.
 */

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const TAURI_ORIGINS = new Set(['tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost']);

function envList(name: string): string[] {
  return (process.env[name] || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function hostnameOf(hostHeader: string): string {
  const host = hostHeader.trim().toLowerCase();
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end === -1 ? host : host.slice(0, end + 1);
  }
  const colon = host.lastIndexOf(':');
  return colon === -1 ? host : host.slice(0, colon);
}

export function isAllowedHost(hostHeader: string | undefined): boolean {
  const extra = envList('COVE_ALLOWED_HOSTS');
  if (extra.includes('*')) return true;
  if (!hostHeader) return false;
  const hostname = hostnameOf(hostHeader);
  return LOOPBACK_HOSTNAMES.has(hostname) || extra.includes(hostname);
}

export function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  const normalized = origin.trim().toLowerCase();
  if (TAURI_ORIGINS.has(normalized) || envList('COVE_ALLOWED_ORIGINS').includes(normalized)) {
    return true;
  }
  try {
    const url = new URL(normalized);
    return (url.protocol === 'http:' || url.protocol === 'https:') && LOOPBACK_HOSTNAMES.has(url.hostname);
  } catch {
    return false;
  }
}

export function isAllowedLocalRequest(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  return isAllowedHost(req.headers.host) && isAllowedOrigin(Array.isArray(origin) ? origin[0] : origin);
}

export function localAccessGuard(req: Request, res: Response, next: NextFunction): void {
  if (!isAllowedLocalRequest(req)) {
    res.status(403).json({ error: 'CoveStack daemon only accepts requests from local clients' });
    return;
  }
  next();
}

export interface AuthedRequest extends Request {
  coveActor?: RequestActor;
}

export function resolveWsRequestActor(
  req: IncomingMessage,
  db: DbHandle
): RequestActor | null {
  let queryToken: string | undefined;
  try {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    queryToken = parsed.searchParams.get('token') ?? undefined;
  } catch {
    queryToken = undefined;
  }

  const rawToken = extractBearerToken(req.headers.authorization, queryToken);
  if (rawToken?.startsWith('cwdev_')) {
    const device = resolveDeviceFromBearer(db, rawToken);
    if (!device) return null;
    return { kind: 'device', device };
  }

  if (isAllowedLocalRequest(req)) {
    return { kind: 'local' };
  }
  return null;
}

export function createAccessControlGuard(options: {
  db: DbHandle;
  bridgeNonce: string;
}): (req: AuthedRequest, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    const bridgeDevice = verifyInternalBridgeRequest(req, options.bridgeNonce, options.db);
    if (bridgeDevice) {
      req.coveActor = { kind: 'device', device: bridgeDevice };
      next();
      return;
    }

    const bearer = extractBearerToken(req.headers.authorization);
    if (bearer?.startsWith('cwdev_')) {
      const device = resolveDeviceFromBearer(options.db, bearer);
      if (!device) {
        res.status(401).json({ error: 'Invalid, expired, or revoked device token' });
        return;
      }
      req.coveActor = { kind: 'device', device };
      next();
      return;
    }

    // Allow CORS preflight for remote Bearer-authenticated direct API calls while still
    // blocking arbitrary unauthenticated cross-origin preflights (e.g. DNS rebinding / CSRF).
    if (req.method === 'OPTIONS') {
      const reqHeaders = String(req.headers['access-control-request-headers'] || '')
        .toLowerCase()
        .split(',')
        .map((s) => s.trim());
      if (reqHeaders.includes('authorization')) {
        next();
        return;
      }
    }

    // Pairing claims authenticate via single-use ticket secret + Ed25519 signature inside the handler.
    if (req.method === 'POST' && req.path === '/api/relay/pair/claim') {
      req.coveActor = { kind: 'local' };
      next();
      return;
    }

    if (!isAllowedLocalRequest(req)) {
      res.status(403).json({ error: 'CoveStack daemon only accepts requests from local clients' });
      return;
    }

    req.coveActor = { kind: 'local' };
    next();
  };
}
