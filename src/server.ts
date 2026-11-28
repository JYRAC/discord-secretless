import http from 'node:http';
import type https from 'node:https';
import { assertSafeBind } from './bind.ts';
import { createRestHandler, type RestProxyOptions } from './rest/forward.ts';

export function createRestServer(opts: RestProxyOptions): http.Server {
  return http.createServer(createRestHandler(opts));
}

/** bind の fail-safe を通してから listen する。 */
export function listenSafe(
  server: http.Server | https.Server,
  host: string,
  port: number,
  opts: { allowNonLoopback?: boolean } = {},
): Promise<void> {
  assertSafeBind(host, opts.allowNonLoopback ?? false);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}
