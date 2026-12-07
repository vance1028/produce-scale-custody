import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReceivingService } from '../src/core/service.mjs';
import { startHttpServer } from '../src/http/server.mjs';
import { TerminalOutbox } from '../src/devices/terminal-queue.mjs';
import { loadFixture, fixtureMessages, ingestFixture, openCanonicalBatch, approxRange } from '../src/testing/drive.mjs';

const fixture = await loadFixture();

async function startStack() {
  const service = openCanonicalBatch(new ReceivingService(), fixture);
  ingestFixture(service, fixture, fixtureMessages(fixture));
  const http = await startHttpServer(service, { port: 0, host: '127.0.0.1' });
  return { service, ...http };
}

test('HTTP：健康检查、批次报告、控制台页面与错误映射', async () => {
  const stack = await startStack();
  try {
    const health = await fetch(`${stack.url}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);

    const list = await fetch(`${stack.url}/api/batches`).then((r) => r.json());
    assert.ok(list.batches.some((b) => b.id === 'B1'));

    const report = await fetch(`${stack.url}/api/batches/B1`).then((r) => r.json());
    assert.equal(report.batch.id, 'B1');
    assert.ok(approxRange(report.routes.receivingCombined.totalNet, [17.99, 18.13]));

    const page = await fetch(`${stack.url}/console`).then((r) => r.text());
    assert.ok(page.includes('净重区间复核台'));

    const missing = await fetch(`${stack.url}/api/batches/NOPE`);
    assert.equal(missing.status, 404);
    const errBody = await missing.json();
    assert.equal(errBody.error.code, 'UNKNOWN_BATCH');

    const notFound = await fetch(`${stack.url}/api/nope`);
    assert.equal(notFound.status, 404);
  } finally {
    await new Promise((r) => stack.server.close(r));
  }
});

test('HTTP：终端断网补传幂等；不足净重交割返回 409 与缺口；补读数后交割成功', async () => {
  const stack = await startStack();
  try {
    // 离线手持终端补传（含一条重复 clientId）
    const syncRes = await fetch(`${stack.url}/api/batches/B1/terminal/sync`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ops: [
        { clientId: 'http-1', type: 'receive', tote: 'r2', at: 45 },
        { clientId: 'http-1', type: 'receive', tote: 'r2', at: 45 },
        { clientId: 'http-2', type: 'split', tote: 'r1', at: 51 },
      ] }),
    }).then((r) => r.json());
    assert.equal(syncRes.applied, 2);
    assert.equal(syncRes.results.find((x) => x.clientId === 'http-1').status, 'applied');
    // 第二次全量重放：全部幂等
    const replay = await fetch(`${stack.url}/api/batches/B1/terminal/sync`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ops: [
        { clientId: 'http-1', type: 'receive', tote: 'r2', at: 45 },
        { clientId: 'http-2', type: 'split', tote: 'r1', at: 51 },
      ] }),
    }).then((r) => r.json());
    assert.equal(replay.duplicated, 2);

    // 原始 fixture 没有单筐毛重 → 单筐交割 409
    const blocked = await fetch(`${stack.url}/api/batches/B1/settlements`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ customerId: 'buyer-a', toteId: 'r1', at: 53, idempotencyKey: 'http-r1-before' }),
    });
    assert.equal(blocked.status, 409);
    const blockedBody = await blocked.json();
    assert.equal(blockedBody.error.code, 'INSUFFICIENT_NET');
    assert.ok(blockedBody.error.details.gaps.length >= 1);

    // 经 HTTP 补入田头单筐毛重
    for (const [event, tote, value, at] of [
      ['http-fs-r1', 'r1', 12.1, 12], ['http-fs-r2', 'r2', 9.9, 20],
    ]) {
      const res = await fetch(`${stack.url}/api/batches/B1/readings`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scale: 'carry', boot: 4, event, loadIds: [tote], value, unit: 'kg', at }),
      });
      assert.equal(res.status, 201, await res.text());
    }
    // 承诺独占通过 HTTP 强制
    const alloc = await fetch(`${stack.url}/api/batches/B1/allocations`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ customerId: 'buyer-a', toteId: 'r1', at: 49 }),
    });
    assert.equal(alloc.status, 201);
    const clash = await fetch(`${stack.url}/api/batches/B1/allocations`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ customerId: 'buyer-b', toteId: 'r1', at: 50 }),
    });
    assert.equal(clash.status, 409);
    assert.equal((await clash.json()).error.code, 'TOTE_ALREADY_PROMISED');

    // 交割成功且区间正确
    const s1 = await fetch(`${stack.url}/api/batches/B1/settlements`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ customerId: 'buyer-a', toteId: 'r1', at: 53, idempotencyKey: 'http-r1' }),
    }).then((r) => r.json());
    assert.ok(approxRange(s1.settlement.range, [10.64, 10.66]));
    const s2 = await fetch(`${stack.url}/api/batches/B1/settlements`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ customerId: 'buyer-a', toteId: 'r2', at: 53, idempotencyKey: 'http-r2' }),
    }).then((r) => r.json());
    assert.ok(approxRange(s2.settlement.range, [8.34, 8.36]));

    const review = await fetch(`${stack.url}/api/customers/buyer-a/review`).then((r) => r.json());
    assert.ok(approxRange(review.totalSettledRange, [18.98, 19.02]));
  } finally {
    await new Promise((r) => stack.server.close(r));
  }
});

test('TerminalOutbox：断网时本地排队，恢复后批量同步并清空，重复 flush 安全', async () => {
  const stack = await startStack();
  const dir = mkdtempSync(join(tmpdir(), 'terminal-outbox-'));
  const queueFile = join(dir, 'outbox.jsonl');
  try {
    // 先指向一个拒绝连接的端口模拟断网
    const dead = new TerminalOutbox({ file: queueFile, endpoint: 'http://127.0.0.1:1', batchId: 'B1' });
    dead.enqueue({ clientId: 'ob-1', type: 'receive', tote: 'r9', at: 70 });
    dead.enqueue({ clientId: 'ob-2', type: 'split', tote: 'r9', at: 71 });
    await assert.rejects(() => dead.flush(), /终端同步失败/);
    assert.equal(dead.pending().length, 2, '失败后队列保留');
    assert.equal((await fetch(`${stack.url}/api/batches/B1`).then((r) => r.json())).batch.id, 'B1');

    // 网络恢复：同一个本地队列文件指向真实中心
    const live = new TerminalOutbox({ file: queueFile, endpoint: stack.url, batchId: 'B1' });
    const flushed = await live.flush();
    assert.equal(flushed.ok, true);
    assert.equal(flushed.applied, 2);
    assert.equal(live.pending().length, 0);
    const again = await live.flush();
    assert.equal(again.sent, 0);
    const ops = await fetch(`${stack.url}/api/state`).then((r) => r.json());
    assert.ok(ops.state.terminalOps['ob-1'] && ops.state.terminalOps['ob-2']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await new Promise((r) => stack.server.close(r));
  }
});

test('HTTP：田头分筐单提交后为待复核，复核接口可用', async () => {
  const stack = await startStack();
  try {
    const created = await fetch(`${stack.url}/api/batches/B1/slips`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ documentNo: 'SLIP-X', at: 11, claims: [{ toteId: 'r1', grossKg: 12.1 }] }),
    }).then((r) => r.json());
    assert.equal(created.slip.status, 'pending-review');
    const reviewed = await fetch(`${stack.url}/api/batches/B1/slip-review`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slipId: created.slip.id, decision: 'reject', at: 12, note: '与秤台单不符' }),
    }).then((r) => r.json());
    assert.equal(reviewed.slip.status, 'rejected');
  } finally {
    await new Promise((r) => stack.server.close(r));
  }
});
