import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startEnv, connect, Worker, sleep, until, TOKEN, type Env } from '../helpers/gwHarness.ts';

const envs: Env[] = [];
after(async () => { for (const e of envs) await e.close(); });
async function env(o: Parameters<typeof startEnv>[0] = {}) { const e = await startEnv(o); envs.push(e); return e; }

/** ワーカーを起動して READY と GUILD_CREATE x2 まで受け取る */
async function boot(e: Env): Promise<{ w: Worker; sid: string; lastS: number }> {
  const w = await connect(e);
  w.identify();
  await w.waitFor(() => w.dispatches().length >= 3);
  const ready = w.frames.find((f) => f.t === 'READY');
  return { w, sid: ready.d.session_id, lastS: w.dispatches().at(-1).s };
}
const type = (f: any) => f.t as string;

test('RESUME: 切断中のイベントが欠落・重複なく順序通りに再送され、IDENTIFY は消費されない', async () => {
  const e = await env();
  const { w, sid, lastS } = await boot(e);
  w.ws.terminate();
  await until(() => !e.broker.info().attached);
  const s1 = e.gw.dispatch('MESSAGE_CREATE', { content: 'a' });
  const s2 = e.gw.dispatch('MESSAGE_CREATE', { content: 'b' });
  await until(() => e.broker.info().bufferBytes > 0 && e.gw.seq === s2);
  await sleep(60);

  const w2 = await connect(e);
  w2.resume(sid, lastS);
  await w2.nextDispatch('RESUMED');
  const d = w2.dispatches();
  assert.deepEqual(d.map(type), ['MESSAGE_CREATE', 'MESSAGE_CREATE', 'RESUMED']);
  assert.deepEqual(d.slice(0, 2).map((f) => f.s), [s1, s2]);
  assert.equal(e.gw.identifies.length, 1, 'IDENTIFY は 1 回だけ');

  const s3 = e.gw.dispatch('MESSAGE_CREATE', { content: 'live' });
  await w2.waitFor(() => w2.dispatches().find((f) => f.s === s3 && f.t === 'MESSAGE_CREATE'));
});

test('RESUME: 途中まで受け取っていた場合は、その続きだけが届く', async () => {
  const e = await env();
  const { w, sid } = await boot(e);
  for (let i = 0; i < 5; i++) e.gw.dispatch('MESSAGE_CREATE', { n: i });
  await w.waitFor(() => w.dispatches().length >= 8);
  const got = w.dispatches().find((f) => f.d.n === 2)!; // n=0..2 までは受け取った扱い
  w.ws.terminate();
  await until(() => !e.broker.info().attached);
  const w2 = await connect(e);
  w2.resume(sid, got.s);
  await w2.nextDispatch('RESUMED');
  assert.deepEqual(w2.dispatches().filter((f) => f.t === 'MESSAGE_CREATE').map((f) => f.d.n), [3, 4]);
});

test('新しい IDENTIFY は、新しい上流セッションを作る（intents が違っても同じでも）', async () => {
  const e = await env();
  const { w } = await boot(e);
  w.ws.terminate();
  await until(() => !e.broker.info().attached);
  const w2 = await connect(e);
  w2.identify({ intents: 1 << 0 });
  const ready = await w2.nextDispatch('READY');
  assert.equal(ready.d.session_id, 'session-2');
  assert.equal(e.gw.identifies.length, 2);
  assert.equal(e.gw.identifies[1]!.intents, 1);
});

test('猶予切れ: 上流が閉じられ、次の IDENTIFY は新しいセッションになる', async () => {
  const e = await env({ broker: { graceMs: 150 } });
  const { w } = await boot(e);
  w.ws.terminate();
  await until(() => e.broker.info().upstream === 'none', 1500, 'grace expiry');
  await until(() => !e.gw.hasConnection());
  const w2 = await connect(e);
  w2.identify();
  const ready = await w2.nextDispatch('READY');
  assert.equal(ready.d.session_id, 'session-2');
  assert.equal(e.gw.identifies.length, 2);
});

test('猶予内に戻れば、猶予タイマーは解除され上流は維持される', async () => {
  const e = await env({ broker: { graceMs: 300 } });
  const { w, sid, lastS } = await boot(e);
  w.ws.terminate();
  await until(() => !e.broker.info().attached);
  await sleep(150);
  const w2 = await connect(e);
  w2.resume(sid, lastS);
  await w2.nextDispatch('RESUMED');
  await sleep(450);
  assert.equal(e.broker.info().upstream, 'ready');
  assert.ok(e.gw.hasConnection());
});

test('RESUME 拒否: 未知の session_id / 未来の seq / セッションなし → op:9 d:false、接続は維持され IDENTIFY できる', async () => {
  const e = await env();
  const w0 = await connect(e);
  w0.resume('nope', 5); // 上流セッションが無い
  await w0.waitFor(() => w0.frames.find((f) => f.op === 9));
  assert.equal(w0.frames.find((f) => f.op === 9).d, false);
  assert.equal(w0.closed, null);
  w0.identify();
  await w0.waitFor(() => w0.dispatches().length >= 3);
  const sid = w0.frames.find((f) => f.t === 'READY').d.session_id;
  w0.ws.terminate();
  await until(() => !e.broker.info().attached);

  const w1 = await connect(e);
  w1.resume('other-session', 1);
  w1.resume(sid, 999); // 未来の seq
  await w1.waitFor(() => w1.frames.filter((f) => f.op === 9).length >= 2);
  assert.equal(w1.closed, null);
  w1.resume(sid, 3); // 正しい
  await w1.nextDispatch('RESUMED');
});

test('バッファがあふれたら、古い位置からの RESUME は拒否され、IDENTIFY は新セッションになる', async () => {
  const e = await env({ broker: { maxBufferBytes: 1500 } });
  const { w, sid, lastS } = await boot(e);
  w.ws.terminate();
  await until(() => !e.broker.info().attached);
  for (let i = 0; i < 8; i++) e.gw.dispatch('MESSAGE_CREATE', { pad: 'x'.repeat(400) });
  await until(() => e.gw.seq >= lastS + 8);
  await sleep(80);

  const w2 = await connect(e);
  w2.resume(sid, lastS);
  await w2.waitFor(() => w2.frames.find((f) => f.op === 9));
  w2.identify();
  const ready = await w2.nextDispatch('READY');
  assert.equal(ready.d.session_id, 'session-2', 'あふれたセッションは再利用しない');
  assert.equal(e.gw.identifies.length, 2);
});

test('バッファがあふれていても、残っている範囲からの RESUME は成功する', async () => {
  const e = await env({ broker: { maxBufferBytes: 2000 } });
  const { w, sid } = await boot(e);
  for (let i = 0; i < 8; i++) e.gw.dispatch('MESSAGE_CREATE', { n: i, pad: 'x'.repeat(300) });
  await w.waitFor(() => w.dispatches().length >= 11);
  const recent = w.dispatches().at(-1).s;
  e.gw.dispatch('MESSAGE_CREATE', { n: 100, pad: 'y'.repeat(300) });
  await w.waitFor(() => w.dispatches().length >= 12);
  w.ws.terminate();
  await until(() => !e.broker.info().attached);
  const w2 = await connect(e);
  w2.resume(sid, recent);
  await w2.nextDispatch('RESUMED');
  assert.deepEqual(w2.dispatches().filter((f) => f.t === 'MESSAGE_CREATE').map((f) => f.d.n), [100]);
});

test('ログとフレームにトークンが出ない（RESUME 経路を含む）', async () => {
  const e = await env();
  const { w, sid, lastS } = await boot(e);
  w.ws.terminate();
  await until(() => !e.broker.info().attached);
  const w2 = await connect(e);
  w2.resume(sid, lastS);
  await w2.nextDispatch('RESUMED');
  assert.ok(!w2.raws.join('\n').includes(TOKEN));
  assert.ok(!JSON.stringify(e.logs).includes(TOKEN));
});

test('猶予: 戻ってすぐ再び切れても、猶予は2回目の切断から数え直される（最初のタイマーで早期に捨てない）', async () => {
  const e = await env({ broker: { graceMs: 300 } });
  const { w, sid, lastS } = await boot(e);
  w.ws.terminate();
  await until(() => !e.broker.info().attached);
  await sleep(150); // 最初の猶予の半分が経過
  const w2 = await connect(e);
  w2.resume(sid, lastS);
  await w2.nextDispatch('RESUMED');
  w2.ws.terminate(); // 2回目の切断（ここから 300ms の猶予）
  await until(() => !e.broker.info().attached);
  await sleep(220); // 最初のタイマー（約150ms後に満了）を越えるが、2回目の猶予内
  assert.equal(e.broker.info().upstream, 'ready', '上流はまだ保持されている');
  const w3 = await connect(e);
  w3.resume(sid, lastS);
  await w3.nextDispatch('RESUMED');
});

test('【回帰】ワーカー再起動（新しい IDENTIFY）に、処理済みの過去イベントを再配信しない', async () => {
  const e = await env();
  const { w } = await boot(e);
  e.gw.dispatch('MESSAGE_CREATE', { content: 'already handled by the previous process' });
  await w.nextDispatch('MESSAGE_CREATE');
  w.ws.terminate();
  await until(() => !e.broker.info().attached);

  const w2 = await connect(e);
  w2.identify();
  await w2.waitFor(() => w2.dispatches().length >= 3);
  await sleep(100);
  assert.equal(w2.dispatches().filter((f) => f.t === 'MESSAGE_CREATE').length, 0, '過去の MESSAGE_CREATE を再配信してはいけない（コマンドが二重実行される）');
  assert.deepEqual(w2.dispatches().map((f) => f.t), ['READY', 'GUILD_CREATE', 'GUILD_CREATE']);
  assert.equal(e.gw.identifies.length, 2, '新しい IDENTIFY は新しい上流セッションで応える');
});
