import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IdentifyBudget } from '../../src/gateway/identify-budget.ts';

const clock = (start = 1_000_000) => { let t = start; return { now: () => t, advance: (ms: number) => { t += ms; } }; };

test('間隔: 連続する予約は spacing ずつ後ろにずれる', () => {
  const c = clock();
  const b = new IdentifyBudget({ spacingMs: 5000, now: c.now });
  assert.deepEqual(b.reserve(), { ok: true, waitMs: 0 });
  assert.deepEqual(b.reserve(), { ok: true, waitMs: 5000 });
  assert.deepEqual(b.reserve(), { ok: true, waitMs: 10_000 });
  c.advance(20_000);
  assert.deepEqual(b.reserve(), { ok: true, waitMs: 0 }, '時間が経てば待たなくてよい');
});

test('日次上限: 尽きたら拒否し、最古の枠が窓を出るまでの時間を返す。窓を過ぎれば回復', () => {
  const c = clock();
  const b = new IdentifyBudget({ dailyLimit: 3, spacingMs: 0, windowMs: 10_000, now: c.now });
  b.reserve(); c.advance(1000); b.reserve(); c.advance(1000); b.reserve();
  assert.equal(b.remaining, 0);
  const r = b.reserve();
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.retryAfterMs, 8000);
  c.advance(8000);
  assert.equal(b.reserve().ok, true);
});

test('syncUsed: Discord が報告する使用済み数まで補い、上限は超えない。減らしはしない', () => {
  const c = clock();
  const b = new IdentifyBudget({ dailyLimit: 900, spacingMs: 0, now: c.now });
  b.syncUsed(10);
  assert.equal(b.remaining, 890);
  b.syncUsed(5); // 自分の記録のほうが多ければ、そのまま
  assert.equal(b.remaining, 890);
  b.reserve();
  assert.equal(b.remaining, 889);
  b.syncUsed(5000);
  assert.equal(b.remaining, 0);
  assert.equal(b.reserve().ok, false);
});

test('onLow: 残りが1割以下で通知される', () => {
  const lows: number[] = [];
  const b = new IdentifyBudget({ dailyLimit: 10, spacingMs: 0, onLow: (n) => lows.push(n) });
  for (let i = 0; i < 10; i++) b.reserve();
  assert.deepEqual(lows, [1, 0]);
});
