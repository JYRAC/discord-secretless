// 許可リスト: "METHOD /path" の静的リスト。ワイルドカードなし。
// プレースホルダは :id / :token / :emoji のみで、それぞれ厳密な形式にだけマッチする。

import { ALLOWED_METHODS } from './target.ts';

export type AuthMode = 'bot' | 'none';
export type ParamName = 'id' | 'token' | 'emoji';

const PARAM_ORDER: readonly ParamName[] = ['id', 'emoji', 'token'];

export const PARAM_PATTERNS: Record<ParamName, RegExp> = {
  id: /^\d{17,20}$/,
  token: /^[A-Za-z0-9_-]{20,256}$/,
  // unicode絵文字は %XX 列（キーキャップは先頭に 0-9#* が付く）。
  // カスタム絵文字は discord.js が ":" を非エンコードのまま入れる（name:id / a:name:id）。%3A 形式も許容。
  emoji: /^(?:[0-9#*]?(?:%[0-9A-F]{2})+|(?:a(?::|%3A))?[A-Za-z0-9_]{2,32}(?::|%3A)\d{17,20})$/,
};

const LITERAL = /^[A-Za-z0-9_@-]+$/;

export interface RouteEntry {
  readonly method: string;
  readonly route: string; // 表示・ログ用に正規化した "METHOD /path"
  readonly auth: AuthMode;
}

class Node {
  literals = new Map<string, Node>();
  params = new Map<ParamName, Node>();
  terminal: RouteEntry | null = null;
}

export class Allowlist {
  private roots = new Map<string, Node>();
  readonly size: number;

  constructor(entries: ReadonlyArray<{ route: string; auth?: AuthMode | undefined }>) {
    let n = 0;
    for (const e of entries) {
      this.add(e.route, e.auth ?? 'bot');
      n++;
    }
    this.size = n;
  }

  private add(spec: string, auth: AuthMode): void {
    const m = /^([A-Z]+)\s+(\/\S*)$/.exec(spec.trim());
    if (!m) throw new Error(`allowlist: invalid route syntax: ${JSON.stringify(spec)}`);
    const method = m[1]!;
    const path = m[2]!;
    if (!ALLOWED_METHODS.has(method)) throw new Error(`allowlist: unsupported method in ${JSON.stringify(spec)}`);
    if (auth !== 'bot' && auth !== 'none') throw new Error(`allowlist: invalid auth in ${JSON.stringify(spec)}`);

    const segs = path.slice(1).split('/');
    let node = this.roots.get(method);
    if (!node) this.roots.set(method, (node = new Node()));

    for (const seg of segs) {
      if (seg.startsWith(':')) {
        const name = seg.slice(1) as ParamName;
        if (!PARAM_ORDER.includes(name)) throw new Error(`allowlist: unknown placeholder ${seg} in ${JSON.stringify(spec)}`);
        // 同じ位置に別種のプレースホルダを置くと、1つの生セグメントが複数にマッチし得るので禁止
        if (node.params.size > 0 && !node.params.has(name)) {
          throw new Error(`allowlist: ambiguous placeholders at same position in ${JSON.stringify(spec)}`);
        }
        let next = node.params.get(name);
        if (!next) node.params.set(name, (next = new Node()));
        node = next;
      } else {
        if (!LITERAL.test(seg)) throw new Error(`allowlist: invalid literal segment ${JSON.stringify(seg)} in ${JSON.stringify(spec)}`);
        let next = node.literals.get(seg);
        if (!next) node.literals.set(seg, (next = new Node()));
        node = next;
      }
    }
    if (node.terminal) throw new Error(`allowlist: duplicate route ${JSON.stringify(spec)}`);
    node.terminal = { method, route: `${method} /${segs.join('/')}`, auth };
  }

  /** 生セグメント列に対して照合する。リテラル優先、次にプレースホルダ。 */
  match(method: string, segments: readonly string[]): RouteEntry | null {
    const root = this.roots.get(method);
    if (!root) return null;
    return walk(root, segments, 0);
  }
}

function walk(node: Node, segs: readonly string[], i: number): RouteEntry | null {
  if (i === segs.length) return node.terminal;
  const seg = segs[i]!;

  const lit = node.literals.get(seg);
  if (lit) {
    const r = walk(lit, segs, i + 1);
    if (r) return r;
  }
  for (const name of PARAM_ORDER) {
    const child = node.params.get(name);
    if (child && PARAM_PATTERNS[name].test(seg)) {
      const r = walk(child, segs, i + 1);
      if (r) return r;
    }
  }
  return null;
}

/** allowlist.json をパースして検証する。 */
export function parseAllowlist(json: unknown): Allowlist {
  if (typeof json !== 'object' || json === null) throw new Error('allowlist: root must be an object');
  const obj = json as Record<string, unknown>;
  if (obj['version'] !== 1) throw new Error('allowlist: unsupported version');
  const routes = obj['routes'];
  if (!Array.isArray(routes)) throw new Error('allowlist: routes must be an array');

  const entries = routes.map((r, idx) => {
    if (typeof r === 'string') return { route: r };
    if (typeof r === 'object' && r !== null) {
      const o = r as Record<string, unknown>;
      const extra = Object.keys(o).filter((k) => k !== 'route' && k !== 'auth');
      if (extra.length) throw new Error(`allowlist: unknown keys ${extra.join(',')} at index ${idx}`);
      if (typeof o['route'] !== 'string') throw new Error(`allowlist: route must be a string at index ${idx}`);
      const auth = o['auth'];
      if (auth !== undefined && auth !== 'bot' && auth !== 'none') throw new Error(`allowlist: invalid auth at index ${idx}`);
      return { route: o['route'], auth: auth as AuthMode | undefined };
    }
    throw new Error(`allowlist: invalid entry at index ${idx}`);
  });
  return new Allowlist(entries);
}
