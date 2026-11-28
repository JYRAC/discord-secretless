// 実際の discord.js を、ブローカーの前段に繋ぐ。Bot 側で変えるのは「接続先」と「ダミートークン」だけ。
import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Client, GatewayIntentBits, Events, REST, Routes, DiscordAPIError } from 'discord.js';
import { startApp, type AppEnv } from '../helpers/appHarness.ts';
import { GUILD_ID, CHANNEL_ID } from '../helpers/mockDiscord.ts';
import { TOKEN, DUMMY, sleep, until } from '../helpers/gwHarness.ts';

const envs: AppEnv[] = [];
const clients: Client[] = [];
after(async () => { for (const c of clients) await c.destroy(); for (const e of envs) await e.close(); });
afterEach(() => { /* クライアントは after でまとめて破棄 */ });

async function setup(o: Parameters<typeof startApp>[0] = {}) {
  const env = await startApp({ rich: true, guilds: 1, ...o });
  envs.push(env);
  return env;
}

/** Bot 側の変更はこれだけ: rest.api をブローカーへ、トークンはダミー */
async function login(env: AppEnv, opts: { ws?: Record<string, unknown> } = {}): Promise<Client> {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessages, GatewayIntentBits.DirectMessages, GatewayIntentBits.MessageContent],
    rest: { api: `${env.http}/api` },
    ...opts,
  });
  clients.push(client);
  const ready = new Promise<void>((resolve, reject) => {
    client.once(Events.ClientReady, () => resolve());
    client.once(Events.Error, reject);
    setTimeout(() => reject(new Error('timeout waiting for ClientReady')), 15_000).unref();
  });
  await client.login(DUMMY);
  await ready;
  return client;
}

const messagePayload = (content: string, id = '600000000000000000') => ({
  id, channel_id: CHANNEL_ID, guild_id: GUILD_ID, author: { id: '222222222222222222', username: 'user', discriminator: '0', avatar: null },
  content, timestamp: new Date().toISOString(), edited_timestamp: null, tts: false, mention_everyone: false, mentions: [], mention_roles: [],
  attachments: [], embeds: [], pinned: false, type: 0, flags: 0, components: [],
  member: { roles: [], joined_at: new Date().toISOString(), deaf: false, mute: false, flags: 0 },
});

test('ダミートークンの discord.js が接続先の変更だけで ready になり、Discord には本物のトークンで届く', async () => {
  const env = await setup();
  const client = await login(env);
  assert.equal(client.user?.username, 'bot');
  assert.equal(client.guilds.cache.size, 1);
  assert.equal(client.guilds.cache.first()?.name, 'guild0');

  const gw = env.discord.gw;
  assert.equal(gw.identifies.length, 1);
  assert.equal(gw.identifies[0]!.token, TOKEN, '上流の IDENTIFY は本物のトークン');
  assert.ok(!gw.received.join('\n').includes(DUMMY), 'ダミートークンは上流へ流れない');
  assert.ok(env.discord.requests.every((r) => !JSON.stringify(r.headers).includes(DUMMY)), 'REST にもダミーは流れない');
  assert.equal(env.discord.unauthorized(), 0);
  assert.ok(env.discord.requests.some((r) => r.url === '/api/v10/gateway/bot' && r.headers['authorization'] === `Bot ${TOKEN}`));
  // discord.js は READY の resume_gateway_url を再接続に使う。それがブローカー自身であること
  assert.ok(!JSON.stringify(env.logs).includes(TOKEN));
});

test('REST: users/@me と メッセージ送信が、本物のトークンで上流に届く', async () => {
  const env = await setup();
  const client = await login(env);
  const me = (await client.rest.get(Routes.user('@me'))) as { username: string };
  assert.equal(me.username, 'bot');
  const msg = (await client.rest.post(Routes.channelMessages(CHANNEL_ID), { body: { content: 'こんにちは 😀' } })) as { content: string };
  assert.equal(msg.content, 'こんにちは 😀');
  const post = env.discord.requests.find((r) => r.method === 'POST' && r.url.endsWith('/messages'))!;
  assert.equal(post.headers['authorization'], `Bot ${TOKEN}`);
  assert.equal(JSON.parse(post.body).content, 'こんにちは 😀');
  assert.equal(env.discord.unauthorized(), 0);
});

test('Bot が使う「別インスタンスの REST（コマンド登録）」も、api を向ければ本物のトークンで届く', async () => {
  const env = await setup();
  const rest = new REST({ version: '10', api: `${env.http}/api` }).setToken(DUMMY);
  await rest.put(Routes.applicationCommands('111111111111111111'), { body: [] });
  const put = env.discord.requests.find((r) => r.method === 'PUT' && r.url.endsWith('/commands'))!;
  assert.equal(put.headers['authorization'], `Bot ${TOKEN}`);
});

test('REST: トークンがパスに入る経路（interaction callback）は Authorization なしで届く', async () => {
  const env = await setup();
  const client = await login(env);
  await client.rest.post(Routes.interactionCallback('700000000000000000', 'a'.repeat(80)), { body: { type: 4, data: { content: 'x' } }, auth: false });
  const r = env.discord.requests.find((q) => q.url.includes('/interactions/'))!;
  assert.equal(r.headers['authorization'], undefined);
});

test('REST: 破壊的な操作（ギルド削除）はプロキシが 403 にし、上流へは届かない', async () => {
  const env = await setup();
  const client = await login(env);
  await assert.rejects(client.rest.delete(Routes.guild(GUILD_ID)), (e: unknown) => {
    assert.ok(e instanceof DiscordAPIError);
    assert.equal(e.status, 403);
    assert.match(e.message, /secretless-proxy/);
    return true;
  });
  assert.ok(!env.discord.requests.some((r) => r.method === 'DELETE'));
});

test('イベント: MESSAGE_CREATE が messageCreate として届く', async () => {
  const env = await setup();
  const client = await login(env);
  const got = new Promise<string>((res) => client.once(Events.MessageCreate, (m) => res(m.content)));
  env.discord.gw.dispatch('MESSAGE_CREATE', messagePayload('hello from discord'));
  assert.equal(await got, 'hello from discord');
});

test('presence: setActivity（op:3）が上流へ届く', async () => {
  const env = await setup();
  const client = await login(env);
  client.user!.setActivity('テスト中');
  await until(() => env.discord.gw.forwarded.some((f) => f.op === 3), 3000, 'op3');
  const f = env.discord.gw.forwarded.find((x) => x.op === 3)!;
  assert.equal(f.d.activities[0].name, 'テスト中');
  assert.equal(f.d.status, 'online');
});

test('members.fetch()（op:8）が検証を通って上流へ届く', async () => {
  const env = await setup();
  const client = await login(env);
  const guild = client.guilds.cache.first()!;
  await guild.members.fetch({ time: 300 }).catch(() => { /* 模擬はチャンクを返さないのでタイムアウトする */ });
  const f = env.discord.gw.forwarded.find((x) => x.op === 8);
  assert.ok(f, `forwarded=${JSON.stringify(env.discord.gw.forwarded)}`);
  assert.equal(f.d.guild_id, GUILD_ID);
  assert.ok(!env.logs.some((l) => l['event'] === 'forward-blocked'), 'discord.js 実物のペイロードが弾かれていない');
});

test('下流の切断 → discord.js が RESUME で復帰し、切断中のイベントを1回ずつ受け取る（IDENTIFY なし）', async () => {
  const env = await setup();
  const client = await login(env);
  const got: string[] = [];
  client.on(Events.MessageCreate, (m) => got.push(m.content));
  const resumed = new Promise<void>((res) => client.once(Events.ShardResume, () => res()));

  env.app.broker.disconnectDownstream(4000);
  env.discord.gw.dispatch('MESSAGE_CREATE', messagePayload('during gap', '600000000000000001'));
  await Promise.race([resumed, sleep(10_000).then(() => { throw new Error('no ShardResume'); })]);
  env.discord.gw.dispatch('MESSAGE_CREATE', messagePayload('after resume', '600000000000000002'));
  await until(() => got.length >= 2, 5000, 'both messages');
  await sleep(150);
  assert.deepEqual(got, ['during gap', 'after resume']);
  assert.equal(env.discord.gw.identifies.length, 1, 'RESUME なので IDENTIFY は 1 回のまま');
});

test('上流のセッション喪失 → discord.js が再 IDENTIFY し、新しいセッションで ready に戻る', async () => {
  const env = await setup();
  const client = await login(env);
  const second = new Promise<void>((res) => client.on(Events.ShardReady, (() => { let n = 0; return () => { if (++n >= 1) res(); }; })()));
  env.discord.gw.closeCurrent(4009);
  await Promise.race([second, sleep(20_000).then(() => { throw new Error('no re-IDENTIFY'); })]);
  await until(() => env.discord.gw.identifies.length >= 2, 5000, 'second IDENTIFY');
  assert.equal(env.discord.gw.identifies[1]!.token, TOKEN);
  assert.ok(client.guilds.cache.size === 1);
});

test('Bot の再起動（新しい Client）: 過去の MESSAGE_CREATE は再配信されず、状態は新しい READY で揃う', async () => {
  const env = await setup();
  const c1 = await login(env);
  const seen1: string[] = [];
  c1.on(Events.MessageCreate, (m) => seen1.push(m.content));
  env.discord.gw.dispatch('MESSAGE_CREATE', messagePayload('handled by first process', '600000000000000010'));
  await until(() => seen1.length === 1, 3000, 'first message');
  await c1.destroy();

  const c2 = await login(env);
  const seen2: string[] = [];
  c2.on(Events.MessageCreate, (m) => seen2.push(m.content));
  await sleep(300);
  assert.deepEqual(seen2, [], '処理済みのメッセージが再配信されて二重処理にならない');
  assert.equal(c2.guilds.cache.size, 1);
  assert.equal(env.discord.gw.identifies.length, 2);
});
