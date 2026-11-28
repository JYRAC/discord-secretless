// 受信した dispatch の生 JSON 文字列を保持する。再シリアライズしない。
// 上限はバイト数。古いものを捨てたら overflowed になり、捨てた範囲より前からの再開は拒否する。

interface BufferedFrame { s: number; raw: string; bytes: number }

export class ReplayBuffer {
  #frames: BufferedFrame[] = [];
  #head = 0;
  #bytes = 0;
  #overflowed = false;
  #lastSeq = 0;
  readonly #maxBytes: number;

  constructor(maxBytes: number) { this.#maxBytes = maxBytes; }

  get bytes(): number { return this.#bytes; }
  get size(): number { return this.#frames.length - this.#head; }
  get overflowed(): boolean { return this.#overflowed; }
  get lastSeq(): number { return this.#lastSeq; }

  push(s: number, raw: string): void {
    const bytes = Buffer.byteLength(raw);
    this.#frames.push({ s, raw, bytes });
    this.#bytes += bytes;
    this.#lastSeq = s;
    while (this.#bytes > this.#maxBytes && this.size > 1) {
      const f = this.#frames[this.#head++]!;
      this.#bytes -= f.bytes;
      this.#overflowed = true;
    }
    if (this.#head > 1024 && this.#head * 2 > this.#frames.length) {
      this.#frames = this.#frames.slice(this.#head);
      this.#head = 0;
    }
  }

  /** seq（クライアントが最後に受け取った s）から再開できるか */
  canServe(seq: number): boolean {
    if (!Number.isInteger(seq) || seq < 0 || seq > this.#lastSeq) return false;
    const first = this.#frames[this.#head];
    const lowest = first ? first.s - 1 : this.#lastSeq;
    return seq >= lowest;
  }

  /** s が seq より大きいフレーム（順序通り） */
  after(seq: number): string[] {
    const out: string[] = [];
    for (let i = this.#head; i < this.#frames.length; i++) {
      const f = this.#frames[i]!;
      if (f.s > seq) out.push(f.raw);
    }
    return out;
  }

  clear(): void {
    this.#frames = []; this.#head = 0; this.#bytes = 0; this.#overflowed = false; this.#lastSeq = 0;
  }
}
