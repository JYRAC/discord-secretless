// ルートのラベル付けと認証方式の判定。許可リストに載っていないルートでも使う。
// ラベルはログ・通知用。トークンやIDの値を含めない（:id/:token/:emoji に置換する）。

import { PARAM_PATTERNS, type AuthMode } from './allowlist.ts';

const SAFE_LITERAL = /^[A-Za-z0-9_@-]{1,40}$/;

export function routeLabel(method: string, segments: readonly string[]): string {
  const out = segments.map((s, i) => {
    if (PARAM_PATTERNS.id.test(s)) return ':id';
    if (segments[i - 1] === 'reactions' && PARAM_PATTERNS.emoji.test(s)) return ':emoji';
    if ((segments[0] === 'webhooks' || segments[0] === 'interactions') && i === 2 && PARAM_PATTERNS.token.test(s)) {
      return ':token';
    }
    return SAFE_LITERAL.test(s) ? s : ':other';
  });
  return `${method} /${out.join('/')}`;
}

/**
 * パスにトークンを含むルートは Authorization を付けない。
 *   /interactions/:id/:token/...   /webhooks/:id/:token[/...]
 */
export function authFor(segments: readonly string[]): AuthMode {
  const [a, id, tok] = segments;
  if (id === undefined || tok === undefined) return 'bot';
  if (!PARAM_PATTERNS.id.test(id) || !PARAM_PATTERNS.token.test(tok)) return 'bot';
  if (a === 'webhooks') return 'none';
  if (a === 'interactions' && segments.length >= 4) return 'none';
  return 'bot';
}
