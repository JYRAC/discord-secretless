// REST 転送ハンドラ。依存ゼロ（node:http/https）。
// 流れ: 構文検証 → /gateway 横取り → ポリシー判定 → レート制限 → ヘッダ再構築（Authorization 注入）→ ストリーム転送。
// 検査した生のターゲットをそのまま上流へ送る。エラー時にも err.message やリクエストオブジェクトを出さない。

import http from 'node:http';
import https from 'node:https';
import { pipeline } from 'node:stream';
import { decide, type Policy } from './decide.ts';
import { parseTarget } from './target.ts';
import { RateLimiter, majorKey, type Permit } from './ratelimit.ts';
import { buildUpstreamHeaders, sanitizeResponseHeaders } from './headers.ts';
import { authFor } from './label.ts';
import { singleTenant, type Tenant, type TenantResolver } from '../tenant.ts';
import type { TokenProvider } from '../token/file.ts';

export interface GatewayInfo {
  url: string;
  shards: number;
  session_start_limit: { total: number; remaining: number; reset_after: number; max_concurrency: number };
}

export interface ProxyEvent {
  type: 'forwarded' | 'denied' | 'rejected' | 'limited' | 'gateway' | 'error';
  method: string;
  /** どの Bot の要求か（複数 Bot のとき） */
  bot?: string | undefined;
  /** ラベル化済み（値を含まない） */
  route?: string | undefined;
  status: number;
  ms: number;
  /** denylist モードで、どのリストにも載っていないルート */
  unlisted?: boolean | undefined;
  /** 短い理由（エラーコード等）。例外メッセージは入れない */
  reason?: string | undefined;
}

export interface RestProxyOptions {
  /** 複数 Bot: 資格情報から Bot を特定する。省略時は、下の policy / token / gateway / limiter による単一 Bot */
  tenants?: TenantResolver;
  policy?: Policy;
  token?: TokenProvider;
  /** /gateway/bot の応答。ブローカーの実値を返す */
  gateway?: () => GatewayInfo;
  /** 例: https://discord.com （テストではモックのURL） */
  upstream: string;
  maxBodyBytes?: number;
  upstreamTimeoutMs?: number;
  log?: (e: ProxyEvent) => void;
  agent?: http.Agent;
  /** 単一 Bot のとき、省略すれば既定設定の RateLimiter を内部で作る */
  limiter?: RateLimiter;
}

const DEFAULT_MAX_BODY = 100 * 1024 * 1024;

function sendJson(res: http.ServerResponse, status: number, body: unknown, close = false, extra: http.OutgoingHttpHeaders = {}): void {
  if (res.headersSent) { res.destroy(); return; }
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
    ...(close ? { connection: 'close' } : {}),
    ...extra,
  });
  res.end(text);
}

/** プロキシ自身が出す 429（Discord と同じ形。discord.js はこれを見て待ってから再試行する） */
function sendRateLimited(res: http.ServerResponse, retryAfterMs: number, global: boolean, close: boolean): void {
  const sec = Math.max(retryAfterMs, 1) / 1000;
  sendJson(res, 429, { message: 'You are being rate limited.', retry_after: sec, global }, close, {
    'retry-after': String(Math.max(1, Math.ceil(sec))),
    'x-ratelimit-scope': global ? 'global' : 'user',
    ...(global ? { 'x-ratelimit-global': 'true' } : {}),
  });
}

/** Discord の API エラーと同じ形（discord.js が読める） */
function sendError(res: http.ServerResponse, status: number, message: string, close = false): void {
  sendJson(res, status, { message: `[secretless-proxy] ${message}`, code: 0 }, close);
}

export function createRestHandler(opts: RestProxyOptions): http.RequestListener {
  const base = new URL(opts.upstream);
  const lib = base.protocol === 'https:' ? https : http;
  const agent = opts.agent ?? new lib.Agent({ keepAlive: true, maxSockets: 64 });
  const maxBody = opts.maxBodyBytes ?? DEFAULT_MAX_BODY;
  const timeoutMs = opts.upstreamTimeoutMs ?? 60_000;
  const log = opts.log ?? (() => {});
  let resolver: TenantResolver;
  if (opts.tenants) {
    resolver = opts.tenants;
  } else {
    if (!opts.policy || !opts.token || !opts.gateway) throw new Error('createRestHandler: tenants, or policy + token + gateway, are required');
    resolver = singleTenant({ name: 'default', policy: opts.policy, token: opts.token, limiter: opts.limiter ?? new RateLimiter(), gateway: opts.gateway });
  }

  return (req, res) => {
    const started = performance.now();
    const method = req.method ?? '';
    const target = req.url ?? '';
    let botName: string | undefined;
    const emit = (e: Omit<ProxyEvent, 'method' | 'ms'>) =>
      log({ ...e, ...(botName !== undefined ? { bot: botName } : {}), method, ms: Math.round(performance.now() - started) });

    const cl = req.headers['content-length'];
    const hasBody = req.headers['transfer-encoding'] !== undefined || (cl !== undefined && Number(cl) > 0);
    // 本文を読まずに早期応答するときは、接続を閉じる（読み残しの本文でキープアライブを汚さない）
    const early = (status: number, message: string) => sendError(res, status, message, hasBody);

    // 1. 構文検証（どのモードでも必須）
    const parsed = parseTarget(method, target);
    if (!parsed.ok) {
      early(parsed.status, parsed.reason);
      emit({ type: 'rejected', status: parsed.status, reason: parsed.reason });
      return;
    }

    // 2. Bot の特定。資格情報（Authorization: Bot <値>）から。
    //    トークンがパスに入る経路だけは、資格情報なしでも通す（Bot のトークンを使わないため）。
    const authHeader = req.headers['authorization'];
    const botTenant = resolver.resolve(authHeader);
    const routeAuth = authFor(parsed.segments);
    const tenant: Tenant | null = botTenant ?? (routeAuth === 'none' ? resolver.anonymous : null);
    if (!tenant) {
      const reason = authHeader ? 'invalid credential' : 'missing credential';
      early(401, reason);
      emit({ type: 'rejected', status: 401, reason });
      return;
    }
    botName = tenant.name;

    // 3. /gateway, /gateway/bot はポリシーより前に横取り（その Bot の値を返す。Bot の特定が必須）
    if (method === 'GET' && parsed.segments[0] === 'gateway') {
      const s = parsed.segments;
      if (s.length === 1 || (s.length === 2 && s[1] === 'bot')) {
        if (!botTenant) { early(401, 'invalid credential'); emit({ type: 'rejected', status: 401, reason: 'invalid credential' }); return; }
        const info = botTenant.gateway();
        sendJson(res, 200, s.length === 1 ? { url: info.url } : info);
        emit({ type: 'gateway', route: s.length === 1 ? 'GET /gateway' : 'GET /gateway/bot', status: 200 });
        return;
      }
    }

    // ポリシー判定（その Bot のポリシー）
    const d = decide(tenant.policy, method, target);
    if (!d.ok) {
      early(d.status, d.reason);
      emit({ type: d.status === 403 ? 'denied' : 'rejected', route: d.route, status: d.status, reason: d.reason });
      return;
    }

    // 4. 本文サイズの事前チェック
    if (cl !== undefined && Number(cl) > maxBody) {
      early(413, 'request body too large');
      emit({ type: 'rejected', route: d.route, status: 413, reason: 'body too large' });
      return;
    }

    // 5. ヘッダ再構築（ここでだけトークンを扱う）
    const token = d.auth === 'bot' ? tenant.token.get() : null;
    if (d.auth === 'bot' && !token) {
      early(503, 'token not available');
      emit({ type: 'error', route: d.route, status: 503, reason: 'token not available' });
      return;
    }
    // 6. ストリーム転送（レート制限の許可を得た後に呼ばれる）
    const forward = (p: Permit): void => {
      const headers = buildUpstreamHeaders(req.headers, d.auth, token);
      let tooLarge = false;
      const up = lib.request(
        {
          protocol: base.protocol,
          hostname: base.hostname,
          port: base.port || undefined,
          method,
          path: d.forwardTarget, // 検査した生の文字列そのまま
          headers,
          agent,
          timeout: timeoutMs,
        },
        (ur) => {
          const status = ur.statusCode ?? 502;
          p.release({ status, headers: ur.headers }); // 応答ヘッダで学習。429 はここで状態に反映（再試行はしない）
          res.writeHead(status, sanitizeResponseHeaders(ur.headers));
          pipeline(ur, res, () => {
            emit({ type: 'forwarded', route: d.route, status, unlisted: d.unlisted });
          });
        },
      );

      up.on('timeout', () => up.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
      up.on('error', (err: NodeJS.ErrnoException) => {
        p.release();
        if (tooLarge) return;
        // err.message や err のオブジェクトは出さない（ヘッダにトークンが入っているため）
        const reason = typeof err.code === 'string' ? err.code : 'UPSTREAM_ERROR';
        if (!res.headersSent) sendError(res, 502, 'upstream error');
        else res.destroy();
        emit({ type: 'error', route: d.route, status: 502, reason });
      });
      // クライアントが先に切れたら上流も切る
      res.on('close', () => {
        if (!res.writableFinished) up.destroy();
      });

      if (!hasBody) {
        up.end();
        return;
      }
      let received = 0;
      req.on('data', (chunk: Buffer) => {
        received += chunk.length;
        if (received > maxBody && !tooLarge) {
          tooLarge = true;
          p.release();
          req.unpipe(up);
          up.destroy();
          sendError(res, 413, 'request body too large', true);
          emit({ type: 'rejected', route: d.route, status: 413, reason: 'body too large' });
        }
      });
      req.on('error', () => up.destroy());
      req.pipe(up);
    };

    // 7. レート制限（バケット単位 + グローバル）。クライアントが切れたら待ち行列から外す。
    const ac = new AbortController();
    let permit: Permit | null = null;
    res.on('close', () => {
      if (!res.writableFinished) ac.abort();
      permit?.release();
    });
    tenant.limiter
      .acquire({ routeId: d.route, major: majorKey(parsed.segments), exempt: d.auth === 'none' }, ac.signal)
      .then((lim) => {
        if (!lim.ok) {
          if (lim.kind === 'aborted') {
            emit({ type: 'rejected', route: d.route, status: 499, reason: 'client aborted' });
          } else if (lim.kind === 'budget') {
            // 無効リクエストの予算切れ。Cloudflare BAN を避けるため遮断する
            sendJson(res, 503, { message: '[secretless-proxy] invalid request budget exhausted', code: 0 }, hasBody, {
              'retry-after': String(Math.max(1, Math.ceil(lim.retryAfterMs / 1000))),
            });
            emit({ type: 'limited', route: d.route, status: 503, reason: 'invalid request budget' });
          } else {
            sendRateLimited(res, lim.retryAfterMs, lim.global, hasBody);
            emit({ type: 'limited', route: d.route, status: 429, reason: lim.global ? 'global' : 'bucket' });
          }
          return;
        }
        permit = lim.permit;
        forward(lim.permit);
      });

  };
}
