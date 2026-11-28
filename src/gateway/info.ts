// 上流の GET /gateway/bot を取得する。ブローカーが上流へ接続する URL と、IDENTIFY の残数を知るために使う。
// トークンをヘッダに付けるので、エラーに err.message やリクエスト情報を含めない。

import http from 'node:http';
import https from 'node:https';

export interface GatewayBotInfo {
  url: string;
  shards: number;
  session_start_limit: { total: number; remaining: number; reset_after: number; max_concurrency: number };
}

export function fetchGatewayBot(apiBase: string, token: string, timeoutMs = 10_000): Promise<GatewayBotInfo> {
  const base = new URL(apiBase);
  const lib = base.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(
      {
        protocol: base.protocol, hostname: base.hostname, port: base.port || undefined,
        method: 'GET', path: '/api/v10/gateway/bot', timeout: timeoutMs,
        headers: { authorization: `Bot ${token}`, 'user-agent': 'DiscordBot (https://github.com/secretless/discord-secretless, 0.0.1)', accept: 'application/json' },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => { size += c.length; if (size > 1_000_000) req.destroy(); else chunks.push(c); });
        res.on('end', () => {
          if (res.statusCode !== 200) { reject(new Error(`gateway/bot: HTTP ${res.statusCode}`)); return; }
          try {
            const j = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Partial<GatewayBotInfo>;
            const s = j.session_start_limit;
            if (typeof j.url !== 'string' || !/^wss?:\/\//.test(j.url) || !s
              || typeof s.total !== 'number' || typeof s.remaining !== 'number' || typeof s.reset_after !== 'number') {
              reject(new Error('gateway/bot: unexpected response shape')); return;
            }
            resolve({ url: j.url, shards: typeof j.shards === 'number' ? j.shards : 1, session_start_limit: { total: s.total, remaining: s.remaining, reset_after: s.reset_after, max_concurrency: typeof s.max_concurrency === 'number' ? s.max_concurrency : 1 } });
          } catch { reject(new Error('gateway/bot: invalid JSON')); }
        });
        res.on('error', () => reject(new Error('gateway/bot: response error')));
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', (e: NodeJS.ErrnoException) => reject(new Error(`gateway/bot: ${e.code ?? 'request failed'}`)));
    req.end();
  });
}
