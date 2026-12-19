import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { resolveRepoRoot } from '../application/loader.js';
import type { GuiService } from './service.js';
import type { GuiProgressEvent } from './types.js';

const MAX_JSON_BODY_BYTES = 16 * 1024;

export interface RunningGuiServer {
  readonly url: string;
  readonly port: number;
  readonly sessionToken: string;
  close(): Promise<void>;
}

function tokensEqual(expected: string, provided: string | undefined): boolean {
  if (!provided) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const declaredLen = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_JSON_BODY_BYTES) {
    req.resume();
    return Promise.reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
  }
  return new Promise((resolve, reject) => {
    let bytes = 0;
    let tooLarge = false;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_JSON_BODY_BYTES) {
        if (!tooLarge) {
          tooLarge = true;
          chunks.length = 0;
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        return;
      }
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('Request body must be a JSON object'), { statusCode: 400 }));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(Object.assign(new Error('Invalid JSON request body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function asOptionalString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw Object.assign(new Error('Expected string field'), { statusCode: 400 });
  }
  return value;
}

export async function startGuiServer(options: {
  readonly service: GuiService;
  readonly port?: number;
  readonly webDir?: string;
  readonly sessionToken?: string;
  readonly serveWebAssets?: boolean;
  readonly onShutdownRequested?: () => void;
}): Promise<RunningGuiServer> {
  const repoRoot = resolveRepoRoot();
  const webDir = options.webDir ?? path.join(repoRoot, 'src', 'gui', 'web');
  const serveWebAssets = options.serveWebAssets ?? true;
  if (options.sessionToken !== undefined && !/^[0-9a-f]{64}$/.test(options.sessionToken)) {
    throw new Error('sessionToken must be a 64-character lowercase hex string');
  }
  const sessionToken = options.sessionToken ?? randomBytes(32).toString('hex');
  const sseClients = new Set<{ readonly res: http.ServerResponse; readonly keepAlive: NodeJS.Timeout }>();

  const unsubscribe = options.service.subscribe((event: GuiProgressEvent) => {
    const payload = `event: progress\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of sseClients) {
      if (!client.res.writableEnded) {
        client.res.write(payload);
      }
    }
  });

  let boundPort = options.port ?? 0;

  function isValidLoopbackRequest(req: http.IncomingMessage): boolean {
    const expectedHost = `127.0.0.1:${boundPort}`;
    if (req.headers.host !== expectedHost) return false;
    const origin = req.headers.origin;
    if (origin && origin !== `http://${expectedHost}`) return false;
    return true;
  }

  const server = http.createServer(async (req, res) => {
    if (!isValidLoopbackRequest(req)) {
      sendJson(res, 403, { error: 'Forbidden host or origin' });
      return;
    }

    const method = req.method ?? 'GET';

    try {
      let url: URL;
      try {
        url = new URL(req.url ?? '/', `http://127.0.0.1:${boundPort}`);
      } catch {
        sendJson(res, 400, { error: 'Malformed request URL' });
        return;
      }

      // Static assets (only exposed in browser Web GUI mode; disabled in --native desktop mode)
      if (serveWebAssets && method === 'GET' && url.pathname === '/') {
        const htmlRaw = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
        const html = htmlRaw.replace('__ELYX_ZH_TOKEN__', sessionToken);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Content-Security-Policy':
            "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
        });
        res.end(html);
        return;
      }

      if (serveWebAssets && method === 'GET' && (url.pathname === '/app.css' || url.pathname === '/app.js')) {
        const assetName = url.pathname.slice(1);
        const content = fs.readFileSync(path.join(webDir, assetName), 'utf8');
        res.writeHead(200, {
          'Content-Type':
            assetName.endsWith('.css')
              ? 'text/css; charset=utf-8'
              : 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(content);
        return;
      }

      if (serveWebAssets && method === 'GET' && url.pathname === '/icon.png') {
        const iconPath = path.join(repoRoot, 'macos', 'Resources', 'AppIcon-Hero.png');
        if (!fs.existsSync(iconPath)) {
          sendJson(res, 404, { error: 'Icon not found' });
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(fs.readFileSync(iconPath));
        return;
      }

      // Query token is ONLY permitted for GET /api/events (EventSource cannot set custom headers);
      // all other /api/* endpoints strictly require the X-Elyx-Token header.
      const tokenHeader = req.headers['x-elyx-token'];
      const allowQueryToken = method === 'GET' && url.pathname === '/api/events';
      const providedToken =
        typeof tokenHeader === 'string'
          ? tokenHeader
          : allowQueryToken
            ? url.searchParams.get('token') ?? undefined
            : undefined;

      if (!tokensEqual(sessionToken, providedToken)) {
        sendJson(res, 401, { error: 'Invalid or missing session token' });
        return;
      }

      if (method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-store',
          Connection: 'keep-alive',
        });
        res.write(': connected\n\n');
        const keepAlive = setInterval(() => {
          if (!res.writableEnded) res.write(': ping\n\n');
        }, 15000);
        keepAlive.unref();
        const client = { res, keepAlive };
        sseClients.add(client);
        req.on('close', () => {
          clearInterval(keepAlive);
          sseClients.delete(client);
        });
        return;
      }

      if (method === 'GET' && url.pathname === '/api/state') {
        const appParam = url.searchParams.get('app') ?? undefined;
        const outParam = url.searchParams.get('out') ?? undefined;
        const state = await options.service.getDashboardState(appParam, outParam);
        sendJson(res, 200, state);
        return;
      }

      if (method === 'POST' && url.pathname === '/api/apply') {
        const body = await readJsonBody(req);
        const appPath = asOptionalString(body.appPath);
        const destinationAppPath = asOptionalString(body.destinationAppPath);
        const outcome = await options.service.applyLocalization({
          ...(appPath !== undefined ? { appPath } : {}),
          ...(destinationAppPath !== undefined ? { destinationAppPath } : {}),
        });
        sendJson(res, 200, outcome);
        return;
      }

      if (method === 'POST' && url.pathname === '/api/restore') {
        const body = await readJsonBody(req);
        const destinationAppPath = asOptionalString(body.destinationAppPath)?.trim();
        const expectedTransactionId = asOptionalString(body.expectedTransactionId)?.trim();
        if (!destinationAppPath || !expectedTransactionId) {
          sendJson(res, 400, { error: '恢复操作必须携带受管副本路径和事务快照标识，请重新确认。' });
          return;
        }
        const outcome = await options.service.restoreOriginal({
          destinationAppPath,
          expectedTransactionId,
        });
        sendJson(res, 200, outcome);
        return;
      }

      if (method === 'POST' && url.pathname === '/api/recover') {
        const outcome = await options.service.recoverTransactions();
        sendJson(res, 200, outcome);
        return;
      }

      if (method === 'POST' && url.pathname === '/api/verify') {
        const body = await readJsonBody(req);
        const outcome = await options.service.verifyOnly(asOptionalString(body.appPath));
        sendJson(res, 200, outcome);
        return;
      }

      if (method === 'POST' && url.pathname === '/api/open-app') {
        const body = await readJsonBody(req);
        const outcome = await options.service.openLocalizedApp(asOptionalString(body.appPath));
        sendJson(res, 200, outcome);
        return;
      }

      if (method === 'POST' && url.pathname === '/api/reveal') {
        const outcome = await options.service.revealLocalizedApp();
        sendJson(res, 200, outcome);
        return;
      }

      if (method === 'POST' && url.pathname === '/api/quit-app') {
        const body = await readJsonBody(req);
        const target = body.target;
        if (target !== 'source' && target !== 'managed') {
          sendJson(res, 400, { error: 'target must be "source" or "managed"' });
          return;
        }
        const outcome = await options.service.quitKnownApp(target, asOptionalString(body.appPath));
        sendJson(res, 200, outcome);
        return;
      }

      if (method === 'POST' && url.pathname === '/api/shutdown') {
        await options.service.beginShutdown();
        sendJson(res, 200, { ok: true, drained: true });
        setImmediate(() => {
          options.onShutdownRequested?.();
        });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const statusCode =
        typeof (err as { statusCode?: unknown }).statusCode === 'number'
          ? (err as { statusCode: number }).statusCode
          : 500;
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, statusCode, { error: message });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(boundPort, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      boundPort = addr.port;
      resolve();
    });
  });

  return {
    url: `http://127.0.0.1:${boundPort}/`,
    port: boundPort,
    sessionToken,
    async close() {
      unsubscribe();
      for (const client of sseClients) {
        clearInterval(client.keepAlive);
        if (!client.res.writableEnded) client.res.end();
      }
      sseClients.clear();
      server.closeIdleConnections();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
