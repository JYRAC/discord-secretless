import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { RateLimiter, type LimiterAlert } from '../../src/rest/ratelimit.ts';
import { startMock, startProxy, call, TOKEN, G, ITOKEN, type MockHandler } from '../helpers/harness.ts';

const base = '/api/v10';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const cleanups: Array<() => Promise<void>> = [];
after(async () => { for (const c of cleanups) await c(); });
const ch = (n: number) => String(BigInt(G) + BigInt(n));

async function setup(limiterOpts: ConstructorParameters<typeof RateLimiter>[0] = {}, handler?: MockHandler) {
  const mock = await startMock(handler);
  const limiter = new RateLimiter(limiterOpts);
  const proxy = await startProxy({ upstream: mock.url, limiter });
  cleanups.push(mock.close, proxy.close);
  return { mock, proxy, limiter };
}

/** 簡易の Discord 模擬: チャンネル単位で「窓あたり limit 回」。超えたら 429。 */
function fakeDiscord(limit: number, windowMs: number): { handler: MockHandler; over: () => number } {
  const st = new Map<string, { start: number; n: number }>();
  let violations = 0;
  return {
    over: () => violations,
    handler: (req, res) => {
      const key = req.url!.split('/')[4] ?? '-';
      const now = Date.now();
      let s = st.get(key);
      if (!s || now - s.start >= windowMs) { s = { start: now, n: 0 }; st.set(key, s); }
      s.n++;
      const resetAfter = Math.max(0, (s.start + windowMs - now) / 1000);
      const h = { 'content-type': 'application/json', 'x-ratelimit-bucket': 'fake', 'x-ratelimit-limit': String(limit), 'x-ratelimit-remaining': String(Math.max(0, limit - s.n)), 'x-ratelimit-reset-after': resetAfter.toFixed(3) };
      if (s.n > limit) { violations++; res.writeHead(429, { ...h, 'retry-after': '1', 'x-ratelimit-scope': 'user' }); res.end('{"message":"You are being rate limited.","retry_after":0.3,"global":false}'); return; }
      res.writeHead(200, h); res.end('{"ok":true}');
    },
  };
}

test('ペーシング: 並行リクエストをプロキシが窓内に収め、クライアントは429を見ない', async () => {
  const fd = fakeDiscord(2, 300);
  const { mock, proxy } = await setup({ maxQueueWaitMs: 5000 }, fd.handler);
  const t0 = Date.now();
  const rs = await Promise.all(Array.from({ length: 6 }, () => call(proxy.port, { method: 'POST', path: `${base}/channels/${G}/messages`, headers: { 'content-type': 'application/json' }, body: '{}' })));
  assert.deepEqual(rs.map((r) => r.status), [200, 200, 200, 200, 200, 200]);
  assert.equal(fd.over(), 0, '上流に超過リクエストを送っていない');
  assert.equal(mock.requests.length, 6);
  assert.ok(Date.now() - t0 >= 500, `窓をまたいで待たせている dt=${Date.now() - t0}`);
});

test('チャンネルが違えば互いに待たされない', async () => {
  const fd = fakeDiscord(1, 400);
  const { proxy } = await setup({ maxQueueWaitMs: 5000 }, fd.handler);
  // 各チャンネルで先に1回ずつ学習させる
  await Promise.all([1, 2, 3].map((i) => call(proxy.port, { path: `${base}/channels/${ch(i)}` })));
  const t0 = Date.now();
  // 別々のチャンネルへ同時: 窓は別なので、待たされるのは各チャンネルの2回目だけ
  const rs = await Promise.all([1, 2, 3].map((i) => call(proxy.port, { path: `${base}/channels/${ch(i)}` })));
  assert.ok(rs.every((r) => r.status === 200));
  assert.equal(fd.over(), 0);
  assert.ok(Date.now() - t0 < 900);
});

test('待ち時間が長いときは、プロキシが 429（Discord互換）を返し、上流へは送らない', async () => {
  const { mock, proxy } = await setup({ maxQueueWaitMs: 200 }, (_q, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'x-ratelimit-bucket': 'b', 'x-ratelimit-limit': '1', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '5' });
    res.end('{}');
  });
  assert.equal((await call(proxy.port, { path: `${base}/channels/${G}` })).status, 200);
  const r = await call(proxy.port, { path: `${base}/channels/${G}` });
  assert.equal(r.status, 429);
  const j = JSON.parse(r.body.toString());
  assert.equal(j.global, false);
  assert.ok(j.retry_after > 4 && j.retry_after <= 5);
  assert.ok(Number(r.headers['retry-after']) >= 4);
  assert.equal(r.headers['x-ratelimit-scope'], 'user');
  assert.equal(mock.requests.length, 1);
  assert.equal(proxy.events.at(-1)!.type, 'limited');
  assert.equal(proxy.events.at(-1)!.status, 429);
});

test('上流の429はそのまま返し、以後の同一バケットはプロキシが止める', async () => {
  const { mock, proxy } = await setup({ maxQueueWaitMs: 200 }, (_q, res) => {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '5', 'x-ratelimit-scope': 'user' });
    res.end('{"message":"You are being rate limited.","retry_after":4.2,"global":false}');
  });
  const a = await call(proxy.port, { path: `${base}/channels/${G}` });
  assert.equal(a.status, 429);
  assert.equal(JSON.parse(a.body.toString()).retry_after, 4.2, '上流の本文が素通し');
  const b = await call(proxy.port, { path: `${base}/channels/${G}` });
  assert.equal(b.status, 429);
  assert.equal(mock.requests.length, 1, '2回目は上流に送らない');
});

test('グローバル: auth none（interaction/webhook）は対象外、bot認証は対象', async () => {
  const { proxy } = await setup({ globalPerSecond: 1, globalWindowMs: 400, maxQueueWaitMs: 5000 });
  const t0 = Date.now();
  const hooks = await Promise.all(Array.from({ length: 5 }, () => call(proxy.port, { method: 'POST', path: `${base}/webhooks/${G}/${ITOKEN}`, headers: { 'content-type': 'application/json' }, body: '{}' })));
  assert.ok(hooks.every((r) => r.status === 200));
  assert.ok(Date.now() - t0 < 300, `exempt は待たされない dt=${Date.now() - t0}`);
  const t1 = Date.now();
  await Promise.all([1, 2].map((i) => call(proxy.port, { path: `${base}/users/${ch(i)}` })));
  assert.ok(Date.now() - t1 >= 350, `bot認証は窓で待たされる dt=${Date.now() - t1}`);
});

test('無効リクエストの予算: 閾値で警告、超えたら503で遮断し上流に送らない', async () => {
  const alerts: LimiterAlert[] = [];
  const { mock, proxy } = await setup({ invalidWarnAt: 2, invalidBlockAt: 3, onAlert: (a) => alerts.push(a) }, (_q, res) => {
    res.writeHead(403, { 'content-type': 'application/json' }); res.end('{"message":"Missing Access","code":50001}');
  });
  for (let i = 1; i <= 3; i++) assert.equal((await call(proxy.port, { path: `${base}/channels/${ch(i)}` })).status, 403);
  assert.deepEqual(alerts.map((a) => a.type), ['invalid-warn', 'invalid-block']);
  const r = await call(proxy.port, { path: `${base}/channels/${ch(4)}` });
  assert.equal(r.status, 503);
  assert.ok(Number(r.headers['retry-after']) >= 1);
  assert.equal(mock.requests.length, 3);
  assert.equal(proxy.events.at(-1)!.reason, 'invalid request budget');
});

test('プロキシ自身が返す403（denylist）は無効リクエスト予算を消費しない', async () => {
  const { proxy, limiter } = await setup();
  for (let i = 0; i < 20; i++) assert.equal((await call(proxy.port, { method: 'DELETE', path: `${base}/guilds/${ch(i)}` })).status, 403);
  assert.equal(limiter.stats().invalid, 0);
});

test('キュー待ち中にクライアントが切断すると、そのリクエストは上流へ送られない', async () => {
  const held: http.ServerResponse[] = [];
  const { mock, proxy } = await setup({ maxQueueWaitMs: 5000 }, (_q, res) => { held.push(res); });
  const first = call(proxy.port, { path: `${base}/channels/${G}` }); // 未学習なので後続は待たされる
  await sleep(60);
  const req2 = http.request({ host: '127.0.0.1', port: proxy.port, path: `${base}/channels/${G}`, agent: false });
  req2.on('error', () => {});
  req2.end();
  await sleep(60);
  req2.destroy(); // キュー内で切断
  await sleep(60);
  const third = call(proxy.port, { path: `${base}/channels/${G}` });
  await sleep(60);
  held[0]!.writeHead(200, { 'content-type': 'application/json', 'x-ratelimit-bucket': 'b', 'x-ratelimit-limit': '5', 'x-ratelimit-remaining': '4', 'x-ratelimit-reset-after': '5' });
  held[0]!.end('{}');
  await first;
  // 3本目だけが上流に届く（切断された2本目は届かない）
  await sleep(100);
  assert.equal(mock.requests.length, 2);
  held[1]!.writeHead(200); held[1]!.end('{}');
  assert.equal((await third).status, 200);
});

test('上流エラーでも許可（permit）が解放され、後続が詰まらない', async () => {
  const dead = await startMock();
  const url = dead.url;
  await dead.close();
  const limiter = new RateLimiter({ maxQueueWaitMs: 3000 });
  const proxy = await startProxy({ upstream: url, limiter });
  cleanups.push(proxy.close);
  const t0 = Date.now();
  for (let i = 0; i < 3; i++) assert.equal((await call(proxy.port, { path: `${base}/channels/${G}` })).status, 502);
  assert.ok(Date.now() - t0 < 1500, `dt=${Date.now() - t0}`);
});

test('レート制限のログとレスポンスにトークンが出ない', async () => {
  const { proxy } = await setup({ maxQueueWaitMs: 100 }, (_q, res) => {
    res.writeHead(200, { 'x-ratelimit-bucket': 'b', 'x-ratelimit-limit': '1', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '5' }); res.end('{}');
  });
  await call(proxy.port, { path: `${base}/channels/${G}` });
  const r = await call(proxy.port, { path: `${base}/channels/${G}` });
  assert.ok(!r.body.toString().includes(TOKEN));
  assert.ok(!JSON.stringify(proxy.events).includes(TOKEN));
});

test('上流のグローバル429: プロキシは即座に global:true の429を返し、上流へ送らない（auth noneは通る）', async () => {
  const { mock, proxy } = await setup({ maxQueueWaitMs: 200 }, (req, res) => {
    if (req.url!.includes('/webhooks/')) { res.writeHead(200); res.end('{}'); return; }
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '5', 'x-ratelimit-global': 'true', 'x-ratelimit-scope': 'global' });
    res.end('{"message":"You are being rate limited.","retry_after":5,"global":true}');
  });
  assert.equal((await call(proxy.port, { path: `${base}/channels/${ch(1)}` })).status, 429);
  const t0 = Date.now();
  const r = await call(proxy.port, { path: `${base}/channels/${ch(2)}` });
  assert.ok(Date.now() - t0 < 150, `dt=${Date.now() - t0}`);
  assert.equal(r.status, 429);
  assert.equal(JSON.parse(r.body.toString()).global, true);
  assert.equal(r.headers['x-ratelimit-global'], 'true');
  assert.equal(r.headers['x-ratelimit-scope'], 'global');
  const hook = await call(proxy.port, { method: 'POST', path: `${base}/webhooks/${G}/${ITOKEN}`, headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(hook.status, 200);
  assert.equal(mock.requests.length, 2, '2回目のbot認証リクエストは上流へ行かない');
});
