// Discord Gateway プロトコルの定数と、フレーム解析。圧縮なし・JSON のみ。

export const Op = {
  Dispatch: 0,
  Heartbeat: 1,
  Identify: 2,
  PresenceUpdate: 3,
  VoiceStateUpdate: 4,
  Resume: 6,
  Reconnect: 7,
  RequestGuildMembers: 8,
  InvalidSession: 9,
  Hello: 10,
  HeartbeatAck: 11,
} as const;

export interface Frame {
  op: number;
  s: number | null;
  t: string | null;
  d: unknown;
}

/** 外殻 {op, s, t, d} だけを検証して返す。不正なら null。 */
export function parseFrame(raw: string): Frame | null {
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return null; }
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  if (typeof o['op'] !== 'number' || !Number.isInteger(o['op'])) return null;
  const s = o['s'];
  const t = o['t'];
  if (s !== undefined && s !== null && typeof s !== 'number') return null;
  if (t !== undefined && t !== null && typeof t !== 'string') return null;
  return { op: o['op'], s: s ?? null, t: t ?? null, d: o['d'] };
}

export type CloseAction = 'resume' | 'new-session' | 'fatal';

/**
 * 上流（Discord）のクローズコードの扱い。
 * 4004/4010〜4014 は再試行しても直らない（トークン失効、不正なintents等）。
 * 1000/1001 と 4007/4009 はセッションが無効になる。それ以外（4000〜4003, 4005, 4008, 1006, ネットワーク断）は RESUME を試みる。
 */
export function classifyUpstreamClose(code: number): CloseAction {
  if (code === 4004 || (code >= 4010 && code <= 4014)) return 'fatal';
  if (code === 1000 || code === 1001 || code === 4007 || code === 4009) return 'new-session';
  return 'resume';
}

export const SNOWFLAKE = /^\d{17,20}$/;
