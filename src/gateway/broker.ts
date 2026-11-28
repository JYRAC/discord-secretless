// 偽 Gateway（下流）+ 上流セッションの橋渡し。
// ワーカー（discord.js 等）は Discord と同じプロトコルでここに接続する。トークンは持たない。
//  - 下流の IDENTIFY はここで検証して消費する（上流へは転送しない。上流の IDENTIFY はブローカーが組み立てる）
//  - 下流が切れても、上流は graceMs の間保持してイベントをバッファする。RESUME で欠落なく復帰できる
//  - 上流セッションが若く、全イベントがバッファに残っていれば、新しい IDENTIFY にも再送で応える（IDENTIFY を消費しない）
//  - 下流から上流へ転送するのは op:3（presence）と op:8（guild members）だけ。内容は検証して組み直す

import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import WebSocket, { WebSocketServer } from 'ws';
import { Op, parseFrame, type Frame } from './protocol.ts';
import { Upstream, type UpstreamConfig, type GatewayLog } from './upstream.ts';
import { validateIdentify, validatePresence, validateRequestMembers } from './validate.ts';

export interface BrokerOptions {
  upstream: Omit<UpstreamConfig, 'publicUrl' | 'maxBufferBytes' | 'log'>;
  /** READY の resume_gateway_url に入れる、ブローカー自身の URL（例: ws://127.0.0.1:3000） */
  publicUrl: string;
  /** ワーカーに許す intents の上限マスク */
  allowedIntents: number;
  /** 下流が切れてから上流を捨てるまでの猶予。既定 90s */
  graceMs: number;
  heartbeatIntervalMs: number;
  /** この時間ハートビートが来なければ下流を切る */
  heartbeatTimeoutMs: number;
  identifyTimeoutMs: number;
  maxBufferBytes: number;
  /** 下流の送信待ちがこれを超えたら遅いワーカーとして切る */
  maxBufferedAmount: number;
  /** 下流から受け付ける 1 フレームの最大バイト数 */
  maxPayload: number;
  /** 下流から上流へ転送する op の上限（Discord は 120/60s） */
  forwardRate: { max: number; windowMs: number };
  /** 予算切れ等で拒否するとき、閉じるまでの待ち（ワーカーの再接続ループを緩める） */
  rejectDelayMs: number;
  log(e: GatewayLog): void;
}

interface Conn {
  ws: WebSocket;
  phase: 'new' | 'attached';
  live: boolean;
  hbTimer: NodeJS.Timeout | null;
  identifyTimer: NodeJS.Timeout | null;
  forwardTimes: number[];
}

export class GatewayBroker {
  readonly #o: BrokerOptions;
  readonly #wss: WebSocketServer;
  #upstream: Upstream | null = null;
  #attached: Conn | null = null;
  readonly #conns = new Set<Conn>();
  #graceTimer: NodeJS.Timeout | null = null;
  #closed = false;

  constructor(options: BrokerOptions) {
    this.#o = options;
    this.#wss = new WebSocketServer({ noServer: true, maxPayload: options.maxPayload, perMessageDeflate: false });
  }

  info(): { upstream: string; sessionId: string | null; attached: boolean; bufferBytes: number } {
    const u = this.#upstream;
    return { upstream: u?.state ?? 'none', sessionId: u?.sessionId ?? null, attached: this.#attached !== null, bufferBytes: u?.buffer.bytes ?? 0 };
  }

  /** http.Server の 'upgrade' から呼ぶ。圧縮・ETF・v10 以外は拒否する。 */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (this.#closed || !isAcceptableUpgrade(req)) { rejectUpgrade(socket); return; }
    this.#wss.handleUpgrade(req, socket, head, (ws) => this.#register(ws, true));
  }

  /**
   * 複数 Bot のとき、GatewayRouter が資格情報から Bot を特定したあとに、接続を引き渡す。
   * HELLO は送信済みで、firstFrame（IDENTIFY か RESUME）はここで処理する。
   */
  adopt(ws: WebSocket, firstFrame: string): void {
    if (this.#closed) { ws.close(1001, 'shutting down'); return; }
    const c = this.#register(ws, false);
    this.#onMessage(c, firstFrame, false);
  }

  /** 運用・テスト用: 下流の接続だけを切る（上流セッションは猶予の間保持される）。 */
  disconnectDownstream(code = 4000, reason = 'disconnected by operator'): boolean {
    const c = this.#attached;
    if (!c) return false;
    this.#closeConn(c, code, reason);
    return true;
  }

  /**
   * 上流セッションを捨て、下流には再 IDENTIFY を促す（4007）。トークンのローテーション後などに使う。
   * 次の IDENTIFY で新しいセッションが作られ、IDENTIFY を 1 回消費する。
   */
  reset(reason: string): void {
    const c = this.#attached;
    this.#dropUpstream(reason);
    if (c) this.#closeConn(c, 4007, `reset: ${reason}`.slice(0, 100));
  }

  close(): void {
    this.#closed = true;
    if (this.#graceTimer) clearTimeout(this.#graceTimer);
    this.#upstream?.close(1000);
    this.#upstream = null;
    for (const c of this.#conns) this.#closeConn(c, 1001, 'shutting down');
    this.#wss.close();
  }

  // ---- 下流の接続 ----

  #register(ws: WebSocket, sendHello: boolean): Conn {
    const c: Conn = { ws, phase: 'new', live: false, hbTimer: null, identifyTimer: null, forwardTimes: [] };
    this.#conns.add(c);
    if (sendHello) ws.send(JSON.stringify({ op: Op.Hello, d: { heartbeat_interval: this.#o.heartbeatIntervalMs } }));
    c.identifyTimer = setTimeout(() => this.#closeConn(c, 4003, 'identify timeout'), this.#o.identifyTimeoutMs);
    this.#armHeartbeatWatch(c);
    ws.on('message', (data, isBinary) => this.#onMessage(c, data.toString(), isBinary));
    ws.on('close', () => this.#onConnClose(c));
    ws.on('error', () => {});
    return c;
  }

  #onMessage(c: Conn, text: string, isBinary: boolean): void {
    if (isBinary) { this.#closeConn(c, 4002, 'binary frames not supported'); return; }
    const f = parseFrame(text);
    if (!f) { this.#closeConn(c, 4002, 'decode error'); return; }
    switch (f.op) {
      case Op.Heartbeat:
        c.ws.send('{"op":11}');
        this.#armHeartbeatWatch(c);
        return;
      case Op.Identify:
        if (c.phase === 'attached') this.#closeConn(c, 4005, 'already authenticated');
        else this.#identify(c, f.d);
        return;
      case Op.Resume:
        if (c.phase === 'attached') this.#closeConn(c, 4005, 'already authenticated');
        else this.#resume(c, f.d);
        return;
      case Op.PresenceUpdate:
      case Op.RequestGuildMembers:
        if (c.phase !== 'attached') this.#closeConn(c, 4003, 'not authenticated');
        else this.#forward(c, f);
        return;
      default:
        this.#closeConn(c, 4001, 'unknown opcode');
    }
  }

  #identify(c: Conn, d: unknown): void {
    const v = validateIdentify(d, this.#o.allowedIntents);
    if (!v.ok) { this.#closeConn(c, v.code, v.reason); return; }
    if (this.#o.upstream.getToken() === null) { this.#rejectLater(c, 1013, 'token unavailable'); return; }
    if (c.identifyTimer) { clearTimeout(c.identifyTimer); c.identifyTimer = null; }

    // 新しい IDENTIFY には、必ず新しい上流セッションで応える。
    // （既存セッションの過去イベントを再送すると、再起動したワーカーが処理済みのイベントを二重に処理してしまう。
    //   本物の Discord も、新しい IDENTIFY には現在の状態（GUILD_CREATE）しか送らない）
    this.#takeover(c);
    if (this.#upstream) this.#dropUpstream('new identify');
    const nu = this.#newUpstream();
    this.#upstream = nu;
    this.#attach(c);
    c.live = true;
    this.#o.log({ component: 'broker', event: 'identify-new' });
    nu.start(v.data); // 予算切れは onBudgetExhausted で処理される
  }

  #resume(c: Conn, d: unknown): void {
    const o = (typeof d === 'object' && d !== null ? d : {}) as Record<string, unknown>;
    const sid = o['session_id'];
    const seq = o['seq'];
    const up = this.#upstream;
    const usable = up !== null && typeof sid === 'string' && typeof seq === 'number'
      && typeof o['token'] === 'string' && up.sessionId === sid && up.buffer.canServe(seq)
      && (up.state === 'ready' || up.state === 'reconnecting' || up.state === 'backoff');
    if (!usable || up === null || typeof seq !== 'number') {
      c.ws.send('{"op":9,"d":false}'); // ワーカーは IDENTIFY に切り替える
      this.#o.log({
        component: 'broker', event: 'resume-rejected',
        // 何が合わなかったかが分かるように（値そのものは出さない）
        hasUpstream: up !== null,
        sessionMatch: up !== null && up.sessionId === sid,
        seqType: typeof seq,
        canServe: up !== null && typeof seq === 'number' ? up.buffer.canServe(seq) : false,
        state: up?.state ?? 'none',
      });
      return;
    }
    if (c.identifyTimer) { clearTimeout(c.identifyTimer); c.identifyTimer = null; }
    this.#takeover(c);
    this.#attach(c);
    const frames = up.buffer.after(seq);
    for (const raw of frames) c.ws.send(raw);
    c.ws.send(JSON.stringify({ op: Op.Dispatch, s: up.buffer.lastSeq, t: 'RESUMED', d: {} }));
    c.live = true;
    this.#o.log({ component: 'broker', event: 'resumed', frames: frames.length });
  }

  #forward(c: Conn, f: Frame): void {
    const now = Date.now();
    const { max, windowMs } = this.#o.forwardRate;
    c.forwardTimes = c.forwardTimes.filter((t) => t > now - windowMs);
    if (c.forwardTimes.length >= max) { this.#closeConn(c, 4008, 'rate limited'); return; }
    c.forwardTimes.push(now);

    const d = f.op === Op.PresenceUpdate ? validatePresence(f.d) : validateRequestMembers(f.d);
    if (!d) { this.#o.log({ component: 'broker', event: 'forward-blocked', op: f.op }); return; }
    this.#upstream?.forward(f.op, d);
  }

  // ---- 接続の管理 ----

  #takeover(c: Conn): void {
    const old = this.#attached;
    if (old && old !== c) {
      this.#attached = null;
      this.#closeConn(old, 4000, 'replaced by another connection');
    }
  }

  #attach(c: Conn): void {
    this.#attached = c;
    c.phase = 'attached';
    if (this.#graceTimer) { clearTimeout(this.#graceTimer); this.#graceTimer = null; }
  }

  #onConnClose(c: Conn): void {
    this.#conns.delete(c);
    if (c.hbTimer) clearTimeout(c.hbTimer);
    if (c.identifyTimer) clearTimeout(c.identifyTimer);
    if (this.#attached !== c) return;
    this.#attached = null;
    if (this.#upstream && !this.#closed) {
      this.#graceTimer = setTimeout(() => {
        this.#graceTimer = null;
        if (!this.#attached) this.#dropUpstream('grace expired');
      }, this.#o.graceMs);
    }
  }

  #armHeartbeatWatch(c: Conn): void {
    if (c.hbTimer) clearTimeout(c.hbTimer);
    c.hbTimer = setTimeout(() => c.ws.terminate(), this.#o.heartbeatTimeoutMs);
  }

  #closeConn(c: Conn, code: number, reason: string): void {
    if (c.ws.readyState !== WebSocket.OPEN && c.ws.readyState !== WebSocket.CONNECTING) return;
    try { c.ws.close(code, reason.slice(0, 100)); } catch { c.ws.terminate(); }
    const t = setTimeout(() => c.ws.terminate(), 1000);
    t.unref();
  }

  #rejectLater(c: Conn, code: number, reason: string): void {
    const t = setTimeout(() => this.#closeConn(c, code, reason), this.#o.rejectDelayMs);
    t.unref();
  }

  #deliver(raw: string): void {
    const c = this.#attached;
    if (!c || !c.live) return;
    if (c.ws.bufferedAmount > this.#o.maxBufferedAmount) { this.#closeConn(c, 4000, 'slow consumer'); return; }
    c.ws.send(raw);
  }

  // ---- 上流 ----

  #newUpstream(): Upstream {
    const self: { up: Upstream | null } = { up: null };
    const guard = <A extends unknown[]>(fn: (...a: A) => void) => (...a: A) => { if (this.#upstream === self.up) fn(...a); };
    const up = new Upstream(
      { ...this.#o.upstream, publicUrl: this.#o.publicUrl, maxBufferBytes: this.#o.maxBufferBytes, log: this.#o.log },
      {
        onFrame: guard((_s: number, raw: string) => this.#deliver(raw)),
        onReady: guard(() => this.#o.log({ component: 'broker', event: 'ready' })),
        onSessionLost: guard((reason: string) => {
          this.#upstream = null;
          const c = this.#attached;
          // 4007: discord.js は再 IDENTIFY する（4009 は RESUME を試みてしまう）
          if (c) this.#closeConn(c, 4007, `session lost: ${reason}`.slice(0, 100));
        }),
        onFatal: guard((code: number) => {
          this.#upstream = null;
          this.#o.log({ component: 'broker', event: 'upstream-fatal', code });
          const c = this.#attached;
          if (c) this.#closeConn(c, code, 'upstream fatal');
        }),
        onBudgetExhausted: guard(() => {
          this.#upstream = null;
          const c = this.#attached;
          if (c) this.#rejectLater(c, 1013, 'identify budget exhausted');
        }),
      },
    );
    self.up = up;
    return up;
  }

  #dropUpstream(reason: string): void {
    if (this.#graceTimer) { clearTimeout(this.#graceTimer); this.#graceTimer = null; }
    this.#upstream?.close(1000);
    this.#upstream = null;
    this.#o.log({ component: 'broker', event: 'upstream-dropped', reason });
  }
}

/** 圧縮・ETF・v10 以外の接続は受け付けない */
export function isAcceptableUpgrade(req: IncomingMessage): boolean {
  try {
    const q = new URL(req.url ?? '/', 'http://localhost').searchParams;
    return (q.get('encoding') ?? 'json') === 'json' && !q.has('compress') && (q.get('v') ?? '10') === '10';
  } catch { return false; }
}

export function rejectUpgrade(socket: Duplex): void {
  socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  socket.destroy();
}
