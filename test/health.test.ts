import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHealthServer } from '../src/health.ts';
import { until } from './helpers/gwHarness.ts';
import type { AddressInfo } from 'node:net';

const dir = mkdtempSync(join(tmpdir(), 'health-'));
const ok = join(dir, 'ok');
const info = join(dir, 'cert-info');
const servers: Array<{ close(): unknown }> = [];
after(() => { for (const s of servers) s.close(); });

async function start(certInfoFile?: string): Promise<string> {
  const s = createHealthServer({ okFile: ok, certInfoFile });
  servers.push({ close: () => { s.closeAllConnections(); s.close(); } });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

test('/healthz: マーカーがあれば 200、なければ 404（rclone の公開入口と同じ意味）', async () => {
  const base = await start();
  rmSync(ok, { force: true });
  assert.equal((await fetch(`${base}/healthz`)).status, 404);
  writeFileSync(ok, '');
  const r = await fetch(`${base}/healthz`);
  assert.equal(r.status, 200);
  assert.equal(await r.text(), 'ok\n');
  assert.equal((await fetch(`${base}/healthz?x=1`)).status, 200);
  assert.equal((await fetch(`${base}/healthz`, { method: 'HEAD' })).status, 200);
  rmSync(ok, { force: true });
  assert.equal((await fetch(`${base}/healthz`)).status, 404);
});

test('/cert-info: ファイルの内容をそのまま返す。無ければ 404', async () => {
  const base = await start(info);
  rmSync(info, { force: true });
  assert.equal((await fetch(`${base}/cert-info`)).status, 404);
  writeFileSync(info, 'source=pki\nnot_after=2027-01-01T00:00:00Z\n');
  const r = await fetch(`${base}/cert-info`);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /^source=pki\nnot_after=/);
  writeFileSync(info, 'x'.repeat(10_000));
  assert.equal((await fetch(`${base}/cert-info`)).status, 404, '大きすぎるファイルは返さない');
});

test('/cert-info は、ファイルを指定していなければ 404', async () => {
  const base = await start();
  writeFileSync(info, 'source=pki\n');
  assert.equal((await fetch(`${base}/cert-info`)).status, 404);
});

test('公開側から、REST プロキシ・Gateway・内部状態に触れない（それ以外は全部 404）', async () => {
  const base = await start(info);
  writeFileSync(ok, '');
  for (const p of ['/', '/api/v10/users/@me', '/api/v10/gateway/bot', '/healthz/', '/HEALTHZ', '/healthz/../api', '/metrics', '/state', '/..%2fetc/passwd', '/cert-info/x']) {
    const r = await fetch(`${base}${p}`);
    assert.equal(r.status, 404, p);
  }
  for (const m of ['POST', 'PUT', 'DELETE', 'PATCH']) assert.equal((await fetch(`${base}/healthz`, { method: m })).status, 404, m);
  rmSync(ok, { force: true });
});

test('応答にバージョン・内部情報を含まない', async () => {
  const base = await start();
  writeFileSync(ok, '');
  const r = await fetch(`${base}/healthz`);
  const headers = [...r.headers.keys()].sort();
  assert.deepEqual(headers.filter((h) => !['connection', 'content-length', 'content-type', 'date', 'keep-alive', 'cache-control'].includes(h)), []);
  assert.equal(await r.text(), 'ok\n');
  rmSync(ok, { force: true });
});

async function freePort(): Promise<number> {
  return new Promise((res) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as AddressInfo).port; s.close(() => res(p)); }); });
}

test('main.ts health: 別プロセスで起動し、0.0.0.0 で /healthz だけを公開、SIGTERM で終了', async () => {
  const port = await freePort();
  const okFile = join(dir, 'proc-ok');
  rmSync(okFile, { force: true });
  const c = spawn(process.execPath, ['src/main.ts', 'health'], { cwd: process.cwd(), env: { PATH: process.env['PATH'] ?? '', HEALTH_OK_FILE: okFile, PUBLIC_HEALTH_PORT: String(port) } });
  servers.push({ close: () => { c.kill('SIGKILL'); } }); // 失敗しても子プロセスを残さない
  let out = '';
  c.stdout.on('data', (d: Buffer) => { out += d.toString(); });
  const exit = new Promise<number | null>((r) => c.on('exit', (code) => r(code)));
  await until(() => out.includes('listening'), 5000, 'listening');
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 404);
  writeFileSync(okFile, '');
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
  c.kill('SIGTERM');
  assert.equal(await exit, 0);
});

test('main.ts health: PORT 環境変数を使い、設定が足りなければ終了コード 2', async () => {
  const c = spawn(process.execPath, ['src/main.ts', 'health'], { cwd: process.cwd(), env: { PATH: process.env['PATH'] ?? '' } });
  servers.push({ close: () => { c.kill('SIGKILL'); } });
  const code = await new Promise<number | null>((r) => c.on('exit', (x) => r(x)));
  assert.equal(code, 2);
  const port = await freePort();
  const c2 = spawn(process.execPath, ['src/main.ts', 'health'], { cwd: process.cwd(), env: { PATH: process.env['PATH'] ?? '', HEALTH_OK_FILE: ok, PORT: String(port) } });
  servers.push({ close: () => { c2.kill('SIGKILL'); } });
  let out = '';
  c2.stdout.on('data', (d: Buffer) => { out += d.toString(); });
  await until(() => out.includes(`"port":${port}`), 5000, 'listening on PORT');
  c2.kill('SIGTERM');
});
