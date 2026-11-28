import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertSafeBind } from '../src/bind.ts';

for (const h of ['127.0.0.1', '127.1.2.3', 'localhost', '::1', '[::1]', '::ffff:127.0.0.1']) {
  test(`bind: loopback ${h} は許可`, () => assert.doesNotThrow(() => assertSafeBind(h)));
}
for (const h of ['0.0.0.0', '::', '', '[::]', '::ffff:0.0.0.0', '0.1.2.3']) {
  test(`bind: ワイルドカード ${JSON.stringify(h)} はフラグがあっても拒否`, () => {
    assert.throws(() => assertSafeBind(h));
    assert.throws(() => assertSafeBind(h, true));
  });
}
for (const h of ['100.64.1.2', '192.168.0.5', '10.0.0.1', '127.evil.example.com', 'example.com']) {
  test(`bind: 非loopback ${h} は明示フラグが必要`, () => {
    assert.throws(() => assertSafeBind(h));
    assert.doesNotThrow(() => assertSafeBind(h, true));
  });
}
