// Bot の識別に使う、署名つき資格情報。ダミートークンの欄（Authorization: Bot <値> と IDENTIFY の d.token）に入れて運ぶ。
// discord.js はこの欄に任意の文字列をそのまま載せるので、Bot 側のコード変更は要らない。
//
//   形式: sdc1.<payload を base64url>.<署名を base64url>
//   payload: {"bot":"jyracbot","kid":"jyracbot-1","exp":<unix秒>}
//   署名: Ed25519。署名の入力は  "discord-secretless/credential/v1\n" + <payload の base64url 文字列そのもの>
//         （再シリアライズしない。ドメイン分離つき。OpenBao の transit/sign で署名できる）
//
// 鍵は kid ごとに「どの Bot の資格情報を作れるか」に紐づく。ある Bot の署名鍵では、別の Bot の資格情報は作れない
// （Bot A のワークフローが侵害されても、Bot B の資格情報は偽造できない）。

import { createPublicKey, sign, verify, type KeyObject } from 'node:crypto';

export const CREDENTIAL_PREFIX = 'sdc1';
const DOMAIN = 'discord-secretless/credential/v1\n';
const B64URL = /^[A-Za-z0-9_-]+$/;
const KID = /^[A-Za-z0-9_-]{1,32}$/;
export const BOT_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MAX_PAYLOAD_B64 = 512;
const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export interface CredentialKey { bot: string; key: KeyObject }
export type KeyRing = ReadonlyMap<string, CredentialKey>;

export type VerifyResult =
  | { ok: true; bot: string; kid: string; exp: number }
  | { ok: false; reason: 'format' | 'payload' | 'kid' | 'signature' | 'bot' | 'expired' };

const b64urlEncode = (b: Buffer): string => b.toString('base64url');

/** PEM（SPKI）、base64 の SPKI DER、または Ed25519 の生の公開鍵 32 バイト（transit の public_key）を受け付ける */
export function parsePublicKey(spec: string): KeyObject {
  const text = spec.trim();
  let key: KeyObject;
  if (text.startsWith('-----BEGIN')) {
    key = createPublicKey(text);
  } else {
    const raw = Buffer.from(text, 'base64');
    if (raw.length === 32) key = createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, raw]), format: 'der', type: 'spki' });
    else key = createPublicKey({ key: raw, format: 'der', type: 'spki' });
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('credential key must be Ed25519');
  return key;
}

/** 署名する（または署名を依頼する）メッセージ */
export function credentialSigningInput(payloadB64: string): Buffer {
  return Buffer.from(DOMAIN + payloadB64, 'utf8');
}

export function encodePayload(p: { bot: string; kid: string; exp: number }): string {
  return b64urlEncode(Buffer.from(JSON.stringify({ bot: p.bot, kid: p.kid, exp: p.exp }), 'utf8'));
}

export function assembleCredential(payloadB64: string, signatureB64url: string): string {
  return `${CREDENTIAL_PREFIX}.${payloadB64}.${signatureB64url}`;
}

/** OpenBao transit/sign の署名（"vault:v1:<base64>"）から資格情報を組み立てる */
export function assembleFromTransit(payloadB64: string, transitSignature: string): string {
  const m = /^vault:v\d+:([A-Za-z0-9+/=_-]+)$/.exec(transitSignature.trim());
  if (!m) throw new Error('unexpected transit signature format');
  return assembleCredential(payloadB64, Buffer.from(m[1]!, 'base64').toString('base64url'));
}

/** 開発・テスト用: 手元の秘密鍵で署名する（本番は OpenBao の transit で署名する） */
export function signCredential(privateKey: KeyObject, p: { bot: string; kid: string; exp: number }): string {
  const payloadB64 = encodePayload(p);
  return assembleCredential(payloadB64, b64urlEncode(sign(null, credentialSigningInput(payloadB64), privateKey)));
}

/** "Bot <資格情報>" から資格情報を取り出す */
export function credentialFromAuthorization(header: string | undefined): string | null {
  if (!header) return null;
  const m = /^Bot (\S+)$/i.exec(header);
  return m ? m[1]! : null;
}

export function verifyCredential(cred: string, ring: KeyRing, nowSec: number, skewSec = 60): VerifyResult {
  const parts = cred.split('.');
  if (parts.length !== 3 || parts[0] !== CREDENTIAL_PREFIX) return { ok: false, reason: 'format' };
  const payloadB64 = parts[1]!;
  const sigB64 = parts[2]!;
  if (!payloadB64 || payloadB64.length > MAX_PAYLOAD_B64 || !B64URL.test(payloadB64) || !B64URL.test(sigB64) || sigB64.length > 120) {
    return { ok: false, reason: 'format' };
  }

  // kid を取り出して鍵を選ぶ（署名を検証するまでは、payload の値は信用しない）
  let payload: unknown;
  try { payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')); } catch { return { ok: false, reason: 'payload' }; }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return { ok: false, reason: 'payload' };
  const o = payload as Record<string, unknown>;
  if (Object.keys(o).some((k) => k !== 'bot' && k !== 'kid' && k !== 'exp')) return { ok: false, reason: 'payload' };
  if (typeof o['kid'] !== 'string' || !KID.test(o['kid'])) return { ok: false, reason: 'payload' };
  if (typeof o['bot'] !== 'string' || !BOT_NAME.test(o['bot'])) return { ok: false, reason: 'payload' };
  if (typeof o['exp'] !== 'number' || !Number.isFinite(o['exp'])) return { ok: false, reason: 'payload' };

  const entry = ring.get(o['kid']);
  if (!entry) return { ok: false, reason: 'kid' };
  let good = false;
  try { good = verify(null, credentialSigningInput(payloadB64), entry.key, Buffer.from(sigB64, 'base64url')); } catch { good = false; }
  if (!good) return { ok: false, reason: 'signature' };

  // 署名は正しい。その鍵が、その Bot の資格情報を作ってよいものか
  if (o['bot'] !== entry.bot) return { ok: false, reason: 'bot' };
  if (nowSec > o['exp'] + skewSec) return { ok: false, reason: 'expired' };
  return { ok: true, bot: o['bot'], kid: o['kid'], exp: o['exp'] };
}
