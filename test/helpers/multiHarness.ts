// 複数 Bot のテスト用: Bot ごとの署名鍵・トークンを作り、bots.json を書いて、loadConfig → createApp で起動する。
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp, type App } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { signCredential } from '../../src/auth/credential.ts';
import { startMockDiscord, type MockDiscord, type MockResponse } from './mockDiscord.ts';
import { makePki, type TestPki } from './pki.ts';

export const realToken = (name: string) => `MTIzNDU2Nzg5MDEyMzQ1Njc4.${name.padEnd(6, 'x').slice(0, 6)}.${'x'.repeat(38)}`;

export interface MultiEnv {
  app: App;
  discord: MockDiscord;
  http: string;
  ws: string;
  port: number;
  logs: Record<string, unknown>[];
  tokens: Record<string, string>;
  tokenFiles: Record<string, string>;
  keys: Record<string, { kid: string; priv: KeyObject }>;
  pki: TestPki | null;
  /** 署名つき資格情報を作る（既定は、その Bot 自身の鍵で、1 時間有効） */
  mint(bot: string, o?: { kid?: string; priv?: KeyObject; exp?: number; asBot?: string }): string;
  close(): Promise<void>;
}

export interface MultiPrep {
  discord: MockDiscord;
  dir: string;
  botsFile: string;
  tokens: Record<string, string>;
  tokenFiles: Record<string, string>;
  keys: Record<string, { kid: string; priv: KeyObject }>;
  mint: MultiEnv['mint'];
}

/** Bot ごとの鍵・トークン・bots.json と、模擬 Discord を用意する（アプリは起動しない） */
export async function prepareMulti(o: {
  bots?: string[];
  botOptions?: Record<string, Record<string, unknown>>;
  respond?: (r: { method: string; url: string; token: string | undefined }) => MockResponse | undefined;
  guilds?: number;
  rich?: boolean;
} = {}): Promise<MultiPrep> {
  const names = o.bots ?? ['alpha', 'bravo', 'charlie'];
  const tokens = Object.fromEntries(names.map((n) => [n, realToken(n)]));
  const discord = await startMockDiscord({ token: tokens[names[0]!]!, tokens: Object.values(tokens), ...(o.guilds !== undefined ? { guilds: o.guilds } : {}), ...(o.rich ? { rich: true } : {}), ...(o.respond ? { respond: o.respond } : {}) });
  const dir = mkdtempSync(join(tmpdir(), 'multi-'));
  const tokenFiles: Record<string, string> = {};
  const keys: MultiEnv['keys'] = {};
  const credential_keys: Record<string, unknown> = {};
  const botsJson: Record<string, unknown> = {};
  for (const n of names) {
    tokenFiles[n] = join(dir, `${n}-token`);
    writeFileSync(tokenFiles[n]!, tokens[n]!, { mode: 0o600 });
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const kid = `${n}-1`;
    keys[n] = { kid, priv: privateKey };
    const der = publicKey.export({ type: 'spki', format: 'der' });
    credential_keys[kid] = { bot: n, public_key: der.subarray(der.length - 32).toString('base64') };
    botsJson[n] = { token_file: tokenFiles[n], allowed_intents: 'Guilds,GuildMembers,GuildMessages,MessageContent,GuildVoiceStates', ...(o.botOptions?.[n] ?? {}) };
  }
  const botsFile = join(dir, 'bots.json');
  writeFileSync(botsFile, JSON.stringify({ version: 1, credential_keys, bots: botsJson }));

  const mint: MultiEnv['mint'] = (bot, m = {}) => {
    const k = keys[bot]!;
    return signCredential(m.priv ?? k.priv, { bot: m.asBot ?? bot, kid: m.kid ?? k.kid, exp: m.exp ?? Math.floor(Date.now() / 1000) + 3600 });
  };
  return { discord, dir, botsFile, tokens, tokenFiles, keys, mint };
}

export async function startMulti(o: {
  bots?: string[];
  botOptions?: Record<string, Record<string, unknown>>;
  respond?: (r: { method: string; url: string; token: string | undefined }) => MockResponse | undefined;
  invalid?: { warnAt?: number; blockAt?: number; windowMs?: number };
  tls?: boolean;
  guilds?: number;
  rich?: boolean;
  env?: Record<string, string>;
} = {}): Promise<MultiEnv> {
  const prep = await prepareMulti(o);
  const { discord, dir, botsFile, tokens, tokenFiles, keys, mint } = prep;
  const pki = o.tls ? makePki(['localhost']) : null;
  const cfg = loadConfig({
    BOTS_FILE: botsFile, LISTEN_PORT: '0', DISCORD_API_BASE: discord.apiBase, POLICY_FILE: 'denylist.default.json',
    ...(pki ? { TLS_CERT_FILE: pki.certFile, TLS_KEY_FILE: pki.keyFile, PUBLIC_GATEWAY_URL: 'wss://localhost:0' } : {}),
    ...o.env,
  });
  const logs: Record<string, unknown>[] = [];
  const app = createApp(cfg, {
    log: (l) => logs.push(l), tokenWaitMs: 2000, identifySpacingMs: 0,
    broker: { heartbeatIntervalMs: 41_250, heartbeatTimeoutMs: 60_000, identifyTimeoutMs: 3000, rejectDelayMs: 0, graceMs: 5000 },
    upstream: { backoffBaseMs: 20, backoffMaxMs: 100, invalidSessionDelayMs: () => 30 },
    ...(o.invalid ? { invalid: o.invalid } : {}),
  });
  const port = await app.start();
  return {
    app, discord, logs, tokens, tokenFiles, keys, pki, port,
    http: pki ? `https://localhost:${port}` : `http://127.0.0.1:${port}`,
    ws: pki ? `wss://localhost:${port}` : `ws://127.0.0.1:${port}`,
    mint,
    close: async () => { await app.stop(); await discord.close(); },
  };
}
