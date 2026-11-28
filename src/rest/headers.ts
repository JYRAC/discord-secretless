// ヘッダのサニタイズ。クライアント→上流は「許可したヘッダだけ」、上流→クライアントは「危険なものを除去」。

import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';
import type { AuthMode } from './allowlist.ts';

/** クライアントから上流へ転送してよいヘッダ（これ以外は全部捨てる） */
const FORWARD_REQUEST = new Set([
  'accept',
  'accept-encoding',
  'content-type',
  'content-length',
  'user-agent',
  'x-audit-log-reason',
  'x-ratelimit-precision',
]);

export const DEFAULT_USER_AGENT = 'DiscordBot (https://github.com/secretless/discord-secretless, 0.0.1)';
const MAX_HEADER_VALUE = 1024;

/**
 * 上流へ送るヘッダを組み立てる。
 * - クライアントの Authorization は常に捨てる（ダミートークンも、万一の本物も）
 * - auth==='bot' のときだけ、ここで本物を注入する
 */
export function buildUpstreamHeaders(
  incoming: IncomingHttpHeaders,
  auth: AuthMode,
  token: string | null,
): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [name, raw] of Object.entries(incoming)) {
    if (!FORWARD_REQUEST.has(name)) continue;
    const v = Array.isArray(raw) ? raw[0] : raw;
    if (v === undefined || v.length > MAX_HEADER_VALUE) continue;
    out[name] = v;
  }
  out['user-agent'] ??= DEFAULT_USER_AGENT;
  if (auth === 'bot') {
    if (!token) throw new Error('token required for bot auth');
    out['authorization'] = `Bot ${token}`;
  }
  return out;
}

/** 上流→クライアントで落とすヘッダ */
const DROP_RESPONSE = new Set([
  // hop-by-hop
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'trailers',
  'transfer-encoding', 'upgrade',
  // 認証・状態（反射防止）
  'authorization', 'www-authenticate', 'set-cookie', 'set-cookie2',
  // ローカルのプロキシには無関係で、クライアントを迷わせる
  'alt-svc', 'strict-transport-security',
]);

export function sanitizeResponseHeaders(incoming: IncomingHttpHeaders): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [name, v] of Object.entries(incoming)) {
    if (DROP_RESPONSE.has(name) || v === undefined) continue;
    out[name] = v;
  }
  return out;
}
