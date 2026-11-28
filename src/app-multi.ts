// 複数 Bot を 1 つのプロセス・1 つのポートで扱う。
//  - Bot の識別: 資格情報（Authorization: Bot <値> と IDENTIFY の d.token に入れた署名つきの値）。
//  - Bot ごとに独立: トークン、上流セッション、再送バッファ、IDENTIFY 予算、レートリミッタ（バケットとグローバル）、ポリシー。
//  - 共有: 無効リクエスト予算（Cloudflare の BAN は IP 単位のため）、待ち受けポート、TLS 証明書。

import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import type { Config, BotConfig } from './config.ts';
import { defaultLog, type App, type AppOptions, type BotRuntime } from './app-common.ts';
import { listenSafe } from './server.ts';
import { parseAllowlist } from './rest/allowlist.ts';
import type { Policy } from './rest/decide.ts';
import { createRestHandler, type GatewayInfo } from './rest/forward.ts';
import { InvalidRequestBudget, RateLimiter } from './rest/ratelimit.ts';
import { FileTokenProvider } from './token/file.ts';
import { GatewayBroker, type BrokerOptions } from './gateway/broker.ts';
import { GatewayRouter } from './gateway/router.ts';
import { IdentifyBudget } from './gateway/identify-budget.ts';
import { fetchGatewayBot, type GatewayBotInfo } from './gateway/info.ts';
import { credentialFromAuthorization, parsePublicKey, verifyCredential, type KeyRing } from './auth/credential.ts';
import type { Tenant, TenantResolver } from './tenant.ts';

interface BotState extends BotRuntime {
  cfg: BotConfig;
  tenant: Tenant;
  refresh(): Promise<GatewayBotInfo>;
}

const loadPolicy = (mode: 'allowlist' | 'denylist', file: string): Policy => ({ mode, list: parseAllowlist(JSON.parse(readFileSync(file, 'utf8'))) });

export function createMultiApp(cfg: Config, opts: AppOptions = {}): App {
  const log = opts.log ?? defaultLog;
  const botCfgs = cfg.bots ?? [];
  const ring = new Map<string, { bot: string; key: ReturnType<typeof parsePublicKey> }>();
  for (const [kid, k] of Object.entries(cfg.credentialKeys ?? {})) ring.set(kid, { bot: k.bot, key: parsePublicKey(k.publicKey) });
  const keyRing: KeyRing = ring;

  let publicUrl = cfg.publicGatewayUrl;
  // 無効リクエストの予算は、全 Bot で共有する（同じ IP から出るため）
  const invalidBudget = new InvalidRequestBudget({ ...opts.invalid, onAlert: (a) => log({ src: 'limiter', ...a }) });

  const states = new Map<string, BotState>();
  for (const b of botCfgs) {
    const tokens = new FileTokenProvider(b.tokenFile);
    const budget = new IdentifyBudget({
      dailyLimit: b.identifyDailyLimit,
      ...(opts.identifySpacingMs !== undefined ? { spacingMs: opts.identifySpacingMs } : {}),
      onLow: (n) => log({ src: 'budget', bot: b.name, event: 'low', remaining: n }),
    });
    const limiter = new RateLimiter({ globalPerSecond: b.globalRatePerSecond, invalidBudget });
    const policy = loadPolicy(b.policyMode, b.policyFile);
    let lastInfo: GatewayBotInfo | null = null;

    const refresh = async (): Promise<GatewayBotInfo> => {
      const t = tokens.get();
      if (!t) throw new Error('token not loaded');
      const info = await fetchGatewayBot(cfg.discordApiBase, t);
      lastInfo = info;
      budget.syncUsed(info.session_start_limit.total - info.session_start_limit.remaining);
      return info;
    };
    const gateway = (): GatewayInfo => ({
      url: publicUrl, shards: 1,
      session_start_limit: { total: budget.limit, remaining: budget.remaining, reset_after: lastInfo?.session_start_limit.reset_after ?? 86_400_000, max_concurrency: 1 },
    });

    const hb = 41_250;
    const brokerOptions: BrokerOptions = {
      upstream: {
        getGatewayUrl: async () => {
          const info = await refresh().catch(() => lastInfo);
          if (!info) throw new Error('gateway url unavailable');
          return info.url;
        },
        getToken: () => tokens.get(),
        budget,
        backoffBaseMs: 1000, backoffMaxMs: 30_000, maxResumeAttempts: 8,
        invalidSessionDelayMs: () => 1000 + Math.floor(Math.random() * 4000),
        connectTimeoutMs: 15_000,
        ...opts.upstream,
      },
      get publicUrl() { return publicUrl; },
      allowedIntents: b.allowedIntents,
      graceMs: b.graceMs,
      heartbeatIntervalMs: hb, heartbeatTimeoutMs: hb * 2 + 10_000, identifyTimeoutMs: 10_000,
      maxBufferBytes: b.maxBufferBytes, maxBufferedAmount: b.maxBufferBytes * 3,
      maxPayload: 64 * 1024,
      forwardRate: { max: 110, windowMs: 60_000 },
      rejectDelayMs: 5000,
      log: (e) => log({ src: 'gateway', bot: b.name, ...e }),
      ...opts.broker,
    };
    const broker = new GatewayBroker(brokerOptions);
    states.set(b.name, { cfg: b, tokens, limiter, budget, broker, refresh, tenant: { name: b.name, policy, token: tokens, limiter, gateway } });
  }

  // 資格情報（署名つき）から Bot を特定する。資格情報の内容はログにも応答にも出さない。
  const botFor = (credential: string): BotState | null => {
    const r = verifyCredential(credential, keyRing, Math.floor(Date.now() / 1000));
    if (!r.ok) return null;
    return states.get(r.bot) ?? null;
  };

  // 資格情報なしで使える経路（トークンがパスに入る /interactions/… /webhooks/…）用。Bot のトークンは持たない。
  const anonymous: Tenant = {
    name: 'anonymous',
    policy: loadPolicy(cfg.policyMode, cfg.policyFile),
    token: { get: () => null },
    limiter: new RateLimiter({ globalPerSecond: cfg.globalRatePerSecond, invalidBudget }),
    gateway: () => { throw new Error('anonymous has no gateway'); },
  };
  const resolver: TenantResolver = {
    anonymous,
    resolve(authorization) {
      const cred = credentialFromAuthorization(authorization);
      return cred ? botFor(cred)?.tenant ?? null : null;
    },
  };

  const router = new GatewayRouter({
    resolve: (credential) => { const s = botFor(credential); return s ? { name: s.cfg.name, broker: s.broker } : null; },
    heartbeatIntervalMs: 41_250,
    identifyTimeoutMs: opts.broker?.identifyTimeoutMs ?? 10_000,
    maxPayload: 64 * 1024,
    log: (e) => log({ src: 'gateway', ...e }),
  });

  const rest = createRestHandler({ tenants: resolver, upstream: cfg.discordApiBase, log: (e) => log({ src: 'rest', ...e }) });

  const handler: http.RequestListener = (req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      const bots: Record<string, unknown> = {};
      for (const [name, s] of states) { const i = s.broker.info(); bots[name] = { upstream: i.upstream, attached: i.attached, tokenLoaded: s.tokens.get() !== null }; }
      const body = JSON.stringify({ ok: true, bots });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body);
      return;
    }
    rest(req, res);
  };
  const server: http.Server | https.Server = cfg.tlsCertFile && cfg.tlsKeyFile
    ? https.createServer({ cert: readFileSync(cfg.tlsCertFile), key: readFileSync(cfg.tlsKeyFile), minVersion: 'TLSv1.3' }, handler)
    : http.createServer(handler);
  server.on('upgrade', (req, sock, head) => router.handleUpgrade(req, sock, head));

  const first = [...states.values()][0]!;
  return {
    server, broker: first.broker, tokens: first.tokens, limiter: first.limiter, budget: first.budget,
    bots: new Map([...states].map(([n, s]) => [n, { broker: s.broker, tokens: s.tokens, limiter: s.limiter, budget: s.budget }])),
    async start() {
      for (const s of states.values()) {
        await s.tokens.waitAndLoad({ timeoutMs: opts.tokenWaitMs ?? 60_000 });
        try { await s.refresh(); } catch (e) { log({ src: 'app', bot: s.cfg.name, event: 'gateway-info-unavailable', reason: (e as Error).message }); }
      }
      await listenSafe(server, cfg.host, cfg.port, { allowNonLoopback: cfg.allowNonLoopback });
      const port = (server.address() as AddressInfo).port;
      if (cfg.port === 0) publicUrl = publicUrl.replace(/:0$/, `:${port}`);
      log({ src: 'app', event: 'listening', host: cfg.host, port, policy: cfg.policyMode, tls: Boolean(cfg.tlsCertFile), bots: [...states.keys()] });
      return port;
    },
    async stop() {
      router.close();
      for (const s of states.values()) s.broker.close();
      await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
    },
    reloadToken() {
      let changed = false;
      const failed: string[] = [];
      for (const s of states.values()) {
        try {
          const before = s.tokens.get();
          s.tokens.load();
          const c = before !== s.tokens.get();
          log({ src: 'app', bot: s.cfg.name, event: 'token-reloaded', changed: c });
          if (c) { changed = true; s.broker.reset('token rotated'); }
        } catch { failed.push(s.cfg.name); log({ src: 'app', bot: s.cfg.name, event: 'token-reload-failed' }); }
      }
      if (failed.length) throw new Error(`token reload failed for: ${failed.join(',')}`);
      return { changed };
    },
  };
}
