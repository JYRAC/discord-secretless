// 実物の discord.js を、別々の資格情報で 2 つ（Bot は 3 つ中の 2 つ）、同じブローカーに接続する。
// Bot 側の変更: token に資格情報を入れる / rest.api をブローカーへ。それだけ。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client, GatewayIntentBits, Events, Routes } from 'discord.js';
import { startMulti, type MultiEnv } from '../helpers/multiHarness.ts';
import { sleep, until } from '../helpers/gwHarness.ts';
import { GUILD_ID, CHANNEL_ID } from '../helpers/mockDiscord.ts';

const envs: MultiEnv[] = [];
const clients: Client[] = [];
after(async () => { for (const c of clients) await c.destroy(); for (const e of envs) await e.close(); });

async function login(e: MultiEnv, credential: string): Promise<Client> {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    rest: { api: `${e.http}/api` },
  });
  clients.push(client);
  const ready = new Promise<void>((resolve, reject) => {
    client.once(Events.ClientReady, () => resolve());
    client.once(Events.Error, reject);
    setTimeout(() => reject(new Error('timeout waiting for ClientReady')), 20_000).unref();
  });
  await client.login(credential);
  await ready;
  return client;
}

const msg = (content: string, gid: string, cid: string, id: string) => ({
  id, channel_id: cid, guild_id: gid, author: { id: '222222222222222222', username: 'user', discriminator: '0', avatar: null },
  content, timestamp: new Date().toISOString(), edited_timestamp: null, tts: false, mention_everyone: false, mentions: [], mention_roles: [],
  attachments: [], embeds: [], pinned: false, type: 0, flags: 0, components: [],
  member: { roles: [], joined_at: new Date().toISOString(), deaf: false, mute: false, flags: 0 },
});

test('実物の discord.js が 2 つ、別々の資格情報で同時に ready になり、それぞれ自分のトークンで Discord に届く', async () => {
  const e = await startMulti({ bots: ['alpha', 'bravo', 'charlie'], rich: true, guilds: 1 });
  envs.push(e);
  const a = await login(e, e.mint('alpha'));
  const b = await login(e, e.mint('bravo'));
  assert.equal(a.user?.username, 'bot');
  assert.equal(b.user?.username, 'bot');

  // Gateway: 上流のセッションは Bot ごとに別で、IDENTIFY には本物のトークン
  assert.equal(e.discord.gws[e.tokens['alpha']!]!.identifies[0]!.token, e.tokens['alpha']);
  assert.equal(e.discord.gws[e.tokens['bravo']!]!.identifies[0]!.token, e.tokens['bravo']);
  assert.equal(e.discord.gws[e.tokens['charlie']!]!.identifies.length, 0, '使っていない Bot には何も起きない');

  // REST: それぞれ自分のトークン
  await a.rest.get(Routes.user('@me'));
  await b.rest.post(Routes.channelMessages(CHANNEL_ID), { body: { content: 'from bravo' } });
  const reqs = e.discord.requests;
  assert.equal(reqs.filter((r) => r.url === '/api/v10/users/@me').at(-1)!.token, e.tokens['alpha']);
  assert.equal(reqs.filter((r) => r.method === 'POST' && r.url.endsWith('/messages')).at(-1)!.token, e.tokens['bravo']);
  assert.equal(e.discord.unauthorized(), 0);
});

test('イベントは、その Bot の discord.js にだけ届く', async () => {
  const e = await startMulti({ bots: ['alpha', 'bravo'], rich: true, guilds: 1 });
  envs.push(e);
  const a = await login(e, e.mint('alpha'));
  const b = await login(e, e.mint('bravo'));
  const gotA: string[] = []; const gotB: string[] = [];
  a.on(Events.MessageCreate, (m) => gotA.push(m.content));
  b.on(Events.MessageCreate, (m) => gotB.push(m.content));
  e.discord.gws[e.tokens['alpha']!]!.dispatch('MESSAGE_CREATE', msg('for alpha', GUILD_ID, CHANNEL_ID, '600000000000000001'));
  e.discord.gws[e.tokens['bravo']!]!.dispatch('MESSAGE_CREATE', msg('for bravo', GUILD_ID, CHANNEL_ID, '600000000000000002'));
  await until(() => gotA.length === 1 && gotB.length === 1, 5000, 'both messages');
  await sleep(150);
  assert.deepEqual(gotA, ['for alpha']);
  assert.deepEqual(gotB, ['for bravo']);
});

test('資格情報が期限切れ・ダミーの discord.js は、ready にならず、TokenInvalid で失敗する', async () => {
  const e = await startMulti({ bots: ['alpha'], rich: true, guilds: 1 });
  envs.push(e);
  const expired = e.mint('alpha', { exp: Math.floor(Date.now() / 1000) - 3600 });
  for (const token of [expired, 'dummy.dummy.dummy']) {
    const client = new Client({ intents: [GatewayIntentBits.Guilds], rest: { api: `${e.http}/api` } });
    clients.push(client);
    // discord.js は /gateway/bot の 401 を「トークン無効」として扱う（JyracBOT の loginWithRetry も、このコードで判定している）
    await assert.rejects(client.login(token), (err: unknown) => { assert.equal((err as { code?: string }).code, 'TokenInvalid'); return true; });
  }
  assert.equal(e.discord.gws[e.tokens['alpha']!]!.connections.length, 0);
});

test('Bot A の discord.js が侵害されても、自分の資格情報では Bot B の操作はできない（B のトークンは使われない）', async () => {
  const e = await startMulti({ bots: ['alpha', 'bravo'], rich: true, guilds: 1 });
  envs.push(e);
  const a = await login(e, e.mint('alpha'));
  const base = e.discord.requests.length; // ブローカーが起動時に各 Bot のトークンで呼んだ /gateway/bot は除く
  // 侵害された A が、あらゆるリクエストを送っても、上流に付くトークンは A のものだけ
  for (const path of [Routes.user('@me'), Routes.guild(GUILD_ID), Routes.channel(CHANNEL_ID)]) await a.rest.get(path as `/${string}`).catch(() => undefined);
  assert.ok(e.discord.requests.length > base);
  const tokens = new Set(e.discord.requests.slice(base).map((r) => r.token).filter(Boolean));
  assert.deepEqual([...tokens], [e.tokens['alpha']]);
});
