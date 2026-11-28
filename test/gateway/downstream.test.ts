import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { startEnv, connect, Worker, sleep, until, TOKEN, DUMMY, type Env } from '../helpers/gwHarness.ts';

const envs: Env[] = [];
after(async () => { for (const e of envs) await e.close(); });
async function env(o: Parameters<typeof startEnv>[0] = {}) { const e = await startEnv(o); envs.push(e); return e; }
const readyOf = (w: Worker) => w.frames.find((f) => f.op === 0 && f.t === 'READY');

test('IDENTIFY → READY: resume_gateway_url だけが書き換わり、s と残りは Discord の値のまま', async () => {
  const e = await env();
  const w = await connect(e);
  assert.equal(w.frames[0].op, 10);
  w.identify();
  const ready = await w.nextDispatch('READY');
  assert.equal(ready.s, 1);
  assert.equal(ready.d.resume_gateway_url, e.url, '再接続先がブローカーになる');
  assert.equal(ready.d.session_id, 'session-1');
  assert.equal(ready.d.user.username, 'bot');
  assert.equal(ready.d.shard.join(','), '0,1');
  await w.waitFor(() => w.dispatches().length >= 3);
  assert.deepEqual(w.dispatches().map((f) => [f.t, f.s]), [['READY', 1], ['GUILD_CREATE', 2], ['GUILD_CREATE', 3]]);
});

test('上流の IDENTIFY: 本物のトークン、shard [0,1]、compress なし。ワーカーのダミーは届かない', async () => {
  const e = await env();
  const w = await connect(e);
  w.identify({ intents: (1 << 0) | (1 << 9), compress: true, shard: [0, 1], large_threshold: 100 });
  await w.nextDispatch('READY');
  assert.equal(e.gw.identifies.length, 1);
  const id = e.gw.identifies[0]!;
  assert.equal(id.token, TOKEN);
  assert.deepEqual(id.shard, [0, 1]);
  assert.equal(id.intents, (1 << 0) | (1 << 9));
  assert.equal(id.compress, false);
  assert.equal(id.large_threshold, 100);
  assert.ok(!e.gw.received.join('\n').includes(DUMMY), 'ダミートークンは上流へ流れない');
  assert.ok(e.gw.connections[0]!.includes('encoding=json') && !e.gw.connections[0]!.includes('compress'));
});

test('本物のトークンは、下流のどのフレームにもログにも現れない', async () => {
  const e = await env();
  const w = await connect(e);
  w.identify();
  await w.waitFor(() => w.dispatches().length >= 3);
  e.gw.dispatch('MESSAGE_CREATE', { content: 'hi' });
  await w.nextDispatch('MESSAGE_CREATE');
  assert.ok(!w.raws.join('\n').includes(TOKEN));
  assert.ok(!JSON.stringify(e.logs).includes(TOKEN));
});

test('dispatch は生のまま・同じ s で順序通りに届く', async () => {
  const e = await env();
  const w = await connect(e);
  w.identify();
  await w.waitFor(() => w.dispatches().length >= 3);
  const payloads = [{ content: 'a', big: 12345678901234567890n.toString() }, { content: '日本語 😀' }, { x: [1, 2, { y: null }] }];
  const sent = payloads.map((p) => e.gw.dispatch('MESSAGE_CREATE', p));
  await w.waitFor(() => w.dispatches().length >= 3 + payloads.length);
  const got = w.dispatches().slice(3);
  assert.deepEqual(got.map((f) => f.s), sent);
  assert.deepEqual(got.map((f) => f.d), payloads);
  assert.equal(w.raws.slice(-3).join('|'), sent.map((s, i) => JSON.stringify({ op: 0, s, t: 'MESSAGE_CREATE', d: payloads[i] })).join('|'), '再シリアライズ結果が一致（バイト単位で同じ）');
});

test('ハートビート: 下流にはブローカーが ACK を返し、上流へは別系統で打つ', async () => {
  const e = await env();
  const w = await connect(e);
  w.identify();
  await w.nextDispatch('READY');
  w.send({ op: 1, d: 3 });
  await w.waitFor(() => w.frames.find((f) => f.op === 11));
  const before = e.gw.heartbeats.length;
  await sleep(350); // 模擬 Discord の間隔は 100ms。ワーカーは何も送らなくても上流には打たれる
  assert.ok(e.gw.heartbeats.length > before, `heartbeats=${e.gw.heartbeats.length}`);
  assert.ok(e.gw.heartbeats.every((d) => d === null || typeof d === 'number'));
});

for (const q of ['?v=10&encoding=json&compress=zlib-stream', '?v=10&encoding=etf', '?v=9&encoding=json']) {
  test(`接続拒否: ${q}`, async () => {
    const e = await env();
    const w = new Worker(e.url, q);
    await assert.rejects(w.opened());
    assert.equal(e.gw.connections.length, 0);
  });
}

const violations: Array<[string, (w: Worker) => void, number]> = [
  ['IDENTIFY 前の op:3', (w) => w.send({ op: 3, d: { status: 'online', activities: [], afk: false, since: null } }), 4003],
  ['IDENTIFY 前の op:8', (w) => w.send({ op: 8, d: { guild_id: '123456789012345678', query: '', limit: 0 } }), 4003],
  ['バイナリフレーム', (w) => w.ws.send(Buffer.from([1, 2, 3])), 4002],
  ['不正な JSON', (w) => w.send('{not json'), 4002],
  ['op が数値でない', (w) => w.send({ op: 'x' }), 4002],
  ['未知の op（op:4 voice state は転送しない）', (w) => w.send({ op: 4, d: {} }), 4001],
];
for (const [name, act, code] of violations) {
  test(`プロトコル違反: ${name} → ${code}`, async () => {
    const e = await env();
    const w = await connect(e);
    act(w);
    assert.equal((await w.waitClose()).code, code);
    assert.equal(e.gw.connections.length, 0, '上流には何も起きない');
  });
}

test('二重の IDENTIFY → 4005', async () => {
  const e = await env();
  const w = await connect(e);
  w.identify();
  await w.nextDispatch('READY');
  w.identify();
  assert.equal((await w.waitClose()).code, 4005);
});

test('IDENTIFY のタイムアウト → 4003', async () => {
  const e = await env({ broker: { identifyTimeoutMs: 120 } });
  const w = await connect(e);
  assert.equal((await w.waitClose(1500)).code, 4003);
});

const bad: Array<[string, Record<string, unknown>, number]> = [
  ['許可外の intents（GuildPresences）', { intents: 1 << 8 }, 4014],
  ['許可外の intents（GuildModeration）', { intents: (1 << 0) | (1 << 2) }, 4014],
  ['intents が小数', { intents: 1.5 }, 4013],
  ['intents が文字列', { intents: '513' }, 4013],
  ['intents が負', { intents: -1 }, 4013],
  ['shard [0,2]', { shard: [0, 2] }, 4010],
  ['shard [1,2]', { shard: [1, 2] }, 4010],
  ['shard が不正な形', { shard: 'x' }, 4010],
];
for (const [name, extra, code] of bad) {
  test(`IDENTIFY 検証: ${name} → ${code}`, async () => {
    const e = await env();
    const w = await connect(e);
    w.identify(extra);
    assert.equal((await w.waitClose()).code, code);
    assert.equal(e.gw.connections.length, 0);
  });
}

test('IDENTIFY 検証: token フィールドが無い → 4002', async () => {
  const e = await env();
  const w = await connect(e);
  w.send({ op: 2, d: { intents: 1, properties: {} } });
  assert.equal((await w.waitClose()).code, 4002);
});

test('転送: op:3 は検証して組み直し、op:8 も検証して転送する', async () => {
  const e = await env();
  const w = await connect(e);
  w.identify();
  await w.waitFor(() => w.dispatches().length >= 3);
  w.send({ op: 3, d: { status: 'online', activities: [{ name: 'test', type: 0 }], afk: false, since: null, evil: 'x' } });
  w.send({ op: 8, d: { guild_id: '300000000000000000', query: '', limit: 0, extra: 1 } });
  await sleep(100);
  assert.deepEqual(e.gw.forwarded.map((f) => f.op), [3, 8]);
  assert.deepEqual(e.gw.forwarded[0]!.d, { since: null, activities: [{ name: 'test', type: 0 }], status: 'online', afk: false });
  assert.deepEqual(e.gw.forwarded[1]!.d, { guild_id: '300000000000000000', query: '', limit: 0 });
});

test('転送: 不正な presence / members リクエストは破棄される（接続は維持）', async () => {
  const e = await env();
  const w = await connect(e);
  w.identify();
  await w.waitFor(() => w.dispatches().length >= 3);
  w.send({ op: 3, d: { status: 'hacked', activities: [] } });
  w.send({ op: 3, d: { status: 'online', activities: Array.from({ length: 6 }, () => ({ name: 'x' })) } });
  w.send({ op: 3, d: { status: 'online', activities: [{ name: 'x'.repeat(5000) }] } });
  w.send({ op: 8, d: { guild_id: 'abc', query: '' } });
  w.send({ op: 8, d: { guild_id: '300000000000000000' } });
  w.send({ op: 8, d: { guild_id: '300000000000000000', user_ids: ['x'] } });
  await sleep(120);
  assert.equal(e.gw.forwarded.length, 0);
  assert.equal(w.closed, null);
  assert.ok(e.logs.filter((l) => l.event === 'forward-blocked').length >= 6);
});

test('転送レート: 上限を超えると 4008 で切る（上流を守る）', async () => {
  const e = await env({ broker: { forwardRate: { max: 3, windowMs: 60_000 } } });
  const w = await connect(e);
  w.identify();
  await w.waitFor(() => w.dispatches().length >= 3);
  for (let i = 0; i < 4; i++) w.send({ op: 3, d: { status: 'online', activities: [] } });
  assert.equal((await w.waitClose()).code, 4008);
  assert.equal(e.gw.forwarded.length, 3);
});

test('下流のハートビートが止まると切断され、猶予に入る', async () => {
  const e = await env({ broker: { heartbeatTimeoutMs: 150 } });
  const w = await connect(e);
  w.identify();
  await w.nextDispatch('READY');
  await w.waitClose(1500);
  await until(() => !e.broker.info().attached, 1000, 'detach');
  assert.notEqual(e.broker.info().sessionId, null, '上流は猶予の間は保持される');
});

test('新しい接続が IDENTIFY すると、古い接続は 4000 で閉じられる（後勝ち）', async () => {
  const e = await env();
  const w1 = await connect(e);
  w1.identify();
  await w1.waitFor(() => w1.dispatches().length >= 3);
  const w2 = await connect(e);
  w2.identify();
  assert.equal((await w1.waitClose()).code, 4000);
  await w2.waitFor(() => w2.dispatches().length >= 3);
  assert.equal(e.gw.identifies.length, 2, '新しい IDENTIFY は新しい上流セッション（過去イベントの再配信を避ける）');
  assert.equal(w2.frames.find((f) => f.t === 'READY').d.session_id, 'session-2');
  e.gw.dispatch('MESSAGE_CREATE', { content: 'x' });
  await w2.nextDispatch('MESSAGE_CREATE');
  assert.equal(w1.dispatches().filter((f) => f.t === 'MESSAGE_CREATE').length, 0);
});

test('トークンが未取得なら IDENTIFY を 1013 で拒否し、上流へは何もしない', async () => {
  const e = await env({ token: null });
  const w = await connect(e);
  w.identify();
  assert.equal((await w.waitClose()).code, 1013);
  assert.equal(e.gw.connections.length, 0);
});

test('上流には op 1/2/3/6/8 以外が届かない', async () => {
  const e = await env();
  const w = await connect(e);
  w.identify();
  await w.waitFor(() => w.dispatches().length >= 3);
  w.send({ op: 3, d: { status: 'idle', activities: [] } });
  await sleep(150);
  const ops = new Set(e.gw.received.map((t) => JSON.parse(t).op));
  for (const op of ops) assert.ok([1, 2, 3, 6, 8].includes(op), `op ${op}`);
});

test('生の WebSocket でも切断コードを素直に返す（close が正しく伝わる）', async () => {
  const e = await env();
  const ws = new WebSocket(`${e.url}?v=10&encoding=json`);
  const code = await new Promise<number>((res) => { ws.on('message', () => ws.send('garbage')); ws.on('close', (c) => res(c)); });
  assert.equal(code, 4002);
});
