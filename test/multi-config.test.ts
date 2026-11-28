import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, ConfigError } from '../src/config.ts';

const dir = mkdtempSync(join(tmpdir(), 'mcfg-'));
const pub = () => { const d = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }); return d.subarray(d.length - 32).toString('base64'); };
const write = (name: string, j: unknown) => { const p = join(dir, name); writeFileSync(p, typeof j === 'string' ? j : JSON.stringify(j)); return p; };
const ok = () => ({
  version: 1,
  credential_keys: { 'a-1': { bot: 'alpha', public_key: pub() }, 'b-1': { bot: 'bravo', public_key: pub() } },
  bots: { alpha: { token_file: '/tmp/a', allowed_intents: 'Guilds,GuildMessages' }, bravo: { token_file: '/tmp/b', allowed_intents: 'Guilds' } },
});
const load = (j: unknown, env: Record<string, string> = {}) => loadConfig({ BOTS_FILE: write('bots.json', j), ...env });
const err = (j: unknown, env: Record<string, string> = {}) => { try { load(j, env); } catch (e) { assert.ok(e instanceof ConfigError, String(e)); return (e as Error).message; } assert.fail('should throw'); };
const mod = (f: (j: any) => void) => { const j = ok() as any; f(j); return j; };

test('正しい BOTS_FILE: Bot ごとの設定と、共通の既定値が入る', () => {
  const c = load(ok(), { GRACE_SECONDS: '30', MAX_BUFFER_MB: '8' });
  assert.deepEqual(c.bots!.map((b) => b.name), ['alpha', 'bravo']);
  assert.equal(c.bots![0]!.tokenFile, '/tmp/a');
  assert.equal(c.bots![0]!.graceMs, 30_000, '共通の既定を継承');
  assert.equal(c.bots![0]!.maxBufferBytes, 8 * 1048576);
  assert.equal(c.bots![0]!.identifyDailyLimit, 900);
  assert.equal(c.bots![0]!.policyMode, 'denylist');
  assert.deepEqual(Object.keys(c.credentialKeys!).sort(), ['a-1', 'b-1']);
  assert.equal(c.tokenFile, '');
  assert.equal(c.allowedIntents, 0);
});

test('Bot ごとの上書き', () => {
  const c = load(mod((j) => { Object.assign(j.bots.bravo, { grace_seconds: 5, max_buffer_mb: 2, identify_daily_limit: 50, global_rate_per_second: 10, policy_mode: 'allowlist', policy_file: 'allowlist.example.json' }); }));
  const b = c.bots![1]!;
  assert.equal(b.graceMs, 5000); assert.equal(b.maxBufferBytes, 2 * 1048576); assert.equal(b.identifyDailyLimit, 50);
  assert.equal(b.globalRatePerSecond, 10); assert.equal(b.policyMode, 'allowlist'); assert.equal(b.policyFile, 'allowlist.example.json');
});

test('共通の ALLOWED_INTENTS を、Bot の既定にできる', () => {
  const j = mod((x) => { delete x.bots.alpha.allowed_intents; });
  assert.match(err(j), /allowed_intents is required/);
  const c = load(j, { ALLOWED_INTENTS: 'Guilds' });
  assert.equal(c.bots![0]!.allowedIntents, 1);
});

test('モードの衝突: BOTS_FILE と DISCORD_TOKEN_FILE は併用できない。どちらも無ければ必須エラー', () => {
  assert.match(err(ok(), { DISCORD_TOKEN_FILE: '/tmp/x' }), /cannot be used together/);
  assert.throws(() => loadConfig({}), /DISCORD_TOKEN_FILE is required/);
});

const bad: Array<[string, (j: any) => void, RegExp]> = [
  ['version 違い', (j) => { j.version = 2; }, /version/],
  ['未知のトップキー', (j) => { j.extra = 1; }, /unknown keys/],
  ['Bot なし', (j) => { j.bots = {}; }, /at least one bot/],
  ['Bot 名が不正（大文字）', (j) => { j.bots.Alpha = j.bots.alpha; }, /invalid bot name/],
  ['Bot 名が不正（パス）', (j) => { j.bots['../x'] = j.bots.alpha; }, /invalid bot name/],
  ['token_file なし', (j) => { delete j.bots.alpha.token_file; }, /token_file is required/],
  ['未知の Bot キー', (j) => { j.bots.alpha.admin = true; }, /unknown keys/],
  ['intents が空', (j) => { j.bots.alpha.allowed_intents = ' , '; }, /must not be empty/],
  ['未知の intent 名', (j) => { j.bots.alpha.allowed_intents = 'Guild'; }, /unknown intent/],
  ['policy_mode が不正', (j) => { j.bots.alpha.policy_mode = 'yolo'; }, /policy_mode/],
  ['policy_file がない', (j) => { j.bots.alpha.policy_file = '/nope.json'; }, /policy_file not found/],
  ['数値の範囲外', (j) => { j.bots.alpha.identify_daily_limit = 5000; }, /identify_daily_limit/],
  ['数値が小数', (j) => { j.bots.alpha.grace_seconds = 1.5; }, /grace_seconds/],
  ['kid が不正', (j) => { j.credential_keys['../x'] = j.credential_keys['a-1']; }, /invalid kid/],
  ['鍵の bot が未設定の Bot', (j) => { j.credential_keys['a-1'].bot = 'ghost'; }, /one of the configured bots/],
  ['公開鍵が不正', (j) => { j.credential_keys['a-1'].public_key = 'not a key'; }, /not a valid Ed25519/],
  ['公開鍵が RSA', (j) => { j.credential_keys['a-1'].public_key = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }).toString(); }, /not a valid Ed25519/],
  ['鍵のない Bot（使えない Bot を黙って許さない）', (j) => { delete j.credential_keys['b-1']; }, /bot bravo has no credential key/],
  ['credential_keys がない', (j) => { delete j.credential_keys; }, /credential_keys must be an object/],
];
for (const [name, f, re] of bad) test(`BOTS_FILE の検証: ${name}`, () => assert.match(err(mod(f)), re));

test('BOTS_FILE が無い / JSON でない', () => {
  assert.throws(() => loadConfig({ BOTS_FILE: join(dir, 'missing.json') }), /BOTS_FILE not found/);
  assert.throws(() => loadConfig({ BOTS_FILE: write('broken.json', '{nope') }), /not valid JSON/);
  assert.throws(() => loadConfig({ BOTS_FILE: write('arr.json', '[]') }), /root must be an object/);
});

test('設定のエラーメッセージに、公開鍵・トークンファイルの中身が含まれない', () => {
  const j = mod((x) => { x.credential_keys['a-1'].public_key = 'SECRETISH-not-a-key'; });
  assert.ok(!err(j).includes('SECRETISH'));
});

test('TLS と併用: 公開 URL は wss:// で明示する（複数 Bot でも同じ規則）', () => {
  assert.throws(() => load(ok(), { TLS_CERT_FILE: '/x', TLS_KEY_FILE: '/y' }), ConfigError);
});
