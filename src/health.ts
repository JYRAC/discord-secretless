// 公開側の入口（Render が要求する 0.0.0.0:$PORT 用）。ブローカー本体とは別プロセスで動かす。
// 返すのは 2 つだけ:
//   GET /healthz   マーカーファイルがあれば 200、なければ 404（rclone の公開入口と同じ意味: 404 = 内部が壊れている）
//   GET /cert-info 証明書の情報ファイル（出どころと期限。秘密ではない）。無ければ 404
// それ以外は全部 404。内部状態・セッション・トークンには一切触れない。静的なファイルの有無しか見ない。

import http from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';

export interface HealthOptions {
  /** このファイルが存在すれば健全（NetBird の接続とブローカーの生存は、起動スクリプトが見てマーカーを作る） */
  okFile: string;
  certInfoFile?: string | undefined;
}

const MAX_INFO_BYTES = 4096;

function reply(res: http.ServerResponse, status: number, body: string, head: boolean): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
  res.end(head ? undefined : body);
}

export function createHealthServer(o: HealthOptions): http.Server {
  const server = http.createServer((req, res) => {
    const method = req.method ?? '';
    if (method !== 'GET' && method !== 'HEAD') { reply(res, 404, 'not found\n', false); return; }
    const head = method === 'HEAD';
    const path = (req.url ?? '').split('?')[0];

    if (path === '/healthz') {
      if (existsSync(o.okFile)) reply(res, 200, 'ok\n', head);
      else reply(res, 404, 'unhealthy\n', head);
      return;
    }
    if (path === '/cert-info' && o.certInfoFile) {
      try {
        if (statSync(o.certInfoFile).size <= MAX_INFO_BYTES) { reply(res, 200, readFileSync(o.certInfoFile, 'utf8'), head); return; }
      } catch { /* 無ければ 404 */ }
    }
    reply(res, 404, 'not found\n', head);
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  return server;
}
