import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetchGatewayBot } from '../../src/gateway/info.ts';
import { TOKEN } from '../helpers/gwHarness.ts';

const servers: http.Server[] = [];
after(async () => { for (const s of servers) await new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); }); });
async function serve(h: http.RequestListener): Promise<string> {
  const s = http.createServer(h);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}
const ok = { url: 'wss://gateway.discord.gg', shards: 1, session_start_limit: { total: 1000, remaining: 990, reset_after: 5000, max_concurrency: 1 } };

test('成功: Authorization を付けて /api/v10/gateway/bot を取得', async () => {
  let seen: http.IncomingMessage | null = null;
  const base = await serve((req, res) => { seen = req; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(ok)); });
  const info = await fetchGatewayBot(base, TOKEN);
  assert.equal(info.url, 'wss://gateway.discord.gg');
  assert.equal(info.session_start_limit.remaining, 990);
  assert.equal(seen!.url, '/api/v10/gateway/bot');
  assert.equal(seen!.headers['authorization'], `Bot ${TOKEN}`);
});

const failures: Array<[string, http.RequestListener, RegExp]> = [
  ['401', (_q, r) => { r.writeHead(401); r.end('{"message":"401: Unauthorized"}'); }, /HTTP 401/],
  ['壊れた JSON', (_q, r) => { r.writeHead(200); r.end('{nope'); }, /invalid JSON/],
  ['形が違う', (_q, r) => { r.writeHead(200); r.end('{"url":"https://x"}'); }, /unexpected response shape/],
  ['url が ws でない', (_q, r) => { r.writeHead(200); r.end(JSON.stringify({ ...ok, url: 'https://evil' })); }, /unexpected response shape/],
];
for (const [name, h, re] of failures) {
  test(`失敗: ${name}`, async () => {
    const base = await serve(h);
    await assert.rejects(fetchGatewayBot(base, TOKEN), (e: Error) => { assert.match(e.message, re); assert.ok(!e.message.includes(TOKEN)); return true; });
  });
}

test('失敗: 接続できない（エラーコードのみ、トークンなし）', async () => {
  const base = await serve((_q, r) => r.end());
  const s = servers.pop()!;
  await new Promise<void>((r) => s.close(() => r()));
  await assert.rejects(fetchGatewayBot(base, TOKEN), (e: Error) => { assert.match(e.message, /ECONNREFUSED/); assert.ok(!e.message.includes(TOKEN)); return true; });
});

test('失敗: タイムアウト', async () => {
  const base = await serve(() => { /* 応答しない */ });
  await assert.rejects(fetchGatewayBot(base, TOKEN, 150), (e: Error) => { assert.ok(!e.message.includes(TOKEN)); return true; });
});
