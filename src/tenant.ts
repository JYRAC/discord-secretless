// 「どの Bot か」の単位。Bot ごとに、ポリシー・トークン・レートリミッタ・/gateway/bot の応答が別になる。
import type { Policy } from './rest/decide.ts';
import type { RateLimiter } from './rest/ratelimit.ts';
import type { GatewayInfo } from './rest/forward.ts';
import type { TokenProvider } from './token/file.ts';

export interface Tenant {
  readonly name: string;
  readonly policy: Policy;
  readonly token: TokenProvider;
  readonly limiter: RateLimiter;
  gateway(): GatewayInfo;
}

export interface TenantResolver {
  /** Authorization ヘッダの資格情報から Bot を特定する。特定できなければ null */
  resolve(authorization: string | undefined): Tenant | null;
  /**
   * 資格情報なしで使える経路（トークンがパスに入る /interactions/… /webhooks/:id/:token…）の扱い手。
   * これらは Bot のトークンを使わず、パス中のトークンが能力を持つ。null なら、資格情報なしは常に 401。
   */
  readonly anonymous: Tenant | null;
}

/** 従来の単一 Bot: ヘッダの値を見ず、常に同じ Bot（ダミートークンを許す） */
export function singleTenant(t: Tenant): TenantResolver {
  return { resolve: () => t, anonymous: t };
}
