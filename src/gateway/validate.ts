// 下流（ワーカー）から来るペイロードの検証。通ったものだけ、ブローカーが組み直した形で使う。
import { SNOWFLAKE } from './protocol.ts';
import type { IdentifyData } from './upstream.ts';

export type IdentifyResult = { ok: true; data: IdentifyData } | { ok: false; code: number; reason: string };

const STATUSES = new Set(['online', 'dnd', 'idle', 'invisible', 'offline']);
const MAX_PRESENCE_JSON = 4096;
const short = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length <= max ? v : null);

/** op:3 の d を検証して、既知のキーだけの新しいオブジェクトを返す。不正なら null。 */
export function validatePresence(d: unknown): Record<string, unknown> | null {
  if (typeof d !== 'object' || d === null || Array.isArray(d)) return null;
  const o = d as Record<string, unknown>;
  if (JSON.stringify(o).length > MAX_PRESENCE_JSON) return null;
  const status = o['status'];
  if (typeof status !== 'string' || !STATUSES.has(status)) return null;
  const activities = o['activities'] ?? [];
  if (!Array.isArray(activities) || activities.length > 5) return null;
  for (const a of activities) {
    if (typeof a !== 'object' || a === null || typeof (a as Record<string, unknown>)['name'] !== 'string') return null;
  }
  const since = o['since'] ?? null;
  if (since !== null && typeof since !== 'number') return null;
  const afk = o['afk'] ?? false;
  if (typeof afk !== 'boolean') return null;
  return { since, activities, status, afk };
}

/** op:8 の d を検証する。 */
export function validateRequestMembers(d: unknown): Record<string, unknown> | null {
  if (typeof d !== 'object' || d === null || Array.isArray(d)) return null;
  const o = d as Record<string, unknown>;
  const guildId = o['guild_id'];
  if (typeof guildId !== 'string' || !SNOWFLAKE.test(guildId)) return null;
  const out: Record<string, unknown> = { guild_id: guildId };
  if (o['query'] !== undefined) { const q = short(o['query'], 100); if (q === null) return null; out['query'] = q; }
  if (o['limit'] !== undefined) {
    const l = o['limit'];
    if (typeof l !== 'number' || !Number.isInteger(l) || l < 0 || l > 100_000) return null;
    out['limit'] = l;
  }
  if (o['presences'] !== undefined) { if (typeof o['presences'] !== 'boolean') return null; out['presences'] = o['presences']; }
  if (o['user_ids'] !== undefined) {
    const u = o['user_ids'];
    if (!Array.isArray(u) || u.length > 100 || !u.every((x) => typeof x === 'string' && SNOWFLAKE.test(x))) return null;
    out['user_ids'] = u;
  }
  if (o['nonce'] !== undefined) { const n = short(o['nonce'], 32); if (n === null) return null; out['nonce'] = n; }
  if (out['query'] === undefined && out['user_ids'] === undefined) return null;
  return out;
}

/**
 * IDENTIFY の検証。d.token は存在確認だけして、値は保存も転送もしない。
 * クローズコード: 4002=形式不正, 4010=不正なシャード, 4013=不正なintents, 4014=許可されていないintents。
 */
export function validateIdentify(d: unknown, allowedIntents: number): IdentifyResult {
  if (typeof d !== 'object' || d === null || Array.isArray(d)) return { ok: false, code: 4002, reason: 'invalid identify' };
  const o = d as Record<string, unknown>;
  if (typeof o['token'] !== 'string' || o['token'].length === 0) return { ok: false, code: 4002, reason: 'missing token field' };

  const intents = o['intents'];
  if (typeof intents !== 'number' || !Number.isInteger(intents) || intents < 0 || intents > 0x7fffffff) {
    return { ok: false, code: 4013, reason: 'invalid intents' };
  }
  if ((intents & ~allowedIntents) !== 0) return { ok: false, code: 4014, reason: 'disallowed intents' };

  const shard = o['shard'];
  if (shard !== undefined && !(Array.isArray(shard) && shard.length === 2 && shard[0] === 0 && shard[1] === 1)) {
    return { ok: false, code: 4010, reason: 'invalid shard' };
  }

  const p = (typeof o['properties'] === 'object' && o['properties'] !== null ? o['properties'] : {}) as Record<string, unknown>;
  const properties = {
    os: short(p['os'], 64) ?? 'linux',
    browser: short(p['browser'], 64) ?? 'discord-secretless',
    device: short(p['device'], 64) ?? 'discord-secretless',
  };

  const data: IdentifyData = { intents, properties };
  const lt = o['large_threshold'];
  if (typeof lt === 'number' && Number.isInteger(lt) && lt >= 50 && lt <= 250) data.large_threshold = lt;
  if (o['presence'] !== undefined) {
    const pr = validatePresence(o['presence']);
    if (pr) data.presence = pr; // 不正な presence は無視する（接続自体は拒否しない）
  }
  return { ok: true, data };
}
