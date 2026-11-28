// IDENTIFY の予算。1日あたりの上限（Discord は通常 1000 回/24h）と、max_concurrency=1 の 5 秒間隔を守る。
// 暴走したワーカーの再 IDENTIFY ループを、ブローカーで止める役目。

export interface IdentifyBudgetOptions {
  /** 24時間あたりの上限。実際の上限（1000）より低めに置く。既定 900 */
  dailyLimit?: number;
  /** IDENTIFY の最小間隔。既定 5000ms */
  spacingMs?: number;
  windowMs?: number;
  now?: () => number;
  onLow?: (remaining: number) => void;
}

export type Reservation = { ok: true; waitMs: number } | { ok: false; retryAfterMs: number };

export class IdentifyBudget {
  readonly #limit: number;
  readonly #spacing: number;
  readonly #window: number;
  readonly #now: () => number;
  readonly #onLow: ((remaining: number) => void) | undefined;
  #slots: number[] = [];
  #nextAt = 0;

  constructor(o: IdentifyBudgetOptions = {}) {
    this.#limit = o.dailyLimit ?? 900;
    this.#spacing = o.spacingMs ?? 5000;
    this.#window = o.windowMs ?? 24 * 60 * 60 * 1000;
    this.#now = o.now ?? Date.now;
    this.#onLow = o.onLow;
  }

  get limit(): number { return this.#limit; }

  get remaining(): number {
    this.#prune(this.#now());
    return Math.max(0, this.#limit - this.#slots.length);
  }

  /**
   * Discord が報告する「この24時間の使用済み数」に合わせる（再起動で忘れた分や、他の接続が使った分）。
   * 自分の記録が少なければ、不足分を「いま使った」として補う。
   */
  syncUsed(used: number): void {
    const now = this.#now();
    this.#prune(now);
    const missing = Math.min(Math.max(0, Math.floor(used)), this.#limit) - this.#slots.length;
    for (let i = 0; i < missing; i++) this.#slots.push(now);
  }

  /** 枠を予約する。ok のとき、waitMs 後に IDENTIFY を送ってよい。 */
  reserve(): Reservation {
    const now = this.#now();
    this.#prune(now);
    if (this.#slots.length >= this.#limit) {
      return { ok: false, retryAfterMs: Math.max(1, this.#slots[0]! + this.#window - now) };
    }
    const at = Math.max(now, this.#nextAt);
    this.#nextAt = at + this.#spacing;
    this.#slots.push(at);
    const left = this.#limit - this.#slots.length;
    if (left <= Math.floor(this.#limit * 0.1)) this.#onLow?.(left);
    return { ok: true, waitMs: at - now };
  }

  #prune(now: number): void {
    while (this.#slots.length && this.#slots[0]! <= now - this.#window) this.#slots.shift();
  }
}
