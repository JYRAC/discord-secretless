import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { startMulti, realToken, type MultiEnv } from './helpers/multiHarness.ts';
import { connect, sleep, until, DUMMY } from './helpers/gwHarness.ts';

const envs: MultiEnv[] = [];
after(async () => { for (const e of envs) await e.close(); });
async function multi(o: Parameters<typeof startMulti>[0] = {}) { const e = await startMulti(o); envs.push(e); return e; }

const G = '123456789012345678';
const ITOKEN = 'Zz9_-'.repeat(14);
const get = (e: MultiEnv, path: string, cred?: string, init: RequestInit = {}) =>
  fetch(`${e.http}${path}`, { ...init, headers: { ...(cred !== undefined ? { authorization: `Bot ${cred}` } : {}), ...(init.headers ?? {}) } });

async function worker(e: MultiEnv, bot: string, extra: Record<string, unknown> = {}) {
  const w = await connect({ url: e.ws } as never);
  w.identify({ token: e.mint(bot), intents: 1, ...extra });
  return w;
}

// ───────────── REST: Bot の特定 ─────────────

test('REST: 資格情報ごとに、その Bot 自身のトークンで上流へ届く（他の Bot のトークンは使われない）', async () => {
  const e = await multi();
  for (const bot of ['alpha', 'bravo', 'charlie']) {
    const r = await get(e, '/api/v10/users/@me', e.mint(bot));
    assert.equal(r.status, 200, bot);
  }
  const used = e.discord.requests.filter((r) => r.url === '/api/v10/users/@me').map((r) => r.token);
  assert.deepEqual(used, [e.tokens['alpha'], e.tokens['bravo'], e.tokens['charlie']]);
  assert.equal(e.discord.unauthorized(), 0);
});

test('REST: 資格情報なし・ダミー・偽造・期限切れ・未知の鍵は 401 で、上流へ届かず、無効リクエスト予算も使わない', async () => {
  const e = await multi();
  const base = e.discord.requests.length; // 起動時の /gateway/bot（Bot ごとに 1 回）は除く
  const rogue = generateKeyPairSync('ed25519').privateKey;
  const now = Math.floor(Date.now() / 1000);
  const cases: Array<[string, string | undefined]> = [
    ['なし', undefined],
    ['ダミー', DUMMY],
    ['本物の Discord トークン', e.tokens['alpha']],
    ['別の鍵で署名（Bot 名は alpha）', e.mint('alpha', { priv: rogue })],
    ['alpha の鍵で bravo を名乗る', e.mint('alpha', { asBot: 'bravo' })],
    ['期限切れ', e.mint('alpha', { exp: now - 3600 })],
    ['未知の kid', e.mint('alpha', { kid: 'nope' })],
  ];
  for (const [name, cred] of cases) {
    const r = await get(e, '/api/v10/users/@me', cred);
    assert.equal(r.status, 401, name);
    assert.match(((await r.json()) as { message: string }).message, /secretless-proxy/);
  }
  assert.equal(e.discord.requests.length, base);
  assert.equal(e.app.limiter.stats().invalid, 0);
});

test('REST: トークンがパスに入る経路（interaction / webhook）は、資格情報なしでも Authorization なしで届く', async () => {
  const e = await multi();
  const body = JSON.stringify({ type: 4, data: { content: 'x' } });
  const h = { 'content-type': 'application/json' };
  assert.equal((await get(e, `/api/v10/interactions/${G}/${ITOKEN}/callback`, undefined, { method: 'POST', body, headers: h })).status, 200);
  assert.equal((await get(e, `/api/v10/webhooks/${G}/${ITOKEN}`, DUMMY, { method: 'POST', body, headers: h })).status, 200, '不正な資格情報でも、これらの経路は匿名として通る');
  const hits = e.discord.requests.filter((r) => /\/(interactions|webhooks)\//.test(r.url));
  assert.equal(hits.length, 2);
  assert.ok(hits.every((r) => r.token === undefined), 'Bot のトークンは付かない');
});

test('REST: 資格情報なしで、Bot のトークンが要る経路を叩いても通らない', async () => {
  const e = await multi();
  const base = e.discord.requests.length;
  assert.equal((await get(e, `/api/v10/guilds/${G}`)).status, 401);
  assert.equal((await get(e, `/api/v10/channels/${G}/messages`, undefined, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).status, 401);
  assert.equal(e.discord.requests.length, base);
});

test('/gateway/bot は資格情報が必須。Bot ごとに残数（ブローカーの IDENTIFY 予算）が別', async () => {
  const e = await multi();
  assert.equal((await get(e, '/api/v10/gateway/bot')).status, 401);
  assert.equal((await get(e, '/api/v10/gateway/bot', DUMMY)).status, 401);
  assert.equal((await get(e, '/api/v10/gateway')).status, 401);
  const a = (await (await get(e, '/api/v10/gateway/bot', e.mint('alpha'))).json()) as any;
  assert.equal(a.url, e.ws);
  assert.equal(a.session_start_limit.remaining, 890); // 上限 900 - 使用済み 10（模擬 Discord の報告）
  const w = await worker(e, 'alpha');
  await w.nextDispatch('READY');
  const a2 = (await (await get(e, '/api/v10/gateway/bot', e.mint('alpha'))).json()) as any;
  const b2 = (await (await get(e, '/api/v10/gateway/bot', e.mint('bravo'))).json()) as any;
  assert.equal(a2.session_start_limit.remaining, 889, 'alpha は 1 消費');
  assert.equal(b2.session_start_limit.remaining, 890, 'bravo は影響なし');
});

// ───────────── Gateway: Bot の特定と隔離 ─────────────

test('Gateway: 3 つの Bot が同時に接続でき、それぞれ自分のトークンで別の上流セッションを持つ', async () => {
  const e = await multi();
  const ws = await Promise.all(['alpha', 'bravo', 'charlie'].map((b) => worker(e, b)));
  await Promise.all(ws.map((w) => w.nextDispatch('READY')));
  for (const bot of ['alpha', 'bravo', 'charlie']) {
    const gw = e.discord.gws[e.tokens[bot]!]!;
    assert.equal(gw.identifies.length, 1, bot);
    assert.equal(gw.identifies[0]!.token, e.tokens[bot]);
  }
  for (const w of ws) assert.equal(w.closed, null);
  // イベントは、その Bot にだけ届く
  e.discord.gws[e.tokens['bravo']!]!.dispatch('MESSAGE_CREATE', { content: 'for bravo' });
  await ws[1]!.nextDispatch('MESSAGE_CREATE');
  await sleep(100);
  assert.equal(ws[0]!.dispatches().filter((f) => f.t === 'MESSAGE_CREATE').length, 0);
  assert.equal(ws[2]!.dispatches().filter((f) => f.t === 'MESSAGE_CREATE').length, 0);
});

test('Gateway: ダミー・偽造・期限切れ・トークンなしの IDENTIFY は 4004 で、どの上流にも触れない', async () => {
  const e = await multi();
  const rogue = generateKeyPairSync('ed25519').privateKey;
  const now = Math.floor(Date.now() / 1000);
  const bad: Array<[string, unknown]> = [['ダミー', DUMMY], ['偽造', e.mint('alpha', { priv: rogue })], ['期限切れ', e.mint('alpha', { exp: now - 3600 })], ['トークンなし', undefined], ['数値', 123]];
  for (const [name, token] of bad) {
    const w = await connect({ url: e.ws } as never);
    w.send({ op: 2, d: { ...(token !== undefined ? { token } : {}), intents: 1, properties: {} } });
    assert.equal((await w.waitClose()).code, 4004, name);
  }
  for (const g of Object.values(e.discord.gws)) assert.equal(g.connections.length, 0);
  assert.ok(!JSON.stringify(e.logs).includes(DUMMY));
});

test('Gateway: 認証前の最初のフレームが IDENTIFY / RESUME 以外なら 4003、ハートビートには応答する', async () => {
  const e = await multi();
  const w = await connect({ url: e.ws } as never);
  w.send({ op: 1, d: null });
  await w.waitFor(() => w.frames.find((f) => f.op === 11));
  w.send({ op: 3, d: { status: 'online', activities: [] } });
  assert.equal((await w.waitClose()).code, 4003);
  const w2 = await connect({ url: e.ws } as never);
  w2.ws.send(Buffer.from([1, 2]));
  assert.equal((await w2.waitClose()).code, 4002);
});

test('Gateway: 認証前の接続は identify タイムアウトで 4003 になる', async () => {
  const e = await multi();
  const w = await connect({ url: e.ws } as never);
  assert.equal((await w.waitClose(6000)).code, 4003);
});

test('Gateway: Bot A のセッションを、Bot B の資格情報で RESUME できない（op:9 d:false）。A の資格情報なら RESUME できる', async () => {
  const e = await multi();
  const a = await worker(e, 'alpha');
  await a.nextDispatch('READY');
  const sid = a.frames.find((f) => f.t === 'READY').d.session_id as string;
  const lastS = a.dispatches().at(-1).s as number;
  a.ws.terminate();
  await sleep(100);

  const b = await connect({ url: e.ws } as never);
  b.send({ op: 6, d: { token: e.mint('bravo'), session_id: sid, seq: lastS } });
  await b.waitFor(() => b.frames.find((f) => f.op === 9));
  assert.equal(b.frames.find((f) => f.op === 9).d, false);
  assert.equal(b.dispatches().length, 0, 'A のイベントは B に出ない');

  const a2 = await connect({ url: e.ws } as never);
  a2.send({ op: 6, d: { token: e.mint('alpha'), session_id: sid, seq: lastS } });
  await a2.nextDispatch('RESUMED');
});

test('Gateway: 後勝ちの置換は同じ Bot の中だけ。別の Bot の接続は切られない', async () => {
  const e = await multi();
  const a1 = await worker(e, 'alpha');
  const b1 = await worker(e, 'bravo');
  await Promise.all([a1.nextDispatch('READY'), b1.nextDispatch('READY')]);
  const a2 = await worker(e, 'alpha');
  assert.equal((await a1.waitClose()).code, 4000, '同じ Bot の古い接続は閉じられる');
  await a2.nextDispatch('READY');
  assert.equal(b1.closed, null, '別の Bot は影響を受けない');
});

test('Gateway: Bot ごとの intents 上限。alpha には許される intents が、bravo には許されない', async () => {
  const e = await multi({ botOptions: { bravo: { allowed_intents: 'Guilds' } } });
  const wa = await worker(e, 'alpha', { intents: (1 << 0) | (1 << 15) });
  await wa.nextDispatch('READY');
  const wb = await worker(e, 'bravo', { intents: (1 << 0) | (1 << 15) });
  assert.equal((await wb.waitClose()).code, 4014);
  assert.equal(e.discord.gws[e.tokens['bravo']!]!.connections.length, 0);
});

test('Gateway: IDENTIFY 予算は Bot ごと。alpha が尽きても bravo は新セッションを作れる', async () => {
  const e = await multi({ botOptions: { alpha: { identify_daily_limit: 11 } } /* Discord の報告する使用済み 10 を引くと、残り 1 回 */ });
  const a1 = await worker(e, 'alpha');
  await a1.nextDispatch('READY');
  a1.ws.terminate();
  await sleep(100);
  const a2 = await worker(e, 'alpha');
  assert.equal((await a2.waitClose()).code, 1013, 'alpha の残りは 1 回きり');
  const b = await worker(e, 'bravo');
  await b.nextDispatch('READY');
});

test('Gateway: presence / members の転送は、その Bot の上流にだけ届く', async () => {
  const e = await multi();
  const a = await worker(e, 'alpha');
  const b = await worker(e, 'bravo');
  await Promise.all([a.nextDispatch('READY'), b.nextDispatch('READY')]);
  a.send({ op: 3, d: { status: 'idle', activities: [] } });
  await sleep(150);
  assert.equal(e.discord.gws[e.tokens['alpha']!]!.forwarded.length, 1);
  assert.equal(e.discord.gws[e.tokens['bravo']!]!.forwarded.length, 0);
});

// ───────────── Bot ごとのポリシー・レート制限と、共有の予算 ─────────────

test('ポリシーは Bot ごと: alpha は denylist（未知の GET を通す）、bravo は allowlist（載っていなければ 403）', async () => {
  const e = await multi({ botOptions: { bravo: { policy_mode: 'allowlist', policy_file: 'allowlist.example.json' } } });
  const path = `/api/v10/guilds/${G}/audit-logs`;
  assert.equal((await get(e, path, e.mint('alpha'))).status, 200);
  assert.equal((await get(e, path, e.mint('bravo'))).status, 403);
  assert.equal((await get(e, '/api/v10/users/@me', e.mint('bravo'))).status, 200, 'bravo の allowlist に載っているルートは通る');
});

test('レート制限は Bot ごと: alpha の 429（上流）が bravo を止めない', async () => {
  const e = await multi({
    respond: ({ token, url }) => (url.startsWith('/api/v10/channels/') && token === realToken('alpha')
      ? { status: 429, headers: { 'retry-after': '30', 'x-ratelimit-scope': 'user' }, body: '{"message":"rate limited","retry_after":30,"global":false}' } : undefined),
  });
  const path = `/api/v10/channels/${G}`;
  assert.equal((await get(e, path, e.mint('alpha'))).status, 429, '上流の 429 は素通し');
  const before = e.discord.requests.length;
  const second = await get(e, path, e.mint('alpha'));
  assert.equal(second.status, 429);
  assert.equal(e.discord.requests.length, before, 'alpha の 2 回目は、プロキシが止める（待ち上限を超えるので、上流へ送らない）');
  assert.equal((await get(e, path, e.mint('bravo'))).status, 200, '同じルート・同じチャンネルでも bravo は通る');
});

test('無効リクエスト予算は全 Bot で共有: alpha の 403 の連続が、bravo の新規リクエストも止める（同じ IP のため）', async () => {
  const alerts: string[] = [];
  const e = await multi({
    invalid: { warnAt: 2, blockAt: 3 },
    respond: ({ token, url }) => (token === realToken('alpha') && url.startsWith('/api/v10/channels/') ? { status: 403, body: '{"message":"Missing Access","code":50001}' } : undefined),
  });
  for (let i = 0; i < 3; i++) assert.equal((await get(e, `/api/v10/channels/${BigInt(G) + BigInt(i)}`, e.mint('alpha'))).status, 403);
  for (const l of e.logs) if (l['src'] === 'limiter') alerts.push(String(l['type']));
  assert.deepEqual(alerts, ['invalid-warn', 'invalid-block']);
  const r = await get(e, '/api/v10/users/@me', e.mint('bravo'));
  assert.equal(r.status, 503, 'bravo は何も悪くないが、共有の予算が尽きている');
  assert.ok(!e.discord.requests.some((q) => q.token === e.tokens['bravo'] && q.url === '/api/v10/users/@me'), '遮断されたので、上流へは送られていない');
});

// ───────────── トークンのローテーション・運用 ─────────────

test('トークンのローテーション: 変えた Bot だけ上流セッションを作り直し、他の Bot は切れない', async () => {
  const e = await multi();
  const a = await worker(e, 'alpha');
  const b = await worker(e, 'bravo');
  await Promise.all([a.nextDispatch('READY'), b.nextDispatch('READY')]);
  const NEW = 'NEWTOKEN0123456789.abcdef.' + 'z'.repeat(38);
  e.discord.rotate(e.tokens['bravo']!, NEW);
  const { writeFileSync } = await import('node:fs');
  writeFileSync(e.tokenFiles['bravo']!, NEW, { mode: 0o600 });
  assert.deepEqual(e.app.reloadToken(), { changed: true });
  assert.equal((await b.waitClose()).code, 4007);
  assert.equal(a.closed, null);
  const b2 = await worker(e, 'bravo');
  await b2.nextDispatch('READY');
  assert.equal(e.discord.gws[NEW]!.identifies.at(-1)!.token, NEW);
  assert.equal((await get(e, '/api/v10/users/@me', e.mint('bravo'))).status, 200);
});

test('トークンの再読込: 1 つの Bot のファイルが壊れていても、他の Bot の再読込は行われ、エラーで通知される', async () => {
  const e = await multi();
  const { writeFileSync } = await import('node:fs');
  writeFileSync(e.tokenFiles['alpha']!, 'garbage');
  assert.throws(() => e.app.reloadToken(), /alpha/);
  assert.equal((await get(e, '/api/v10/users/@me', e.mint('alpha'))).status, 200, '古いトークンで動き続ける');
});

test('/healthz は Bot ごとの状態のみ（資格情報・トークン・session_id を含まない）', async () => {
  const e = await multi();
  const w = await worker(e, 'alpha');
  await w.nextDispatch('READY');
  const r = (await (await fetch(`${e.http}/healthz`)).json()) as any;
  assert.deepEqual(Object.keys(r).sort(), ['bots', 'ok']);
  assert.deepEqual(Object.keys(r.bots).sort(), ['alpha', 'bravo', 'charlie']);
  assert.deepEqual(Object.keys(r.bots['alpha']).sort(), ['attached', 'tokenLoaded', 'upstream']);
  assert.equal(r.bots['alpha'].attached, true);
});

test('ログ: 資格情報・本物のトークン・ダミーが、一連の操作を通じて一度も出ない', async () => {
  const e = await multi();
  const creds = ['alpha', 'bravo'].map((b) => e.mint(b));
  const wa = await connect({ url: e.ws } as never); wa.identify({ token: creds[0], intents: 1 });
  await wa.nextDispatch('READY');
  await get(e, '/api/v10/users/@me', creds[1]);
  await get(e, '/api/v10/users/@me', DUMMY);
  const bad = await connect({ url: e.ws } as never); bad.identify({ token: DUMMY, intents: 1 });
  await bad.waitClose();
  await sleep(100);
  const all = JSON.stringify(e.logs);
  for (const secret of [...creds, ...Object.values(e.tokens), DUMMY]) assert.ok(!all.includes(secret), secret.slice(0, 12));
  assert.ok(e.logs.some((l) => l['event'] === 'routed'), '経路のログはある');
  assert.ok(e.logs.some((l) => l['src'] === 'rest' && l['bot'] === 'bravo'), 'REST のログに Bot 名が付く');
});
