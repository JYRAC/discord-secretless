import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp, type AppEnv } from './helpers/appHarness.ts';
import { connect, sleep, until, TOKEN, DUMMY } from './helpers/gwHarness.ts';
import { GUILD_ID } from './helpers/mockDiscord.ts';

const envs: AppEnv[] = [];
after(async () => { for (const e of envs) await e.close(); });
async function app(o: Parameters<typeof startApp>[0] = {}) { const e = await startApp(o); envs.push(e); return e; }
const NEW_TOKEN = 'NEWTOKEN0123456789.abcdef.' + 'z'.repeat(38);
const getJson = async (url: string, init?: RequestInit) => { const r = await fetch(url, init); return { status: r.status, body: (await r.json()) as any }; };

/** ワーカー役: ブローカーの ws へ接続して IDENTIFY する（Worker の url は env.ws） */
async function worker(e: AppEnv) {
  const w = await connect({ url: e.ws } as never);
  w.identify({ intents: (1 << 0) | (1 << 9) });
  await w.waitFor(() => w.dispatches().length >= 3);
  return w;
}

test('/healthz: 状態だけを返し、シークレットや session_id を含まない', async () => {
  const e = await app();
  const r = await getJson(`${e.http}/healthz`);
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body).sort(), ['attached', 'ok', 'tokenLoaded', 'upstream']);
  assert.equal(r.body.tokenLoaded, true);
});

test('/gateway/bot: 接続先はブローカー自身。残数は Discord の使用済み数を反映したブローカーの予算', async () => {
  const e = await app();
  const r = await getJson(`${e.http}/api/v10/gateway/bot`, { headers: { authorization: `Bot ${DUMMY}` } });
  assert.equal(r.status, 200);
  assert.equal(r.body.url, e.ws, 'ポート 0 で起動しても listen 後の実ポートになる');
  assert.equal(r.body.shards, 1);
  assert.equal(r.body.session_start_limit.max_concurrency, 1);
  // 模擬 Discord は 1000 中 990 残り＝使用済み 10。ブローカーの上限 900 から 10 を引いた値
  assert.equal(r.body.session_start_limit.remaining, 890);
  assert.equal(r.body.session_start_limit.total, 900);
});

test('REST: ダミーのトークンは本物に置き換わり、deny は上流へ届かない', async () => {
  const e = await app();
  const ok = await getJson(`${e.http}/api/v10/users/@me`, { headers: { authorization: `Bot ${DUMMY}` } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.username, 'bot');
  const denied = await fetch(`${e.http}/api/v10/guilds/${GUILD_ID}`, { method: 'DELETE', headers: { authorization: `Bot ${DUMMY}` } });
  assert.equal(denied.status, 403);
  assert.ok(!e.discord.requests.some((r) => r.method === 'DELETE'));
  assert.equal(e.discord.unauthorized(), 0);
});

test('Gateway: ワーカーの IDENTIFY で上流に本物のトークンが使われ、READY の再接続先はブローカー', async () => {
  const e = await app();
  const w = await worker(e);
  assert.equal(e.discord.gw.identifies[0]!.token, TOKEN);
  assert.equal(w.frames.find((f) => f.t === 'READY').d.resume_gateway_url, e.ws);
  assert.ok(e.discord.requests.some((r) => r.url === '/api/v10/gateway/bot'), '上流の URL は /gateway/bot から取得');
});

test('トークンのローテーション: 変化なしなら何もせず、変化ありなら上流を捨てて下流に再 IDENTIFY を促す', async () => {
  const e = await app();
  const w = await worker(e);
  assert.deepEqual(e.app.reloadToken(), { changed: false });
  await sleep(100);
  assert.equal(w.closed, null, '変化なしでは切らない');

  e.discord.setToken(NEW_TOKEN);
  e.writeToken(NEW_TOKEN);
  assert.deepEqual(e.app.reloadToken(), { changed: true });
  assert.equal((await w.waitClose()).code, 4007, 'discord.js はこれで再 IDENTIFY する');

  const w2 = await worker(e);
  assert.equal(e.discord.gw.identifies.at(-1)!.token, NEW_TOKEN, '新しいトークンで IDENTIFY');
  const r = await getJson(`${e.http}/api/v10/users/@me`);
  assert.equal(r.status, 200, 'REST も新しいトークン');
  assert.equal(e.discord.unauthorized(), 0);
  w2.close();
});

test('トークンの再読込に失敗しても（不正な内容）、古いトークンで動き続ける', async () => {
  const e = await app();
  e.writeToken('not a token');
  assert.throws(() => e.app.reloadToken());
  const r = await getJson(`${e.http}/api/v10/users/@me`);
  assert.equal(r.status, 200);
});

test('起動順序: トークンファイルが後から現れても（Agent の出力待ち）起動できる', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'late-'));
  const file = join(dir, 'token');
  const e = await startApp({ skipStart: true, cfg: { tokenFile: file }, tokenWaitMs: 3000 });
  envs.push(e);
  const started = e.app.start();
  await sleep(150);
  writeFileSync(file, TOKEN, { mode: 0o600 });
  const port = await started;
  assert.ok(port > 0);
});

test('起動順序: トークンファイルが現れなければ、起動を失敗させる', async () => {
  const e = await startApp({ skipStart: true, cfg: { tokenFile: join(tmpdir(), 'definitely-missing-token-file') }, tokenWaitMs: 150 });
  envs.push(e);
  await assert.rejects(e.app.start(), /ENOENT/);
});

test('bind: loopback 以外は、フラグなしでは listen を拒否する', async () => {
  const e = await startApp({ skipStart: true, cfg: { host: '10.255.255.1', allowNonLoopback: false } });
  envs.push(e);
  await assert.rejects(e.app.start(), /refusing to bind/);
});

test('上流の /gateway/bot が取れなくても起動でき、警告ログが出る', async () => {
  const e = await startApp({ skipStart: true, cfg: { discordApiBase: 'http://127.0.0.1:1' } });
  envs.push(e);
  const port = await e.app.start();
  assert.ok(e.logs.some((l) => l['event'] === 'gateway-info-unavailable'));
  const r = await getJson(`http://127.0.0.1:${port}/api/v10/gateway/bot`);
  assert.equal(r.body.session_start_limit.remaining, 900, '取れなければブローカーの予算のまま');
});

test('ログ: 一連の操作（REST・Gateway・ローテーション）でトークンが一度も出ない', async () => {
  const e = await app();
  const w = await worker(e);
  await getJson(`${e.http}/api/v10/users/@me`);
  e.discord.setToken(NEW_TOKEN);
  e.writeToken(NEW_TOKEN);
  e.app.reloadToken();
  await w.waitClose();
  await sleep(100);
  const all = JSON.stringify(e.logs);
  assert.ok(!all.includes(TOKEN) && !all.includes(NEW_TOKEN) && !all.includes(DUMMY));
  assert.ok(e.logs.length > 5);
});

test('停止: stop() で下流・上流・サーバがすべて閉じる', async () => {
  const e = await app();
  const w = await worker(e);
  await e.app.stop();
  await w.waitClose();
  await until(() => !e.discord.gw.hasConnection());
  await assert.rejects(fetch(`${e.http}/healthz`));
});
