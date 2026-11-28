// 複数 Bot の Gateway の入口。接続を受けて HELLO を返し、最初の IDENTIFY / RESUME の資格情報（d.token）から
// Bot を特定して、その Bot のブローカーに接続を引き渡す。資格情報が不正なら 4004（Discord の「認証失敗」と同じ。
// discord.js は致命エラーとして扱い、再接続しない）。ブローカー間で状態は共有しない（Bot ごとに別の上流セッション）。

import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import WebSocket, { WebSocketServer } from 'ws';
import { Op, parseFrame } from './protocol.ts';
import { isAcceptableUpgrade, rejectUpgrade, type GatewayBroker } from './broker.ts';
import type { GatewayLog } from './upstream.ts';

export interface GatewayRouterOptions {
  /** IDENTIFY / RESUME の d.token（資格情報）から Bot とそのブローカーを返す。不正なら null */
  resolve(credential: string): { name: string; broker: GatewayBroker } | null;
  heartbeatIntervalMs: number;
  identifyTimeoutMs: number;
  maxPayload: number;
  log(e: GatewayLog): void;
}

interface Pending { ws: WebSocket; timer: NodeJS.Timeout }

export class GatewayRouter {
  readonly #o: GatewayRouterOptions;
  readonly #wss: WebSocketServer;
  readonly #pending = new Set<Pending>();
  #closed = false;

  constructor(options: GatewayRouterOptions) {
    this.#o = options;
    this.#wss = new WebSocketServer({ noServer: true, maxPayload: options.maxPayload, perMessageDeflate: false });
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (this.#closed || !isAcceptableUpgrade(req)) { rejectUpgrade(socket); return; }
    this.#wss.handleUpgrade(req, socket, head, (ws) => this.#onConnection(ws));
  }

  close(): void {
    this.#closed = true;
    for (const p of this.#pending) { clearTimeout(p.timer); this.#closeWs(p.ws, 1001, 'shutting down'); }
    this.#pending.clear();
    this.#wss.close();
  }

  #onConnection(ws: WebSocket): void {
    ws.send(JSON.stringify({ op: Op.Hello, d: { heartbeat_interval: this.#o.heartbeatIntervalMs } }));
    const p: Pending = { ws, timer: setTimeout(() => this.#closeWs(ws, 4003, 'identify timeout'), this.#o.identifyTimeoutMs) };
    this.#pending.add(p);
    ws.on('message', (data, isBinary) => this.#onMessage(p, data.toString(), isBinary));
    ws.on('close', () => { clearTimeout(p.timer); this.#pending.delete(p); });
    ws.on('error', () => {});
  }

  #onMessage(p: Pending, text: string, isBinary: boolean): void {
    const ws = p.ws;
    if (isBinary) { this.#closeWs(ws, 4002, 'binary frames not supported'); return; }
    const f = parseFrame(text);
    if (!f) { this.#closeWs(ws, 4002, 'decode error'); return; }
    if (f.op === Op.Heartbeat) { ws.send('{"op":11}'); return; }
    if (f.op !== Op.Identify && f.op !== Op.Resume) { this.#closeWs(ws, 4003, 'not authenticated'); return; }

    const d = f.d as { token?: unknown } | null;
    const credential = d && typeof d === 'object' && typeof d.token === 'string' ? d.token : null;
    const target = credential !== null ? this.#o.resolve(credential) : null;
    if (!target) {
      // 資格情報の内容はログに出さない
      this.#o.log({ component: 'router', event: 'auth-failed', op: f.op });
      this.#closeWs(ws, 4004, 'authentication failed');
      return;
    }
    // 引き渡す: ルーターの購読は外し、ブローカーが接続を持つ
    clearTimeout(p.timer);
    this.#pending.delete(p);
    ws.removeAllListeners('message');
    ws.removeAllListeners('close');
    this.#o.log({ component: 'router', event: 'routed', bot: target.name, op: f.op });
    target.broker.adopt(ws, text);
  }

  #closeWs(ws: WebSocket, code: number, reason: string): void {
    if (ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING) return;
    try { ws.close(code, reason.slice(0, 100)); } catch { ws.terminate(); }
    const t = setTimeout(() => ws.terminate(), 1000);
    t.unref();
  }
}
