import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, createPrivateKey, type KeyObject } from 'node:crypto';
import {
  verifyCredential, signCredential, parsePublicKey, assembleFromTransit, assembleCredential, encodePayload, credentialSigningInput,
  credentialFromAuthorization, type KeyRing,
} from '../../src/auth/credential.ts';

const gen = () => generateKeyPairSync('ed25519');
const A = gen();
const B = gen();
const ring: KeyRing = new Map([
  ['a-1', { bot: 'alpha', key: A.publicKey }],
  ['b-1', { bot: 'bravo', key: B.publicKey }],
]);
const NOW = 1_800_000_000;
const exp = NOW + 3600;
const good = signCredential(A.privateKey, { bot: 'alpha', kid: 'a-1', exp });

test('署名した資格情報は検証でき、bot / kid / exp が分かる', () => {
  assert.deepEqual(verifyCredential(good, ring, NOW), { ok: true, bot: 'alpha', kid: 'a-1', exp });
});

test('ヘッダに載せられる文字だけで、長さも短い（Authorization / IDENTIFY にそのまま入る）', () => {
  assert.match(good, /^sdc1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.ok(good.length < 220, String(good.length));
});

test('【重要】Bot A の署名鍵で、Bot B の資格情報は作れない（鍵は Bot に紐づく）', () => {
  const forged = signCredential(A.privateKey, { bot: 'bravo', kid: 'a-1', exp }); // A の鍵で bravo と名乗る
  assert.deepEqual(verifyCredential(forged, ring, NOW), { ok: false, reason: 'bot' });
  const forged2 = signCredential(A.privateKey, { bot: 'bravo', kid: 'b-1', exp }); // B の kid を名乗るが、署名は A の鍵
  assert.deepEqual(verifyCredential(forged2, ring, NOW), { ok: false, reason: 'signature' });
});

test('期限: 期限内は通り、スキュー（60秒）を超えると拒否', () => {
  assert.equal(verifyCredential(good, ring, exp).ok, true);
  assert.equal(verifyCredential(good, ring, exp + 60).ok, true);
  assert.deepEqual(verifyCredential(good, ring, exp + 61), { ok: false, reason: 'expired' });
});

test('改ざん: payload を書き換えると署名が合わない', () => {
  const [p, pl, sig] = good.split('.');
  const evil = Buffer.from(JSON.stringify({ bot: 'bravo', kid: 'a-1', exp }), 'utf8').toString('base64url');
  assert.equal(verifyCredential(`${p}.${evil}.${sig}`, ring, NOW).ok, false);
  const longer = Buffer.from(JSON.stringify({ bot: 'alpha', kid: 'a-1', exp: exp + 99999 }), 'utf8').toString('base64url');
  assert.deepEqual(verifyCredential(`${p}.${longer}.${sig}`, ring, NOW), { ok: false, reason: 'signature' }, '期限の延長はできない');
  assert.ok(pl);
});

test('改ざん: 署名の1文字を変える / 別の署名を付ける', () => {
  const parts = good.split('.');
  const sig = parts[2]!;
  const flipped = sig.slice(0, -2) + (sig.at(-2) === 'A' ? 'B' : 'A') + sig.at(-1);
  assert.equal(verifyCredential(`${parts[0]}.${parts[1]}.${flipped}`, ring, NOW).ok, false);
  const other = signCredential(B.privateKey, { bot: 'alpha', kid: 'a-1', exp }).split('.')[2];
  assert.equal(verifyCredential(`${parts[0]}.${parts[1]}.${other}`, ring, NOW).ok, false);
});

test('ドメイン分離: メッセージにドメインを付けずに署名したものは通らない', () => {
  const payloadB64 = encodePayload({ bot: 'alpha', kid: 'a-1', exp });
  const sigNoDomain = sign(null, Buffer.from(payloadB64, 'utf8'), A.privateKey).toString('base64url');
  assert.equal(verifyCredential(assembleCredential(payloadB64, sigNoDomain), ring, NOW).ok, false);
});

test('未知の kid / 設定にない Bot 名（鍵だけ別の Bot）', () => {
  assert.deepEqual(verifyCredential(signCredential(A.privateKey, { bot: 'alpha', kid: 'zzz', exp }), ring, NOW), { ok: false, reason: 'kid' });
});

const malformed: Array<[string, string]> = [
  ['空', ''], ['ダミー', 'dummy.dummy.dummy'], ['接頭辞違い', good.replace('sdc1', 'sdc2')], ['区切りが少ない', 'sdc1.abc'],
  ['区切りが多い', `${good}.x`], ['base64url でない文字', 'sdc1.a+b/c.d+e/f'], ['payload が空', 'sdc1..abc'], ['署名が空', `${good.split('.').slice(0, 2).join('.')}.`],
  ['巨大な payload', `sdc1.${'A'.repeat(5000)}.abc`], ['JSON でない', `sdc1.${Buffer.from('not json').toString('base64url')}.abc`],
  ['配列', `sdc1.${Buffer.from('[]').toString('base64url')}.abc`], ['null', `sdc1.${Buffer.from('null').toString('base64url')}.abc`],
];
for (const [name, c] of malformed) test(`不正な形式を拒否: ${name}`, () => assert.equal(verifyCredential(c, ring, NOW).ok, false));

const badPayloads: Array<[string, Record<string, unknown>]> = [
  ['未知のキー', { bot: 'alpha', kid: 'a-1', exp, admin: true }],
  ['bot が不正な名前', { bot: 'Alpha!', kid: 'a-1', exp }],
  ['kid が不正', { bot: 'alpha', kid: '../x', exp }],
  ['exp が文字列', { bot: 'alpha', kid: 'a-1', exp: String(exp) }],
  ['exp が NaN 相当', { bot: 'alpha', kid: 'a-1', exp: null }],
];
for (const [name, p] of badPayloads) {
  test(`不正な payload を拒否（署名が正しくても）: ${name}`, () => {
    const payloadB64 = Buffer.from(JSON.stringify(p), 'utf8').toString('base64url');
    const c = assembleCredential(payloadB64, sign(null, credentialSigningInput(payloadB64), A.privateKey).toString('base64url'));
    assert.equal(verifyCredential(c, ring, NOW).ok, false);
  });
}

test('ファズ: 任意の入力で例外を投げず、通ることもない', () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const alphabet = 'sdc1.AZaz09_-+/=. ';
  for (let i = 0; i < 5000; i++) {
    let s = rnd() < 0.5 ? 'sdc1.' : '';
    const n = Math.floor(rnd() * 120);
    for (let j = 0; j < n; j++) s += alphabet[Math.floor(rnd() * alphabet.length)];
    assert.equal(verifyCredential(s, ring, NOW).ok, false);
  }
});

test('公開鍵の読み込み: PEM / 生の32バイト（transit の public_key）/ SPKI DER の base64', () => {
  const pem = A.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const der = A.publicKey.export({ type: 'spki', format: 'der' });
  const raw = der.subarray(der.length - 32);
  for (const spec of [pem, raw.toString('base64'), raw.toString('base64url'), der.toString('base64')]) {
    const r: KeyRing = new Map([['a-1', { bot: 'alpha', key: parsePublicKey(spec) }]]);
    assert.equal(verifyCredential(good, r, NOW).ok, true);
  }
  assert.throws(() => parsePublicKey('not a key'));
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
  assert.throws(() => parsePublicKey(rsa), /Ed25519/);
});

test('OpenBao transit の署名形式（vault:v1:<base64>）から組み立てた資格情報が検証できる', () => {
  const payloadB64 = encodePayload({ bot: 'alpha', kid: 'a-1', exp });
  // transit/sign は、渡した入力（base64）をそのまま Ed25519 で署名し、"vault:v1:" + 標準 base64 で返す
  const sig = sign(null, credentialSigningInput(payloadB64), A.privateKey);
  const cred = assembleFromTransit(payloadB64, `vault:v1:${sig.toString('base64')}`);
  assert.equal(verifyCredential(cred, ring, NOW).ok, true);
  assert.throws(() => assembleFromTransit(payloadB64, 'nope'));
});

test('Authorization ヘッダの解釈', () => {
  assert.equal(credentialFromAuthorization(`Bot ${good}`), good);
  assert.equal(credentialFromAuthorization(`bot ${good}`), good);
  for (const h of [undefined, '', 'Bearer x', `Bot`, `Bot ${good} extra`, `Basic ${good}`]) assert.equal(credentialFromAuthorization(h), null, String(h));
});

test('鍵の読み込みは PEM の秘密鍵でも（テスト用の署名）動く', () => {
  const pk: KeyObject = createPrivateKey(A.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  assert.equal(verifyCredential(signCredential(pk, { bot: 'alpha', kid: 'a-1', exp }), ring, NOW).ok, true);
});
