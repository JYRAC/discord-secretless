import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, parseIntents, ConfigError, INTENT_BITS } from '../src/config.ts';

const dir = mkdtempSync(join(tmpdir(), 'cfg-'));
const tokenFile = join(dir, 'token');
writeFileSync(tokenFile, 'x');
const base = { DISCORD_TOKEN_FILE: tokenFile, ALLOWED_INTENTS: 'Guilds,GuildMessages' };
const err = (env: Record<string, string>) => { try { loadConfig(env); } catch (e) { assert.ok(e instanceof ConfigError, String(e)); return (e as Error).message; } assert.fail('should throw'); };

test('最小の設定: 既定値が安全側（loopback、denylist、公開URLは自動）', () => {
  const c = loadConfig(base);
  assert.equal(c.host, '127.0.0.1');
  assert.equal(c.port, 8787);
  assert.equal(c.publicGatewayUrl, 'ws://127.0.0.1:8787');
  assert.equal(c.policyMode, 'denylist');
  assert.equal(c.policyFile, 'denylist.default.json');
  assert.equal(c.allowedIntents, INTENT_BITS['Guilds']! | INTENT_BITS['GuildMessages']!);
  assert.equal(c.graceMs, 90_000);
  assert.equal(c.identifyDailyLimit, 900);
  assert.equal(c.globalRatePerSecond, 45);
});

test('必須項目: トークンファイル、intents', () => {
  assert.match(err({ ALLOWED_INTENTS: 'Guilds' }), /DISCORD_TOKEN_FILE/);
  assert.match(err({ DISCORD_TOKEN_FILE: tokenFile }), /ALLOWED_INTENTS/);
  assert.match(err({ ...base, ALLOWED_INTENTS: ' , ' }), /ALLOWED_INTENTS/);
});

test('bind: ワイルドカードは常に拒否、loopback 以外は明示フラグと公開URLが必要', () => {
  assert.match(err({ ...base, LISTEN_HOST: '0.0.0.0' }), /wildcard/);
  assert.match(err({ ...base, LISTEN_HOST: '0.0.0.0', ALLOW_NON_LOOPBACK: '1' }), /wildcard/);
  assert.match(err({ ...base, LISTEN_HOST: '100.64.1.2' }), /ALLOW_NON_LOOPBACK/);
  assert.match(err({ ...base, LISTEN_HOST: '100.64.1.2', ALLOW_NON_LOOPBACK: '1' }), /PUBLIC_GATEWAY_URL/);
  const c = loadConfig({ ...base, LISTEN_HOST: '100.64.1.2', ALLOW_NON_LOOPBACK: '1', PUBLIC_GATEWAY_URL: 'ws://127.0.0.1:9000' });
  assert.equal(c.host, '100.64.1.2');
  assert.equal(c.publicGatewayUrl, 'ws://127.0.0.1:9000');
});

test('IPv6 loopback の公開URL は [] で囲む', () => {
  assert.equal(loadConfig({ ...base, LISTEN_HOST: '::1', LISTEN_PORT: '9' }).publicGatewayUrl, 'ws://[::1]:9');
});

test('数値の検証', () => {
  assert.match(err({ ...base, LISTEN_PORT: 'abc' }), /LISTEN_PORT/);
  assert.match(err({ ...base, LISTEN_PORT: '70000' }), /LISTEN_PORT/);
  assert.match(err({ ...base, GRACE_SECONDS: '0' }), /GRACE_SECONDS/);
  assert.match(err({ ...base, IDENTIFY_DAILY_LIMIT: '5000' }), /IDENTIFY_DAILY_LIMIT/);
  assert.match(err({ ...base, GLOBAL_RATE_PER_SECOND: '100' }), /GLOBAL_RATE_PER_SECOND/);
});

test('URL の形式', () => {
  assert.match(err({ ...base, PUBLIC_GATEWAY_URL: 'http://x:1' }), /PUBLIC_GATEWAY_URL/);
  assert.match(err({ ...base, PUBLIC_GATEWAY_URL: 'ws://x:1/path' }), /PUBLIC_GATEWAY_URL/);
  assert.match(err({ ...base, DISCORD_API_BASE: 'ftp://x' }), /DISCORD_API_BASE/);
  assert.match(err({ ...base, DISCORD_API_BASE: 'https://discord.com/api' }), /DISCORD_API_BASE/);
});

test('ポリシー: モードとファイルの検証', () => {
  assert.match(err({ ...base, POLICY_MODE: 'yolo' }), /POLICY_MODE/);
  assert.match(err({ ...base, POLICY_FILE: join(dir, 'nope.json') }), /POLICY_FILE/);
  assert.match(err({ ...base, POLICY_MODE: 'allowlist' }), /allowlist\.json/, 'allowlist の既定ファイルは無いので明示が必要');
  const c = loadConfig({ ...base, POLICY_MODE: 'allowlist', POLICY_FILE: 'allowlist.example.json' });
  assert.equal(c.policyMode, 'allowlist');
});

test('intents: 名前と数値、未知の名前は拒否', () => {
  assert.equal(parseIntents('Guilds, MessageContent'), (1 << 0) | (1 << 15));
  assert.equal(parseIntents('513'), 513);
  assert.equal(parseIntents('Guilds,512'), 513);
  assert.throws(() => parseIntents('Guild'), /unknown intent name/);
});
