import http from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { GatewayBroker, type BrokerOptions } from '../../src/gateway/broker.ts';
import { IdentifyBudget, type IdentifyBudgetOptions } from '../../src/gateway/identify-budget.ts';
import type { GatewayLog } from '../../src/gateway/upstream.ts';
import { startMockGateway, type MockGateway } from './mockGateway.ts';

export const TOKEN = 'MTIzNDU2Nzg5MDEyMzQ1Njc4.GabCdE.' + 'x'.repeat(38);
export const DUMMY = 'dummy.dummy.dummy';
// guilds, guild members, guild voice states, guild messages, direct messages, message content
export const ALLOWED = (1 << 0) | (1 << 1) | (1 << 7) | (1 << 9) | (1 << 12) | (1 << 15);
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** 条件が真になるまで待つ（時間切れで例外） */
export async function until(cond: () => unknown, ms = 2000, what = 'condition'): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await sleep(10);
  }
}

export interface Env {
  gw: MockGateway;
  broker: GatewayBroker;
  url: string;
  logs: GatewayLog[];
  close(): Promise<void>;
}

export async function startEnv(o: {
  token?: string | null;
  broker?: Partial<BrokerOptions>;
  upstream?: Partial<BrokerOptions['upstream']>;
  budget?: IdentifyBudgetOptions;
  gwHeartbeatMs?: number;
} = {}): Promise<Env> {
  const gw = await startMockGateway({ token: TOKEN, ...(o.gwHeartbeatMs !== undefined ? { heartbeatMs: o.gwHeartbeatMs } : {}) });
  const logs: GatewayLog[] = [];
  const server = http.createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const url = `ws://127.0.0.1:${port}`;
  const broker = new GatewayBroker({
    upstream: {
      getGatewayUrl: async () => gw.url,
      getToken: () => (o.token === undefined ? TOKEN : o.token),
      budget: new IdentifyBudget({ spacingMs: 0, dailyLimit: 100, ...o.budget }),
      backoffBaseMs: 20,
      backoffMaxMs: 100,
      maxResumeAttempts: 5,
      invalidSessionDelayMs: () => 30,
      connectTimeoutMs: 2000,
      ...o.upstream,
    },
    publicUrl: url,
    allowedIntents: ALLOWED,
    graceMs: 400,
    heartbeatIntervalMs: 5000,
    heartbeatTimeoutMs: 10_000,
    identifyTimeoutMs: 2000,
    maxBufferBytes: 1024 * 1024,
    maxBufferedAmount: 8 * 1024 * 1024,
    maxPayload: 64 * 1024,
    forwardRate: { max: 110, windowMs: 60_000 },
    rejectDelayMs: 0,
    log: (e) => logs.push(e),
    ...o.broker,
  });
  server.on('upgrade', (req, sock, head) => broker.handleUpgrade(req, sock, head));
  return {
    gw, broker, url, logs,
    close: async () => {
      broker.close();
      await new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
      await gw.close();
    },
  };
}

/** ワーカー役のクライアント（discord.js の代わり） */
export class Worker {
  readonly ws: WebSocket;
  readonly frames: any[] = [];
  readonly raws: string[] = [];
  closed: { code: number; reason: string } | null = null;
  #waiters: Array<() => void> = [];

  constructor(url: string, query = '?v=10&encoding=json', wsOptions: WebSocket.ClientOptions = {}) {
    this.ws = new WebSocket(url + query, { perMessageDeflate: false, ...wsOptions });
    this.ws.on('message', (d) => { const t = d.toString(); this.raws.push(t); this.frames.push(JSON.parse(t)); this.#notify(); });
    this.ws.on('close', (code, reason) => { this.closed = { code, reason: reason.toString() }; this.#notify(); });
    this.ws.on('error', () => {});
  }
  #notify() { const w = this.#waiters; this.#waiters = []; w.forEach((f) => f()); }

  opened(): Promise<void> {
    return new Promise((res, rej) => { this.ws.once('open', () => res()); this.ws.once('error', rej); this.ws.once('close', () => rej(new Error('closed before open'))); });
  }
  send(obj: unknown) { this.ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)); }
  identify(extra: Record<string, unknown> = {}) {
    this.send({ op: 2, d: { token: DUMMY, intents: (1 << 0) | (1 << 9) | (1 << 15), properties: { os: 'linux', browser: 'discord.js', device: 'discord.js' }, shard: [0, 1], ...extra } });
  }
  resume(sessionId: string, seq: number) { this.send({ op: 6, d: { token: DUMMY, session_id: sessionId, seq } }); }

  async waitFor<T>(pred: () => T | undefined | false | null, ms = 2000, what = 'condition'): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const v = pred();
      if (v) return v;
      const left = end - Date.now();
      if (left <= 0) throw new Error(`timeout waiting for ${what}; frames=${JSON.stringify(this.frames.map((f) => f.t ?? `op${f.op}`))} closed=${JSON.stringify(this.closed)}`);
      await new Promise<void>((r) => { this.#waiters.push(r); setTimeout(r, Math.min(left, 50)); });
    }
  }
  nextDispatch(t: string, ms = 2000) { return this.waitFor(() => this.frames.find((f) => f.op === 0 && f.t === t), ms, `dispatch ${t}`); }
  waitClose(ms = 2000) { return this.waitFor(() => this.closed, ms, 'close'); }
  dispatches() { return this.frames.filter((f) => f.op === 0); }
  close() { this.ws.close(); }
}

export async function connect(env: Env, query?: string, wsOptions: WebSocket.ClientOptions = {}): Promise<Worker> {
  const w = new Worker(env.url, query, wsOptions);
  await w.opened();
  await w.waitFor(() => w.frames.find((f) => f.op === 10), 2000, 'HELLO');
  return w;
}
