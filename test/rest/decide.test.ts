import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseAllowlist } from '../../src/rest/allowlist.ts';
import { decide, type Policy } from '../../src/rest/decide.ts';

const list = parseAllowlist(JSON.parse(readFileSync(new URL('../../allowlist.example.json', import.meta.url), 'utf8')));

const policy: Policy = { mode: 'allowlist', list };
const CH = '123456789012345678';
const MSG = '223456789012345678';
const TOKEN = 'A'.repeat(68);
const base = '/api/v10';

type Case = { name: string; method: string; target: string; expect: 'allow' | 400 | 403 | 405; route?: string; auth?: 'bot' | 'none' };

const cases: Case[] = [
  // ── 許可 ──
  { name: 'users/@me', method: 'GET', target: `${base}/users/@me`, expect: 'allow', route: 'GET /users/@me' },
  { name: 'users/:id', method: 'GET', target: `${base}/users/${CH}`, expect: 'allow', route: 'GET /users/:id' },
  { name: 'クエリは無視して許可', method: 'GET', target: `${base}/users/@me?x=../..`, expect: 'allow' },
  { name: 'messages + query', method: 'GET', target: `${base}/channels/${CH}/messages?limit=100&before=${MSG}`, expect: 'allow' },
  { name: 'unicode絵文字リアクション', method: 'PUT', target: `${base}/channels/${CH}/messages/${MSG}/reactions/%F0%9F%91%8D/@me`, expect: 'allow' },
  { name: 'キーキャップ絵文字', method: 'PUT', target: `${base}/channels/${CH}/messages/${MSG}/reactions/1%EF%B8%8F%E2%83%A3/@me`, expect: 'allow' },
  { name: 'カスタム絵文字（discord.js実形式: 生の :）', method: 'PUT', target: `${base}/channels/${CH}/messages/${MSG}/reactions/name:${CH}/@me`, expect: 'allow' },
  { name: 'アニメ絵文字（a:name:id）', method: 'PUT', target: `${base}/channels/${CH}/messages/${MSG}/reactions/a:name:${CH}/@me`, expect: 'allow' },
  { name: 'リアクション削除（他ユーザー）', method: 'DELETE', target: `${base}/channels/${CH}/messages/${MSG}/reactions/%F0%9F%91%8D/${CH}`, expect: 'allow' },
  { name: 'カスタム絵文字（%3A形式）', method: 'PUT', target: `${base}/channels/${CH}/messages/${MSG}/reactions/name%3A${CH}/@me`, expect: 'allow' },
  { name: 'interaction callback は auth none', method: 'POST', target: `${base}/interactions/${CH}/${TOKEN}/callback`, expect: 'allow', auth: 'none' },
  { name: 'webhook @original は auth none', method: 'PATCH', target: `${base}/webhooks/${CH}/${TOKEN}/messages/@original`, expect: 'allow', auth: 'none' },
  { name: 'bot認証ルートは auth bot', method: 'POST', target: `${base}/channels/${CH}/messages`, expect: 'allow', auth: 'bot' },

  // ── 迂回・曖昧さ → 400 ──
  { name: '.. セグメント', method: 'GET', target: `${base}/channels/${CH}/messages/../../users/@me`, expect: 400 },
  { name: '. セグメント', method: 'GET', target: `${base}/users/./@me`, expect: 400 },
  { name: '%2E%2E', method: 'GET', target: `${base}/channels/%2E%2E/x`, expect: 400 },
  { name: '小文字 %2e%2e', method: 'GET', target: `${base}/channels/%2e%2e/x`, expect: 400 },
  { name: '.%2E', method: 'GET', target: `${base}/channels/.%2E/x`, expect: 400 },
  { name: '二重スラッシュ', method: 'GET', target: `${base}//users/@me`, expect: 400 },
  { name: '末尾スラッシュ', method: 'GET', target: `${base}/users/@me/`, expect: 400 },
  { name: '%40me は正規形（discord.js が送る）で、@me と同じルートに当たる', method: 'GET', target: `${base}/users/%40me`, expect: 'allow', route: 'GET /users/@me' },
  { name: '%40me 以外の不要なエンコード（%2E）は拒否', method: 'GET', target: `${base}/users/%2Ee`, expect: 400 },
  { name: 'エンコード不要な ! も %21 と書くと拒否', method: 'GET', target: `${base}/users/%21x`, expect: 400 },
  { name: 'エンコードされた英数字', method: 'GET', target: `${base}/%75sers/@me`, expect: 400 },
  { name: '%2F（エンコード済みスラッシュ）', method: 'GET', target: `${base}/channels/1%2F2/messages`, expect: 400 },
  { name: '%2f 小文字', method: 'GET', target: `${base}/channels/1%2f2/messages`, expect: 400 },
  { name: '%5C（バックスラッシュ）', method: 'GET', target: `${base}/channels/1%5C2/messages`, expect: 400 },
  { name: '生バックスラッシュ', method: 'GET', target: `${base}/channels/1\\2/messages`, expect: 400 },
  { name: '二重エンコード %25', method: 'GET', target: `${base}/channels/%252E%252E/x`, expect: 400 },
  { name: '%00 NUL', method: 'GET', target: `${base}/users/@me%00`, expect: 400 },
  { name: '制御文字（生）', method: 'GET', target: `${base}/users/@me\r\nX: y`, expect: 400 },
  { name: '空白', method: 'GET', target: `${base}/users/@me HTTP/1.1`, expect: 400 },
  { name: '壊れた %', method: 'GET', target: `${base}/channels/%ZZ/x`, expect: 400 },
  { name: '末尾の %', method: 'GET', target: `${base}/channels/%`, expect: 400 },
  { name: '不正UTF-8', method: 'GET', target: `${base}/channels/%C0%AF/x`, expect: 400 },
  { name: '非ASCII（生）', method: 'GET', target: `${base}/channels/👍/x`, expect: 400 },
  { name: 'フラグメント #', method: 'GET', target: `${base}/users/@me#x`, expect: 400 },
  { name: 'クエリ内の空白', method: 'GET', target: `${base}/users/@me?a=b c`, expect: 400 },
  { name: '絶対URL形式', method: 'GET', target: `http://evil.example/api/v10/users/@me`, expect: 400 },
  { name: '/api の外', method: 'GET', target: `/users/@me`, expect: 400 },
  { name: 'バージョンのみ', method: 'GET', target: `${base}`, expect: 400 },
  { name: 'バージョン+スラッシュのみ', method: 'GET', target: `${base}/`, expect: 400 },
  { name: '長すぎるターゲット', method: 'GET', target: `${base}/users/@me?${'a'.repeat(3000)}`, expect: 400 },

  // ── 許可外 → 403 / 405 ──
  { name: '大文字は別物', method: 'GET', target: `${base}/Users/@me`, expect: 403 },
  { name: 'v9', method: 'GET', target: `/api/v9/users/@me`, expect: 403 },
  { name: '未登録ルート', method: 'DELETE', target: `${base}/users/@me/guilds/${CH}`, expect: 403 },
  { name: 'メソッド違い', method: 'DELETE', target: `${base}/users/@me`, expect: 403 },
  { name: ':id が短い', method: 'GET', target: `${base}/users/123`, expect: 403 },
  { name: ':id が非数字', method: 'GET', target: `${base}/users/abc`, expect: 403 },
  { name: ':id に @me を入れても別ルートに落ちない', method: 'GET', target: `${base}/channels/@me/messages`, expect: 403 },
  { name: ':token が短い', method: 'POST', target: `${base}/interactions/${CH}/short/callback`, expect: 403 },
  { name: ':emoji に平文の英字', method: 'PUT', target: `${base}/channels/${CH}/messages/${MSG}/reactions/thumbsup/@me`, expect: 403 },
  { name: 'セグメント過多', method: 'GET', target: `${base}/users/@me/extra`, expect: 403 },
  { name: 'セグメント不足', method: 'GET', target: `${base}/channels/${CH}/messages/`, expect: 400 },
  { name: 'HEAD', method: 'HEAD', target: `${base}/users/@me`, expect: 405 },
  { name: 'CONNECT', method: 'CONNECT', target: `${base}/users/@me`, expect: 405 },
  { name: '小文字メソッド', method: 'get', target: `${base}/users/@me`, expect: 405 },
];

for (const c of cases) {
  test(`decide: ${c.name}`, () => {
    const d = decide(policy, c.method, c.target);
    if (c.expect === 'allow') {
      assert.equal(d.ok, true, JSON.stringify(d));
      if (d.ok) {
        assert.equal(d.forwardTarget, c.target, '検査した文字列をそのまま転送する');
        if (c.route) assert.equal(d.route, c.route);
        if (c.auth) assert.equal(d.auth, c.auth);
      }
    } else {
      assert.equal(d.ok, false, JSON.stringify(d));
      if (!d.ok) assert.equal(d.status, c.expect, d.reason);
    }
  });
}

// ── allowlist ロード時の検証 ──
const bad: [string, unknown][] = [
  ['version違い', { version: 2, routes: [] }],
  ['重複', { version: 1, routes: ['GET /users/@me', 'GET /users/@me'] }],
  ['未知のプレースホルダ', { version: 1, routes: ['GET /users/:uid'] }],
  ['ワイルドカード', { version: 1, routes: ['GET /users/*'] }],
  ['同位置に別種のプレースホルダ', { version: 1, routes: ['GET /a/:id', 'GET /a/:token'] }],
  ['不正メソッド', { version: 1, routes: ['HEAD /users/@me'] }],
  ['小文字メソッド', { version: 1, routes: ['get /users/@me'] }],
  ['.. を含むリテラル', { version: 1, routes: ['GET /a/../b'] }],
  ['空セグメント', { version: 1, routes: ['GET /a//b'] }],
  ['未知のキー', { version: 1, routes: [{ route: 'GET /a', auth: 'bot', foo: 1 }] }],
  ['不正なauth', { version: 1, routes: [{ route: 'GET /a', auth: 'maybe' }] }],
];
for (const [name, json] of bad) {
  test(`allowlist: 拒否 ${name}`, () => assert.throws(() => parseAllowlist(json)));
}

test('allowlist: リテラルがプレースホルダより優先され、行き止まりなら戻る', () => {
  const l: Policy = { mode: 'allowlist', list: parseAllowlist({ version: 1, routes: ['GET /x/special/y', 'GET /x/:id/z'] }) };
  const id = '123456789012345678';
  assert.equal(decide(l, 'GET', '/api/v10/x/special/y').ok, true);
  assert.equal(decide(l, 'GET', `/api/v10/x/${id}/z`).ok, true);
  assert.equal(decide(l, 'GET', '/api/v10/x/special/z').ok, false);
});

// ── ファズ: 例外を投げず、許可されたものは安全な形だけ ──
test('fuzz: decide は例外を投げず、allow は安全な文字列のみ', () => {
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const alphabet = ['.', '..', '/', '%', '2', 'E', 'e', 'F', '5', 'C', '4', '0', 'a', '@', 'me', ':', '?', '#', '\\', ' ', '\n', '👍', CH, TOKEN, 'users', 'channels', 'messages'];
  for (let n = 0; n < 20000; n++) {
    let s = '/api/v10/';
    const len = 1 + Math.floor(rnd() * 12);
    for (let i = 0; i < len; i++) s += alphabet[Math.floor(rnd() * alphabet.length)];
    const d = decide(policy, 'GET', s);
    if (d.ok) {
      assert.match(d.forwardTarget, /^[A-Za-z0-9\-._~!$&'()*+,;=:@%/?]*$/);
      const path = d.forwardTarget.split('?')[0]!;
      for (const seg of path.split('/')) {
        assert.notEqual(seg, '');
        assert.ok(seg !== '.' && seg !== '..', s);
      }
      assert.doesNotMatch(decodeURIComponent(path), /\/\.\.?(\/|$)/, s);
    }
  }
});
