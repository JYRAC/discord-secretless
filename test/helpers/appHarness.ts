import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp, type App } from '../../src/app.ts';
import type { Config } from '../../src/config.ts';
import { INTENT_BITS } from '../../src/config.ts';
import { startMockDiscord, type MockDiscord } from './mockDiscord.ts';
import { TOKEN } from './gwHarness.ts';
import { makePki, type TestPki } from './pki.ts';

export interface AppEnv {
  app: App;
  discord: MockDiscord;
  /** プロキシの http ベース（REST） */
  http: string;
  /** プロキシの ws ベース（Gateway） */
  ws: string;
  port: number;
  logs: Record<string, unknown>[];
  tokenFile: string;
  pki: TestPki | null;
  writeToken(t: string): void;
  close(): Promise<void>;
}

export const BOT_INTENTS = ['Guilds', 'GuildMembers', 'GuildVoiceStates', 'GuildMessages', 'DirectMessages', 'MessageContent'] as const;
export const botIntentBits = BOT_INTENTS.reduce((a, n) => a | INTENT_BITS[n]!, 0);

export async function startApp(o: {
  rich?: boolean;
  guilds?: number;
  cfg?: Partial<Config>;
  tokenWaitMs?: number;
  skipStart?: boolean;
  /** true なら、localhost の証明書で https/wss（TLS 1.3）にする */
  tls?: boolean;
  broker?: Parameters<typeof createApp>[1] extends infer T ? (T extends { broker?: infer B } ? B : never) : never;
} = {}): Promise<AppEnv> {
  const discord = await startMockDiscord({ token: TOKEN, ...(o.rich ? { rich: true } : {}), ...(o.guilds !== undefined ? { guilds: o.guilds } : {}) });
  const dir = mkdtempSync(join(tmpdir(), 'app-'));
  const tokenFile = join(dir, 'token');
  writeFileSync(tokenFile, TOKEN, { mode: 0o600 });
  const logs: Record<string, unknown>[] = [];
  const pki = o.tls ? makePki(['localhost']) : null;
  const cfg: Config = {
    tokenFile, host: '127.0.0.1', port: 0, allowNonLoopback: false, publicGatewayUrl: 'ws://127.0.0.1:0',
    discordApiBase: discord.apiBase, policyMode: 'denylist', policyFile: 'denylist.default.json',
    allowedIntents: botIntentBits, graceMs: 5000, maxBufferBytes: 4 * 1024 * 1024, globalRatePerSecond: 45, identifyDailyLimit: 900,
    ...(pki ? { tlsCertFile: pki.certFile, tlsKeyFile: pki.keyFile, publicGatewayUrl: 'wss://localhost:0' } : {}),
    ...o.cfg,
  };
  const app = createApp(cfg, {
    log: (l) => logs.push(l),
    tokenWaitMs: o.tokenWaitMs ?? 2000,
    identifySpacingMs: 0,
    broker: { heartbeatIntervalMs: 41_250, heartbeatTimeoutMs: 60_000, identifyTimeoutMs: 5000, rejectDelayMs: 0, ...o.broker },
    upstream: { backoffBaseMs: 20, backoffMaxMs: 100, invalidSessionDelayMs: () => 30 },
  });
  let port = 0;
  if (!o.skipStart) port = await app.start();
  return {
    app, discord, logs, tokenFile, port, pki,
    http: pki ? `https://localhost:${port}` : `http://127.0.0.1:${port}`,
    ws: pki ? `wss://localhost:${port}` : `ws://127.0.0.1:${port}`,
    writeToken: (t) => writeFileSync(tokenFile, t, { mode: 0o600 }),
    close: async () => { await app.stop(); await discord.close(); },
  };
}
