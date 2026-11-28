// REST + Gateway を持つ Discord の模擬。トークン検証つき（Bot 認証が必要なルートで本物以外は 401）。
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { startMockGateway, type MockGateway } from './mockGateway.ts';

export type Req = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string; /** Authorization: Bot <この値> で届いたトークン（無ければ undefined） */ token?: string | undefined };

export interface MockDiscord {
  apiBase: string;
  gw: MockGateway;
  /** トークンごとの Gateway（複数 Bot のとき） */
  gws: Record<string, MockGateway>;
  requests: Req[];
  setToken(t: string): void;
  /** 複数 Bot: 旧トークンを無効にして、新トークンを同じ Gateway で受け付ける（ローテーションの模擬） */
  rotate(oldToken: string, newToken: string): void;
  /** 認証が要るのに付いていなかった/違ったリクエスト数 */
  unauthorized(): number;
  close(): Promise<void>;
}

export const GUILD_ID = '300000000000000000';
export const CHANNEL_ID = '400000000000000000';

/** discord.js が受け付ける程度に実物に近い GUILD_CREATE */
export function guildPayload(i: number): Record<string, unknown> {
  const id = String(BigInt(GUILD_ID) + BigInt(i));
  return {
    id, name: `guild${i}`, icon: null, splash: null, discovery_splash: null, owner_id: '111111111111111111',
    afk_channel_id: null, afk_timeout: 300, verification_level: 0, default_message_notifications: 0, explicit_content_filter: 0,
    roles: [{ id, name: '@everyone', permissions: '0', position: 0, color: 0, hoist: false, managed: false, mentionable: false, flags: 0 }],
    emojis: [], stickers: [], features: [], mfa_level: 0, application_id: null, system_channel_id: null, system_channel_flags: 0,
    rules_channel_id: null, vanity_url_code: null, description: null, banner: null, premium_tier: 0, premium_subscription_count: 0,
    preferred_locale: 'en-US', public_updates_channel_id: null, nsfw_level: 0, premium_progress_bar_enabled: false,
    joined_at: new Date().toISOString(), large: false, unavailable: false, member_count: 1, voice_states: [], members: [],
    channels: [{ id: String(BigInt(CHANNEL_ID) + BigInt(i)), type: 0, name: 'general', position: 0, permission_overwrites: [], parent_id: null, nsfw: false, topic: null, rate_limit_per_user: 0 }],
    threads: [], presences: [], stage_instances: [], guild_scheduled_events: [],
  };
}

export interface MockResponse { status: number; headers?: Record<string, string>; body?: string }

export async function startMockDiscord(o: { token: string; tokens?: string[]; heartbeatMs?: number; guilds?: number; rich?: boolean; /** 応答の上書き（返さなければ既定の応答） */ respond?: (r: { method: string; url: string; token: string | undefined }) => MockResponse | undefined }): Promise<MockDiscord> {
  const all = o.tokens ?? [o.token];
  const gws: Record<string, MockGateway> = {};
  for (const t of all) gws[t] = await startMockGateway({ token: t, ...(o.heartbeatMs !== undefined ? { heartbeatMs: o.heartbeatMs } : {}), ...(o.guilds !== undefined ? { guilds: o.guilds } : {}), ...(o.rich ? { guildPayload } : {}) });
  const gw = gws[o.token]!;
  const valid = new Set(all);
  let token = o.token;
  const requests: Req[] = [];
  let unauth = 0;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = (req.url ?? '').replace(/%40/g, '@'); // 実際の Discord も %40 と @ を同一視する
      const authz = req.headers['authorization'];
      const used = typeof authz === 'string' && authz.startsWith('Bot ') ? authz.slice(4) : undefined;
      requests.push({ method: req.method ?? '', url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8'), token: used });
      const json = (status: number, body: unknown) => {
        const t = JSON.stringify(body);
        res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(t) });
        res.end(t);
      };
      const tokenInPath = /^\/api\/v10\/(interactions|webhooks)\//.test(url);
      if (!tokenInPath && !(used !== undefined && valid.has(used))) { unauth++; json(401, { message: '401: Unauthorized', code: 0 }); return; }

      if (o.respond && !tokenInPath) {
        const r = o.respond({ method: req.method ?? '', url, token: used });
        if (r) { res.writeHead(r.status, { 'content-type': 'application/json', ...(r.headers ?? {}) }); res.end(r.body ?? '{}'); return; }
      }
      if (url === '/api/v10/gateway/bot') return json(200, { url: (used !== undefined ? gws[used] : undefined)?.url ?? gw.url, shards: 1, session_start_limit: { total: 1000, remaining: 990, reset_after: 80_000_000, max_concurrency: 1 } });
      if (url === '/api/v10/users/@me') return json(200, { id: '111111111111111111', username: 'bot', discriminator: '0', bot: true });
      if (req.method === 'POST' && /^\/api\/v10\/channels\/\d+\/messages$/.test(url)) {
        const b = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        return json(200, { id: '500000000000000000', channel_id: url.split('/')[4], content: b.content ?? '', author: { id: '111111111111111111', username: 'bot' }, timestamp: new Date().toISOString() });
      }
      if (req.method === 'PUT' && /^\/api\/v10\/applications\/\d+\/commands$/.test(url)) return json(200, []);
      json(200, {});
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;

  return {
    apiBase: `http://127.0.0.1:${port}`, gw, gws, requests,
    setToken(t) { valid.delete(token); token = t; valid.add(t); gw.setToken(t); },
    rotate(oldT, newT) { const g = gws[oldT]!; valid.delete(oldT); valid.add(newT); g.setToken(newT); gws[newT] = g; delete gws[oldT]; if (token === oldT) token = newT; },
    unauthorized: () => unauth,
    close: async () => { await new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }); for (const g of Object.values(gws)) await g.close(); },
  };
}
