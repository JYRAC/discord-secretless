import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RateLimiter, majorKey, type AcquireResult, type Permit, type LimiterAlert } from '../../src/rest/ratelimit.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const R = (routeId: string, major = 'channels/1', exempt = false) => ({ routeId, major, exempt });
const hdr = (o: Record<string, string>) => o;
function must(r: AcquireResult): Permit { assert.equal(r.ok, true, JSON.stringify(r)); return (r as { permit: Permit }).permit; }
/** 解決済みかを即座に判定する */
async function settled(p: Promise<unknown>): Promise<boolean> {
  let done = false; void p.then(() => { done = true; }); await sleep(15); return done;
}
const bucketHdr = (bucket: string, limit: number, remaining: number, resetAfter: number) =>
  hdr({ 'x-ratelimit-bucket': bucket, 'x-ratelimit-limit': String(limit), 'x-ratelimit-remaining': String(remaining), 'x-ratelimit-reset-after': String(resetAfter) });

test('未学習のルートは直列化し、学習後は残量の範囲で並行できる', async () => {
  const l = new RateLimiter();
  const p1 = l.acquire(R('POST /channels/:id/messages'));
  const p2 = l.acquire(R('POST /channels/:id/messages'));
  const p3 = l.acquire(R('POST /channels/:id/messages'));
  const a = must(await p1);
  assert.equal(await settled(p2), false, '学習前は2本目を待たせる');
  a.release({ status: 200, headers: bucketHdr('b1', 5, 4, 5) });
  must(await p2); must(await p3); // 残量 4 なので同時に通る
});

test('残量が尽きたら、リセットまで待たせて、その後に通す', async () => {
  const l = new RateLimiter();
  must(await l.acquire(R('r'))).release({ status: 200, headers: bucketHdr('b', 2, 0, 0.15) });
  const t0 = Date.now();
  must(await l.acquire(R('r')));
  const dt = Date.now() - t0;
  assert.ok(dt >= 120 && dt < 600, `dt=${dt}`);
});

test('待ち時間が上限を超えるなら保留せず即拒否（retryAfterMs 付き）', async () => {
  const l = new RateLimiter({ maxQueueWaitMs: 200 });
  must(await l.acquire(R('r'))).release({ status: 200, headers: bucketHdr('b', 1, 0, 5) });
  const t0 = Date.now();
  const r = await l.acquire(R('r'));
  assert.ok(Date.now() - t0 < 50);
  assert.equal(r.ok, false);
  if (!r.ok) { assert.equal(r.kind, 'ratelimit'); assert.ok(r.retryAfterMs > 4000 && r.retryAfterMs <= 5000); assert.equal(r.global, false); }
});

test('major parameter が違えば互いにブロックしない', async () => {
  const l = new RateLimiter({ maxQueueWaitMs: 200 });
  must(await l.acquire(R('r', 'channels/1'))).release({ status: 200, headers: bucketHdr('b', 1, 0, 5) });
  assert.equal((await l.acquire(R('r', 'channels/1'))).ok, false);
  // 同じ bucket hash でも major が違えば別状態。ただし未学習なので、この major の学習は別途必要
  must(await l.acquire(R('r', 'channels/2')));
});

test('同じ bucket hash を共有するルートは状態を共有する', async () => {
  const l = new RateLimiter({ maxQueueWaitMs: 200 });
  must(await l.acquire(R('A'))).release({ status: 200, headers: bucketHdr('shared', 1, 0, 5) });
  must(await l.acquire(R('B'))).release({ status: 200, headers: bucketHdr('shared', 1, 0, 5) });
  const r = await l.acquire(R('A'));
  assert.equal(r.ok, false);
  const r2 = await l.acquire(R('B'));
  assert.equal(r2.ok, false);
});

test('ヘッダを返さないルートは、1回学習した後は直列化しない', async () => {
  const l = new RateLimiter();
  must(await l.acquire(R('POST /interactions/:id/:token/callback', 'x', true))).release({ status: 200, headers: {} });
  const ps = await Promise.all([1, 2, 3, 4].map(() => l.acquire(R('POST /interactions/:id/:token/callback', 'x', true))));
  ps.forEach(must);
});

test('グローバル: 窓あたりの上限を超えると待たせ、exempt は対象外', async () => {
  const l = new RateLimiter({ globalPerSecond: 3, globalWindowMs: 200 });
  const t0 = Date.now();
  const perms: Permit[] = [];
  for (let i = 0; i < 3; i++) perms.push(must(await l.acquire(R(`r${i}`, `channels/${i}`))));
  assert.ok(Date.now() - t0 < 60);
  const p4 = l.acquire(R('r4', 'channels/4'));
  assert.equal(await settled(p4), false);
  must(await p4);
  assert.ok(Date.now() - t0 >= 180, `dt=${Date.now() - t0}`);
  // exempt は即時
  const t1 = Date.now();
  for (let i = 0; i < 10; i++) must(await l.acquire(R('x', `webhooks/${i}`, true)));
  assert.ok(Date.now() - t1 < 100);
});

test('上流のグローバル429で、以後の（exemptでない）リクエストが待たされる／拒否される', async () => {
  const l = new RateLimiter({ maxQueueWaitMs: 300 });
  must(await l.acquire(R('r'))).release({ status: 429, headers: hdr({ 'retry-after': '5', 'x-ratelimit-global': 'true', 'x-ratelimit-scope': 'global' }) });
  const t0 = Date.now();
  const r = await l.acquire(R('other', 'channels/9'));
  assert.ok(Date.now() - t0 < 100, '長い待ちは保留せず即拒否する');
  assert.equal(r.ok, false);
  if (!r.ok) { assert.equal(r.global, true); assert.ok(r.retryAfterMs > 4000); }
  must(await l.acquire(R('hook', 'webhooks/1/x', true))); // exempt は通る
});

test('上流のバケット429で、そのバケットが retry-after の間ブロックされる', async () => {
  const l = new RateLimiter({ maxQueueWaitMs: 300 });
  must(await l.acquire(R('r'))).release({ status: 429, headers: hdr({ 'retry-after': '3', 'x-ratelimit-scope': 'user' }) });
  const r = await l.acquire(R('r'));
  assert.equal(r.ok, false);
  must(await l.acquire(R('r', 'channels/2')));
});

test('待機中にabortされると待ち行列から消え、枠も消費しない', async () => {
  const l = new RateLimiter();
  const first = must(await l.acquire(R('r')));
  const ac = new AbortController();
  const p2 = l.acquire(R('r'), ac.signal);
  const p3 = l.acquire(R('r'));
  ac.abort();
  const r2 = await p2;
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.equal(r2.kind, 'aborted');
  first.release({ status: 200, headers: bucketHdr('b', 5, 4, 5) });
  must(await p3);
});

test('release は冪等（二重呼び出しで inflight が壊れない）', async () => {
  const l = new RateLimiter({ maxQueueWaitMs: 100 });
  const p = must(await l.acquire(R('r')));
  p.release(); p.release(); p.release();
  must(await l.acquire(R('r')));
  const p2 = l.acquire(R('r'));
  assert.equal(await settled(p2), false);
  assert.equal((await p2).ok, false); // 解放されないので上限で拒否される（二重releaseで枠が増えていない）
});

test('タイムアウトで待ち行列から外れ、ratelimit として拒否される', async () => {
  const l = new RateLimiter({ maxQueueWaitMs: 100 });
  must(await l.acquire(R('r'))); // 解放しない
  const r = await l.acquire(R('r'));
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.kind, 'ratelimit');
});

test('学習時に、未学習キューで待っていたものが正しいバケットへ移される', async () => {
  const l = new RateLimiter({ maxQueueWaitMs: 2000 });
  const a = must(await l.acquire(R('r')));
  const waiting = [l.acquire(R('r')), l.acquire(R('r')), l.acquire(R('r'))];
  a.release({ status: 200, headers: bucketHdr('b', 3, 1, 0.2) }); // 残り 1 → 1 本だけ即通る
  const t0 = Date.now();
  must(await waiting[0]!);
  assert.ok(Date.now() - t0 < 60);
  assert.equal(await settled(waiting[1]!), false);
  must(await waiting[1]!); // リセット後
  must(await waiting[2]!);
  assert.ok(Date.now() - t0 >= 150, `dt=${Date.now() - t0}`);
});

test('応答の順序が入れ替わっても、小さい残量を採用する', async () => {
  const l = new RateLimiter({ maxQueueWaitMs: 100 });
  const a = must(await l.acquire(R('r')));
  a.release({ status: 200, headers: bucketHdr('b', 5, 4, 5) });
  const b1 = must(await l.acquire(R('r')));
  const b2 = must(await l.acquire(R('r')));
  b2.release({ status: 200, headers: bucketHdr('b', 5, 2, 5) });
  b1.release({ status: 200, headers: bucketHdr('b', 5, 3, 5) }); // 遅れて届いた古い応答
  const ps = [];
  for (let i = 0; i < 4; i++) ps.push(await l.acquire(R('r')));
  assert.equal(ps.filter((x) => x.ok).length, 2, '残量 2 を超えて通さない');
});

test('無効リクエスト: 401/403/429(user)を数え、shared の429は数えない', () => {
  const l = new RateLimiter();
  let n = 0;
  const rel = async (status: number, scope?: string) => must(await l.acquire(R(`r${n++}`, `channels/${n}`))).release({ status, headers: scope ? { 'x-ratelimit-scope': scope } : {} });
  return (async () => {
    await rel(401); await rel(403); await rel(429, 'user'); await rel(429, 'shared'); await rel(200); await rel(404);
    assert.equal(l.stats().invalid, 3);
  })();
});

test('無効リクエスト: 警告→遮断→回復のアラートと、遮断中の拒否', async () => {
  const alerts: LimiterAlert[] = [];
  const l = new RateLimiter({ invalidWarnAt: 2, invalidBlockAt: 4, invalidWindowMs: 300, onAlert: (a) => alerts.push(a) });
  for (let i = 0; i < 4; i++) must(await l.acquire(R('r', `channels/${i}`))).release({ status: 403, headers: {} });
  assert.deepEqual(alerts.map((a) => a.type), ['invalid-warn', 'invalid-block']);
  const r = await l.acquire(R('r', 'channels/x'));
  assert.equal(r.ok, false);
  if (!r.ok) { assert.equal(r.kind, 'budget'); assert.ok(r.retryAfterMs > 0 && r.retryAfterMs <= 400); }
  await sleep(450);
  must(await l.acquire(R('r', 'channels/y')));
  assert.ok(alerts.some((a) => a.type === 'invalid-recovered'));
});

test('状態の上限: 大量のユニークなキーを作ってもメモリが膨らまない', async () => {
  const l = new RateLimiter({ maxTrackedKeys: 50 });
  for (let i = 0; i < 500; i++) {
    const p = must(await l.acquire(R(`GET /unique${i}`, `channels/${i}`, true)));
    p.release({ status: 200, headers: i % 2 ? bucketHdr(`h${i}`, 5, 4, 0.001) : {} });
  }
  const s = l.stats();
  assert.ok(s.buckets <= 51 && s.routes <= 51, JSON.stringify(s));
});

test('majorKey: トークンはハッシュ化され、値を含まない', () => {
  const tok = 'Zz9_-'.repeat(14);
  const k1 = majorKey(['webhooks', '123456789012345678', tok]);
  assert.ok(!k1.includes(tok));
  assert.equal(k1, majorKey(['webhooks', '123456789012345678', tok]));
  assert.notEqual(k1, majorKey(['webhooks', '123456789012345678', tok + 'x']));
  assert.equal(majorKey(['channels', '5', 'messages']), 'channels/5');
  assert.equal(majorKey(['users', '@me']), '-');
});

test('ヘッダを返さないルートでも、429 は major ごとに分離される（他チャンネルを止めない）', async () => {
  const l = new RateLimiter({ maxQueueWaitMs: 100 });
  must(await l.acquire(R('r', 'channels/1'))).release({ status: 200, headers: {} }); // NONE として学習
  must(await l.acquire(R('r', 'channels/1'))).release({ status: 429, headers: hdr({ 'retry-after': '5', 'x-ratelimit-scope': 'user' }) });
  assert.equal((await l.acquire(R('r', 'channels/1'))).ok, false);
  must(await l.acquire(R('r', 'channels/2')));
});
