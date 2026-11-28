// 上流（Discord Gateway）との1本の接続とセッションを管理する。v0.1 は単一シャード。
// - トークンを扱うのは #authFrame の1か所だけ（IDENTIFY / RESUME の組み立て）。
// - セッションの session_id と seq は Discord の値をそのまま使う。書き換えるのは READY の resume_gateway_url だけ。
// - 受信した dispatch は ReplayBuffer に生文字列のまま保存し、ハンドラへ渡す。
// - 圧縮なし・JSON 固定。

import WebSocket from 'ws';
import { ReplayBuffer } from './buffer.ts';
import { Op, parseFrame, classifyUpstreamClose, type Frame } from './protocol.ts';
import type { IdentifyBudget } from './identify-budget.ts';

export interface GatewayLog { component: string; event: string; [k: string]: string | number | boolean | undefined }

export interface IdentifyData {
  intents: number;
  properties: { os: string; browser: string; device: string };
  large_threshold?: number | undefined;
  presence?: unknown;
}

export interface UpstreamHandlers {
  /** 下流へ配送すべき dispatch（バッファ済み） */
  onFrame(s: number, raw: string): void;
  onReady(): void;
  /** セッションが失われた。下流は再 IDENTIFY が必要 */
  onSessionLost(reason: string): void;
  /** 再試行しても直らない（トークン失効、intents 不正など） */
  onFatal(code: number): void;
  onBudgetExhausted(retryAfterMs: number): void;
}

export interface UpstreamConfig {
  getGatewayUrl(): Promise<string>;
  getToken(): string | null;
  budget: IdentifyBudget;
  /** READY の resume_gateway_url をこの値に書き換える（ブローカー自身の公開URL） */
  publicUrl: string;
  maxBufferBytes: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  maxResumeAttempts: number;
  invalidSessionDelayMs(): number;
  connectTimeoutMs: number;
  log(e: GatewayLog): void;
}

export type UpstreamState = 'idle' | 'connecting' | 'identifying' | 'ready' | 'reconnecting' | 'backoff' | 'closed' | 'fatal';

export class Upstream {
  readonly buffer: ReplayBuffer;
  readonly #cfg: UpstreamConfig;
  readonly #h: UpstreamHandlers;
  #state: UpstreamState = 'idle';
  #ws: WebSocket | null = null;
  #gen = 0;
  #sessionId: string | null = null;
  #resumeUrl: string | null = null;
  #seq: number | null = null;
  #identify: IdentifyData | null = null;
  #intents = -1;
  #hbFirst: NodeJS.Timeout | null = null;
  #hbTimer: NodeJS.Timeout | null = null;
  #acked = true;
  #attempts = 0;
  #reconnectTimer: NodeJS.Timeout | null = null;
  #identifyTimer: NodeJS.Timeout | null = null;
  #identifyAt = 0;
  #pendingDelay: number | null = null;

  constructor(cfg: UpstreamConfig, handlers: UpstreamHandlers) {
    this.#cfg = cfg;
    this.#h = handlers;
    this.buffer = new ReplayBuffer(cfg.maxBufferBytes);
  }

  get state(): UpstreamState { return this.#state; }
  get sessionId(): string | null { return this.#sessionId; }
  get intents(): number { return this.#intents; }
  get seq(): number | null { return this.#seq; }

  /** 新しいセッションを開始する（IDENTIFY 1回分を消費）。予算切れなら false。 */
  start(identify: IdentifyData): boolean {
    this.#identify = identify;
    this.#intents = identify.intents;
    if (!this.#reserve()) return false;
    void this.#connect('identify');
    return true;
  }

  /** 下流からの op:3 / op:8 を上流へ転送する（検証済みの d を渡すこと） */
  forward(op: number, d: unknown): boolean {
    if (this.#state !== 'ready' || !this.#ws || this.#ws.readyState !== WebSocket.OPEN) return false;
    this.#ws.send(JSON.stringify({ op, d }));
    return true;
  }

  /** 以後コールバックは呼ばれない。1000 で閉じるので Discord 側のセッションは無効になる。 */
  close(code = 1000): void {
    this.#state = 'closed';
    this.#teardown(code);
  }

  // ---- 接続 ----

  #reserve(): boolean {
    const r = this.#cfg.budget.reserve();
    if (!r.ok) {
      this.#state = 'closed';
      this.#cfg.log({ component: 'upstream', event: 'budget-exhausted', retryAfterMs: r.retryAfterMs });
      this.#h.onBudgetExhausted(r.retryAfterMs);
      return false;
    }
    this.#identifyAt = Date.now() + r.waitMs;
    return true;
  }

  async #connect(mode: 'identify' | 'resume'): Promise<void> {
    if (this.#state === 'closed' || this.#state === 'fatal') return;
    const gen = ++this.#gen;
    this.#setState(mode === 'identify' ? 'connecting' : 'reconnecting');
    let base: string | null = null;
    try {
      base = mode === 'resume' && this.#resumeUrl ? this.#resumeUrl : await this.#cfg.getGatewayUrl();
    } catch { /* 下で再試行 */ }
    if (gen !== this.#gen) return;
    if (!base) { this.#scheduleReconnect(mode); return; }

    const url = `${base}${base.includes('?') ? '&' : '?'}v=10&encoding=json`;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024, handshakeTimeout: this.#cfg.connectTimeoutMs });
    } catch { this.#scheduleReconnect(mode); return; }
    this.#ws = ws;
    ws.on('message', (data, isBinary) => {
      if (gen !== this.#gen) return;
      if (isBinary) { this.#drop(4000); return; } // 圧縮を要求していないので来ないはず
      this.#onMessage(gen, mode, data.toString());
    });
    ws.on('close', (code) => this.#onClose(gen, code));
    ws.on('error', () => { /* close が続く。エラー内容（URL等）はログに出さない */ });
  }

  #scheduleReconnect(mode: 'identify' | 'resume'): void {
    if (mode === 'resume' && this.#attempts >= this.#cfg.maxResumeAttempts) { this.#sessionLost('resume failed'); return; }
    const jitter = 0.5 + Math.random() * 0.5;
    const delay = this.#pendingDelay ?? Math.min(this.#cfg.backoffMaxMs, this.#cfg.backoffBaseMs * 2 ** this.#attempts) * jitter;
    this.#pendingDelay = null;
    this.#attempts++;
    this.#setState('backoff');
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      if (mode === 'identify' && !this.#reserve()) return;
      void this.#connect(mode);
    }, delay);
  }

  #onClose(gen: number, code: number): void {
    if (gen !== this.#gen) return;
    this.#clearSocketTimers();
    this.#ws = null;
    if (this.#state === 'closed' || this.#state === 'fatal' || this.#state === 'idle') return;
    this.#cfg.log({ component: 'upstream', event: 'close', code });
    const action = classifyUpstreamClose(code);
    if (action === 'fatal') { this.#state = 'fatal'; this.#h.onFatal(code); return; }
    if (this.#sessionId) {
      if (action === 'new-session') { this.#sessionLost(`closed ${code}`); return; }
      this.#scheduleReconnect('resume');
    } else {
      this.#scheduleReconnect('identify'); // READY 前に切れた。IDENTIFY をやり直す
    }
  }

  // ---- メッセージ ----

  #onMessage(gen: number, mode: 'identify' | 'resume', raw: string): void {
    const f = parseFrame(raw);
    if (!f) return;
    switch (f.op) {
      case Op.Hello: {
        const interval = (f.d as { heartbeat_interval?: unknown } | null)?.heartbeat_interval;
        if (typeof interval !== 'number' || interval < 1) { this.#drop(4000); return; }
        this.#startHeartbeat(gen, interval);
        if (mode === 'identify') {
          this.#identifyTimer = setTimeout(() => { if (gen === this.#gen) this.#authFrame('identify'); }, Math.max(0, this.#identifyAt - Date.now()));
        } else {
          this.#authFrame('resume');
        }
        break;
      }
      case Op.HeartbeatAck: this.#acked = true; break;
      case Op.Heartbeat: this.#sendHeartbeat(); break;
      case Op.Reconnect: this.#drop(4000); break; // 1000/1001 で閉じるとセッションが無効になる
      case Op.InvalidSession:
        if (f.d === true && this.#sessionId) { this.#pendingDelay = this.#cfg.invalidSessionDelayMs(); this.#drop(4000); }
        else this.#sessionLost('invalid session');
        break;
      case Op.Dispatch: this.#onDispatch(f, raw); break;
    }
  }

  #onDispatch(f: Frame, raw: string): void {
    if (typeof f.s === 'number') this.#seq = f.s;

    if (f.t === 'READY') {
      const d = f.d as Record<string, unknown> | null;
      if (!d || typeof d['session_id'] !== 'string' || typeof f.s !== 'number') { this.#drop(4000); return; }
      this.#sessionId = d['session_id'];
      this.#resumeUrl = typeof d['resume_gateway_url'] === 'string' ? d['resume_gateway_url'] : null;
      // 書き換えるのはここだけ。discord.js が再接続時に Discord へ直接つなぎに行かないようにする
      const out = JSON.stringify({ ...f, d: { ...d, resume_gateway_url: this.#cfg.publicUrl } });
      this.#attempts = 0;
      this.#setState('ready');
      this.buffer.push(f.s, out);
      this.#h.onFrame(f.s, out);
      this.#h.onReady();
      return;
    }
    if (f.t === 'RESUMED') {
      // ブローカー↔Discord 間の話なので、下流へは流さない
      this.#attempts = 0;
      this.#setState('ready');
      return;
    }
    if (typeof f.s !== 'number') return;
    this.buffer.push(f.s, raw);
    this.#h.onFrame(f.s, raw);
  }

  /** トークンを扱う唯一の場所。IDENTIFY / RESUME を組み立てて送る。 */
  #authFrame(kind: 'identify' | 'resume'): void {
    const ws = this.#ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const token = this.#cfg.getToken();
    if (!token) { this.#fatal(4004, 'token unavailable'); return; }
    let frame: unknown;
    if (kind === 'identify') {
      const id = this.#identify!;
      frame = {
        op: Op.Identify,
        d: {
          token,
          intents: id.intents,
          properties: id.properties,
          compress: false,
          shard: [0, 1],
          ...(id.large_threshold !== undefined ? { large_threshold: id.large_threshold } : {}),
          ...(id.presence !== undefined ? { presence: id.presence } : {}),
        },
      };
      this.#setState('identifying');
      this.#cfg.log({ component: 'upstream', event: 'identify' });
    } else {
      frame = { op: Op.Resume, d: { token, session_id: this.#sessionId, seq: this.#seq } };
      this.#cfg.log({ component: 'upstream', event: 'resume', seq: this.#seq ?? undefined });
    }
    ws.send(JSON.stringify(frame));
  }

  // ---- ハートビート ----

  #startHeartbeat(gen: number, ms: number): void {
    this.#clearSocketTimers();
    this.#acked = true;
    const beat = () => {
      if (gen !== this.#gen) return;
      if (!this.#acked) { // ゾンビ接続。閉じて RESUME に落とす
        this.#cfg.log({ component: 'upstream', event: 'zombie' });
        this.#ws?.terminate();
        return;
      }
      this.#acked = false;
      this.#sendHeartbeat();
    };
    this.#hbFirst = setTimeout(() => {
      this.#hbFirst = null;
      beat();
      this.#hbTimer = setInterval(beat, ms);
    }, Math.floor(ms * Math.random()));
  }

  #sendHeartbeat(): void {
    if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(JSON.stringify({ op: Op.Heartbeat, d: this.#seq }));
  }

  // ---- 内部状態 ----

  #sessionLost(reason: string): void {
    this.#teardown(1000);
    this.#sessionId = null;
    this.#resumeUrl = null;
    this.#seq = null;
    this.buffer.clear();
    this.#state = 'idle';
    this.#cfg.log({ component: 'upstream', event: 'session-lost', reason });
    this.#h.onSessionLost(reason);
  }

  #fatal(code: number, reason: string): void {
    this.#teardown(1000);
    this.#state = 'fatal';
    this.#cfg.log({ component: 'upstream', event: 'fatal', code, reason });
    this.#h.onFatal(code);
  }

  /** 以後その接続のイベントを無視し、タイマーとソケットを片付ける */
  #teardown(code: number): void {
    this.#gen++;
    this.#clearSocketTimers();
    if (this.#reconnectTimer) { clearTimeout(this.#reconnectTimer); this.#reconnectTimer = null; }
    const ws = this.#ws;
    this.#ws = null;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      try { ws.close(code); } catch { ws.terminate(); }
      const t = setTimeout(() => ws.terminate(), 1000);
      t.unref();
    }
  }

  #drop(code: number): void {
    const ws = this.#ws;
    if (!ws) return;
    try { ws.close(code); } catch { ws.terminate(); }
    const t = setTimeout(() => ws.terminate(), 1000);
    t.unref();
  }

  #clearSocketTimers(): void {
    if (this.#hbFirst) { clearTimeout(this.#hbFirst); this.#hbFirst = null; }
    if (this.#hbTimer) { clearInterval(this.#hbTimer); this.#hbTimer = null; }
    if (this.#identifyTimer) { clearTimeout(this.#identifyTimer); this.#identifyTimer = null; }
  }

  #setState(s: UpstreamState): void {
    if (this.#state === s) return;
    this.#state = s;
    this.#cfg.log({ component: 'upstream', event: 'state', state: s });
  }
}
