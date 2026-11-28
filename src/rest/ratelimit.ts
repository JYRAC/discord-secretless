// REST レートリミッタ（依存ゼロ）。
//  - バケット単位: キーは「bucket hash + major parameter」。バケット未学習のルートは 1 本ずつ直列化して学習する。
//  - グローバル: スライディングウィンドウ（既定 45 req/s。Discord の 50 に余裕を持たせる）。auth 'none' は対象外。
//  - 待ち時間が maxQueueWaitMs を超える場合は保留せず拒否する（呼び出し側が 429 を返す）。
//  - 無効リクエスト（401/403/429(shared以外)）を 10 分窓で数え、閾値で警告・遮断する（Cloudflare BAN 対策）。
// 上流の 429 は状態に反映するだけで、ここでは再試行しない。

import { createHash } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

export interface LimiterOptions {
  globalPerSecond?: number;   // 既定 45
  globalWindowMs?: number;    // 既定 1000（テスト用に変更可）
  maxQueueWaitMs?: number;    // 既定 10_000
  invalidWarnAt?: number;     // 既定 5000
  invalidBlockAt?: number;    // 既定 9000
  invalidWindowMs?: number;   // 既定 600_000
  maxTrackedKeys?: number;    // 既定 10_000（状態のメモリ上限）
  onAlert?: (a: LimiterAlert) => void;
  now?: () => number;
  /** 共有する無効リクエスト予算（複数 Bot で 1 つ）。省略時は、このリミッタ専用のものを作る */
  invalidBudget?: InvalidRequestBudget;
}

export type LimiterAlert = { type: 'invalid-warn' | 'invalid-block' | 'invalid-recovered'; count: number };
export interface AcquireRequest { routeId: string; major: string; /** true ならグローバル制限の対象外 */ exempt: boolean }
export type AcquireResult =
  | { ok: true; permit: Permit }
  | { ok: false; kind: 'ratelimit' | 'budget' | 'aborted'; retryAfterMs: number; global: boolean };
export interface Permit { release(res?: { status: number; headers: IncomingHttpHeaders }): void }

/** major parameter を決める。トークン値は状態キーにそのまま使わずハッシュ化する。 */
export function majorKey(segments: readonly string[]): string {
  const [a, id, tok] = segments;
  if ((a === 'channels' || a === 'guilds') && id) return `${a}/${id}`;
  if ((a === 'webhooks' || a === 'interactions') && id) {
    const t = tok ? createHash('sha256').update(tok).digest('hex').slice(0, 16) : '';
    return `${a}/${id}/${t}`;
  }
  return '-';
}

const NONE = ''; // このルートはレート制限ヘッダを返さない（直列化しない）
const OVERFLOW = '__overflow__';

interface Waiter {
  req: AcquireRequest;
  bucket: Bucket;
  resolve: (r: AcquireResult) => void;
  timer: NodeJS.Timeout;
  detach: () => void;
}

class Bucket {
  readonly key: string;
  limit: number | null = null;
  remaining = 0;
  resetAt = 0;
  inflight = 0;
  waiters: Waiter[] = [];
  timer: NodeJS.Timeout | null = null;
  constructor(key: string) { this.key = key; }
}

class WindowCounter {
  #b = new Map<number, number>();
  readonly #window: number;
  readonly #bucketMs: number;
  constructor(windowMs: number) { this.#window = windowMs; this.#bucketMs = Math.max(1, Math.floor(windowMs / 60)); }
  add(now: number): void { const k = Math.floor(now / this.#bucketMs); this.#b.set(k, (this.#b.get(k) ?? 0) + 1); }
  total(now: number): number {
    let sum = 0;
    for (const [k, n] of this.#b) {
      if ((k + 1) * this.#bucketMs + this.#window <= now) this.#b.delete(k);
      else sum += n;
    }
    return sum;
  }
  nextExpiryMs(now: number): number {
    let oldest = Infinity;
    for (const k of this.#b.keys()) oldest = Math.min(oldest, k);
    return oldest === Infinity ? 1000 : Math.max(1, (oldest + 1) * this.#bucketMs + this.#window - now);
  }
}


export interface InvalidBudgetOptions {
  warnAt?: number;     // 既定 5000
  blockAt?: number;    // 既定 9000
  windowMs?: number;   // 既定 600_000
  onAlert?: (a: LimiterAlert) => void;
  now?: () => number;
}

/**
 * 無効リクエスト（401/403/429(shared以外)）の予算。Cloudflare の BAN は「IP 単位で 10 分に 10,000 回」なので、
 * 同じ IP から出る全ての Bot で 1 つを共有する（1 つの Bot の暴走が、同じ IP の他の Bot を巻き込むため）。
 */
export class InvalidRequestBudget {
  readonly #counter: WindowCounter;
  readonly #warnAt: number;
  readonly #blockAt: number;
  readonly #onAlert: ((a: LimiterAlert) => void) | undefined;
  readonly #now: () => number;
  #warned = false;
  #blocked = false;

  constructor(o: InvalidBudgetOptions = {}) {
    this.#warnAt = o.warnAt ?? 5000;
    this.#blockAt = o.blockAt ?? 9000;
    this.#counter = new WindowCounter(o.windowMs ?? 600_000);
    this.#onAlert = o.onAlert;
    this.#now = o.now ?? Date.now;
  }

  get count(): number { return this.#counter.total(this.#now()); }

  record(status: number, scope: string): void {
    if (status === 401 || status === 403 || (status === 429 && scope !== 'shared')) {
      this.#counter.add(this.#now());
      this.check();
    }
  }

  /** 遮断中なら、解除までの ms を返す（0 なら通常） */
  check(): number {
    const now = this.#now();
    const total = this.#counter.total(now);
    if (total >= this.#warnAt && !this.#warned) { this.#warned = true; this.#onAlert?.({ type: 'invalid-warn', count: total }); }
    if (total >= this.#blockAt && !this.#blocked) { this.#blocked = true; this.#onAlert?.({ type: 'invalid-block', count: total }); }
    if (this.#blocked && total < this.#blockAt) { this.#blocked = false; this.#onAlert?.({ type: 'invalid-recovered', count: total }); }
    if (this.#warned && total < this.#warnAt) this.#warned = false;
    return this.#blocked ? this.#counter.nextExpiryMs(now) : 0;
  }
}

const num = (v: string | string[] | undefined): number => (typeof v === 'string' && v !== '' ? Number(v) : NaN);
const str = (v: string | string[] | undefined): string => (typeof v === 'string' ? v : '');

export class RateLimiter {
  readonly #now: () => number;
  readonly #o: Required<Omit<LimiterOptions, 'onAlert' | 'now' | 'invalidBudget' | 'invalidWarnAt' | 'invalidBlockAt' | 'invalidWindowMs'>>;
  readonly #routes = new Map<string, string>();
  readonly #buckets = new Map<string, Bucket>();
  readonly #invalid: InvalidRequestBudget;
  #globalHits: number[] = [];
  #globalBlockedUntil = 0;

  constructor(opts: LimiterOptions = {}) {
    this.#now = opts.now ?? Date.now;
    this.#o = {
      globalPerSecond: opts.globalPerSecond ?? 45,
      globalWindowMs: opts.globalWindowMs ?? 1000,
      maxQueueWaitMs: opts.maxQueueWaitMs ?? 10_000,
      maxTrackedKeys: opts.maxTrackedKeys ?? 10_000,
    };
    this.#invalid = opts.invalidBudget ?? new InvalidRequestBudget({
      warnAt: opts.invalidWarnAt ?? 5000, blockAt: opts.invalidBlockAt ?? 9000, windowMs: opts.invalidWindowMs ?? 600_000,
      ...(opts.onAlert ? { onAlert: opts.onAlert } : {}), now: this.#now,
    });
  }

  stats(): { buckets: number; routes: number; invalid: number } {
    return { buckets: this.#buckets.size, routes: this.#routes.size, invalid: this.#invalid.count };
  }

  acquire(req: AcquireRequest, signal?: AbortSignal): Promise<AcquireResult> {
    const now = this.#now();
    const reject = (kind: 'ratelimit' | 'budget' | 'aborted', retryAfterMs: number, global: boolean) =>
      Promise.resolve<AcquireResult>({ ok: false, kind, retryAfterMs, global });

    const budget = this.#invalid.check();
    if (budget > 0) return reject('budget', budget, false);
    if (signal?.aborted) return reject('aborted', 0, false);

    if (!req.exempt) {
      const gw = this.#globalWait(now);
      if (gw > this.#o.maxQueueWaitMs) return reject('ratelimit', gw, true);
    }

    const hash = this.#routes.get(req.routeId);
    const key = hash === NONE ? `~${req.routeId}:${req.major}` : hash ? `${hash}:${req.major}` : `?${req.routeId}:${req.major}`;
    const b = this.#bucket(key, hash === NONE, now);

    // 既知のバケットが枯渇していて、リセットまで長い場合は保留しない
    if (b.limit !== null && b.remaining - b.inflight <= 0 && b.resetAt > now && b.resetAt - now > this.#o.maxQueueWaitMs) {
      return reject('ratelimit', b.resetAt - now, false);
    }

    return new Promise<AcquireResult>((resolve) => {
      const w: Waiter = {
        req, bucket: b, resolve,
        timer: setTimeout(() => this.#expire(w), this.#o.maxQueueWaitMs),
        detach: () => signal?.removeEventListener('abort', onAbort),
      };
      const onAbort = () => {
        const i = w.bucket.waiters.indexOf(w);
        if (i >= 0) w.bucket.waiters.splice(i, 1);
        clearTimeout(w.timer);
        resolve({ ok: false, kind: 'aborted', retryAfterMs: 0, global: false });
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      b.waiters.push(w);
      this.#dispatch(b);
    });
  }

  // ---- 内部 ----

  #bucket(key: string, passthrough: boolean, now: number): Bucket {
    let b = this.#buckets.get(key);
    if (b) return b;
    if (this.#buckets.size >= this.#o.maxTrackedKeys) this.#prune(now);
    if (this.#buckets.size >= this.#o.maxTrackedKeys) {
      key = OVERFLOW;
      b = this.#buckets.get(key);
      if (b) return b;
    }
    b = new Bucket(key);
    if (passthrough) { b.limit = Infinity; b.remaining = Infinity; }
    this.#buckets.set(key, b);
    return b;
  }

  #prune(now: number): void {
    for (const [k, b] of this.#buckets) {
      if (b.inflight === 0 && b.waiters.length === 0 && !b.timer && (b.resetAt === 0 || b.resetAt < now)) this.#buckets.delete(k);
    }
  }

  #setRoute(routeId: string, hash: string): void {
    if (this.#routes.size >= this.#o.maxTrackedKeys) this.#routes.clear(); // 再学習すればよい
    this.#routes.set(routeId, hash);
  }

  #globalWait(now: number): number {
    if (now < this.#globalBlockedUntil) return this.#globalBlockedUntil - now;
    const w = this.#o.globalWindowMs;
    while (this.#globalHits.length && this.#globalHits[0]! <= now - w) this.#globalHits.shift();
    if (this.#globalHits.length < this.#o.globalPerSecond) return 0;
    return this.#globalHits[0]! + w - now;
  }

  #expire(w: Waiter): void {
    const b = w.bucket;
    const i = b.waiters.indexOf(w);
    if (i < 0) return;
    b.waiters.splice(i, 1);
    w.detach();
    const now = this.#now();
    const gw = w.req.exempt ? 0 : this.#globalWait(now);
    const retry = gw > 0 ? gw : b.resetAt > now ? b.resetAt - now : 1000;
    w.resolve({ ok: false, kind: 'ratelimit', retryAfterMs: retry, global: gw > 0 });
  }

  #dispatch(b: Bucket): void {
    if (b.timer) { clearTimeout(b.timer); b.timer = null; }
    const now = this.#now();
    if (b.limit !== null && b.resetAt !== 0 && now >= b.resetAt) { b.remaining = b.limit; b.resetAt = 0; }

    let wake = 0;
    while (b.waiters.length) {
      const w = b.waiters[0]!;
      const known = b.limit !== null;
      const avail = known ? b.remaining - b.inflight : b.inflight === 0 ? 1 : 0;
      if (avail <= 0) { wake = known && b.resetAt ? Math.max(1, b.resetAt - now) : 0; break; }
      if (!w.req.exempt) {
        const gw = this.#globalWait(now);
        if (gw > 0) { wake = gw; break; }
        this.#globalHits.push(now);
      }
      b.waiters.shift();
      clearTimeout(w.timer);
      w.detach();
      b.inflight++;
      w.resolve({ ok: true, permit: this.#permit(b, w.req) });
    }
    if (b.waiters.length && wake > 0) {
      b.timer = setTimeout(() => this.#dispatch(b), wake);
    }
  }

  #permit(b: Bucket, req: AcquireRequest): Permit {
    let done = false;
    return {
      release: (res) => {
        if (done) return;
        done = true;
        const now = this.#now();
        b.inflight = Math.max(0, b.inflight - 1);
        let target = b;
        if (res) {
          this.#invalid.record(res.status, str(res.headers['x-ratelimit-scope']));
          target = this.#learn(b, req, res, now);
        }
        this.#dispatch(target);
        if (target !== b && this.#buckets.get(b.key) === b) this.#dispatch(b);
      },
    };
  }

  #learn(b: Bucket, req: AcquireRequest, res: { status: number; headers: IncomingHttpHeaders }, now: number): Bucket {
    const h = res.headers;
    const hash = str(h['x-ratelimit-bucket']);

    if (res.status === 429) {
      const retry = (num(h['retry-after']) || 1) * 1000;
      if (str(h['x-ratelimit-global']) === 'true' || str(h['x-ratelimit-scope']) === 'global') {
        this.#globalBlockedUntil = Math.max(this.#globalBlockedUntil, now + retry);
        return b;
      }
      if (b.limit === null) b.limit = 1;
      b.remaining = 0;
      b.resetAt = now + retry;
      return b;
    }

    if (!hash) {
      // ヘッダが無いルートは、直列化を止める（学習できないものを永久に1本ずつにしない）
      if (b.limit === null && !this.#routes.has(req.routeId)) this.#setRoute(req.routeId, NONE);
      return b;
    }

    this.#setRoute(req.routeId, hash);
    let target = b;
    const key = `${hash}:${req.major}`;
    if (b.key !== key) {
      target = this.#bucket(key, false, now);
      if (target !== b) {
        for (const w of b.waiters) w.bucket = target;
        target.waiters.push(...b.waiters);
        b.waiters = [];
        if (b.inflight === 0 && !b.timer) this.#buckets.delete(b.key);
      }
    }

    const limit = num(h['x-ratelimit-limit']);
    const remaining = num(h['x-ratelimit-remaining']);
    const resetAfter = num(h['x-ratelimit-reset-after']);
    if (Number.isFinite(limit)) target.limit = limit;
    if (target.limit !== null && Number.isFinite(remaining) && Number.isFinite(resetAfter)) {
      const resetAt = now + resetAfter * 1000;
      if (resetAt > target.resetAt + 250) { target.remaining = remaining; target.resetAt = resetAt; }
      else target.remaining = Math.min(target.remaining, remaining); // 応答の順序入れ替わりに備え、小さい方を採用
    }
    return target;
  }
}
