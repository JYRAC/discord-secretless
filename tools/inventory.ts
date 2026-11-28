// Bot のソースから discord.js の呼び出しを走査し、使われている REST ルート候補を一覧にする。
// 使い方: node tools/inventory.ts <botSrcDir> [--allow allowlist.json] [--deny denylist.json]
// 注意: 正規表現による推定。型情報は見ないので「候補」であり、漏れ・過剰の両方があり得る。
//       あいまいな呼び出し（.delete( / .edit( など）は「要確認」に分けて出す。

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseAllowlist } from '../src/rest/allowlist.ts';
import { decide, type Policy } from '../src/rest/decide.ts';

type Rule = { re: RegExp; routes: string[]; note?: string; ambiguous?: boolean; skipLine?: RegExp };

const MSG = 'channels/:id/messages';
const RULES: Rule[] = [
  { re: /\.send\(/, skipLine: /\bres\.send\(/, routes: [`POST /${MSG}`, 'POST /users/@me/channels'], note: 'チャンネル送信とDM送信' },
  { re: /\.createDM\(/, routes: ['POST /users/@me/channels'] },
  { re: /messages\.fetch\(/, routes: [`GET /${MSG}`, `GET /${MSG}/:id`] },
  { re: /\.members\.fetch\(/, routes: ['GET /guilds/:id/members', 'GET /guilds/:id/members/:id', 'GATEWAY op:8'], note: '引数なしだと op:8' },
  { re: /\.guilds\.fetch\(/, routes: ['GET /guilds/:id', 'GET /users/@me/guilds'] },
  { re: /\.channels\.fetch\(/, routes: ['GET /channels/:id', 'GET /guilds/:id/channels'] },
  { re: /\.users\.fetch\(/, routes: ['GET /users/:id'] },
  { re: /\.roles\.fetch\(/, routes: ['GET /guilds/:id/roles'] },
  { re: /fetchAuditLogs\(/, routes: ['GET /guilds/:id/audit-logs'] },
  { re: /\.fetchOwner\(/, routes: ['GET /guilds/:id/members/:id'] },
  { re: /permissionOverwrites\.edit\(/, routes: ['PUT /channels/:id/permissions/:id'] },
  { re: /permissionOverwrites\.(delete|set|create)\(/, routes: ['DELETE /channels/:id/permissions/:id', 'PUT /channels/:id/permissions/:id'] },
  { re: /\.channels\.create\(/, routes: ['POST /guilds/:id/channels'] },
  { re: /\.roles\.add\(/, routes: ['PUT /guilds/:id/members/:id/roles/:id'] },
  { re: /\.roles\.remove\(/, routes: ['DELETE /guilds/:id/members/:id/roles/:id'] },
  { re: /\.(timeout|disconnect)\(|\.voice\.setChannel\(/, routes: ['PATCH /guilds/:id/members/:id'] },
  { re: /\.setNickname\(/, routes: ['PATCH /guilds/:id/members/:id', 'PATCH /guilds/:id/members/@me'] },
  { re: /\.bulkDelete\(/, routes: [`POST /${MSG}/bulk-delete`] },
  { re: /\.react\(/, routes: [`PUT /${MSG}/:id/reactions/:emoji/@me`] },
  { re: /reactions?\.users\.remove\(|reaction\.remove\(/, routes: [`DELETE /${MSG}/:id/reactions/:emoji/:id`, `DELETE /${MSG}/:id/reactions/:emoji/@me`] },
  { re: /users\.fetch\(.*reaction|reaction\.users\.fetch\(/, routes: [`GET /${MSG}/:id/reactions/:emoji`] },
  { re: /reactions\.removeAll\(/, routes: [`DELETE /${MSG}/:id/reactions`] },
  { re: /\.(reply|deferReply|deferUpdate|showModal)\(/, routes: ['POST /interactions/:id/:token/callback'], note: 'message.reply は POST /channels/:id/messages' },
  { re: /(?:interaction|\bi)\.update\(/, routes: ['POST /interactions/:id/:token/callback'] },
  { re: /\.editReply\(/, routes: ['PATCH /webhooks/:id/:token/messages/@original'] },
  { re: /\.followUp\(/, routes: ['POST /webhooks/:id/:token'] },
  { re: /\.deleteReply\(/, routes: ['DELETE /webhooks/:id/:token/messages/@original'] },
  { re: /\.fetchReply\(/, routes: ['GET /webhooks/:id/:token/messages/@original'] },
  { re: /rest\.put\(\s*Routes\.applicationCommands/, routes: ['PUT /applications/:id/commands'] },
  { re: /setActivity\(|setPresence\(/, routes: ['GATEWAY op:3'] },
  // 危険系（使われていないことの確認用）
  { re: /\.(ban|unban|kick)\(/, routes: ['PUT /guilds/:id/bans/:id', 'DELETE /guilds/:id/bans/:id', 'DELETE /guilds/:id/members/:id'] },
  { re: /createInvite\(/, routes: ['POST /channels/:id/invites'] },
  { re: /roles\.(create|delete|edit)\(/, routes: ['POST /guilds/:id/roles', 'PATCH /guilds/:id/roles/:id', 'DELETE /guilds/:id/roles/:id'] },
  { re: /createWebhook\(|fetchWebhooks\(/, routes: ['POST /channels/:id/webhooks', 'GET /channels/:id/webhooks'] },
  { re: /\.leave\(\)/, routes: ['DELETE /users/@me/guilds/:id'] },
  // あいまい（型が分からない）
  {
    re: /\.delete\(/, ambiguous: true,
    skipLine: /\w*Map\.delete\(|\b(db|doc|ref|docRef|collection|cache|Map|Set|channels|cleaning|Sessions|Messages|session\w*|jinro\w*)\b.*\.delete\(|\.(doc|collection)\(.*\)\.delete\(|^\s*\w+\.delete\(\w+\);?\s*$/,
    routes: [`DELETE /${MSG}/:id`, 'DELETE /channels/:id'],
    note: 'メッセージ削除 or チャンネル削除',
  },
  { re: /\.edit\(/, skipLine: /permissionOverwrites\.edit\(/, ambiguous: true, routes: [`PATCH /${MSG}/:id`, 'PATCH /channels/:id'], note: 'メッセージ編集 or チャンネル編集' },
  { re: /\.pin\(|\.unpin\(/, routes: [`PUT /channels/:id/pins/:id`, 'DELETE /channels/:id/pins/:id'] },
];

function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (/\.(js|cjs|mjs|ts)$/.test(name)) yield p;
  }
}

const args = process.argv.slice(2);
const root = args.find((a) => !a.startsWith('--'));
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
if (!root) { console.error('usage: inventory.ts <botSrcDir> [--allow f] [--deny f]'); process.exit(2); }

type Hit = { file: string; line: number; text: string; ambiguous: boolean; note?: string | undefined };
const byRoute = new Map<string, Hit[]>();

for (const file of walk(root)) {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  lines.forEach((text, i) => {
    const t = text.trim();
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return;
    for (const r of RULES) {
      if (!r.re.test(text) || r.skipLine?.test(text)) continue;
      for (const route of r.routes) {
        const arr = byRoute.get(route) ?? [];
        arr.push({ file: relative(root, file), line: i + 1, text: t.slice(0, 90), ambiguous: !!r.ambiguous, note: r.note });
        byRoute.set(route, arr);
      }
    }
  });
}

const SAMPLE = (p: string) =>
  '/api/v10' + p.replace(/:id/g, '123456789012345678').replace(/:token/g, 'A'.repeat(68)).replace(/:emoji/g, '%F0%9F%91%8D');

const load = (f: string | undefined) => (f ? parseAllowlist(JSON.parse(readFileSync(f, 'utf8'))) : null);
const allow = load(opt('--allow'));
const deny = load(opt('--deny'));

const routes = [...byRoute.keys()].sort();
const rest = routes.filter((r) => !r.startsWith('GATEWAY'));
const gw = routes.filter((r) => r.startsWith('GATEWAY'));

console.log(`# 棚卸し結果（候補は推定）\n`);
console.log(`REST ルート候補: ${rest.length} / Gateway: ${gw.join(', ') || 'なし'}\n`);
console.log('| ルート候補 | 件数 | 例 | allow | deny |\n|---|---:|---|---|---|');
for (const r of rest) {
  const hits = byRoute.get(r)!;
  const [method, path] = r.split(' ') as [string, string];
  let a = '-', d = '-';
  if (allow) { const x = decide({ mode: 'allowlist', list: allow } as Policy, method, SAMPLE(path)); a = x.ok ? 'OK' : '**未登録**'; }
  if (deny) { const x = decide({ mode: 'denylist', list: deny } as Policy, method, SAMPLE(path)); d = x.ok ? '通過' : '**拒否**'; }
  const ex = hits.slice(0, 2).map((h) => `${h.file}:${h.line}`).join(', ');
  const amb = hits.every((h) => h.ambiguous) ? ' ⚠要確認' : '';
  console.log(`| \`${r}\`${amb} | ${hits.length} | ${ex} | ${a} | ${d} |`);
}

if (deny) {
  const conflicts = rest.filter((r) => {
    const [m, p] = r.split(' ') as [string, string];
    const x = decide({ mode: 'denylist', list: deny }, m, SAMPLE(p));
    return !x.ok && x.status === 403;
  });
  console.log(`\n## denylist と衝突する使用箇所（空であるべき）\n`);
  if (!conflicts.length) console.log('なし');
  for (const c of conflicts) for (const h of byRoute.get(c)!) console.log(`- \`${c}\` ← ${h.file}:${h.line}  ${h.text}`);
}

const amb = routes.flatMap((r) => (byRoute.get(r) ?? []).filter((h) => h.ambiguous).map((h) => ({ ...h, r })));
const seen = new Set<string>();
console.log(`\n## 要確認（型が分からない呼び出し）\n`);
for (const h of amb) {
  const k = `${h.file}:${h.line}`;
  if (seen.has(k)) continue;
  seen.add(k);
  console.log(`- ${k}  \`${h.text}\``);
}
