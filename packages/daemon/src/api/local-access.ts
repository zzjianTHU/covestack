import type { IncomingMessage } from 'node:http';
import type { NextFunction, Request, Response } from 'express';

/**
 * The daemon can start CLI agents and run commands, so only local clients may
 * talk to it.
 *
 * - Host: the request must be addressed to a loopback name. This blocks DNS
 *   rebinding, where a web page resolves its own domain to 127.0.0.1.
 * - Origin: browsers send it on cross-origin requests, including WebSocket
 *   handshakes, which CORS does not cover. Only local pages (the Web UI, the
 *   Vite dev server, the Tauri webview) are accepted. Requests without an
 *   Origin (CLIs, the MCP bridge, webhooks) are not affected.
 *
 * Extra names can be allowed with COVE_ALLOWED_HOSTS / COVE_ALLOWED_ORIGINS
 * (comma separated), e.g. for a tunnel that forwards a webhook. Setting
 * COVE_ALLOWED_HOSTS to "*" disables the Host check.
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
