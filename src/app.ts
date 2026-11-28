// REST プロキシ + Gateway ブローカー + トークンを、1 つのポートに結ぶ。
// テストしやすいように、プロセス全体の起動（main.ts）とは分けてある。

import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import type { Config } from './config.ts';
import { defaultLog, type App, type AppOptions, type LogLine } from './app-common.ts';
import { createMultiApp } from './app-multi.ts';

export { defaultLog, type App, type AppOptions, type LogLine, type BotRuntime } from './app-common.ts';
import { listenSafe } from './server.ts';
import { parseAllowlist } from './rest/allowlist.ts';
import type { Policy } from './rest/decide.ts';
import { createRestHandler, type GatewayInfo } from './rest/forward.ts';
import { RateLimiter } from './rest/ratelimit.ts';
import { FileTokenProvider } from './token/file.ts';
import { GatewayBroker, type BrokerOptions } from './gateway/broker.ts';
import { IdentifyBudget } from './gateway/identify-budget.ts';
import { fetchGatewayBot, type GatewayBotInfo } from './gateway/info.ts';

export function createApp(cfg: Config, opts: AppOptions = {}): App {
  if (cfg.bots) return createMultiApp(cfg, opts);
  const log = opts.log ?? defaultLog;
  const tokens = new FileTokenProvider(cfg.tokenFile);
  const budget = new IdentifyBudget({ dailyLimit: cfg.identifyDailyLimit, ...(opts.identifySpacingMs !== undefined ? { spacingMs: opts.identifySpacingMs } : {}), onLow: (n) => log({ src: 'budget', event: 'low', remaining: n }) });
  const limiter = new RateLimiter({ globalPerSecond: cfg.globalRatePerSecond, onAlert: (a) => log({ src: 'limiter', ...a }) });
  const policy: Policy = { mode: cfg.policyMode, list: parseAllowlist(JSON.parse(readFileSync(cfg.policyFile, 'utf8'))) };

  let publicUrl = cfg.publicGatewayUrl;
  let lastInfo: GatewayBotInfo | null = null;

  const refreshInfo = async (): Promise<GatewayBotInfo> => {
    const t = tokens.get();
    if (!t) throw new Error('token not loaded');
    const info = await fetchGatewayBot(cfg.discordApiBase, t);
    lastInfo = info;
    budget.syncUsed(info.session_start_limit.total - info.session_start_limit.remaining);
    return info;
  };

  /** ワーカー（discord.js）に見せる /gateway/bot。接続先はブローカー、残数はブローカーの予算 */
  const gateway = (): GatewayInfo => ({
    url: publicUrl,
    shards: 1,
    session_start_limit: {
      total: budget.limit,
      remaining: budget.remaining,
      reset_after: lastInfo?.session_start_limit.reset_after ?? 86_400_000,
      max_concurrency: 1,
    },
  });

  const hb = 41_250;
  const brokerOptions: BrokerOptions = {
    upstream: {
      getGatewayUrl: async () => {
        const info = await refreshInfo().catch(() => lastInfo);
        if (!info) throw new Error('gateway url unavailable');
        return info.url;
      },
      getToken: () => tokens.get(),
      budget,
      backoffBaseMs: 1000,
      backoffMaxMs: 30_000,
      maxResumeAttempts: 8,
      invalidSessionDelayMs: () => 1000 + Math.floor(Math.random() * 4000),
      connectTimeoutMs: 15_000,
      ...opts.upstream,
    },
    get publicUrl() { return publicUrl; }, // ポート 0 で起動した場合に、listen 後の値を使えるようにする
    allowedIntents: cfg.allowedIntents,
    graceMs: cfg.graceMs,
    heartbeatIntervalMs: hb,
    heartbeatTimeoutMs: hb * 2 + 10_000,
    identifyTimeoutMs: 10_000,
    maxBufferBytes: cfg.maxBufferBytes,
    maxBufferedAmount: cfg.maxBufferBytes * 3,
    maxPayload: 64 * 1024,
    forwardRate: { max: 110, windowMs: 60_000 },
    rejectDelayMs: 5000,
    log: (e) => log({ src: 'gateway', ...e }),
    ...opts.broker,
  };
  const broker = new GatewayBroker(brokerOptions);

  const rest = createRestHandler({
    policy, token: tokens, upstream: cfg.discordApiBase, gateway, limiter,
    log: (e) => log({ src: 'rest', ...e }),
  });

  const handler: http.RequestListener = (req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      const i = broker.info();
      const body = JSON.stringify({ ok: true, upstream: i.upstream, attached: i.attached, tokenLoaded: tokens.get() !== null });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body);
      return;
    }
    rest(req, res);
  };
  // 証明書は起動時に読む（更新は再デプロイで入れ替わる）。TLS 1.3 のみ。
  const server: http.Server | https.Server = cfg.tlsCertFile && cfg.tlsKeyFile
    ? https.createServer({ cert: readFileSync(cfg.tlsCertFile), key: readFileSync(cfg.tlsKeyFile), minVersion: 'TLSv1.3' }, handler)
    : http.createServer(handler);
  server.on('upgrade', (req, sock, head) => broker.handleUpgrade(req, sock, head));

  return {
    server, broker, tokens, limiter, budget,
    bots: new Map([['default', { broker, tokens, limiter, budget }]]),
    async start() {
      await tokens.waitAndLoad({ timeoutMs: opts.tokenWaitMs ?? 60_000 });
      try { await refreshInfo(); } catch (e) { log({ src: 'app', event: 'gateway-info-unavailable', reason: (e as Error).message }); }
      await listenSafe(server, cfg.host, cfg.port, { allowNonLoopback: cfg.allowNonLoopback });
      const port = (server.address() as AddressInfo).port;
      if (cfg.port === 0) publicUrl = publicUrl.replace(/:0$/, `:${port}`);
      log({ src: 'app', event: 'listening', host: cfg.host, port, policy: cfg.policyMode, tls: Boolean(cfg.tlsCertFile) });
      return port;
    },
    async stop() {
      broker.close();
      await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
    },
    reloadToken() {
      const before = tokens.get();
      tokens.load();
      const changed = before !== tokens.get();
      log({ src: 'app', event: 'token-reloaded', changed });
      if (changed) broker.reset('token rotated');
      return { changed };
    },
  };
}
