import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const run = (...args: string[]) => spawnSync(process.execPath, ['tools/credential.ts', ...args], { cwd: process.cwd(), encoding: 'utf8' });

test('CLI: 鍵の生成 → bots.json に貼る断片 → 発行 → 検証 が一巡する', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-'));
  const g = run('gen-key', 'mybot', '--out', dir);
  assert.equal(g.status, 0, g.stderr);
  const keyFile = join(dir, 'mybot.key.pem');
  assert.equal(statSync(keyFile).mode & 0o777, 0o600, '秘密鍵は 0600');
  const snippet = JSON.parse(g.stdout.slice(g.stdout.indexOf('{')));
  assert.equal(snippet['mybot-1'].bot, 'mybot');
  const botsFile = join(dir, 'bots.json');
  writeFileSync(botsFile, JSON.stringify({ version: 1, credential_keys: snippet, bots: {} }));

  const issued = run('issue', '--key', keyFile, '--bot', 'mybot', '--kid', 'mybot-1', '--days', '2');
  assert.equal(issued.status, 0, issued.stderr);
  const cred = issued.stdout.trim();
  const v = run('verify', '--bots-file', botsFile, cred);
  assert.equal(v.status, 0, v.stdout + v.stderr);
  assert.match(v.stdout, /有効: bot=mybot kid=mybot-1/);

  const bad = run('verify', '--bots-file', botsFile, cred.slice(0, -3) + 'AAA');
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /無効/);
  const other = run('issue', '--key', keyFile, '--bot', 'otherbot', '--kid', 'mybot-1');
  assert.equal(run('verify', '--bots-file', botsFile, other.stdout.trim()).status, 1, '別の Bot 名は、この鍵では通らない');
  assert.ok(!readFileSync(botsFile, 'utf8').includes('PRIVATE'));
});

test('CLI: 既存の鍵は上書きしない / 不正な引数は終了コード 2', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli2-'));
  assert.equal(run('gen-key', 'mybot', '--out', dir).status, 0);
  const again = run('gen-key', 'mybot', '--out', dir);
  assert.equal(again.status, 2);
  assert.match(again.stderr, /already exists/);
  assert.equal(run('gen-key', 'Bad Name').status, 2);
  assert.equal(run('issue', '--bot', 'x').status, 2);
  assert.equal(run('issue', '--key', join(dir, 'mybot.key.pem'), '--bot', 'mybot', '--kid', 'k-1', '--days', '0').status, 2);
  assert.equal(run('bogus').status, 2);
});
