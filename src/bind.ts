// fail-safe: トークン注入付きの無認証プロキシを、うっかり公開しない。
import net from 'node:net';

function stripMapped(host: string): string {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  return h.startsWith('::ffff:') ? h.slice('::ffff:'.length) : h;
}

export function isWildcard(host: string): boolean {
  const h = stripMapped(host);
  return h === '' || h === '::' || h === '0:0:0:0:0:0:0:0' || (net.isIPv4(h) && h.startsWith('0.'));
}

export function isLoopback(host: string): boolean {
  const h = stripMapped(host);
  if (h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
  return net.isIPv4(h) && h.startsWith('127.');
}

/**
 * - ワイルドカード（0.0.0.0, ::）は常に拒否（Render等で公開される）。
 * - loopback は常に許可。
 * - それ以外（NetBird のオーバーレイIPなど）は allowNonLoopback を明示した場合のみ許可。
 */
export function assertSafeBind(host: string, allowNonLoopback = false): void {
  if (isWildcard(host)) throw new Error('refusing to bind a wildcard address; specify a loopback or overlay IP');
  if (isLoopback(host)) return;
  if (!allowNonLoopback) throw new Error(`refusing to bind non-loopback address ${host} without explicit allowNonLoopback`);
}
