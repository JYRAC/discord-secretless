// デプロイされる成果物そのもの（esbuild のバンドル dist/main.mjs）を、entrypoint.sh が最後に exec するのと同じ
// 環境変数で起動し、実物の discord.js を固定CA経由で接続する。node_modules を見えない場所へ置いて動かす。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMockDiscord } from '../helpers/mockDiscord.ts';
import { makePki } from '../helpers/pki.ts';
import { TOKEN, until } from '../helpers/gwHarness.ts';

const procs: ChildProcess[] = [];
const closers: Array<() => Promise<void>> = [];
after(async () => { for (const p of procs) p.kill('SIGKILL'); for (const c of closers) await c(); });

const freePort = () => new Promise<number>((res) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as AddressInfo).port; s.close(() => res(p)); }); });

/** render.yaml に書いた ALLOWED_INTENTS を、そのまま読む（名前の綴りを実際に検証する） */
const renderIntents = /key: ALLOWED_INTENTS\s+value: "([^"]+)"/.exec(readFileSync('deploy/broker/render.yaml', 'utf8'))![1]!;

test('バンドルを build し、entrypoint.sh と同じ環境変数で起動して、実物の discord.js が TLS で ready になる', async () => {
  // 1) 配布物と同じ手順でバンドル（実行時に node_modules が不要なことは、別ディレクトリへ置いて動かして確認する）
  execFileSync('npm', ['run', 'build', '--silent'], { cwd: process.cwd(), stdio: 'pipe' });
  const dir = mkdtempSync(join(tmpdir(), 'bundle-'));
  copyFileSync('dist/main.mjs', join(dir, 'main.mjs'));
  copyFileSync('denylist.default.json', join(dir, 'denylist.default.json'));

  const discord = await startMockDiscord({ token: TOKEN, guilds: 1, rich: true });
  closers.push(() => discord.close());
  const pki = makePki(['localhost']);
  const tokenFile = join(dir, 'discord-token');
  writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 }); // bao kv get の出力は改行つきになりうる
  const port = await freePort();

  // 2) entrypoint.sh の最後の exec と同じ形（変数名はそちらと一致させてある）
  const env = {
    PATH: process.env['PATH'] ?? '',
    LISTEN_HOST: '127.0.0.1', LISTEN_PORT: String(port),
    TLS_CERT_FILE: pki.certFile, TLS_KEY_FILE: pki.keyFile,
    DISCORD_TOKEN_FILE: tokenFile,
    POLICY_MODE: 'denylist', POLICY_FILE: join(dir, 'denylist.default.json'),
    PUBLIC_GATEWAY_URL: `wss://localhost:${port}`,
    ALLOWED_INTENTS: renderIntents,
    DISCORD_API_BASE: discord.apiBase,
  };
  const broker = spawn(process.execPath, [join(dir, 'main.mjs'), 'serve'], { cwd: dir, env });
  procs.push(broker);
  const lines: Record<string, unknown>[] = [];
  let err = '';
  let buf = '';
  broker.stdout!.on('data', (d: Buffer) => { buf += d.toString(); let i; while ((i = buf.indexOf('\n')) >= 0) { try { lines.push(JSON.parse(buf.slice(0, i))); } catch { /* 無視 */ } buf = buf.slice(i + 1); } });
  broker.stderr!.on('data', (d: Buffer) => { err += d.toString(); });
  await until(() => lines.some((l) => l['event'] === 'listening') || broker.exitCode !== null, 10_000, 'listening');
  assert.equal(broker.exitCode, null, `ブローカーが起動直後に終了した: ${err}`);
  assert.equal(lines.find((l) => l['event'] === 'listening')!['tls'], true);

  // 3) 実物の discord.js: Bot 側の設定は rest.api（https）と NODE_EXTRA_CA_CERTS だけ
  const client = spawn(process.execPath, ['test/e2e/tlsClient.mjs'], {
    cwd: process.cwd(),
    env: { PATH: process.env['PATH'] ?? '', API: `https://localhost:${port}/api`, NODE_EXTRA_CA_CERTS: pki.caFile, WAIT_MS: '20000' },
  });
  procs.push(client);
  let out = '';
  client.stdout.on('data', (d: Buffer) => { out += d.toString(); });
  client.stderr.on('data', (d: Buffer) => { out += d.toString(); });
  const code = await new Promise<number | null>((r) => client.on('exit', (c) => r(c)));
  assert.match(out, /READY bot/, out);
  assert.equal(code, 0);
  assert.equal(discord.gw.identifies[0]!.token, TOKEN, '末尾の改行は除かれ、上流には本物のトークン');
  assert.ok(!JSON.stringify(lines).includes(TOKEN) && !err.includes(TOKEN));

  // 4) SIGTERM で正常終了
  const exited = new Promise<number | null>((r) => broker.on('exit', (c) => r(c)));
  broker.kill('SIGTERM');
  assert.equal(await exited, 0);
});

test('バンドルの health サブコマンド: マーカーで /healthz が 200/404 になる（起動スクリプトのマーカー方式）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bundle-h-'));
  copyFileSync('dist/main.mjs', join(dir, 'main.mjs'));
  const port = await freePort();
  const ok = join(dir, 'ok');
  const info = join(dir, 'cert-info');
  writeFileSync(info, 'source=pki\nnot_after=Jan  1 00:00:00 2027 GMT\n');
  const h = spawn(process.execPath, [join(dir, 'main.mjs'), 'health'], { cwd: dir, env: { PATH: process.env['PATH'] ?? '', HEALTH_OK_FILE: ok, CERT_INFO_FILE: info, PORT: String(port) } });
  procs.push(h);
  await until(async () => { try { return (await fetch(`http://127.0.0.1:${port}/healthz`)).status === 404; } catch { return false; } }, 5000, 'health up').catch(() => undefined);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 404);
  writeFileSync(ok, '');
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
  const ci = await fetch(`http://127.0.0.1:${port}/cert-info`);
  assert.equal(ci.status, 200);
  assert.match(await ci.text(), /^source=pki\nnot_after=/);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/v10/users/@me`)).status, 404);
});

test('バンドル（複数 Bot + TLS）: BOTS_FILE で起動し、実物の discord.js が別々の資格情報で 2 つ、固定CA経由で ready になる', async () => {
  const { prepareMulti } = await import('../helpers/multiHarness.ts');
  execFileSync('npm', ['run', 'build', '--silent'], { cwd: process.cwd(), stdio: 'pipe' });
  const dir = mkdtempSync(join(tmpdir(), 'bundle-m-'));
  copyFileSync('dist/main.mjs', join(dir, 'main.mjs'));
  copyFileSync('denylist.default.json', join(dir, 'denylist.default.json'));

  const prep = await prepareMulti({ bots: ['alpha', 'bravo', 'charlie'], guilds: 1, rich: true });
  closers.push(() => prep.discord.close());
  const pki = makePki(['localhost']);
  const port = await freePort();
  const broker = spawn(process.execPath, [join(dir, 'main.mjs'), 'serve'], {
    cwd: dir,
    env: {
      PATH: process.env['PATH'] ?? '', LISTEN_HOST: '127.0.0.1', LISTEN_PORT: String(port),
      TLS_CERT_FILE: pki.certFile, TLS_KEY_FILE: pki.keyFile, BOTS_FILE: prep.botsFile,
      POLICY_FILE: join(dir, 'denylist.default.json'), PUBLIC_GATEWAY_URL: `wss://localhost:${port}`, DISCORD_API_BASE: prep.discord.apiBase,
    },
  });
  procs.push(broker);
  const lines: Record<string, unknown>[] = [];
  let err = ''; let buf = '';
  broker.stdout!.on('data', (d: Buffer) => { buf += d.toString(); let i; while ((i = buf.indexOf('\n')) >= 0) { try { lines.push(JSON.parse(buf.slice(0, i))); } catch { /* 無視 */ } buf = buf.slice(i + 1); } });
  broker.stderr!.on('data', (d: Buffer) => { err += d.toString(); });
  await until(() => lines.some((l) => l['event'] === 'listening') || broker.exitCode !== null, 10_000, 'listening');
  assert.equal(broker.exitCode, null, `ブローカーが起動直後に終了した: ${err}`);
  assert.deepEqual(lines.find((l) => l['event'] === 'listening')!['bots'], ['alpha', 'bravo', 'charlie']);

  const runClient = (token: string) => new Promise<{ out: string; code: number | null }>((resolve) => {
    const c = spawn(process.execPath, ['test/e2e/tlsClient.mjs'], { cwd: process.cwd(), env: { PATH: process.env['PATH'] ?? '', API: `https://localhost:${port}/api`, NODE_EXTRA_CA_CERTS: pki.caFile, TOKEN: token, WAIT_MS: '20000' } });
    procs.push(c);
    let out = '';
    c.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    c.stderr.on('data', (d: Buffer) => { out += d.toString(); });
    c.on('exit', (code) => resolve({ out, code }));
  });
  const [ra, rb, rbad] = await Promise.all([runClient(prep.mint('alpha')), runClient(prep.mint('bravo')), runClient('dummy.dummy.dummy')]);
  assert.match(ra.out, /READY bot/, ra.out); assert.equal(ra.code, 0);
  assert.match(rb.out, /READY bot/, rb.out); assert.equal(rb.code, 0);
  assert.doesNotMatch(rbad.out, /READY/); assert.notEqual(rbad.code, 0);
  assert.equal(prep.discord.gws[prep.tokens['alpha']!]!.identifies[0]!.token, prep.tokens['alpha']);
  assert.equal(prep.discord.gws[prep.tokens['bravo']!]!.identifies[0]!.token, prep.tokens['bravo']);
  assert.equal(prep.discord.gws[prep.tokens['charlie']!]!.identifies.length, 0);
  const all = JSON.stringify(lines) + err;
  for (const secret of [...Object.values(prep.tokens), prep.mint('alpha'), prep.mint('bravo')]) assert.ok(!all.includes(secret));

  const exited = new Promise<number | null>((r) => broker.on('exit', (c) => r(c)));
  broker.kill('SIGTERM');
  assert.equal(await exited, 0);
});
