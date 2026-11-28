// Discord Gateway の模擬サーバ。実物と同様に seq を振り、RESUME で取りこぼしを再送する。
import { WebSocketServer, WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';

export interface MockGateway {
  url: string;
  /** 受信した IDENTIFY の d（token を含む） */
  identifies: Array<Record<string, any>>;
  resumes: Array<Record<string, any>>;
  /** 上流が受け取った op:3 / op:8 */
  forwarded: Array<{ op: number; d: any }>;
  heartbeats: Array<number | null>;
  /** 接続ごとのリクエスト URL */
  connections: string[];
  /** 全フレーム（上流→模擬Discordの受信）に token が含まれていたか調べる用 */
  received: string[];
  dispatch(t: string, d: unknown): number;
  sendOp(op: number, d?: unknown): void;
  closeCurrent(code: number, reason?: string): void;
  terminateCurrent(): void;
  setAcks(on: boolean): void;
  /** 受け付けるトークンを変更する（ローテーションの模擬） */
  setToken(token: string): void;
  /** 新しい接続を、HELLO を送る前に切る */
  refuseConnections(on: boolean): void;
  /** 次の IDENTIFY を受けたら、READY を送らずに接続を切る（1回だけ） */
  failNextIdentify(): void;
  hasConnection(): boolean;
  readonly seq: number;
  close(): Promise<void>;
}

export async function startMockGateway(o: { token: string; heartbeatMs?: number; guilds?: number; guildPayload?: (i: number) => Record<string, unknown> }): Promise<MockGateway> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', r));
  const port = (wss.address() as AddressInfo).port;
  const url = `ws://127.0.0.1:${port}`;

  let current: WebSocket | null = null;
  let seq = 0;
  let session = 0;
  let sessionId = '';
  let history: Array<{ s: number; raw: string }> = [];
  let acks = true;
  let token = o.token;
  let refuse = false;
  let failIdentify = false;

  const g: MockGateway = {
    url, identifies: [], resumes: [], forwarded: [], heartbeats: [], connections: [], received: [],
    get seq() { return seq; },
    hasConnection: () => current !== null && current.readyState === WebSocket.OPEN,
    dispatch(t, d) {
      const s = ++seq;
      const raw = JSON.stringify({ op: 0, s, t, d });
      history.push({ s, raw });
      if (current?.readyState === WebSocket.OPEN) current.send(raw);
      return s;
    },
    sendOp(op, d) { current?.send(JSON.stringify({ op, d: d ?? null })); },
    closeCurrent(code, reason) { current?.close(code, reason); },
    terminateCurrent() { current?.terminate(); },
    setAcks(on) { acks = on; },
    setToken(t) { token = t; },
    refuseConnections(on) { refuse = on; },
    failNextIdentify() { failIdentify = true; },
    close: () => new Promise<void>((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()); }),
  };

  wss.on('connection', (ws, req) => {
    g.connections.push(req.url ?? '');
    if (refuse) { ws.terminate(); return; }
    current = ws;
    ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: o.heartbeatMs ?? 100 } }));
    ws.on('close', () => { if (current === ws) current = null; });
    ws.on('message', (data) => {
      const text = data.toString();
      g.received.push(text);
      const f = JSON.parse(text);
      if (f.op === 1) { g.heartbeats.push(f.d); if (acks) ws.send('{"op":11}'); return; }
      if (f.op === 3 || f.op === 8) { g.forwarded.push({ op: f.op, d: f.d }); return; }
      if (f.op === 2) {
        g.identifies.push(f.d);
        if (failIdentify) { failIdentify = false; ws.terminate(); return; }
        if (f.d.token !== token) { ws.close(4004, 'Authentication failed'); return; }
        session++; seq = 0; history = []; sessionId = `session-${session}`;
        const s = ++seq;
        const ready = JSON.stringify({ op: 0, s, t: 'READY', d: {
          v: 10, user: { id: '111111111111111111', username: 'bot', discriminator: '0', avatar: null, bot: true, global_name: null }, session_id: sessionId, session_type: 'normal',
          resume_gateway_url: `${url}/resume-${session}`, shard: [0, 1], application: { id: '111111111111111111', flags: 0 },
          guilds: Array.from({ length: o.guilds ?? 2 }, (_, i) => ({ id: String(300000000000000000n + BigInt(i)), unavailable: true })),
        } });
        history.push({ s, raw: ready });
        ws.send(ready);
        for (let i = 0; i < (o.guilds ?? 2); i++) g.dispatch('GUILD_CREATE', o.guildPayload ? o.guildPayload(i) : { id: String(300000000000000000n + BigInt(i)), name: `guild${i}` });
        return;
      }
      if (f.op === 6) {
        g.resumes.push(f.d);
        if (f.d.token !== token) { ws.close(4004, 'Authentication failed'); return; }
        if (f.d.session_id !== sessionId || f.d.seq > seq) { ws.send('{"op":9,"d":false}'); return; }
        for (const h of history) if (h.s > f.d.seq) ws.send(h.raw);
        ws.send(JSON.stringify({ op: 0, s: ++seq, t: 'RESUMED', d: {} })); // 実物同様 seq を消費する（履歴には入れない）
      }
    });
  });
  return g;
}
