// リクエストターゲット（req.url）の検証。
// 方針: 「直さず拒否」。検査した生の文字列をそのまま上流へ転送する。
// 正規化した別の文字列を作って転送しない（検査と転送のズレを作らない）。

export const ALLOWED_METHODS: ReadonlySet<string> = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
export const API_VERSION = 'v10';
export const MAX_TARGET_LENGTH = 2048;

export type Rejection = { ok: false; status: 400 | 403 | 405; reason: string };

export type ParsedTarget = {
  ok: true;
  /** /api/v10 より後ろの生セグメント（デコードしない） */
  segments: string[];
  /** 先頭の "/api/v10" を含む生のパス */
  rawPath: string;
  /** "?" を含まない生のクエリ（無ければ空文字） */
  rawQuery: string;
};

// path: RFC 3986 の pchar と "/" のみ。空白・バックスラッシュ・非ASCII・# ・制御文字は全部拒否。
const PATH_CHARS = /^[A-Za-z0-9\-._~!$&'()*+,;=:@%/]*$/;
const QUERY_CHARS = /^[A-Za-z0-9\-._~!$&'()*+,;=:@%/?]*$/;
const HEX2 = /^[0-9A-F]{2}$/;
// encodeURIComponent が「エンコードしない」文字が %XX で書かれていたら非正規形として拒否する。
// （"@" は encodeURIComponent が %40 にするので、%40 は正規形。discord.js は /users/%40me を送る）
const NEEDS_NO_ENCODING = /^[A-Za-z0-9\-._~!*'()]$/;

function reject(status: Rejection['status'], reason: string): Rejection {
  return { ok: false, status, reason };
}

/** セグメント1つを検査する。問題があれば理由、無ければ null。 */
export function checkSegment(seg: string): string | null {
  if (seg === '') return 'empty segment';
  if (seg === '.' || seg === '..') return 'dot segment';

  // %XX は大文字16進のみ。encodeURIComponent が出す形と一致させる。
  for (let i = 0; i < seg.length; i++) {
    if (seg[i] !== '%') continue;
    const hex = seg.slice(i + 1, i + 3);
    if (!HEX2.test(hex)) return 'malformed percent-encoding';
    const byte = parseInt(hex, 16);
    if (byte < 0x80 && NEEDS_NO_ENCODING.test(String.fromCharCode(byte))) {
      return 'non-canonical percent-encoding';
    }
    i += 2;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(seg); // 1回だけ。不正なUTF-8はここで例外
  } catch {
    return 'invalid percent-encoding';
  }
  if (decoded === '.' || decoded === '..') return 'encoded dot segment';
  if (decoded.includes('/') || decoded.includes('\\')) return 'encoded path separator';
  if (/[\u0000-\u001f\u007f]/.test(decoded)) return 'control character';
  if (decoded.includes('%')) return 'double encoding';
  return null;
}

export function parseTarget(method: string, rawTarget: string): ParsedTarget | Rejection {
  if (!ALLOWED_METHODS.has(method)) return reject(405, 'method not allowed');
  if (rawTarget.length > MAX_TARGET_LENGTH) return reject(400, 'target too long');

  const q = rawTarget.indexOf('?');
  const rawPath = q === -1 ? rawTarget : rawTarget.slice(0, q);
  const rawQuery = q === -1 ? '' : rawTarget.slice(q + 1);

  if (!PATH_CHARS.test(rawPath)) return reject(400, 'invalid character in path');
  if (!QUERY_CHARS.test(rawQuery)) return reject(400, 'invalid character in query');

  if (!rawPath.startsWith('/api/')) return reject(400, 'path must start with /api/');
  const parts = rawPath.slice('/api/'.length).split('/');
  const [version, ...segments] = parts;
  if (version === undefined || version === '') return reject(400, 'empty segment');
  if (segments.length === 0) return reject(400, 'empty segment');

  for (const seg of parts) {
    const why = checkSegment(seg);
    if (why) return reject(400, why);
  }
  if (version !== API_VERSION) return reject(403, 'unsupported api version');

  return { ok: true, segments, rawPath, rawQuery };
}
