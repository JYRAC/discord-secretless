import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { parseAllowlist } from '../../src/rest/allowlist.ts';
import type { Policy } from '../../src/rest/decide.ts';
import { createRestServer, listenSafe } from '../../src/server.ts';
import type { GatewayInfo, ProxyEvent } from '../../src/rest/forward.ts';
import type { RateLimiter } from '../../src/rest/ratelimit.ts';

export const TOKEN = 'MTIzNDU2Nzg5MDEyMzQ1Njc4.GabCdE.' + 'x'.repeat(38);
export const DUMMY = 'dummy.dummy.dummy';
export const G = '123456789012345678';
export const U = '223456789012345678';
export const ITOKEN = 'Zz9_-'.repeat(14);

export type Recorded = { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer; aborted: boolean };
export type MockHandler = (req: http.IncomingMessage, res: http.ServerResponse, rec: Recorded) => void;

export async function startMock(initial?: MockHandler) {
  const requests: Recorded[] = [];
  let handler: MockHandler =
    initial ?? ((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    const rec: Recorded = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.alloc(0), aborted: false };
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('aborted', () => { rec.aborted = true; });
    req.on('end', () => { rec.body = Buffer.concat(chunks); requests.push(rec); handler(req, res, rec); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    setHandler(h: MockHandler) { handler = h; },
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

export const gatewayInfo: GatewayInfo = {
  url: 'ws://127.0.0.1:9999',
  shards: 1,
  session_start_limit: { total: 1000, remaining: 999, reset_after: 86_400_000, max_concurrency: 1 },
};

export function loadList(file: string) {
  return parseAllowlist(JSON.parse(readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8')));
}
export const denyPolicy = (): Policy => ({ mode: 'denylist', list: loadList('denylist.default.json') });
export const allowPolicy = (): Policy => ({ mode: 'allowlist', list: loadList('allowlist.example.json') });

export async function startProxy(o: { upstream: string; policy?: Policy; maxBodyBytes?: number; token?: string | null; timeoutMs?: number; limiter?: RateLimiter }) {
  const events: ProxyEvent[] = [];
  const server = createRestServer({
    policy: o.policy ?? denyPolicy(),
    token: { get: () => (o.token === undefined ? TOKEN : o.token) },
    upstream: o.upstream,
    gateway: () => gatewayInfo,
    ...(o.maxBodyBytes !== undefined ? { maxBodyBytes: o.maxBodyBytes } : {}),
    ...(o.timeoutMs !== undefined ? { upstreamTimeoutMs: o.timeoutMs } : {}),
    ...(o.limiter ? { limiter: o.limiter } : {}),
    log: (e) => events.push(e),
  });
  await listenSafe(server, '127.0.0.1', 0);
  const port = (server.address() as AddressInfo).port;
  return {
    port, events,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

export type CallResult = { status: number; headers: http.IncomingHttpHeaders; body: Buffer };

/** 生のパスをそのまま送るクライアント（正規化されない） */
export function call(
  port: number,
  o: { method?: string; path: string; headers?: http.OutgoingHttpHeaders; body?: Buffer | string; chunks?: Buffer[]; chunkDelayMs?: number },
): Promise<CallResult> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: o.method ?? 'GET', path: o.path, headers: o.headers, agent: false }, (res) => {
      const bufs: Buffer[] = [];
      res.on('data', (c: Buffer) => bufs.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(bufs) }));
    });
    req.on('error', reject);
    if (o.chunks) {
      (async () => {
        for (const c of o.chunks!) {
          if (!req.write(c)) await new Promise((r) => req.once('drain', r));
          if (o.chunkDelayMs) await new Promise((r) => setTimeout(r, o.chunkDelayMs));
        }
        req.end();
      })().catch(reject);
    } else {
      req.end(o.body);
    }
  });
}
