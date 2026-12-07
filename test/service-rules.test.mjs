import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReceivingService, DomainError } from '../src/core/service.mjs';
import { deriveToteNet } from '../src/core/derive.mjs';
import { loadFixture, fixtureMessages, ingestFixture, openCanonicalBatch, newService, approxRange } from '../src/testing/drive.mjs';

const fixture = await loadFixture();

function expectDomain(fn, code) {
  try {
    fn();
    assert.fail(`应当抛出 ${code}`);
  } catch (err) {
    assert.ok(err instanceof DomainError, `期望 DomainError，实际 ${err.constructor.name}: ${err.message}`);
    assert.equal(err.code, code, `code=${err.code} message=${err.message}`);
    return err;
  }
}

test('完整 fixture 原始流：两法合计可证，单筐唯一净重不足且交割被拒', () => {
  const service = openCanonicalBatch(newService(), fixture);
  ingestFixture(service, fixture, fixtureMessages(fixture));
  const report = service.report('B1');

  assert.ok(approxRange(report.routes.fieldSeparate.totalNet, [18.98, 19.02]));
  assert.ok(approxRange(report.routes.receivingCombined.totalNet, [17.99, 18.13]));
  assert.equal(report.comparison.disjoint, true);
  // 没有任何单筐毛重读数 → 单筐推导为 null
  assert.equal(deriveToteNet(service.state, 'B1', 'r1'), null);
  assert.equal(deriveToteNet(service.state, 'B1', 'r2'), null);

  const err = expectDomain(() => service.settleToteNet({ batchId: 'B1', toteId: 'r1', customerId: 'buyer-a', at: 50 }),
    'INSUFFICIENT_NET');
  assert.ok(err.details.gaps.length >= 1, '应带回缺口说明');
  assert.ok(err.details.gaps.some((g) => g.includes('单筐毛重')), `缺口应指向单筐毛重: ${err.details.gaps.join(' | ')}`);
  assert.ok(err.details.provableTotals);

  // 合计范围可以先签（默认取证据更完整的田头法合计）
  const signed = service.signBatchRange({ batchId: 'B1', customerId: 'buyer-a', at: 50 });
  assert.equal(signed.settlement.kind, 'signed-range');
  assert.ok(approxRange(signed.settlement.range, [18.98, 19.02]));
});

test('方案B：便携秤先在分拣点；田头分筐单挂待复核；完成读数后才可单筐交割', () => {
  const service = newService();
  service.registerCustomer({ id: 'buyer-a' });
  service.registerScale({ scale: 'field', device: 'field-old', site: 'field' });
  service.registerScale({ scale: 'pack', device: 'pack-new', site: 'sorting' });
  service.registerScale({ scale: 'carry', device: 'roaming-scale' });
  service.openBatch({ id: 'BP', at: 10, customerId: 'buyer-a',
    order: { wantedKg: 18, minIndependentKg: 8, deadline: 56 },
    planParams: fixture.parameters.shared, totes: ['r1', 'r2'] });
  // 便携秤按方案 B 先到分拣点
  service.recordPlacement({ batchId: 'BP', scale: 'carry', at: 32, site: 'sorting' });

  service.recordCalibration({ scale: 'field', boot: 7, unit: 'jin', kind: 'stable', division: 0.1, validFrom: 0, at: 0 });
  service.recordMass({ batchId: 'BP', scale: 'field', boot: 7, event: 'sum1', loadIds: ['r1', 'r2'], value: 44, unit: 'jin', at: 10 });
  service.recordMass({ batchId: 'BP', scale: 'pack', boot: 5, event: 'sum2', loadIds: ['r1', 'r2'], value: 21.1, unit: 'kg',
    samples: [21.07, 21.11, 21.1], at: 34 });
  service.recordTareCombined({ batchId: 'BP', scale: 'carry', boot: 4, totes: ['r1', 'r2'], emptyRangeKg: [2.98, 3.08], at: 42 });
  // 田头来的一张原始分筐单（声称值，不是秤读数）
  service.recordSlip({ batchId: 'BP', documentNo: 'FIELD-SPLIT-001', at: 11, source: 'field-paper',
    claims: [{ toteId: 'r1', grossKg: 12.1, netKg: 10.65 }, { toteId: 'r2', grossKg: 9.9, netKg: 8.35 }] });
  service.recordTerminalOp({ clientId: 'older-3', batchId: 'BP', type: 'arrive', tote: 'r1', at: 48, source: 'receiving-desk-device' });

  const report = service.report('BP');
  assert.equal(report.routes.fieldSeparate.totalNet, null, '没有田头皮重，田头法合计不成立');
  assert.ok(approxRange(report.routes.receivingCombined.totalNet, [17.99, 18.13]));
  assert.equal(report.bestTotalRouteId, 'receivingCombined');
  assert.equal(report.fieldSlips[0].status, 'pending-review');
  assert.equal(report.totes.r1.slipClaims[0].status, 'pending-review');
  assert.ok(report.findings.some((f) => f.code === 'FIELD_SLIP_PENDING_REVIEW'));

  // 承诺独占仍然生效：r1 给 A 后 B 不能抢
  service.allocateTote({ batchId: 'BP', customerId: 'buyer-a', toteId: 'r1', at: 49 });
  expectDomain(() => service.allocateTote({ batchId: 'BP', customerId: 'buyer-b', toteId: 'r1', at: 50 }),
    'TOTE_ALREADY_PROMISED');
  // 只有共称 + 单据声称，不能单筐交割
  expectDomain(() => service.settleToteNet({ batchId: 'BP', customerId: 'buyer-a', toteId: 'r1', at: 50 }),
    'INSUFFICIENT_NET');
  // 单据被人工确认也不变成实测净重
  service.reviewSlip({ batchId: 'BP', slipId: report.fieldSlips[0].id, decision: 'confirm', at: 50, note: '与司机单核对' });
  assert.equal(deriveToteNet(service.state, 'BP', 'r1'), null);
  expectDomain(() => service.settleToteNet({ batchId: 'BP', customerId: 'buyer-a', toteId: 'r1', at: 51 }),
    'INSUFFICIENT_NET');

  // 中心重开后用“真正完成的读数”修订：拆筐后直接称 r1 物料
  service.recordMass({ batchId: 'BP', scale: 'carry', boot: 4, event: 'r1-content', loadIds: ['r1'],
    purpose: 'product', value: 10.65, unit: 'kg', at: 52 });
  const settled = service.settleToteNet({ batchId: 'BP', customerId: 'buyer-a', toteId: 'r1', at: 53, idempotencyKey: 'bp-r1' });
  assert.equal(settled.net.route, 'direct-product');
  assert.ok(approxRange(settled.settlement.range, [10.65, 10.65]));
});

test('同秤差值拆分可证实；组合误差绝不平均给已交割筐', () => {
  const service = newService();
  service.registerScale({ scale: 's1', site: 'sorting' });
  service.openBatch({ id: 'BD', customerId: 'c1', order: { wantedKg: 10, minIndependentKg: 3, deadline: 99 }, totes: ['a', 'b'] });
  service.recordCalibration({ scale: 's1', boot: 1, unit: 'kg', division: 0.01, validFrom: 0 });
  // 组合共称 20.0；b 单独称 8.0（同秤同代次）→ a 毛重可由差值证实为 12.0
  service.recordMass({ batchId: 'BD', scale: 's1', boot: 1, event: 'C', loadIds: ['a', 'b'], value: 20, unit: 'kg', at: 10 });
  service.recordMass({ batchId: 'BD', scale: 's1', boot: 1, event: 'Gb', loadIds: ['b'], value: 8, unit: 'kg', at: 12 });
  service.recordTare({ batchId: 'BD', scale: 's1', boot: 1, at: 14, totes: ['a', 'b'],
    emptyRangeKg: [[1.0, 1.1], [0.9, 1.0]] });

  const netA = deriveToteNet(service.state, 'BD', 'a');
  const netB = deriveToteNet(service.state, 'BD', 'b');
  assert.equal(netA.route, 'derived-split');
  assert.ok(approxRange(netA.interval, [10.9, 11.0])); // 12 - [1.0,1.1]
  assert.equal(netB.route, 'receiving-per-tote');
  assert.ok(approxRange(netB.interval, [7.0, 7.1])); // 8 - [0.9,1.0]

  // 先把 b 分批交割（冻结）
  const sb = service.settleToteNet({ batchId: 'BD', customerId: 'c1', toteId: 'b', at: 20, idempotencyKey: 'bd-b' });
  const frozenB = [...sb.settlement.range];
  // 迟到的组合读数给出不同总量（误差/复称），系统不得把差额摊到已交割的 b
  service.recordMass({ batchId: 'BD', scale: 's1', boot: 1, event: 'C-late', loadIds: ['a', 'b'], value: 20.3, unit: 'kg', at: 22 });
  const nowB = service.state.settlements.find((s) => s.id === sb.settlement.id);
  assert.deepEqual([nowB.range[0], nowB.range[1]], frozenB);
  assert.equal(service.state.settlements.filter((s) => s.toteId === 'b' && s.kind === 'settled').length, 1);
  // a 仍可按既有可证链交割（新组合读数与旧组合矛盾会进入冲突提示，但不改动 b）
  const sa = service.settleToteNet({ batchId: 'BD', customerId: 'c1', toteId: 'a', at: 24, idempotencyKey: 'bd-a' });
  assert.equal(sa.settlement.status, 'settled');
  assert.deepEqual(frozenB, [7, 7.1]);
});

test('终端离线操作幂等、实物状态推进；日志重放恢复中心状态', () => {
  const dir = mkdtempSync(join(tmpdir(), 'custody-journal-'));
  const journalPath = join(dir, 'journal.jsonl');
  try {
    const service = new ReceivingService({ journalPath });
    service.openBatch({ id: 'BO', at: 0, customerId: 'c1', order: { wantedKg: 5, minIndependentKg: 2, deadline: 99 }, totes: ['r9'] });
    const ops = [
      { clientId: 't-1', type: 'receive', tote: 'r9', at: 10, operator: '手持终端-李' },
      { clientId: 't-2', type: 'split', tote: 'r9', at: 12 },
      { clientId: 't-3', type: 'return', tote: 'r9', at: 14 },
    ];
    const r1 = service.syncTerminalOps({ batchId: 'BO', ops });
    assert.equal(r1.applied, 3);
    const r2 = service.syncTerminalOps({ batchId: 'BO', ops });
    assert.equal(r2.duplicated, 3);
    assert.equal(Object.keys(service.state.terminalOps).length, 3);
    const tote = service.state.batches.BO.totes.r9;
    assert.equal(tote.physical.receive.at, 10);
    assert.equal(tote.physical.split.at, 12);
    assert.equal(tote.physical.return.at, 14);

    // 中心重开：用同一日志重建服务，状态与幂等记录仍在
    const reopened = new ReceivingService({ journalPath });
    assert.equal(reopened.state.seq, service.state.seq);
    assert.equal(Object.keys(reopened.state.terminalOps).length, 3);
    assert.equal(reopened.state.batches.BO.totes.r9.physical.split.at, 12);
    const again = reopened.syncTerminalOps({ batchId: 'BO', ops: [ops[0]] });
    assert.equal(again.duplicated, 1);

    // 已收/已交割筐遇到旧秤迟到单筐读数：留痕、不新增可发/承诺
    reopened.recordMass({ batchId: 'BO', scale: 'old', boot: 1, event: 'g', loadIds: ['r9'], value: 4, unit: 'kg', at: 11 });
    reopened.recordTare({ batchId: 'BO', scale: 'old', boot: 1, at: 13, totes: ['r9'], emptyRangeKg: [[0.8, 0.9]] });
    reopened.allocateTote({ batchId: 'BO', customerId: 'c1', toteId: 'r9', at: 15 });
    reopened.settleToteNet({ batchId: 'BO', customerId: 'c1', toteId: 'r9', at: 16, idempotencyKey: 'bo-r9' });
    const beforeLate = reopened.state.settlements.find((s) => s.idempotencyKey === 'bo-r9').range;
    reopened.recordMass({ batchId: 'BO', scale: 'old', boot: 1, event: 'late', loadIds: ['r9'], value: 4.1, unit: 'kg', at: 20 });
    const after = reopened.state.settlements.find((s) => s.idempotencyKey === 'bo-r9');
    assert.deepEqual([after.range[0], after.range[1]], beforeLate);
    assert.ok(reopened.state.findings.some((f) => f.code === 'LATE_READING_FOR_SETTLED_TOTE'));
    assert.equal(reopened.state.allocations.filter((a) => a.toteId === 'r9').length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('多批独立：活跃批之外开新批，筐不可跨活跃批，归档各自取证', () => {
  const service = newService();
  service.openBatch({ id: 'B1', at: 0, customerId: 'a', order: { wantedKg: 18, minIndependentKg: 8, deadline: 56 }, totes: ['r1', 'r2'] });
  // B1 仍在称重（只有一条组合读数）
  service.recordCalibration({ scale: 'field', boot: 7, unit: 'jin', division: 0.1, validFrom: 0 });
  service.recordMass({ batchId: 'B1', scale: 'field', boot: 7, event: 'sum1', loadIds: ['r1', 'r2'], value: 44, unit: 'jin', at: 10 });

  // r1 不能同时进 B2
  expectDomain(() => service.openBatch({ id: 'B2', at: 1, customerId: 'b', totes: ['r1', 'r3'] }),
    'TOTE_IN_ACTIVE_BATCH');

  service.openBatch({ id: 'B2', at: 1, customerId: 'b', order: { wantedKg: 10, minIndependentKg: 5, deadline: 56 },
    planParams: fixture.parameters.shared, totes: [{ id: 'r3', registeredTareKg: [1.2, 1.5] }, { id: 'r4', registeredTareKg: [1.1, 1.4] }] });
  service.registerScale({ scale: 'carry', site: 'sorting' });
  service.recordMass({ batchId: 'B2', scale: 'carry', boot: 4, event: 'g3', loadIds: ['r3'], value: 7.2, unit: 'kg', at: 58 });
  service.recordMass({ batchId: 'B2', scale: 'carry', boot: 4, event: 'g4', loadIds: ['r4'], value: 6.4, unit: 'kg', at: 59 });
  service.recordTare({ batchId: 'B2', scale: 'carry', boot: 4, at: 60, totes: ['r3', 'r4'], emptyRangeKg: [[1.3, 1.34], [1.2, 1.26]] });
  service.settleToteNet({ batchId: 'B2', customerId: 'b', toteId: 'r3', at: 62 });
  service.settleToteNet({ batchId: 'B2', customerId: 'b', toteId: 'r4', at: 62 });

  const arch1 = service.archive('B1');
  const arch2 = service.archive('B2');
  assert.equal(arch1.batch.id, 'B1');
  assert.ok(!arch1.evidenceIndex.readings.some((r) => r.event === 'g3'));
  assert.equal(arch2.totes.length, 2);
  assert.ok(arch2.evidenceIndex.readings.some((r) => r.event === 'g3'));
  // B1 仍 open，报告仍可随时取
  assert.equal(service.report('B1').batch.status, 'open');
  // 关闭 B1 后 r1/r2 释放，可被后续批复用
  service.closeBatch('B1', 70);
  service.openBatch({ id: 'B3', at: 71, customerId: 'a', totes: ['r1'] });
  assert.equal(service.state.toteIndex.r1.batchId, 'B3');
});

test('原始分度读数保留但不进千克交割；未知设备来件不丢不瞎算', () => {
  const service = newService();
  service.openBatch({ id: 'BU', customerId: 'c', order: { wantedKg: 1, minIndependentKg: 0.2, deadline: 9 }, totes: ['u1'] });
  service.recordCalibration({ scale: 'old', boot: 8, unit: 'division', kind: 'default', division: 1, validFrom: 25 });
  const r = service.recordMass({ batchId: 'BU', scale: 'old', boot: 8, event: 'raw', loadIds: ['u1'], value: 1234, unit: 'division', at: 30 });
  assert.equal(r.reading.kg, null);
  assert.equal(r.reading.conversion.convertible, false);
  const report = service.report('BU');
  assert.ok(report.findings.some((f) => f.code === 'UNCONVERTIBLE_READING'));
  expectDomain(() => service.settleToteNet({ batchId: 'BU', toteId: 'u1' }), 'INSUFFICIENT_NET');

  const unknown = service.ingestDeviceMessage({ device: 'mystery', boot: 1, position: 1, at: 1, kind: 'future-kind', body: { x: 1 } });
  assert.equal(unknown.ignored, true);
  assert.equal(service.state.unrouted.length, 1);

  // 消息去重：同一 device#boot#position 重复投递只处理一次
  const msg = { device: 'd', boot: 1, position: 7, at: 1, kind: 'bin', body: { tote: 'u1', observedAt: 1, state: 'dry', deltaKg: [0, 0.1] } };
  const a = service.ingestDeviceMessage(msg);
  const b = service.ingestDeviceMessage(msg);
  assert.ok(!a.duplicated);
  assert.equal(b.duplicated, true);
});

test('买方复查跨批汇总并附两法差异与证据索引', () => {
  const service = openCanonicalBatch(newService(), fixture);
  ingestFixture(service, fixture, fixtureMessages(fixture));
  // 补田头分筐毛重并交割 A 的两只筐
  service.recordMass({ batchId: 'B1', scale: 'carry', boot: 4, event: 'fs-r1', loadIds: ['r1'], value: 12.1, unit: 'kg', at: 12 });
  service.recordMass({ batchId: 'B1', scale: 'carry', boot: 4, event: 'fs-r2', loadIds: ['r2'], value: 9.9, unit: 'kg', at: 20 });
  service.allocateTote({ batchId: 'B1', customerId: 'buyer-a', toteId: 'r1', at: 49 });
  service.allocateTote({ batchId: 'B1', customerId: 'buyer-a', toteId: 'r2', at: 49 });
  service.settleToteNet({ batchId: 'B1', customerId: 'buyer-a', toteId: 'r1', idempotencyKey: 'k-r1' });
  service.settleToteNet({ batchId: 'B1', customerId: 'buyer-a', toteId: 'r2', idempotencyKey: 'k-r2' });
  const review = service.customerReview('buyer-a');
  assert.equal(review.batches.length, 1);
  assert.ok(approxRange(review.totalSettledRange, [18.98, 19.02]));
  assert.equal(review.commitmentMetAtBound, true);
  assert.equal(review.batches[0].myToteDeliveries.length, 2);
  assert.ok(review.batches[0].evidenceIndex.calibrations.length >= 2);
});
