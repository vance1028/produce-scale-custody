import test from 'node:test';
import assert from 'node:assert/strict';
import {
  interval, point, add, subtract, scale, intersect, combineObservations,
  sampleStats, fromPair, kg3, formatRange,
} from '../src/core/interval.mjs';
import { CalibrationRegistry, convertMassValue, normalizeCalibration } from '../src/core/units.mjs';
import { evaluatePlacementPlans } from '../src/core/planner.mjs';

test('区间运算按交叉界点相减，保持克级归一', () => {
  const gross = point(12.1);
  const tare = fromPair([1.44, 1.46]);
  assert.deepEqual(subtract(gross, tare), { lo: 10.64, hi: 10.66 });
  assert.deepEqual(add(fromPair([1.44, 1.46]), fromPair([1.54, 1.56])), { lo: 2.98, hi: 3.02 });
  assert.deepEqual(subtract(interval(21.07, 21.11), interval(2.98, 3.08)), { lo: 17.99, hi: 18.13 });
  assert.equal(kg3(44 * 0.5), 22);
});

test('重复区间观测取交集；矛盾时给包络并标记 conflict', () => {
  const ok = combineObservations([fromPair([1.44, 1.46]), fromPair([1.45, 1.47])]);
  assert.equal(ok.conflict, false);
  assert.deepEqual(ok.interval, { lo: 1.45, hi: 1.46 });
  const bad = combineObservations([fromPair([1.0, 1.2]), fromPair([1.5, 1.8])]);
  assert.equal(bad.conflict, true);
  assert.deepEqual(bad.interval, { lo: 1, hi: 1.8 });
});

test('样本统计给出包络与均值', () => {
  const s = sampleStats([21.07, 21.11, 21.1]);
  assert.equal(s.count, 3);
  assert.deepEqual(s.envelope, { lo: 21.07, hi: 21.11 });
  assert.equal(s.mean, 21.093);
});

test('斤标定按 0.5 换算，44 斤=22kg', () => {
  const reg = new CalibrationRegistry();
  reg.record(normalizeCalibration({ scale: 'field', boot: 7, unit: 'jin', kind: 'stable', division: 0.1, validFrom: 0 }));
  const cal = reg.get('field', 7);
  const r = convertMassValue({ value: 44, unit: 'jin', scale: 'field', boot: 7, calibration: cal });
  assert.equal(r.conversion.convertible, true);
  assert.deepEqual(r.kg, { lo: 22, hi: 22 });
});

test('换电后原始分度标定没有千克锚点时不可换算，但旧代次标定保留', () => {
  const reg = new CalibrationRegistry();
  reg.record({ scale: 'field', boot: 7, unit: 'jin', division: 0.1, validFrom: 0 });
  reg.record({ scale: 'field', boot: 8, unit: 'division', kind: 'default', division: 1, validFrom: 25 });
  const raw = convertMassValue({ value: 44, unit: 'division', scale: 'field', boot: 8, calibration: reg.get('field', 8) });
  assert.equal(raw.kg, null);
  assert.equal(raw.conversion.convertible, false);
  assert.equal(raw.conversion.reason, 'raw-division-without-kg-anchor');
  // 旧班读数仍可用旧标定换算。
  const old = convertMassValue({ value: 44, unit: 'jin', scale: 'field', boot: 7, calibration: reg.get('field', 7) });
  assert.deepEqual(old.kg, { lo: 22, hi: 22 });
  // 同代次重复标定幂等。
  const dup = reg.record({ scale: 'field', boot: 8, unit: 'division', division: 1, validFrom: 25 });
  assert.equal(dup.duplicated, true);
});

test('缺少标定代次时退回报文自带 unit（新型秤 kg），样本按因子展开包络', () => {
  const r = convertMassValue({ value: 21.1, unit: 'kg', scale: 'pack', boot: 5, calibration: null, samples: [21.07, 21.11, 21.1] });
  assert.equal(r.conversion.basis, 'mass-body-unit');
  assert.deepEqual(r.kg, { lo: 21.07, hi: 21.11 });
});

test('planner 按现场耗时评估两种摆放，canonical 参数下推荐田头先拆称', () => {
  const plans = evaluatePlacementPlans(
    { decisionAt: 10, packNeededBy: 46, outboundMoveMs: 22, fieldSingleWeighMs: 18, receivingWholeMs: 10 }, 56);
  const f = plans.plans[0];
  assert.equal(f.milestones[1].at, 28);
  assert.equal(f.fieldBasisBeforeDeadline, true);
  assert.equal(f.receivingBeforeDeadline, false); // 28+22+10=60 > 56
  const r = plans.plans[1];
  assert.equal(r.milestones[1].at, 32);
  assert.equal(r.milestones[2].at, 42);
  assert.equal(r.beforePackNeed, true);
  assert.equal(plans.recommendation.planId, 'field-first');
  // 现场耗时结构决定了田头分筐依据（decision+18）总是早于分拣全复核（decision+32）；
  // 若截止时间紧到田头依据都立不住，两方案都无法独立完成，建议交人工按可证部分处理。
  const tight = evaluatePlacementPlans(
    { decisionAt: 40, packNeededBy: 46, outboundMoveMs: 22, fieldSingleWeighMs: 18, receivingWholeMs: 10 }, 56);
  assert.equal(tight.plans[0].milestones[1].at, 58);
  assert.equal(tight.plans[0].fieldBasisBeforeDeadline, false);
  assert.equal(tight.plans[1].milestones[2].at, 72);
  assert.equal(tight.recommendation.planId, null);

  // 打包时点宽松而截止时间允许田头依据时，仍优先田头方案；分拣方案的里程碑数据正确。
  const packFirst = evaluatePlacementPlans(
    { decisionAt: 10, packNeededBy: 60, outboundMoveMs: 22, fieldSingleWeighMs: 18, receivingWholeMs: 10 }, 56);
  assert.equal(packFirst.plans[1].beforePackNeed, true);
  assert.equal(packFirst.recommendation.planId, 'field-first');
});

test('formatRange 处理点值与区间', () => {
  assert.equal(formatRange(point(12.1)), '12.100 kg');
  assert.equal(formatRange(interval(10.64, 10.66)), '10.640–10.660 kg');
  assert.equal(formatRange(null), '范围不足');
});
