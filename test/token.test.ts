import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { FileTokenProvider } from '../src/token/file.ts';
import { buildUpstreamHeaders } from '../src/rest/headers.ts';
import { TOKEN } from './helpers/harness.ts';

const dir = mkdtempSync(join(tmpdir(), 'tok-'));
const f = (name: string, content: string, mode = 0o600) => { const p = join(dir, name); writeFileSync(p, content, { mode }); chmodSync(p, mode); return p; };

test('token: 読み込み・trim', () => {
  const p = new FileTokenProvider(f('ok', `${TOKEN}\n`));
  assert.equal(p.get(), null);
  p.load();
  assert.equal(p.get(), TOKEN);
});

test('token: 文字列化・JSON・inspect で漏れない', () => {
  const p = new FileTokenProvider(f('ok2', TOKEN));
  p.load();
  for (const s of [String(p), JSON.stringify(p), inspect(p), inspect({ p }, { depth: 5 }), `${p}`]) assert.ok(!s.includes(TOKEN), s);
});

test('token: 不正な形式（改行注入など）を拒否し、メッセージに内容を出さない', () => {
  for (const bad of ['short', `${TOKEN}\r\nX-Injected: 1`, `${TOKEN} extra`, '']) {
    const p = new FileTokenProvider(f('bad', bad));
    try { p.load(); assert.fail('should throw'); } catch (e) { assert.ok(!String((e as Error).message).includes(TOKEN)); }
    assert.equal(p.get(), null);
  }
});

test('token: 再読込に失敗しても古いトークンを保持する', () => {
  const path = f('rot', TOKEN);
  const p = new FileTokenProvider(path);
  p.load();
  writeFileSync(path, 'garbage');
  assert.throws(() => p.load());
  assert.equal(p.get(), TOKEN);
});

test('token: ファイルが現れるまで待つ（起動順序）', async () => {
  const path = join(dir, 'late');
  const p = new FileTokenProvider(path);
  setTimeout(() => writeFileSync(path, TOKEN, { mode: 0o600 }), 120);
  await p.waitAndLoad({ timeoutMs: 3000, intervalMs: 30 });
  assert.equal(p.get(), TOKEN);
});

test('token: 待機タイムアウト', async () => {
  const p = new FileTokenProvider(join(dir, 'never'));
  await assert.rejects(p.waitAndLoad({ timeoutMs: 100, intervalMs: 20 }));
});

test('token: strictPermissions は緩い権限を拒否', () => {
  const loose = new FileTokenProvider(f('loose', TOKEN, 0o644), { strictPermissions: true });
  assert.throws(() => loose.load());
  const tight = new FileTokenProvider(f('tight', TOKEN, 0o400), { strictPermissions: true });
  assert.doesNotThrow(() => tight.load());
});

test('headers: bot認証でトークン無しは例外、none では注入しない', () => {
  assert.throws(() => buildUpstreamHeaders({}, 'bot', null));
  assert.equal(buildUpstreamHeaders({ authorization: 'Bot x' }, 'none', null)['authorization'], undefined);
  assert.equal(buildUpstreamHeaders({ authorization: 'Bot x' }, 'bot', TOKEN)['authorization'], `Bot ${TOKEN}`);
});
