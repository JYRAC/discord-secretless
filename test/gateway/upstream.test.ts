import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startEnv, connect, Worker, sleep, until, TOKEN, type Env } from '../helpers/gwHarness.ts';

const envs: Env[] = [];
after(async () => { for (const e of envs) await e.close(); });
async function env(o: Parameters<typeof startEnv>[0] = {}) { const e = await startEnv(o); envs.push(e); return e; }
async function boot(e: Env): Promise<{ w: Worker; sid: string }> {
  const w = await connect(e);
  w.identify();
  await w.waitFor(() => w.dispatches().length >= 3);
  return { w, sid: w.frames.find((f) => f.t === 'READY').d.session_id };
}

test('上流の op:7 RECONNECT: 下流は切れずに、ブローカーが RESUME で復帰する（IDENTIFY なし・欠落なし）', async () => {
  const e = await env();
  const { w, sid } = await boot(e);
  e.gw.sendOp(7);
  const sMid = e.gw.dispatch('MESSAGE_CREATE', { n: 'during-reconnect' });
  await until(() => e.gw.resumes.length === 1 && e.gw.hasConnection(), 3000, 'resume');
  const r = e.gw.resumes[0]!;
  assert.equal(r.token, TOKEN);
  assert.equal(r.session_id, sid);
  assert.ok(e.gw.connections[1]!.startsWith('/resume-1'), `resume URL を使う: ${e.gw.connections[1]}`);
  const sLive = e.gw.dispatch('MESSAGE_CREATE', { n: 'after' });
  await w.waitFor(() => w.dispatches().find((f) => f.s === sLive));
  const msgs = w.dispatches().filter((f) => f.t === 'MESSAGE_CREATE');
  assert.deepEqual(msgs.map((f) => f.s), [sMid, sLive], '1回ずつ、順序通り');
  assert.equal(w.closed, null);
  assert.equal(e.gw.identifies.length, 1);
  assert.ok(!w.dispatches().some((f) => f.t === 'RESUMED'), '上流の RESUMED は下流へ流さない');
});

for (const code of [4000, 4001, 4002, 4003, 4005, 4008]) {
  test(`上流が ${code} で閉じる → RESUME で復帰（下流は切れない）`, async () => {
    const e = await env();
    const { w } = await boot(e);
    e.gw.closeCurrent(code);
    await until(() => e.gw.resumes.length === 1 && e.gw.hasConnection(), 3000, 'resume');
    const s = e.gw.dispatch('MESSAGE_CREATE', {});
    await w.waitFor(() => w.dispatches().find((f) => f.s === s));
    assert.equal(w.closed, null);
    assert.equal(e.gw.identifies.length, 1);
  });
}

test('上流の突然の切断（1006）→ RESUME で復帰', async () => {
  const e = await env();
  const { w } = await boot(e);
  e.gw.terminateCurrent();
  await until(() => e.gw.resumes.length === 1 && e.gw.hasConnection(), 3000, 'resume');
  assert.equal(w.closed, null);
});

for (const code of [1000, 1001, 4007, 4009]) {
  test(`上流が ${code} で閉じる → セッション喪失。下流は 4007 で閉じられ、次の IDENTIFY は新セッション`, async () => {
    const e = await env();
    const { w } = await boot(e);
    e.gw.closeCurrent(code);
    assert.equal((await w.waitClose()).code, 4007);
    assert.equal(e.gw.resumes.length, 0);
    await until(() => e.broker.info().upstream === 'none');
    const w2 = await connect(e);
    w2.identify();
    const ready = await w2.nextDispatch('READY');
    assert.equal(ready.d.session_id, 'session-2');
    assert.equal(e.gw.identifies.length, 2);
  });
}

test('上流の op:9 d:false → セッション喪失（下流 4007）', async () => {
  const e = await env();
  const { w } = await boot(e);
  e.gw.sendOp(9, false);
  assert.equal((await w.waitClose()).code, 4007);
});

test('上流の op:9 d:true → 待ってから RESUME で復帰', async () => {
  const e = await env();
  const { w } = await boot(e);
  e.gw.sendOp(9, true);
  await until(() => e.gw.resumes.length === 1 && e.gw.hasConnection(), 3000, 'resume');
  assert.equal(w.closed, null);
});

for (const code of [4004, 4010, 4011, 4012, 4013, 4014]) {
  test(`上流の致命エラー ${code}: 再接続せず、同じコードを下流へ伝える`, async () => {
    const e = await env();
    const { w } = await boot(e);
    e.gw.closeCurrent(code);
    assert.equal((await w.waitClose()).code, code);
    await sleep(300);
    assert.equal(e.gw.connections.length, 1, '再接続ループにならない');
    assert.equal(e.gw.resumes.length, 0);
  });
}

test('トークンが不正（Discord が 4004 で拒否）: 下流へ 4004 を伝え、再試行しない', async () => {
  const e = await env({ token: 'bad.token.' + 'y'.repeat(40) });
  const w = await connect(e);
  w.identify();
  assert.equal((await w.waitClose()).code, 4004);
  await sleep(300);
  assert.equal(e.gw.identifies.length, 1);
  assert.equal(e.gw.connections.length, 1);
});

test('ゾンビ接続（ハートビート ACK が来ない）→ 閉じて RESUME', async () => {
  const e = await env({ gwHeartbeatMs: 60 });
  const { w } = await boot(e);
  e.gw.setAcks(false);
  await until(() => e.gw.resumes.length >= 1, 3000, 'zombie resume');
  e.gw.setAcks(true);
  assert.equal(w.closed, null);
  assert.equal(e.gw.identifies.length, 1);
  assert.ok(e.logs.some((l) => l.event === 'zombie'));
});

test('Gateway URL の取得が一時的に失敗しても、バックオフして接続できる', async () => {
  let n = 0;
  let url = '';
  const e = await env({ upstream: { getGatewayUrl: async () => { if (n++ < 2) throw new Error('boom'); return url; } } });
  url = e.gw.url;
  const w = await connect(e);
  w.identify();
  await w.nextDispatch('READY');
  assert.equal(e.gw.identifies.length, 1);
  assert.ok(n >= 3);
});

test('RESUME 中の op:9 d:false → セッション喪失として扱う', async () => {
  const e = await env();
  const { w } = await boot(e);
  e.gw.closeCurrent(4000);
  await until(() => e.gw.resumes.length === 1);
  e.gw.sendOp(9, false);
  assert.equal((await w.waitClose()).code, 4007);
});

test('RESUME が繰り返し失敗したら maxResumeAttempts でセッション喪失とする（無限に再試行しない）', async () => {
  const e = await env({ upstream: { maxResumeAttempts: 3 } });
  const { w } = await boot(e);
  e.gw.refuseConnections(true);
  e.gw.closeCurrent(4000);
  assert.equal((await w.waitClose(4000)).code, 4007);
  const n = e.gw.connections.length;
  assert.equal(n, 1 + 3, `最初の接続 + 試行3回 (実際 ${n})`);
  await sleep(300);
  assert.equal(e.gw.connections.length, n, '以後は試行しない');
  assert.equal(e.broker.info().upstream, 'none');
});

test('IDENTIFY 予算: 上限に達したら新セッションを拒否（下流 1013）し、上流へ IDENTIFY しない', async () => {
  const e = await env({ budget: { dailyLimit: 1 } });
  const { w } = await boot(e);
  w.ws.terminate();
  await until(() => !e.broker.info().attached);
  const w2 = await connect(e);
  w2.identify({ intents: 1 << 0 }); // 使い回せない → 新セッションが必要
  assert.equal((await w2.waitClose()).code, 1013);
  assert.equal(e.gw.identifies.length, 1);
});

test('IDENTIFY 間隔: 連続する新セッションは spacing を空けて送られる', async () => {
  const e = await env({ budget: { spacingMs: 350 } });
  const w1 = await connect(e);
  w1.identify();
  await w1.nextDispatch('READY');
  const t1 = Date.now();
  w1.ws.terminate();
  await until(() => !e.broker.info().attached);
  const w2 = await connect(e);
  w2.identify({ intents: 1 << 0 });
  await w2.nextDispatch('READY');
  assert.ok(Date.now() - t1 >= 300, `dt=${Date.now() - t1}`);
});

test('Broker.close(): 下流・上流を片付ける', async () => {
  const e = await env();
  const { w } = await boot(e);
  e.broker.close();
  await w.waitClose();
  await until(() => !e.gw.hasConnection());
});

test('READY 前に接続が切れたら、IDENTIFY をやり直して復帰する（下流は切れない）', async () => {
  const e = await env();
  e.gw.failNextIdentify();
  const w = await connect(e);
  w.identify();
  await w.nextDispatch('READY');
  assert.equal(e.gw.identifies.length, 2, '失敗した1回 + やり直し1回');
  assert.equal(e.gw.resumes.length, 0, 'セッションが無いので RESUME ではない');
  assert.equal(w.closed, null);
});
