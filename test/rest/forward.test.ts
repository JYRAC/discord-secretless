import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { startMock, startProxy, call, allowPolicy, denyPolicy, TOKEN, DUMMY, G, U, ITOKEN, gatewayInfo } from '../helpers/harness.ts';

const base = '/api/v10';
const cleanups: Array<() => Promise<void>> = [];
after(async () => { for (const c of cleanups) await c(); });
async function setup(o: Parameters<typeof startProxy>[0] extends infer T ? Omit<Extract<T, object>, 'upstream'> : never = {} as never) {
  const mock = await startMock();
  const proxy = await startProxy({ upstream: mock.url, ...o });
  cleanups.push(mock.close, proxy.close);
  return { mock, proxy };
}

test('Authorization: ダミーを捨てて本物を注入する', async () => {
  const { mock, proxy } = await setup();
  const r = await call(proxy.port, { path: `${base}/users/@me`, headers: { authorization: `Bot ${DUMMY}` } });
  assert.equal(r.status, 200);
  assert.equal(mock.requests[0]!.headers['authorization'], `Bot ${TOKEN}`);
  assert.doesNotMatch(JSON.stringify(mock.requests[0]!.headers), new RegExp(DUMMY));
});

test('ヘッダは許可したものだけ転送する', async () => {
  const { mock, proxy } = await setup();
  await call(proxy.port, {
    path: `${base}/users/@me`,
    headers: {
      cookie: 'a=b', 'x-forwarded-for': '1.2.3.4', 'x-evil': '1', 'proxy-authorization': 'x',
      'user-agent': 'DiscordBot (https://discord.js.org, 1.0.0) Node.js', 'x-audit-log-reason': 'because', accept: 'application/json',
    },
  });
  const h = mock.requests[0]!.headers;
  assert.equal(h['cookie'], undefined);
  assert.equal(h['x-forwarded-for'], undefined);
  assert.equal(h['x-evil'], undefined);
  assert.equal(h['proxy-authorization'], undefined);
  assert.equal(h['user-agent'], 'DiscordBot (https://discord.js.org, 1.0.0) Node.js');
  assert.equal(h['x-audit-log-reason'], 'because');
  assert.equal(h['host'], `127.0.0.1:${mock.port}`);
});

test('パスにトークンを含むルートは Authorization を付けない', async () => {
  const { mock, proxy } = await setup();
  for (const [method, path] of [
    ['POST', `${base}/interactions/${G}/${ITOKEN}/callback`],
    ['POST', `${base}/webhooks/${G}/${ITOKEN}`],
    ['PATCH', `${base}/webhooks/${G}/${ITOKEN}/messages/@original`],
  ] as const) {
    await call(proxy.port, { method, path, headers: { authorization: `Bot ${DUMMY}`, 'content-type': 'application/json' }, body: '{}' });
  }
  assert.equal(mock.requests.length, 3);
  for (const r of mock.requests) assert.equal(r.headers['authorization'], undefined, r.url);
});

test('生のパスを再構築せずそのまま上流へ送る', async () => {
  const { mock, proxy } = await setup();
  const path = `${base}/channels/${G}/messages/${U}/reactions/name:${G}/@me?x=a%20b&y=%F0%9F%91%8D`;
  await call(proxy.port, { method: 'PUT', path });
  assert.equal(mock.requests[0]!.url, path);
});

test('拒否されたリクエストは上流に届かない', async () => {
  const { mock, proxy } = await setup();
  const denied = await call(proxy.port, { method: 'DELETE', path: `${base}/guilds/${G}` });
  assert.equal(denied.status, 403);
  assert.match(JSON.parse(denied.body.toString()).message, /secretless-proxy/);
  const bad = await call(proxy.port, { path: `${base}/channels/${G}/messages/../../users/@me` });
  assert.equal(bad.status, 400);
  const bad2 = await call(proxy.port, { path: `${base}//users/@me` });
  assert.equal(bad2.status, 400);
  assert.equal(mock.requests.length, 0);
});

test('本文つきで拒否しても、サーバは生きていて次のリクエストを処理できる', async () => {
  const { mock, proxy } = await setup();
  const r = await call(proxy.port, { method: 'DELETE', path: `${base}/guilds/${G}`, body: Buffer.alloc(100_000, 1), headers: { 'content-type': 'application/octet-stream' } });
  assert.equal(r.status, 403);
  const ok = await call(proxy.port, { path: `${base}/users/@me` });
  assert.equal(ok.status, 200);
  assert.equal(mock.requests.length, 1);
});

test('レスポンス: 危険なヘッダを除去し、レート制限系は素通し', async () => {
  const { mock, proxy } = await setup();
  mock.setHandler((_q, res) => {
    res.writeHead(200, {
      'content-type': 'application/json',
      'set-cookie': ['__cfruid=abc; HttpOnly'],
      authorization: `Bot ${TOKEN}`,
      'www-authenticate': 'Bot',
      'alt-svc': 'h3=":443"',
      'x-ratelimit-remaining': '4',
      'x-ratelimit-bucket': 'abcd',
      'retry-after': '1',
    });
    res.end('{"ok":true}');
  });
  const r = await call(proxy.port, { path: `${base}/users/@me` });
  assert.equal(r.headers['set-cookie'], undefined);
  assert.equal(r.headers['authorization'], undefined);
  assert.equal(r.headers['www-authenticate'], undefined);
  assert.equal(r.headers['alt-svc'], undefined);
  assert.equal(r.headers['x-ratelimit-remaining'], '4');
  assert.equal(r.headers['x-ratelimit-bucket'], 'abcd');
  assert.equal(r.headers['retry-after'], '1');
  assert.equal(r.body.toString(), '{"ok":true}');
});

test('4xx/5xx（429含む）はステータスと本文がそのまま伝わる', async () => {
  const { mock, proxy } = await setup();
  for (const [status, body] of [[404, '{"message":"Unknown Channel","code":10003}'], [429, '{"message":"rate limited","retry_after":1.5,"global":false}'], [500, '{"message":"oops"}']] as const) {
    mock.setHandler((_q, res) => { res.writeHead(status, { 'content-type': 'application/json', 'retry-after': '2', 'x-ratelimit-scope': 'user' }); res.end(body); });
    // 上流の429は学習されて同一バケットを待たせるので、ケースごとに別チャンネルを使う
    const r = await call(proxy.port, { path: `${base}/channels/${String(BigInt(G) + BigInt(status))}` });
    assert.equal(r.status, status);
    assert.equal(r.body.toString(), body);
    assert.equal(r.headers['retry-after'], '2');
    assert.equal(r.headers['x-ratelimit-scope'], 'user');
  }
});

test('multipart（5MiB）が欠落・改変なく転送される', async () => {
  const { mock, proxy } = await setup();
  const boundary = '----testboundary';
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="payload_json"\r\n\r\n{"content":"hi"}\r\n--${boundary}\r\nContent-Disposition: form-data; name="files[0]"; filename="a.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    crypto.randomBytes(5 * 1024 * 1024),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const ct = `multipart/form-data; boundary=${boundary}`;
  const r = await call(proxy.port, { method: 'POST', path: `${base}/channels/${G}/messages`, headers: { 'content-type': ct, 'content-length': body.length }, body });
  assert.equal(r.status, 200);
  const got = mock.requests[0]!;
  assert.equal(got.headers['content-type'], ct);
  assert.equal(got.headers['content-length'], String(body.length));
  assert.equal(crypto.createHash('sha256').update(got.body).digest('hex'), crypto.createHash('sha256').update(body).digest('hex'));
});

test('chunked（content-lengthなし）の本文も転送される', async () => {
  const { mock, proxy } = await setup();
  const chunks = [Buffer.from('{"content":'), Buffer.from('"hello'), Buffer.from(' world"}')];
  const r = await call(proxy.port, { method: 'POST', path: `${base}/channels/${G}/messages`, headers: { 'content-type': 'application/json' }, chunks });
  assert.equal(r.status, 200);
  assert.equal(mock.requests[0]!.body.toString(), '{"content":"hello world"}');
});

test('本文サイズ上限: content-length 超過は413で上流に届かない', async () => {
  const { mock, proxy } = await setup({ maxBodyBytes: 1024 });
  const r = await call(proxy.port, { method: 'POST', path: `${base}/channels/${G}/messages`, headers: { 'content-type': 'application/json' }, body: Buffer.alloc(2048, 97) });
  assert.equal(r.status, 413);
  assert.equal(mock.requests.length, 0);
});

test('本文サイズ上限: chunked で超過しても上流には完全な本文が届かない', async () => {
  const { mock, proxy } = await setup({ maxBodyBytes: 1024 });
  const chunks = [Buffer.alloc(600, 97), Buffer.alloc(600, 98), Buffer.alloc(600, 99)];
  const r = await call(proxy.port, { method: 'POST', path: `${base}/channels/${G}/messages`, headers: { 'content-type': 'application/json' }, chunks, chunkDelayMs: 30 }).catch(() => null);
  assert.ok(r === null || r.status === 413, `status=${r?.status}`);
  await new Promise((res) => setTimeout(res, 100));
  assert.ok(!mock.requests.some((q) => q.body.length === 1800));
});

test('/gateway/bot と /gateway はプロキシが応答し、上流へは行かない（allowlistでも）', async () => {
  for (const policy of [denyPolicy(), allowPolicy()]) {
    const { mock, proxy } = await setup({ policy });
    const r = await call(proxy.port, { path: `${base}/gateway/bot`, headers: { authorization: `Bot ${DUMMY}` } });
    assert.equal(r.status, 200);
    const j = JSON.parse(r.body.toString());
    assert.equal(j.url, gatewayInfo.url);
    assert.equal(j.shards, 1);
    assert.equal(j.session_start_limit.max_concurrency, 1);
    const g = await call(proxy.port, { path: `${base}/gateway` });
    assert.equal(JSON.parse(g.body.toString()).url, gatewayInfo.url);
    assert.equal(mock.requests.length, 0);
  }
});

test('/gateway/bot の POST や余分なセグメントは横取りされず、ポリシーで判断される', async () => {
  const { mock, proxy } = await setup({ policy: allowPolicy() });
  assert.equal((await call(proxy.port, { method: 'POST', path: `${base}/gateway/bot` })).status, 403);
  assert.equal((await call(proxy.port, { path: `${base}/gateway/bot/x` })).status, 403);
  assert.equal(mock.requests.length, 0);
});

test('allowlist: 許可ルートは通り、未登録は403', async () => {
  const { mock, proxy } = await setup({ policy: allowPolicy() });
  assert.equal((await call(proxy.port, { path: `${base}/users/@me` })).status, 200);
  assert.equal((await call(proxy.port, { path: `${base}/guilds/${G}/audit-logs` })).status, 403);
  assert.equal(mock.requests.length, 1);
});

test('トークン未取得なら503（auth none のルートは通る）', async () => {
  const { mock, proxy } = await setup({ token: null });
  assert.equal((await call(proxy.port, { path: `${base}/users/@me` })).status, 503);
  assert.equal((await call(proxy.port, { method: 'POST', path: `${base}/webhooks/${G}/${ITOKEN}`, headers: { 'content-type': 'application/json' }, body: '{}' })).status, 200);
  assert.equal(mock.requests.length, 1);
});

test('上流に接続できないと502。トークンがクライアントにもログにも出ない', async () => {
  const dead = await startMock();
  const url = dead.url;
  await dead.close();
  const proxy = await startProxy({ upstream: url });
  cleanups.push(proxy.close);
  const r = await call(proxy.port, { path: `${base}/users/@me` });
  assert.equal(r.status, 502);
  assert.ok(!r.body.toString().includes(TOKEN));
  assert.ok(!JSON.stringify(r.headers).includes(TOKEN));
  const ev = proxy.events.at(-1)!;
  assert.equal(ev.type, 'error');
  assert.equal(ev.reason, 'ECONNREFUSED');
  assert.ok(!JSON.stringify(proxy.events).includes(TOKEN));
});

test('上流タイムアウトは502、ログにトークンなし', async () => {
  const { mock, proxy } = await setup({ timeoutMs: 150 });
  mock.setHandler(() => { /* 応答しない */ });
  const r = await call(proxy.port, { path: `${base}/users/@me` });
  assert.equal(r.status, 502);
  assert.equal(proxy.events.at(-1)!.reason, 'ETIMEDOUT');
  assert.ok(!JSON.stringify(proxy.events).includes(TOKEN));
});

test('クライアントが切断すると上流リクエストも中断される', async () => {
  const { mock, proxy } = await setup();
  let upstreamClosed!: () => void;
  const closed = new Promise<void>((r) => (upstreamClosed = r));
  mock.setHandler((_q, res) => { res.on('close', () => { if (!res.writableFinished) upstreamClosed(); }); });
  const req = http.request({ host: '127.0.0.1', port: proxy.port, path: `${base}/users/@me`, agent: false });
  req.on('error', () => {});
  req.end();
  await new Promise((r) => setTimeout(r, 80));
  req.destroy();
  await Promise.race([closed, new Promise((_, rej) => setTimeout(() => rej(new Error('upstream not aborted')), 2000))]);
});

test('ログイベント: ラベルのみ。unlisted が立つ。トークン/ID/トークン値を含まない', async () => {
  const { proxy } = await setup();
  await call(proxy.port, { path: `${base}/guilds/${G}/audit-logs` });
  await call(proxy.port, { method: 'POST', path: `${base}/interactions/${G}/${ITOKEN}/callback`, headers: { 'content-type': 'application/json' }, body: '{}' });
  await call(proxy.port, { method: 'DELETE', path: `${base}/guilds/${G}` });
  const [a, b, c] = proxy.events;
  assert.equal(a!.route, 'GET /guilds/:id/audit-logs');
  assert.equal(a!.unlisted, true);
  assert.equal(b!.route, 'POST /interactions/:id/:token/callback');
  assert.equal(c!.type, 'denied');
  assert.equal(c!.route, 'DELETE /guilds/:id');
  const all = JSON.stringify(proxy.events);
  for (const secret of [TOKEN, ITOKEN, G, U]) assert.ok(!all.includes(secret), secret);
});
