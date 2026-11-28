import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import http from 'node:http';
import tls from 'node:tls';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp, type AppEnv } from './helpers/appHarness.ts';
import { connect, TOKEN, DUMMY } from './helpers/gwHarness.ts';
import { loadConfig, ConfigError } from '../src/config.ts';
import { makePki } from './helpers/pki.ts';

const envs: AppEnv[] = [];
const procs: Array<{ kill(s?: NodeJS.Signals): unknown }> = [];
after(async () => { for (const p of procs) p.kill('SIGKILL'); for (const e of envs) await e.close(); });
async function app(o: Parameters<typeof startApp>[0] = {}) { const e = await startApp({ tls: true, ...o }); envs.push(e); return e; }

const get = (url: string, opts: https.RequestOptions) => new Promise<{ status: number; body: string }>((resolve, reject) => {
  const req = https.get(url, { agent: false, ...opts }, (res) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(c).toString() })); });
  req.on('error', reject);
});

test('TLS: CA を信頼するクライアントは、REST が本物のトークンで上流に届く', async () => {
  const e = await app();
  const r = await get(`${e.http}/api/v10/users/@me`, { ca: e.pki!.caPem, headers: { authorization: `Bot ${DUMMY}` } });
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(r.body).username, 'bot');
  assert.equal(e.discord.requests.find((q) => q.url === '/api/v10/users/@me')!.headers['authorization'], `Bot ${TOKEN}`);
  assert.equal(e.logs.find((l) => l['event'] === 'listening')!['tls'], true);
});

test('TLS: wss で IDENTIFY でき、READY の再接続先も wss（名前はワーカーが検証する名前）', async () => {
  const e = await app();
  const w = await connect({ url: e.ws } as never, undefined, { ca: e.pki!.caPem });
  w.identify({ intents: 1 });
  const ready = await w.nextDispatch('READY');
  assert.equal(ready.d.resume_gateway_url, e.ws);
  assert.ok(ready.d.resume_gateway_url.startsWith('wss://localhost:'));
  w.close();
});

test('TLS: /gateway/bot も wss の URL を返す', async () => {
  const e = await app();
  const r = await get(`${e.http}/api/v10/gateway/bot`, { ca: e.pki!.caPem });
  assert.equal(JSON.parse(r.body).url, e.ws);
});

test('TLS: 信頼していないクライアント（CA なし）は接続できない', async () => {
  const e = await app();
  await assert.rejects(get(`${e.http}/healthz`, {}), (err: NodeJS.ErrnoException) => { assert.match(String(err.code), /UNABLE_TO_VERIFY|SELF_SIGNED|CERT/); return true; });
});

test('TLS: 名前が違えば検証に失敗する（名前の検証が効いている）', async () => {
  const e = await app();
  await assert.rejects(get(`${e.http}/healthz`, { ca: e.pki!.caPem, servername: 'other.example' }), (err: NodeJS.ErrnoException) => { assert.match(String(err.code), /ERR_TLS_CERT_ALTNAME_INVALID/); return true; });
});

test('TLS: TLS 1.2 までしか話せないクライアントは拒否される', async () => {
  const e = await app();
  await new Promise<void>((resolve) => {
    const s = tls.connect({ host: 'localhost', port: e.port, ca: e.pki!.caPem, maxVersion: 'TLSv1.2' });
    s.on('secureConnect', () => { s.destroy(); assert.fail('TLS 1.2 で接続できてしまった'); });
    s.on('error', (err: NodeJS.ErrnoException) => { assert.match(String(err.code), /ERR_SSL|PROTOCOL|ALERT/i); resolve(); });
  });
});

test('TLS: TLS 1.3 では接続でき、プロトコルは TLSv1.3', async () => {
  const e = await app();
  const v = await new Promise<string | null>((res, rej) => {
    const s = tls.connect({ host: 'localhost', port: e.port, ca: e.pki!.caPem }, () => { const p = s.getProtocol(); s.destroy(); res(p); });
    s.on('error', rej);
  });
  assert.equal(v, 'TLSv1.3');
});

test('TLS: 平文の HTTP を TLS ポートに送っても、REST は処理されない', async () => {
  const e = await app();
  const status = await new Promise<number | string>((res) => {
    const req = http.get({ host: '127.0.0.1', port: e.port, path: '/api/v10/users/@me', agent: false }, (r) => res(r.statusCode ?? 0));
    req.on('error', (err: NodeJS.ErrnoException) => res(err.code ?? 'error'));
    req.setTimeout(1500, () => { req.destroy(); res('timeout'); });
  });
  assert.ok(status === 'ECONNRESET' || status === 'timeout' || status === 400 || status === 'HPE_INVALID_METHOD', `status=${status}`);
  assert.ok(!e.discord.requests.some((q) => q.url === '/api/v10/users/@me'));
});

/** 実物の discord.js（別プロセス）。接続先は https://localhost:PORT。CA は NODE_EXTRA_CA_CERTS で渡す（Bot 側の環境設定だけ） */
function runClient(api: string, extra: Record<string, string>): Promise<{ out: string; code: number | null }> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, ['test/e2e/tlsClient.mjs'], { cwd: process.cwd(), env: { PATH: process.env['PATH'] ?? '', API: api, WAIT_MS: '20000', ...extra } });
    procs.push(c);
    let out = '';
    c.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    c.stderr.on('data', (d: Buffer) => { out += d.toString(); });
    c.on('exit', (code) => resolve({ out, code }));
  });
}

test('E2E: 実物の discord.js が、固定CA（NODE_EXTRA_CA_CERTS）と https の rest.api だけで ready になる', async () => {
  const e = await app({ guilds: 1, rich: true });
  const r = await runClient(`${e.http}/api`, { NODE_EXTRA_CA_CERTS: e.pki!.caFile });
  assert.match(r.out, /READY bot/, r.out);
  assert.equal(r.code, 0);
  assert.equal(e.discord.gw.identifies[0]!.token, TOKEN, '上流には本物のトークン');
  assert.ok(!e.discord.gw.received.join('\n').includes('dummy.dummy.dummy'));
});

test('E2E（対照）: CA を渡さない discord.js は、証明書の検証で失敗する', async () => {
  const e = await app({ guilds: 1, rich: true });
  const r = await runClient(`${e.http}/api`, { WAIT_MS: '6000' });
  assert.doesNotMatch(r.out, /READY/);
  assert.notEqual(r.code, 0);
  assert.equal(e.discord.gw.identifies.length, 0);
});

// ── 設定の検証 ──
const dir = mkdtempSync(join(tmpdir(), 'tlscfg-'));
const pki = makePki(['localhost']);
const tokenFile = join(dir, 'token');
writeFileSync(tokenFile, 'x');
const base = { DISCORD_TOKEN_FILE: tokenFile, ALLOWED_INTENTS: 'Guilds' };
const err = (env: Record<string, string>) => { try { loadConfig(env); } catch (e) { assert.ok(e instanceof ConfigError); return (e as Error).message; } assert.fail('should throw'); };

test('設定: TLS は cert と key を両方指定し、公開 URL は wss:// で明示する', () => {
  assert.match(err({ ...base, TLS_CERT_FILE: pki.certFile }), /together/);
  assert.match(err({ ...base, TLS_KEY_FILE: pki.keyFile }), /together/);
  assert.match(err({ ...base, TLS_CERT_FILE: pki.certFile, TLS_KEY_FILE: pki.keyFile }), /PUBLIC_GATEWAY_URL is required/);
  assert.match(err({ ...base, TLS_CERT_FILE: pki.certFile, TLS_KEY_FILE: pki.keyFile, PUBLIC_GATEWAY_URL: 'ws://localhost:1' }), /wss/);
  assert.match(err({ ...base, TLS_CERT_FILE: '/nope/cert', TLS_KEY_FILE: pki.keyFile, PUBLIC_GATEWAY_URL: 'wss://localhost' }), /not found/);
  const c = loadConfig({ ...base, TLS_CERT_FILE: pki.certFile, TLS_KEY_FILE: pki.keyFile, PUBLIC_GATEWAY_URL: 'wss://discord-broker.netbird.cloud' });
  assert.equal(c.publicGatewayUrl, 'wss://discord-broker.netbird.cloud');
  assert.equal(c.tlsCertFile, pki.certFile);
});
