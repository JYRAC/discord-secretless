// ファイルからトークンを読む TokenProvider。OpenBao Agent の template 出力（tmpfs）を想定する。
// トークンはクロージャ/プライベートフィールドに閉じ込め、文字列化・inspect・JSON化で漏れないようにする。

import { readFileSync, statSync } from 'node:fs';
import { inspect } from 'node:util';

export interface TokenProvider {
  /** まだ読み込めていなければ null */
  get(): string | null;
}

// base64(app_id).timestamp.hmac の形。ヘッダ注入（CR/LF）を防ぐためにも文字種を絞る。
const TOKEN_SHAPE = /^[A-Za-z0-9_.-]{30,120}$/;

export interface FileTokenOptions {
  /** true なら、グループ/その他に読み書き権限があるファイルを拒否する（既定 false） */
  strictPermissions?: boolean;
}

export class FileTokenProvider implements TokenProvider {
  #token: string | null = null;
  readonly path: string;
  readonly #strict: boolean;

  constructor(path: string, opts: FileTokenOptions = {}) {
    this.path = path;
    this.#strict = opts.strictPermissions ?? false;
  }

  /** 読み込む。失敗しても既存のトークンは保持する。エラーメッセージにトークンの内容は含めない。 */
  load(): void {
    if (this.#strict && (statSync(this.path).mode & 0o077) !== 0) {
      throw new Error(`token file permissions too open: ${this.path}`);
    }
    const text = readFileSync(this.path, 'utf8').trim();
    if (!TOKEN_SHAPE.test(text)) throw new Error(`token file has unexpected format: ${this.path}`);
    this.#token = text;
  }

  /** Agent がファイルを書き出すまで待つ（起動順序対策）。 */
  async waitAndLoad(opts: { timeoutMs?: number; intervalMs?: number } = {}): Promise<void> {
    const timeoutMs = opts.timeoutMs ?? 60_000;
    const intervalMs = opts.intervalMs ?? 500;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        this.load();
        return;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' || Date.now() >= deadline) throw e;
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }

  get(): string | null {
    return this.#token;
  }

  toString(): string { return '[FileTokenProvider]'; }
  toJSON(): string { return '[FileTokenProvider]'; }
  [inspect.custom](): string { return '[FileTokenProvider]'; }
}
