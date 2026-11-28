// 資格情報の開発・検証用 CLI。本番の発行は、デプロイのワークフローが OpenBao の transit で行う（秘密鍵は OpenBao の外に出ない）。
//   node tools/credential.ts gen-key <bot> [--out <dir>]
//        Ed25519 の鍵を作る。秘密鍵は <dir>/<bot>.key.pem（0600）、bots.json に貼る credential_keys の断片を表示する。
//   node tools/credential.ts issue --key <pem> --bot <bot> --kid <kid> [--days 180]
//        手元の秘密鍵で資格情報を発行する（開発・テスト用）。
//   node tools/credential.ts verify --bots-file <bots.json> <資格情報>
//        bots.json の credential_keys で検証し、Bot 名・kid・期限（または拒否の理由）を表示する。終了コード 0 = 有効。

import { generateKeyPairSync, createPrivateKey } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BOT_NAME, parsePublicKey, signCredential, verifyCredential, type KeyRing } from '../src/auth/credential.ts';

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name: string): string | undefined => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };
const die = (msg: string): never => { console.error(msg); process.exit(2); };

if (cmd === 'gen-key') {
  const bot = rest.find((a) => !a.startsWith('--') && a !== flag('out'));
  if (!bot || !BOT_NAME.test(bot)) die('usage: gen-key <bot>  （Bot 名は英小文字・数字・_ -、32 文字まで）');
  const dir = flag('out') ?? '.';
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${bot}.key.pem`);
  if (existsSync(file)) die(`already exists: ${file}（上書きしません）`);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const raw = der.subarray(der.length - 32).toString('base64');
  console.log(`秘密鍵: ${file}（0600。持ち出さない）`);
  console.log('bots.json の credential_keys に追加する断片:');
  console.log(JSON.stringify({ [`${bot}-1`]: { bot, public_key: raw } }, null, 2));
} else if (cmd === 'issue') {
  const keyFile = flag('key'); const bot = flag('bot'); const kid = flag('kid'); const days = Number(flag('days') ?? '180');
  if (!keyFile || !bot || !kid) die('usage: issue --key <pem> --bot <bot> --kid <kid> [--days 180]');
  if (!Number.isInteger(days) || days < 1 || days > 3650) die('--days must be an integer between 1 and 3650');
  const priv = createPrivateKey(readFileSync(keyFile as string, 'utf8'));
  console.log(signCredential(priv, { bot: bot as string, kid: kid as string, exp: Math.floor(Date.now() / 1000) + days * 86400 }));
} else if (cmd === 'verify') {
  const botsFile = flag('bots-file');
  const cred = rest.filter((a, i) => !a.startsWith('--') && rest[i - 1] !== '--bots-file').at(-1);
  if (!botsFile || !cred) die('usage: verify --bots-file <bots.json> <資格情報>');
  const j = JSON.parse(readFileSync(botsFile as string, 'utf8')) as { credential_keys?: Record<string, { bot: string; public_key: string }> };
  const ring: KeyRing = new Map(Object.entries(j.credential_keys ?? {}).map(([kid, k]) => [kid, { bot: k.bot, key: parsePublicKey(k.public_key) }]));
  const r = verifyCredential(cred as string, ring, Math.floor(Date.now() / 1000));
  if (r.ok) { console.log(`有効: bot=${r.bot} kid=${r.kid} 期限=${new Date(r.exp * 1000).toISOString()}`); } else { console.log(`無効: ${r.reason}`); process.exit(1); }
} else {
  die('usage: credential.ts gen-key|issue|verify');
}
