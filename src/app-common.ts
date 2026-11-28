// app.ts（単一 Bot）と app-multi.ts（複数 Bot）の共通の型。
import type http from 'node:http';
import type https from 'node:https';
import type { RateLimiter } from './rest/ratelimit.ts';
import type { FileTokenProvider } from './token/file.ts';
import type { GatewayBroker, BrokerOptions } from './gateway/broker.ts';
import type { IdentifyBudget } from './gateway/identify-budget.ts';

export type LogLine = Record<string, unknown>;

export interface AppOptions {
  log?: (line: LogLine) => void;
  /** テスト用: Gateway の時間設定の上書き */
  broker?: Partial<BrokerOptions>;
  upstream?: Partial<BrokerOptions['upstream']>;
  tokenWaitMs?: number;
  /** テスト用: IDENTIFY の最小間隔（既定 5000ms） */
  identifySpacingMs?: number;
  /** テスト用: 無効リクエスト予算の閾値の上書き（複数 Bot の共有予算） */
  invalid?: { warnAt?: number; blockAt?: number; windowMs?: number };
}

/** Bot 1 つ分の実行時の部品 */
export interface BotRuntime {
  broker: GatewayBroker;
  tokens: FileTokenProvider;
  limiter: RateLimiter;
  budget: IdentifyBudget;
}

export interface App {
  server: http.Server | https.Server;
  /** 単一 Bot のとき: その Bot の部品。複数 Bot のとき: 最初の Bot の部品（全体は bots を使う） */
  broker: GatewayBroker;
  tokens: FileTokenProvider;
  limiter: RateLimiter;
  budget: IdentifyBudget;
  /** Bot 名 → 部品。単一 Bot のときは 'default' の 1 つ */
  bots: Map<string, BotRuntime>;
  start(): Promise<number>;
  stop(): Promise<void>;
  /** トークンファイルを再読込する。変わっていれば（その Bot の）上流セッションを捨てて下流に再 IDENTIFY を促す。 */
  reloadToken(): { changed: boolean };
}

export function defaultLog(line: LogLine): void {
  process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), ...line })}\n`);
}
