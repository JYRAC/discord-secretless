import { parseTarget, type Rejection } from './target.ts';
import type { Allowlist, AuthMode } from './allowlist.ts';
import { authFor, routeLabel } from './label.ts';

/**
 * allowlist: 載っているものだけ通す（本命）。
 * denylist : 載っているものだけ拒否し、他は通す（導入初期用）。
 */
export type Policy =
  | { mode: 'allowlist'; list: Allowlist }
  | { mode: 'denylist'; list: Allowlist };

/** 照合用: エンコードされた "@"（%40）を "@" に揃える */
export function canonicalSegment(seg: string): string {
  return seg.replace(/%40/g, '@');
}

export type Denied = Rejection & { /** ログ用のラベル（検証を通った場合のみ） */ route?: string };

export type Decision =
  | {
      ok: true;
      route: string;
      auth: AuthMode;
      /** denylist モードで、どのリストにも載っていないルートか（ログ・通知用） */
      unlisted: boolean;
      /** 上流へそのまま送る生のターゲット */
      forwardTarget: string;
    }
  | Denied;

/**
 * リクエストの可否を決める唯一の入口。
 * 呼び出し側は ok のとき forwardTarget をそのまま使い、req.url を再構築・再エンコードしないこと。
 * /gateway と /gateway/bot はこの関数より前に横取りする。
 * 構文検証（parseTarget）はどのモードでも必ず通す。
 */
export function decide(policy: Policy, method: string, rawTarget: string): Decision {
  const t = parseTarget(method, rawTarget);
  if (!t.ok) return t;

  // 照合用の正規形。転送するのは常に生のパス（forwardTarget）で、ここで作る値は照合・ラベルにしか使わない。
  //  - %40 は "@" と等価（discord.js は /users/%40me のように送る。上流も同一視する）
  //  - denylist は、上流が大文字小文字を区別しない可能性に備えて小文字化して照合する（迂回防止）。
  //    allowlist は完全一致のまま（曖昧なものは通さない側に倒れる）。
  const canon = t.segments.map(canonicalSegment);
  const matchSegs = policy.mode === 'denylist' ? canon.map((s) => s.toLowerCase()) : canon;
  const hit = policy.list.match(method, matchSegs);
  const label = routeLabel(method, canon);

  if (policy.mode === 'allowlist') {
    if (!hit) return { ok: false, status: 403, reason: 'route not allowed', route: label };
    return { ok: true, route: hit.route, auth: hit.auth, unlisted: false, forwardTarget: rawTarget };
  }

  if (hit) return { ok: false, status: 403, reason: 'route denied', route: hit.route };
  return { ok: true, route: label, auth: authFor(t.segments), unlisted: true, forwardTarget: rawTarget };
}
