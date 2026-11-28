// 使い方:
//   node src/main.ts serve    ブローカー本体（設定は環境変数。README 参照）
//   node src/main.ts health   公開側の入口（/healthz と /cert-info だけ。0.0.0.0 で待ち受ける唯一のプロセス）
import { loadConfig, ConfigError } from './config.ts';
import { createApp, defaultLog } from './app.ts';
import { createHealthServer } from './health.ts';

function runHealth(): void {
  const okFile = process.env['HEALTH_OK_FILE'];
  const rawPort = process.env['PUBLIC_HEALTH_PORT'] ?? process.env['PORT'] ?? '10000';
  if (!okFile || !/^\d+$/.test(rawPort) || Number(rawPort) > 65535) {
    console.error('config error: HEALTH_OK_FILE is required and PUBLIC_HEALTH_PORT (or PORT) must be a port number');
    process.exit(2);
  }
  const port = Number(rawPort);
  const server = createHealthServer({ okFile, certInfoFile: process.env['CERT_INFO_FILE'] });
  // 0.0.0.0 は、静的な応答しかしないこのサーバにだけ許す（Render が公開ポートを要求するため）
  server.listen(port, '0.0.0.0', () => defaultLog({ src: 'health', event: 'listening', port }));
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => server.close(() => process.exit(0)));
}

async function runServe(): Promise<void> {
  let cfg;
  try {
    cfg = loadConfig(process.env);
  } catch (e) {
    console.error(e instanceof ConfigError ? `config error: ${e.message}` : 'config error');
    process.exit(2);
  }

  const app = createApp(cfg);

  // 例外の内容（リクエスト情報など）はログに出さない
  process.on('uncaughtException', (e) => { defaultLog({ src: 'app', event: 'uncaught', name: e.name }); process.exit(1); });
  process.on('unhandledRejection', (e) => { defaultLog({ src: 'app', event: 'unhandled-rejection', name: e instanceof Error ? e.name : typeof e }); process.exit(1); });

  // トークンファイルが更新されたら SIGHUP で再読込する。変わっていれば上流セッションを作り直す。
  process.on('SIGHUP', () => {
    try { app.reloadToken(); } catch (e) { defaultLog({ src: 'app', event: 'token-reload-failed', reason: (e as Error).message }); }
  });

  let stopping = false;
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.on(sig, () => {
      if (stopping) return;
      stopping = true;
      defaultLog({ src: 'app', event: 'stopping', signal: sig });
      void app.stop().finally(() => process.exit(0));
    });
  }

  try {
    await app.start();
  } catch (e) {
    defaultLog({ src: 'app', event: 'start-failed', reason: (e as Error).message });
    process.exit(1);
  }
}

const cmd = process.argv[2];
if (cmd === 'health') runHealth();
else if (cmd === 'serve') await runServe();
else {
  console.error('usage: node src/main.ts serve|health');
  process.exit(2);
}
