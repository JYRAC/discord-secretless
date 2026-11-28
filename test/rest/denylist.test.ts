import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseAllowlist } from '../../src/rest/allowlist.ts';
import { decide, type Policy } from '../../src/rest/decide.ts';

const deny = parseAllowlist(JSON.parse(readFileSync(new URL('../../denylist.default.json', import.meta.url), 'utf8')));
const policy: Policy = { mode: 'denylist', list: deny };

const G = '123456789012345678';
const U = '223456789012345678';
const TOKEN = 'Zz9_-'.repeat(14); // 70文字
const base = '/api/v10';

type Case = { name: string; method: string; target: string; expect: 'allow' | 400 | 403 | 405; auth?: 'bot' | 'none'; label?: string };

const cases: Case[] = [
  // ── 明らかにおかしい操作は拒否 ──
  { name: 'ギルド削除', method: 'DELETE', target: `${base}/guilds/${G}`, expect: 403 },
  { name: 'ギルド編集', method: 'PATCH', target: `${base}/guilds/${G}`, expect: 403 },
  { name: 'ギルド退出', method: 'DELETE', target: `${base}/users/@me/guilds/${G}`, expect: 403 },
  { name: 'Botプロフィール変更', method: 'PATCH', target: `${base}/users/@me`, expect: 403 },
  { name: 'BAN', method: 'PUT', target: `${base}/guilds/${G}/bans/${U}`, expect: 403 },
  { name: 'BAN解除', method: 'DELETE', target: `${base}/guilds/${G}/bans/${U}`, expect: 403 },
  { name: '一括BAN', method: 'POST', target: `${base}/guilds/${G}/bulk-ban`, expect: 403 },
  { name: 'KICK', method: 'DELETE', target: `${base}/guilds/${G}/members/${U}`, expect: 403 },
  { name: 'ロール作成', method: 'POST', target: `${base}/guilds/${G}/roles`, expect: 403 },
  { name: 'ロール削除', method: 'DELETE', target: `${base}/guilds/${G}/roles/${U}`, expect: 403 },
  { name: '招待作成', method: 'POST', target: `${base}/channels/${G}/invites`, expect: 403 },
  { name: 'webhook作成', method: 'POST', target: `${base}/channels/${G}/webhooks`, expect: 403 },
  { name: 'webhook削除（トークン無し）', method: 'DELETE', target: `${base}/webhooks/${G}`, expect: 403 },
  { name: 'パーミッション上書き削除', method: 'DELETE', target: `${base}/channels/${G}/permissions/${U}`, expect: 403 },
  { name: 'クエリを付けても拒否', method: 'DELETE', target: `${base}/guilds/${G}?x=1`, expect: 403 },

  // ── Botが実際に使うので通す（このリストで壊れないことの確認） ──
  { name: 'チャンネル削除（vcAutoが使う）', method: 'DELETE', target: `${base}/channels/${G}`, expect: 'allow' },
  { name: 'チャンネル編集（vcAutoの人数制限が使う）', method: 'PATCH', target: `${base}/channels/${G}`, expect: 'allow' },
  { name: 'メッセージ削除', method: 'DELETE', target: `${base}/channels/${G}/messages/${U}`, expect: 'allow' },
  { name: 'bulkDelete', method: 'POST', target: `${base}/channels/${G}/messages/bulk-delete`, expect: 'allow' },
  { name: 'timeout/ニックネーム/VC切断', method: 'PATCH', target: `${base}/guilds/${G}/members/${U}`, expect: 'allow' },
  { name: '自分のニックネーム', method: 'PATCH', target: `${base}/guilds/${G}/members/@me`, expect: 'allow' },
  { name: 'ロール付与', method: 'PUT', target: `${base}/guilds/${G}/members/${U}/roles/${G}`, expect: 'allow' },
  { name: 'ロール剥奪', method: 'DELETE', target: `${base}/guilds/${G}/members/${U}/roles/${G}`, expect: 'allow' },
  { name: 'チャンネル作成', method: 'POST', target: `${base}/guilds/${G}/channels`, expect: 'allow' },
  { name: 'パーミッション上書き編集', method: 'PUT', target: `${base}/channels/${G}/permissions/${U}`, expect: 'allow' },
  { name: 'コマンド登録', method: 'PUT', target: `${base}/applications/${G}/commands`, expect: 'allow' },
  { name: 'DM作成', method: 'POST', target: `${base}/users/@me/channels`, expect: 'allow' },
  { name: 'メンバー取得', method: 'GET', target: `${base}/guilds/${G}/members/${U}`, expect: 'allow' },
  { name: '未知のGETも通す（denylist）', method: 'GET', target: `${base}/guilds/${G}/audit-logs?limit=1`, expect: 'allow' },

  // ── 認証方式 ──
  { name: 'interaction callback は auth none', method: 'POST', target: `${base}/interactions/${G}/${TOKEN}/callback`, expect: 'allow', auth: 'none', label: 'POST /interactions/:id/:token/callback' },
  { name: 'followUp は auth none', method: 'POST', target: `${base}/webhooks/${G}/${TOKEN}`, expect: 'allow', auth: 'none', label: 'POST /webhooks/:id/:token' },
  { name: 'editReply は auth none', method: 'PATCH', target: `${base}/webhooks/${G}/${TOKEN}/messages/@original`, expect: 'allow', auth: 'none' },
  { name: '通常ルートは auth bot', method: 'GET', target: `${base}/users/@me`, expect: 'allow', auth: 'bot' },
  { name: 'トークン形式でない /webhooks/:id/xxx は bot認証（注入が必要な側に倒す）', method: 'GET', target: `${base}/webhooks/${G}/short`, expect: 'allow', auth: 'bot' },

  // ── %40（@ のエンコード）経由の迂回を許さない。discord.js は実際にこの形で送る ──
  { name: '%40me でギルド退出（deny）を迂回できない', method: 'DELETE', target: `${base}/users/%40me/guilds/${G}`, expect: 403 },
  { name: '%40me で Bot プロフィール変更（deny）を迂回できない', method: 'PATCH', target: `${base}/users/%40me`, expect: 403 },
  { name: '自分のニックネーム変更（members/%40me）は通る（Bot が使う）', method: 'PATCH', target: `${base}/guilds/${G}/members/%40me`, expect: 'allow' },
  { name: 'GET users/%40me は通る', method: 'GET', target: `${base}/users/%40me`, expect: 'allow', label: 'GET /users/@me' },
  { name: '大文字 + %40 の組み合わせでも迂回できない', method: 'DELETE', target: `${base}/USERS/%40ME/guilds/${G}`, expect: 403 },

  // ── 構文検証は denylist でも必ず効く ──
  { name: '.. は400', method: 'GET', target: `${base}/channels/${G}/../guilds/${G}`, expect: 400 },
  { name: '%2F は400', method: 'DELETE', target: `${base}/guilds%2F${G}`, expect: 400 },
  { name: '二重スラッシュで deny を迂回できない', method: 'DELETE', target: `${base}//guilds/${G}`, expect: 400 },
  { name: '末尾スラッシュで deny を迂回できない', method: 'DELETE', target: `${base}/guilds/${G}/`, expect: 400 },
  { name: 'v9 で deny を迂回できない', method: 'DELETE', target: `/api/v9/guilds/${G}`, expect: 403 },
  { name: '大文字で deny を迂回できない', method: 'DELETE', target: `${base}/GUILDS/${G}`, expect: 403 },
  { name: '大文字混じりの BAN も拒否', method: 'PUT', target: `${base}/Guilds/${G}/Bans/${U}`, expect: 403 },
  { name: 'メソッド対象外', method: 'TRACE', target: `${base}/guilds/${G}`, expect: 405 },
];

for (const c of cases) {
  test(`denylist: ${c.name}`, () => {
    const d = decide(policy, c.method, c.target);
    if (c.expect === 'allow') {
      assert.equal(d.ok, true, JSON.stringify(d));
      if (d.ok) {
        assert.equal(d.forwardTarget, c.target);
        assert.equal(d.unlisted, true);
        if (c.auth) assert.equal(d.auth, c.auth);
        if (c.label) assert.equal(d.route, c.label);
      }
    } else {
      assert.equal(d.ok, false, JSON.stringify(d));
      if (!d.ok) assert.equal(d.status, c.expect, d.reason);
    }
  });
}

test('denylist: ラベルにトークンやIDの値が含まれない', () => {
  const targets = [
    `${base}/interactions/${G}/${TOKEN}/callback`,
    `${base}/webhooks/${G}/${TOKEN}/messages/@original`,
    `${base}/channels/${G}/messages/${U}/reactions/%F0%9F%91%8D/@me`,
    `${base}/guilds/${G}/something/${'x'.repeat(60)}`,
  ];
  for (const t of targets) {
    const d = decide(policy, 'GET', t);
    assert.ok('route' in d && d.route, t);
    const label = d.route!;
    assert.ok(!label.includes(TOKEN) && !label.includes(G) && !label.includes(U), label);
    assert.ok(!label.includes('%F0'), label);
  }
});

test('denylist: 拒否時のログ用ラベルはリスト側のパターン', () => {
  const d = decide(policy, 'DELETE', `${base}/guilds/${G}`);
  assert.equal(d.ok, false);
  if (!d.ok) assert.equal(d.route, 'DELETE /guilds/:id');
});
