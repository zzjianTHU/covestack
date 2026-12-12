import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';

export interface ApiKeyProxyOptions {
  targetBaseUrl: string;
  injectHeaders: Record<string, string>;
  stripHeaders?: string[];
}

export interface ApiKeyProxyHandle {
  proxyBaseUrl: string;
  port: number;
  close(): Promise<void>;
}

// Each side has its own connection and transfer framing.
function forwardHeaders(source: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const headers = { ...source };
  for (const name of [
    'connection', 'keep-alive', 'proxy-connection', 'proxy-authorization',
    'proxy-authenticate', 'te', 'trailer', 'transfer-encoding', 'upgrade',
    ...(source.connection?.split(',') ?? []),
  ]) {
    delete headers[name.trim().toLowerCase()];
  }
  return headers;
}

function upstreamPath(base: string, requestUrl: string): string {
  if (requestUrl === '*') return '*'; // OPTIONS *
  // Normalize dot segments before joining. Never use a caller-supplied origin.
  const queryIndex = requestUrl.indexOf('?');
  const query = queryIndex < 0 ? '' : requestUrl.slice(queryIndex);
  const raw = queryIndex < 0 ? requestUrl : requestUrl.slice(0, queryIndex);
  const incoming = new URL(raw.startsWith('/') ? 'http://localhost' + raw : raw);
  if (!incoming.pathname.startsWith('/')) throw new Error('Invalid request path');
  const path = incoming.pathname.replace(/^\/+/, '/');
  const prefixed = path === base || path.startsWith(base + '/');
  return (prefixed ? path : base + path) + query;
}

export async function startApiKeyInjectionProxy(
  options: ApiKeyProxyOptions
): Promise<ApiKeyProxyHandle> {
  const target = new URL(options.targetBaseUrl);
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error('API key proxy requires an HTTP or HTTPS target');
  }
  const transport = target.protocol === 'https:' ? https : http;
  const base = target.pathname.replace(/\/+$/, '');
  const strip = ['host', 'content-length', ...(options.stripHeaders ?? [])];
  const inject = Object.entries(options.injectHeaders);
  for (const [name, value] of inject) {
    http.validateHeaderName(name);
    http.validateHeaderValue(name, value);
  }

  const server = http.createServer((req, res) => {
    let path: string;
    try {
      path = upstreamPath(base, req.url ?? '/');
    } catch {
      res.writeHead(400).end();
      return;
    }

    const headers = forwardHeaders(req.headers);
    for (const name of strip) delete headers[name.toLowerCase()];
    // Node doesn't default to chunked uploads for some methods, including DELETE.
    if (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0) {
      headers['transfer-encoding'] = 'chunked';
    }
    for (const [name, value] of inject) headers[name.toLowerCase()] = value;

    function upstreamError() {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Upstream connection failed' }));
    }

    const upstream = transport.request(target, { method: req.method, path, headers }, (reply) => {
      reply.on('error', upstreamError);
      res.writeHead(reply.statusCode ?? 502, forwardHeaders(reply.headers));
      res.flushHeaders();
      reply.pipe(res);
    });
    upstream.on('error', upstreamError);
    req.on('error', () => upstream.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('API key proxy failed to bind a TCP port');
  }
  const { port } = address;
  let closing: Promise<void> | undefined;
  return {
    proxyBaseUrl: `http://127.0.0.1:${port}${base}`,
    port,
    close() {
      return closing ??= new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}
