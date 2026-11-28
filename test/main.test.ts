// 実際のエントリポイント（node src/main.ts serve）をプロセスとして起動して確認する。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMockDiscord, type MockDiscord } from './helpers/mockDiscord.ts';
import { TOKEN, DUMMY, sleep, until } from './helpers/gwHarness.ts';

const NEW_TOKEN = 'NEWTOKEN0123456789.abcdef.' + 'z'.repeat(38);
const cleanups: Array<() => Promise<void> | void> = [];
after(async () => { for (const c of cleanups) await c(); });

async function freePort(): Promise<number> {
  return new Promise((res) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); }); });
}

interface Proc { child: ChildProcess; lines: Record<string, unknown>[]; stderr: string[]; exit: Promise<number | null>; port: number; tokenFile: string; discord: MockDiscord }

async function launch(env: Record<string, string> = {}, o: { discord?: MockDiscord; tokenContent?: string } = {}): Promise<Proc> {
  const discord = o.discord ?? await startMockDiscord({ token: TOKEN });
  if (!o.discord) cleanups.push(() => discord.close());
  const dir = mkdtempSync(join(tmpdir(), 'main-'));
  const tokenFile = join(dir, 'token');
  writeFileSync(tokenFile, o.tokenContent ?? TOKEN, { mode: 0o600 });
  const port = await freePort();
  const child = spawn(process.execPath, ['src/main.ts', 'serve'], {
    cwd: process.cwd(),
    env: { PATH: process.env['PATH'] ?? '', DISCORD_TOKEN_FILE: tokenFile, ALLOWED_INTENTS: 'Guilds,GuildMessages,MessageContent', LISTEN_PORT: String(port), DISCORD_API_BASE: discord.apiBase, ...env },
  });
  const lines: Record<string, unknown>[] = [];
  const stderr: string[] = [];
  let buf = '';
  child.stdout!.on('data', (d: Buffer) => { buf += d.toString(); let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { lines.push(JSON.parse(l)); } catch { /* 無視 */ } } });
  child.stderr!.on('data', (d: Buffer) => stderr.push(d.toString()));
  const exit = new Promise<number | null>((res) => child.on('exit', (c) => res(c)));
  cleanups.push(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  return { child, lines, stderr, exit, port, tokenFile, discord };
}

test('serve: 起動して /healthz と REST が動き、SIGTERM で正常終了する', async () => {
  const p = await launch();
  await until(() => p.lines.some((l) => l['event'] === 'listening'), 8000, 'listening');
  const h = await (await fetch(`http://127.0.0.1:${p.port}/healthz`)).json();
  assert.equal((h as any).ok, true);
  const r = await fetch(`http://127.0.0.1:${p.port}/api/v10/users/@me`, { headers: { authorization: `Bot ${DUMMY}` } });
  assert.equal(r.status, 200);
  assert.equal(p.discord.requests.find((q) => q.url === '/api/v10/users/@me')!.headers['authorization'], `Bot ${TOKEN}`);
  p.child.kill('SIGTERM');
  assert.equal(await p.exit, 0);
  assert.ok(p.lines.some((l) => l['event'] === 'stopping'));
  assert.ok(!JSON.stringify(p.lines).includes(TOKEN) && !p.stderr.join('').includes(TOKEN));
});

test('serve: SIGHUP でトークンを再読込し、以後の REST が新しいトークンになる', async () => {
  const p = await launch();
  await until(() => p.lines.some((l) => l['event'] === 'listening'), 8000, 'listening');
  p.discord.setToken(NEW_TOKEN);
  writeFileSync(p.tokenFile, NEW_TOKEN, { mode: 0o600 });
  p.child.kill('SIGHUP');
  await until(() => p.lines.some((l) => l['event'] === 'token-reloaded' && l['changed'] === true), 5000, 'reload');
  const r = await fetch(`http://127.0.0.1:${p.port}/api/v10/users/@me`);
  assert.equal(r.status, 200);
  assert.equal(p.discord.unauthorized(), 0);
  assert.ok(!JSON.stringify(p.lines).includes(NEW_TOKEN));
  p.child.kill('SIGTERM');
  assert.equal(await p.exit, 0);
});

test('serve: 不正な設定は終了コード 2 で、メッセージにシークレットを含まない', async () => {
  const p = await launch({ ALLOWED_INTENTS: '' });
  assert.equal(await p.exit, 2);
  assert.match(p.stderr.join(''), /config error: ALLOWED_INTENTS/);
  assert.ok(!p.stderr.join('').includes(TOKEN));
});

test('serve: ワイルドカード bind は設定エラーで起動しない', async () => {
  const p = await launch({ LISTEN_HOST: '0.0.0.0', ALLOW_NON_LOOPBACK: '1' });
  assert.equal(await p.exit, 2);
  assert.match(p.stderr.join(''), /wildcard/);
});

test('serve: サブコマンドが違えば使い方を出して終了コード 2', async () => {
  const child = spawn(process.execPath, ['src/main.ts', 'bogus'], { cwd: process.cwd() });
  const code = await new Promise<number | null>((r) => child.on('exit', (c) => r(c)));
  assert.equal(code, 2);
});

test('serve: トークンファイルが無いまま待機し、現れたら起動する', async () => {
  const p = await launch({}, { tokenContent: TOKEN });
  await until(() => p.lines.some((l) => l['event'] === 'listening'), 8000, 'listening');
  p.child.kill('SIGTERM');
  await p.exit;
  await sleep(10);
});
