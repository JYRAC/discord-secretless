// 環境変数からの設定読み込み。値は検証し、エラーメッセージにシークレットを含めない。
import { existsSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { isLoopback, isWildcard } from './bind.ts';
import { BOT_NAME, parsePublicKey } from './auth/credential.ts';

export const INTENT_BITS: Readonly<Record<string, number>> = {
  Guilds: 1 << 0, GuildMembers: 1 << 1, GuildModeration: 1 << 2, GuildExpressions: 1 << 3, GuildIntegrations: 1 << 4,
  GuildWebhooks: 1 << 5, GuildInvites: 1 << 6, GuildVoiceStates: 1 << 7, GuildPresences: 1 << 8, GuildMessages: 1 << 9,
  GuildMessageReactions: 1 << 10, GuildMessageTyping: 1 << 11, DirectMessages: 1 << 12, DirectMessageReactions: 1 << 13,
  DirectMessageTyping: 1 << 14, MessageContent: 1 << 15, GuildScheduledEvents: 1 << 16,
  AutoModerationConfiguration: 1 << 20, AutoModerationExecution: 1 << 21, GuildMessagePolls: 1 << 24, DirectMessagePolls: 1 << 25,
};

/** 複数 Bot のときの、Bot ごとの設定 */
export interface BotConfig {
  name: string;
  tokenFile: string;
  allowedIntents: number;
  policyMode: 'allowlist' | 'denylist';
  policyFile: string;
  graceMs: number;
  maxBufferBytes: number;
  globalRatePerSecond: number;
  identifyDailyLimit: number;
}

export interface Config {
  tokenFile: string;
  host: string;
  port: number;
  allowNonLoopback: boolean;
  /** ワーカーが Gateway に接続する URL（READY の resume_gateway_url と /gateway/bot の url に使う） */
  publicGatewayUrl: string;
  discordApiBase: string;
  policyMode: 'allowlist' | 'denylist';
  policyFile: string;
  allowedIntents: number;
  graceMs: number;
  maxBufferBytes: number;
  globalRatePerSecond: number;
  identifyDailyLimit: number;
  /** 両方あれば https/wss（TLS 1.3 のみ）で待ち受ける */
  tlsCertFile?: string;
  tlsKeyFile?: string;
  /** 複数 Bot（BOTS_FILE）のとき。このとき tokenFile は空、allowedIntents は 0（Bot ごとの値を使う） */
  bots?: BotConfig[];
  /** kid → その鍵が資格情報を作ってよい Bot と公開鍵 */
  credentialKeys?: Record<string, { bot: string; publicKey: string }>;
}

export class ConfigError extends Error {}

function int(env: NodeJS.ProcessEnv, key: string, def: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return def;
  if (!/^\d+$/.test(raw)) throw new ConfigError(`${key} must be an integer`);
  const n = Number(raw);
  if (n < min || n > max) throw new ConfigError(`${key} must be between ${min} and ${max}`);
  return n;
}

export function parseIntents(spec: string): number {
  let bits = 0;
  for (const part of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (/^\d+$/.test(part)) { bits |= Number(part); continue; }
    const b = INTENT_BITS[part];
    if (b === undefined) throw new ConfigError(`unknown intent name: ${part}`);
    bits |= b;
  }
  return bits;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const botsFile = env['BOTS_FILE'];
  const tokenFile = env['DISCORD_TOKEN_FILE'];
  if (botsFile && tokenFile) throw new ConfigError('BOTS_FILE (multiple bots) and DISCORD_TOKEN_FILE (single bot) cannot be used together');
  if (!botsFile && !tokenFile) throw new ConfigError('DISCORD_TOKEN_FILE is required (or BOTS_FILE for multiple bots)');

  const host = env['LISTEN_HOST'] ?? '127.0.0.1';
  const port = int(env, 'LISTEN_PORT', 8787, 0, 65535);
  const allowNonLoopback = env['ALLOW_NON_LOOPBACK'] === '1';
  if (isWildcard(host)) throw new ConfigError('LISTEN_HOST must not be a wildcard address');
  if (!isLoopback(host) && !allowNonLoopback) throw new ConfigError('LISTEN_HOST is not loopback; set ALLOW_NON_LOOPBACK=1 to allow');

  const tlsCertFile = env['TLS_CERT_FILE'];
  const tlsKeyFile = env['TLS_KEY_FILE'];
  if ((tlsCertFile === undefined) !== (tlsKeyFile === undefined)) throw new ConfigError('TLS_CERT_FILE and TLS_KEY_FILE must be set together');
  const tls = tlsCertFile !== undefined && tlsKeyFile !== undefined;
  if (tls && (!existsSync(tlsCertFile) || !existsSync(tlsKeyFile))) throw new ConfigError('TLS_CERT_FILE / TLS_KEY_FILE not found');

  let publicGatewayUrl = env['PUBLIC_GATEWAY_URL'];
  // TLS のときは、証明書の名前と一致する URL をワーカーに見せる必要があるので、自動では決めない
  if (tls && !publicGatewayUrl) throw new ConfigError('PUBLIC_GATEWAY_URL is required with TLS (must match the certificate name, e.g. wss://name)');
  if (tls && publicGatewayUrl && !publicGatewayUrl.startsWith('wss://')) throw new ConfigError('PUBLIC_GATEWAY_URL must be wss:// when TLS is enabled');
  if (!publicGatewayUrl) {
    if (!isLoopback(host)) throw new ConfigError('PUBLIC_GATEWAY_URL is required when LISTEN_HOST is not loopback');
    publicGatewayUrl = `ws://${host.includes(':') ? `[${host}]` : host}:${port}`;
  }
  if (!/^wss?:\/\/[^\s/]+$/.test(publicGatewayUrl)) throw new ConfigError('PUBLIC_GATEWAY_URL must look like ws://host:port');

  const discordApiBase = env['DISCORD_API_BASE'] ?? 'https://discord.com';
  if (!/^https?:\/\/[^\s/]+$/.test(discordApiBase)) throw new ConfigError('DISCORD_API_BASE must look like https://host');

  const mode = env['POLICY_MODE'] ?? 'denylist';
  if (mode !== 'allowlist' && mode !== 'denylist') throw new ConfigError('POLICY_MODE must be allowlist or denylist');
  const policyFile = env['POLICY_FILE'] ?? (mode === 'denylist' ? 'denylist.default.json' : 'allowlist.json');
  if (!existsSync(policyFile)) throw new ConfigError(`POLICY_FILE not found: ${policyFile}`);

  const intentSpec = env['ALLOWED_INTENTS'];
  const graceMs = int(env, 'GRACE_SECONDS', 90, 1, 3600) * 1000;
  const maxBufferBytes = int(env, 'MAX_BUFFER_MB', 16, 1, 512) * 1024 * 1024;
  const globalRatePerSecond = int(env, 'GLOBAL_RATE_PER_SECOND', 45, 1, 50);
  const identifyDailyLimit = int(env, 'IDENTIFY_DAILY_LIMIT', 900, 1, 1000);

  let bots: BotConfig[] | undefined;
  let credentialKeys: Config['credentialKeys'];
  let allowedIntents = 0;
  if (botsFile) {
    ({ bots, credentialKeys } = parseBotsFile(botsFile, { intentSpec, policyMode: mode, policyFile, graceMs, maxBufferBytes, globalRatePerSecond, identifyDailyLimit }));
  } else {
    if (!intentSpec) throw new ConfigError('ALLOWED_INTENTS is required (e.g. Guilds,GuildMessages,MessageContent)');
    allowedIntents = parseIntents(intentSpec);
    if (allowedIntents === 0) throw new ConfigError('ALLOWED_INTENTS must not be empty');
  }

  return {
    tokenFile: tokenFile ?? '', host, port, allowNonLoopback, publicGatewayUrl, discordApiBase,
    policyMode: mode, policyFile, allowedIntents,
    graceMs, maxBufferBytes, globalRatePerSecond, identifyDailyLimit,
    ...(tls ? { tlsCertFile, tlsKeyFile } : {}),
    ...(bots ? { bots } : {}),
    ...(credentialKeys ? { credentialKeys } : {}),
  };
}

interface BotDefaults {
  intentSpec: string | undefined;
  policyMode: 'allowlist' | 'denylist';
  policyFile: string;
  graceMs: number;
  maxBufferBytes: number;
  globalRatePerSecond: number;
  identifyDailyLimit: number;
}

function botInt(o: Record<string, unknown>, key: string, def: number, min: number, max: number, where: string): number {
  const v = o[key];
  if (v === undefined) return def;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new ConfigError(`${where}.${key} must be an integer between ${min} and ${max}`);
  return v;
}

/** BOTS_FILE（JSON）を読んで検証する。公開鍵だけが入っていて、秘密は含まない。 */
export function parseBotsFile(path: string, d: BotDefaults): { bots: BotConfig[]; credentialKeys: NonNullable<Config['credentialKeys']> } {
  if (!existsSync(path)) throw new ConfigError(`BOTS_FILE not found: ${path}`);
  let json: unknown;
  try { json = JSON.parse(readFileSync(path, 'utf8')); } catch { throw new ConfigError('BOTS_FILE is not valid JSON'); }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) throw new ConfigError('BOTS_FILE: root must be an object');
  const root = json as Record<string, unknown>;
  if (root['version'] !== 1) throw new ConfigError('BOTS_FILE: unsupported version');
  const unknownTop = Object.keys(root).filter((k) => !['version', 'bots', 'credential_keys'].includes(k));
  if (unknownTop.length) throw new ConfigError(`BOTS_FILE: unknown keys: ${unknownTop.join(',')}`);

  const rawBots = root['bots'];
  if (typeof rawBots !== 'object' || rawBots === null || Array.isArray(rawBots)) throw new ConfigError('BOTS_FILE: bots must be an object');
  const names = Object.keys(rawBots);
  if (names.length === 0) throw new ConfigError('BOTS_FILE: at least one bot is required');
  if (names.length > 64) throw new ConfigError('BOTS_FILE: too many bots (max 64)');

  const bots: BotConfig[] = names.map((name) => {
    if (!BOT_NAME.test(name)) throw new ConfigError(`BOTS_FILE: invalid bot name: ${name}`);
    const w = `bots.${name}`;
    const b = (rawBots as Record<string, unknown>)[name];
    if (typeof b !== 'object' || b === null || Array.isArray(b)) throw new ConfigError(`${w} must be an object`);
    const o = b as Record<string, unknown>;
    const unknown = Object.keys(o).filter((k) => !['token_file', 'allowed_intents', 'policy_mode', 'policy_file', 'grace_seconds', 'max_buffer_mb', 'global_rate_per_second', 'identify_daily_limit'].includes(k));
    if (unknown.length) throw new ConfigError(`${w}: unknown keys: ${unknown.join(',')}`);
    if (typeof o['token_file'] !== 'string' || !o['token_file']) throw new ConfigError(`${w}.token_file is required`);
    const spec = typeof o['allowed_intents'] === 'string' ? o['allowed_intents'] : d.intentSpec;
    if (!spec) throw new ConfigError(`${w}.allowed_intents is required (or set ALLOWED_INTENTS as the default)`);
    const allowedIntents = parseIntents(spec);
    if (allowedIntents === 0) throw new ConfigError(`${w}.allowed_intents must not be empty`);
    const pm = o['policy_mode'] ?? d.policyMode;
    if (pm !== 'allowlist' && pm !== 'denylist') throw new ConfigError(`${w}.policy_mode must be allowlist or denylist`);
    const pf = typeof o['policy_file'] === 'string' ? o['policy_file'] : (o['policy_mode'] === undefined ? d.policyFile : (pm === 'denylist' ? 'denylist.default.json' : ''));
    if (!pf || !existsSync(pf)) throw new ConfigError(`${w}.policy_file not found: ${pf || '(unset)'}`);
    return {
      name, tokenFile: o['token_file'], allowedIntents, policyMode: pm, policyFile: pf,
      graceMs: botInt(o, 'grace_seconds', d.graceMs / 1000, 1, 3600, w) * 1000,
      maxBufferBytes: botInt(o, 'max_buffer_mb', d.maxBufferBytes / 1048576, 1, 512, w) * 1048576,
      globalRatePerSecond: botInt(o, 'global_rate_per_second', d.globalRatePerSecond, 1, 50, w),
      identifyDailyLimit: botInt(o, 'identify_daily_limit', d.identifyDailyLimit, 1, 1000, w),
    };
  });

  const rawKeys = root['credential_keys'];
  if (typeof rawKeys !== 'object' || rawKeys === null || Array.isArray(rawKeys)) throw new ConfigError('BOTS_FILE: credential_keys must be an object');
  const credentialKeys: NonNullable<Config['credentialKeys']> = {};
  for (const [kid, v] of Object.entries(rawKeys)) {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(kid)) throw new ConfigError(`credential_keys: invalid kid: ${kid}`);
    if (typeof v !== 'object' || v === null) throw new ConfigError(`credential_keys.${kid} must be an object`);
    const k = v as Record<string, unknown>;
    if (typeof k['bot'] !== 'string' || !names.includes(k['bot'])) throw new ConfigError(`credential_keys.${kid}.bot must be one of the configured bots`);
    if (typeof k['public_key'] !== 'string') throw new ConfigError(`credential_keys.${kid}.public_key is required`);
    try { parsePublicKey(k['public_key']); } catch { throw new ConfigError(`credential_keys.${kid}.public_key is not a valid Ed25519 public key`); }
    credentialKeys[kid] = { bot: k['bot'], publicKey: k['public_key'] };
  }
  for (const name of names) {
    if (!Object.values(credentialKeys).some((k) => k.bot === name)) throw new ConfigError(`bot ${name} has no credential key (it could never be used)`);
  }
  return { bots, credentialKeys };
}
