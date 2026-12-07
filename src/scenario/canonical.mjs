//  canonical 端到端叙事：用 fixtures/session.json 启动合成设备台架，
//  经真实 TCP/UDP 接入把全部来件送入 ReceivingService，并按现场时序注入
//  关键补充来件（田头单筐毛重、底托移走、旧秤迟到、第二批次）。
//  同时产出机器可断言的 checks 与客户对账报告；tools/scenario.mjs 与
//  test/e2e-equipment.test.mjs 都复用本驱动。

import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from '../../tools/equipment.mjs';
import { ReceivingService } from '../core/service.mjs';
import { EquipmentConnector, ControllerClient } from '../devices/equipment-client.mjs';
import { startHttpServer } from '../http/server.mjs';
import { formatRange } from '../core/interval.mjs';

const FIXTURE_URL = new URL('../../fixtures/session.json', import.meta.url);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export async function loadSessionFixture() {
  return JSON.parse(await readFile(FIXTURE_URL, 'utf8'));
}

export async function runCanonicalScenario(options = {}) {
  const fixture = options.fixture ?? await loadSessionFixture();
  const checks = [];
  const connectorErrors = [];
  const check = (name, cond, detail = null) => {
    checks.push({ name, ok: Boolean(cond), detail: detail === null ? null : (typeof detail === 'string' ? detail : JSON.stringify(detail)) });
  };

  const equipment = await start(fixture);
  const service = new ReceivingService({ journalPath: options.journalPath ?? null });
  const connector = new EquipmentConnector({
    address: equipment.address, service,
    onError: (err) => connectorErrors.push(err?.message ?? String(err)),
  });
  await connector.ready(5000);
  const controller = new ControllerClient(equipment.address.controller);
  await controller.ready();

  let http = null;
  if (options.withHttp !== false) {
    http = await startHttpServer(service, { port: options.httpPort ?? 0, host: '127.0.0.1' });
  }

  const waitReading = async (pred, label) => {
    await service.waitFor(pred, { timeoutMs: options.timeoutMs ?? 4000 }).catch((err) => {
      throw new Error(`等待设备来件失败（${label}）: ${err.message}; readings=${service.state.readings.length}`);
    });
    await wait(options.settleMs ?? 15);
  };

  try {
    const p = fixture.parameters;

    // ---- 基础资料：仓库登记筐重只作参考；秤目录；客户与批 ----
    for (const [id, info] of Object.entries(p.totes)) {
      service.registerTote({ id, registeredTareKg: info.tareKg, source: 'warehouse-registry' });
    }
    service.registerCustomer({ id: 'buyer-a', name: '合作社直播客户 A', commitmentKg: p.order.wantedKg });
    service.registerScale({ scale: 'field', device: 'field-old', site: 'field', model: '旧款：只报稳定平均+单位' });
    service.registerScale({ scale: 'pack', device: 'pack-new', site: 'sorting', model: '新款：逐点原始读数+校准代次' });
    service.registerScale({ scale: 'carry', device: 'roaming-scale', site: null, model: '单台便携秤（截单前可搬一趟）' });

    service.openBatch({
      id: 'B1', at: 0, customerId: 'buyer-a',
      order: { ...p.order }, planParams: { ...p.shared },
      totes: ['r1', 'r2'], note: '田头两个上货点整筐地瓜，司机按秤台一张组合称重单收筐',
    });
    // 方案 A 时序：便携秤先在田头。
    service.recordPlacement({ batchId: 'B1', scale: 'carry', at: 0, site: 'field' });

    // ---- t=0..10：旧秤标定（斤）、识读器泥/水皮重变化、秤台组合单 44 斤=22kg ----
    await controller.advance(10);
    await waitReading((s) => s.readings.some((r) => r.eventCode === 'sum1'), 'sum1');
    const sum1 = service.state.readings.find((r) => r.eventCode === 'sum1');
    check('旧秤 44 斤按 boot7 标定换算为 22.000 kg', sum1.kg.lo === 22 && sum1.kg.hi === 22, sum1.kg);
    check('sum1 保留 loadIds=[r1,r2] 组合归属', JSON.stringify(sum1.loadIds) === JSON.stringify(['r1', 'r2']));
    check('识读器两条皮重变化已入库', service.state.binEvents.length === 2);

    // ---- 补入方案 A 的田头单筐整筐毛重（便携秤逐筐称，参数 fieldSplitGrossKg）----
    await controller.inject('roaming-scale', 'mass', {
      scale: 'carry', boot: 4, event: 'field-split-r1', loadIds: ['r1'],
      value: p.observations.fieldSplitGrossKg[0], unit: 'kg', at: 12,
    });
    await controller.inject('roaming-scale', 'mass', {
      scale: 'carry', boot: 4, event: 'field-split-r2', loadIds: ['r2'],
      value: p.observations.fieldSplitGrossKg[1], unit: 'kg', at: 20,
    });
    await waitReading((s) => s.readings.filter((r) => r.eventCode?.startsWith('field-split')).length === 2, 'field split gross');

    // ---- t=25..30：旧秤换电恢复出厂单位（boot8 raw division）；田头逐筐空筐皮重 ----
    await controller.advance(30);
    await waitReading((s) => s.tareRecords.length === 1 && s.calibrations.some((c) => c.boot === 8 && c.unit === 'division'), 'boot8 calibrate + tare');
    const cal8 = service.registry.get('field', 8);
    check('换电后标定说明为原始分度（不臆造 kg）', cal8?.unit === 'division' && cal8.division === 1, cal8);
    check('旧代次 boot7 斤标定仍保留，旧单依据不丢', service.registry.get('field', 7)?.unit === 'jin');
    const tare30 = service.state.tareRecords[0];
    check('田头逐筐皮重区间按 r1/r2 分别落库',
      tare30.entries[0].emptyRangeKg[0] === 1.44 && tare30.entries[1].emptyRangeKg[1] === 1.56, tare30.entries);

    // ---- 便携秤唯一一趟搬运：田头 -> 分拣（实际位置事实）----
    service.recordPlacement({ batchId: 'B1', scale: 'carry', at: 31, site: 'sorting' });

    // ---- t=34：分拣新款秤组合毛重 21.1kg + 逐点样本 ----
    await controller.advance(34);
    await waitReading((s) => s.readings.some((r) => r.eventCode === 'sum2'), 'sum2');
    const sum2 = service.state.readings.find((r) => r.eventCode === 'sum2');
    check('新款秤样本包络为 [21.07,21.11] kg', sum2.kg.lo === 21.07 && sum2.kg.hi === 21.11, sum2.kg);
    check('新款秤逐点样本与校准代次保留', Array.isArray(sum2.raw.samples) && sum2.raw.samples.length === 3 && sum2.boot === 5);

    // ---- 底托实际移走时刻（与扫码解除是两件事）----
    await controller.inject('receiving-desk', 'tray', {
      id: 'tray-a', totes: ['r1', 'r2'], removedAt: 40,
      note: '装筐底托换下来并实际移走',
    });
    await waitReading((s) => s.supportEvents.length === 1, 'tray');

    // ---- t=42：分拣端两只空筐共同皮重范围（无单筐分度）----
    await controller.advance(42);
    await waitReading((s) => s.tareCombinedRecords.length === 1, 'tareCombined');
    const tc = service.state.tareCombinedRecords[0];
    check('共同皮重区间 [2.98,3.08] 落库且不拆成单筐', tc.emptyRangeKg[0] === 2.98 && tc.emptyRangeKg[1] === 3.08 && !tc.entries);

    // ---- 分拣手持终端断网期间写入：收筐 / 拆筐 / 退回（本地 clientId）----
    const sync = service.syncTerminalOps({
      batchId: 'B1', source: 'offline-handheld', ops: [
        { clientId: 'hd-r2-receive', type: 'receive', tote: 'r2', at: 45, operator: '分拣员-周' },
        { clientId: 'hd-r1-split', type: 'split', tote: 'r1', at: 51, operator: '分拣员-周', payload: { note: '拆筐，地瓜上分拣线' } },
        { clientId: 'hd-r2-return', type: 'return', tote: 'r2', at: 55, operator: '分拣员-周', payload: { note: '空周转筐退回' } },
      ],
    });
    check('断网补传 3 条终端实物操作全部应用', sync.applied === 3 && sync.errors.length === 0, sync);

    // ---- t=48..56：合成分拣终端经设备线报来 claim older-3（r1 arrived）----
    await controller.advance(56);
    await waitReading((s) => Boolean(s.state?.terminalOps?.['older-3'] ?? s.terminalOps['older-3']), 'claim older-3');
    const older3 = service.state.terminalOps['older-3'];
    check('设备 claim（终端本地单号 older-3）入库为 r1 到店事实', older3?.type === 'arrive' && older3.tote === 'r1', older3);
    const resync = service.syncTerminalOps({
      batchId: 'B1', source: 'reconnect-resync',
      ops: [{ clientId: 'older-3', type: 'arrive', tote: 'r1', at: 48 }],
    });
    check('中心重开后重复同步按 clientId 幂等', resync.duplicated === 1 && resync.applied === 0, resync);

    // ---- 承诺：两只实体筐都给客户 A；客户 B 不能再抢 r1 ----
    service.allocateTote({ batchId: 'B1', customerId: 'buyer-a', toteId: 'r1', at: 49 });
    service.allocateTote({ batchId: 'B1', customerId: 'buyer-a', toteId: 'r2', at: 49 });
    let exclusivityError = null;
    try {
      service.allocateTote({ batchId: 'B1', customerId: 'buyer-b', toteId: 'r1', at: 50 });
    } catch (err) { exclusivityError = err; }
    check('一只实体筐不能同时成为两位客户的承诺', exclusivityError?.code === 'TOTE_ALREADY_PROMISED', exclusivityError?.code);

    // ---- 交割净重：田头分筐依据给出唯一区间，且均 >= minIndependentKg=8 ----
    const settleR1 = service.settleToteNet({ batchId: 'B1', customerId: 'buyer-a', toteId: 'r1', at: 53, idempotencyKey: 'settle-b1-r1' });
    const settleR2 = service.settleToteNet({ batchId: 'B1', customerId: 'buyer-a', toteId: 'r2', at: 53, idempotencyKey: 'settle-b1-r2' });
    check('r1 交割净重区间 [10.640,10.660]', rangeEq(settleR1.settlement.range, [10.64, 10.66]), settleR1.settlement.range);
    check('r2 交割净重区间 [8.340,8.360] 且超过 8kg 独立门槛', rangeEq(settleR2.settlement.range, [8.34, 8.36]), settleR2.settlement.range);
    check('交割路线标记为田头分筐法', settleR1.net.route === 'field-separate' && settleR2.net.route === 'field-separate',
      { r1: settleR1.net.route, r2: settleR2.net.route });
    const idem = service.settleToteNet({ batchId: 'B1', customerId: 'buyer-a', toteId: 'r1', at: 53, idempotencyKey: 'settle-b1-r1' });
    check('交割幂等键重复提交返回原单', idem.duplicated === true && idem.settlement.id === settleR1.settlement.id);

    // ---- 旧秤迟到：交割之后才到的 boot7 旧代次 r1 读数 ----
    const frozenRange = [...settleR1.settlement.range];
    await controller.inject('field-old', 'mass', {
      scale: 'field', boot: 7, event: 'late-r1-slip', loadIds: ['r1'], value: 24.2, unit: 'jin', at: 50,
    });
    await service.waitFor((s) => s.findings.some((f) => f.code === 'LATE_READING_FOR_SETTLED_TOTE'), 'late finding');
    const r1SettlementNow = service.state.settlements.find((x) => x.id === settleR1.settlement.id);
    check('已交割区间不因旧秤迟到而改写', rangeEq([r1SettlementNow.range[0], r1SettlementNow.range[1]], frozenRange));
    check('迟到读数产生留痕 finding 且不新增承诺/交割',
      service.state.findings.some((f) => f.code === 'LATE_READING_FOR_SETTLED_TOTE') &&
      service.state.allocations.filter((a) => a.toteId === 'r1' && a.customerId === 'buyer-b').length === 0 &&
      service.state.settlements.filter((s) => s.toteId === 'r1' && s.kind === 'settled').length === 1);

    // ---- 报告 / 两法差异 / 承诺核对 ----
    const report = service.report('B1');
    check('田头法合计区间 [18.980,19.020]', rangePair(report.routes.fieldSeparate.totalNet, [18.98, 19.02]), report.routes.fieldSeparate.totalNet);
    check('分拣共称法合计区间 [17.990,18.130]（样本包络）', rangePair(report.routes.receivingCombined.totalNet, [17.99, 18.13]), report.routes.receivingCombined.totalNet);
    check('按稳定报值的共称区间 [18.020,18.120]', rangePair(report.routes.receivingCombined.centralRange, [18.02, 18.12]), report.routes.receivingCombined.centralRange);
    check('两法差异区间 [0.850,1.030] 且不重叠',
      rangePair(report.comparison.difference, [0.85, 1.03]) && report.comparison.disjoint === true, report.comparison);
    check('田头法下界证明满足 18kg 承诺（余量 0.98）', report.commitment.target.field.metAtBound === true &&
      report.commitment.target.field.marginAtBound === 0.98);
    check('共称保守下界 17.99 不能证明足额（差 0.01），稳定值口径则足额',
      report.commitment.target.receiving.metAtBound === false && report.commitment.target.receiving.shortfallAtBound === 0.01 &&
      report.commitment.target.receivingReportedValue.metAtBound === true);
    check('两只筐都达到 minIndependentKg=8 可各自交割', report.commitment.independentTotes.length === 2);
    check('报告包含 METHOD_RANGE_DISCREPANCY 与 COMMITMENT_BORDERLINE 复核事项',
      report.findings.some((f) => f.code === 'METHOD_RANGE_DISCREPANCY') &&
      report.findings.some((f) => f.code === 'COMMITMENT_BORDERLINE'));
    const sep = report.totes.r1.physical.timelineSeparation;
    check('底托移走(t=40) 与扫码/收货解除(t=48) 被记为不同时刻', sep && sep.distinct === true && sep.trayRemovedAt === 40 && sep.scanReleaseAt === 48, sep);

    // ---- 第二批次在 B1 仍 open 时独立办理 ----
    service.registerCustomer({ id: 'buyer-c', name: '另一直播客户 C' });
    service.openBatch({
      id: 'B2', at: 0, customerId: 'buyer-c',
      order: { wantedKg: 10, minIndependentKg: 5, deadline: 56 }, planParams: { ...p.shared },
      totes: [{ id: 'r3', registeredTareKg: [1.2, 1.5] }, { id: 'r4', registeredTareKg: [1.1, 1.4] }],
    });
    service.recordMass({ batchId: 'B2', scale: 'carry', boot: 4, event: 'b2-r3-gross', loadIds: ['r3'], value: 7.2, unit: 'kg', at: 58, device: 'roaming-scale' });
    service.recordMass({ batchId: 'B2', scale: 'carry', boot: 4, event: 'b2-r4-gross', loadIds: ['r4'], value: 6.4, unit: 'kg', at: 59, device: 'roaming-scale' });
    service.recordTare({ batchId: 'B2', scale: 'carry', boot: 4, at: 60, totes: ['r3', 'r4'],
      emptyRangeKg: [[1.3, 1.34], [1.2, 1.26]], device: 'roaming-scale' });
    service.allocateTote({ batchId: 'B2', customerId: 'buyer-c', toteId: 'r3', at: 61 });
    service.allocateTote({ batchId: 'B2', customerId: 'buyer-c', toteId: 'r4', at: 61 });
    const b2s3 = service.settleToteNet({ batchId: 'B2', customerId: 'buyer-c', toteId: 'r3', at: 62, idempotencyKey: 'settle-b2-r3' });
    const b2s4 = service.settleToteNet({ batchId: 'B2', customerId: 'buyer-c', toteId: 'r4', at: 62, idempotencyKey: 'settle-b2-r4' });
    check('B2 r3 净重 [5.86,5.90]、r4 [5.14,5.20] 独立成立',
      rangeEq(b2s3.settlement.range, [5.86, 5.9]) && rangeEq(b2s4.settlement.range, [5.14, 5.2]));
    // 同一台 pack 秤迟到的 B2 组合读数应按筐索引自动路由到 B2，不污染 B1。
    await controller.inject('pack-new', 'mass', {
      scale: 'pack', boot: 5, event: 'b2-sum', loadIds: ['r3', 'r4'], value: 13.6, unit: 'kg', at: 63, samples: [13.58, 13.62],
    });
    await waitReading((s) => s.readings.some((r) => r.eventCode === 'b2-sum'), 'b2 sum');
    const b2sum = service.state.readings.find((r) => r.eventCode === 'b2-sum');
    check('跨批设备读数按实体筐路由到 B2', b2sum.batchId === 'B2');
    check('B1 与 B2 状态/交割互不串扰',
      service.state.settlements.filter((s) => s.batchId === 'B1').length === 2 &&
      service.state.settlements.filter((s) => s.batchId === 'B2' && s.kind === 'settled').length === 2);

    // ---- 买方复查与归档依据取回 ----
    const reviewA = service.customerReview('buyer-a');
    check('客户 A 复查合计已交割区间 [18.98,19.02] 且下界满足 18kg 承诺',
      rangePair(reviewA.totalSettledRange, [18.98, 19.02]) && reviewA.commitmentMetAtBound === true,
      reviewA.totalSettledRange);
    check('客户 A 复查包含两种用秤方式的区间差异',
      reviewA.batches[0].methods.fieldSeparate?.startsWith('18.98') &&
      reviewA.batches[0].methods.receivingCombined?.startsWith('17.99') &&
      reviewA.batches[0].methods.disjoint === true);
    const archiveB1 = service.archive('B1');
    const archiveB2 = service.archive('B2');
    const fieldGen = archiveB1.scales.find((s) => s.scale === 'field');
    check('B1 归档取回 field 秤两代标定（jin 旧班 + division 恢复出厂）',
      fieldGen.generations.some((g) => g.boot === 7 && g.calibration?.unit === 'jin') &&
      fieldGen.generations.some((g) => g.boot === 8 && g.calibration?.unit === 'division'));
    check('B1 归档明确仓库登记筐重不参与抵扣并记录实际扣量依据',
      archiveB1.totes.every((t) => t.registeredTareNotDeducted === true) &&
      archiveB1.totes.some((t) => t.toteId === 'r1' && t.deductionBasis.some((b) => b.source === 'measured-per-tote')));
    check('B2 归档独立取回其秤/筐/扣量依据', archiveB2.batch.id === 'B2' && archiveB2.totes.length === 2 &&
      archiveB2.scales.some((s) => s.scale === 'carry'));

    // ---- HTTP 健康与控制台 ----
    if (http) {
      const health = await fetch(`${http.url}/api/health`).then((r) => r.json());
      check('HTTP 服务 /api/health 可用', health.ok === true);
      const consoleRes = await fetch(`${http.url}/console`);
      const html = await consoleRes.text();
      check('控制台页面可访问且含区间图容器', consoleRes.status === 200 && html.includes('净重区间复核台'));
      const apiReport = await fetch(`${http.url}/api/batches/B1`).then((r) => r.json());
      check('HTTP 报告接口与内核一致', apiReport.batch.id === 'B1' && apiReport.comparison.disjoint === true);
    }

    check('设备连接器无未处理错误', connectorErrors.length === 0, connectorErrors.slice(0, 5));

    const ok = checks.every((c) => c.ok);
    return {
      ok, checks, connectorErrors,
      service, equipment, connector, controller, http, fixture,
      report, reviewA, archiveB1, archiveB2,
      close: async () => {
        controller.close();
        await connector.close();
        if (http) await new Promise((resolve) => http.server.close(resolve));
        await equipment.close();
      },
    };
  } catch (err) {
    return {
      ok: false, checks, connectorErrors, fatal: err,
      service, equipment, connector, controller, http, fixture,
      report: null, reviewA: null, archiveB1: null, archiveB2: null,
      close: async () => {
        try { controller?.close(); } catch {}
        try { await connector?.close(); } catch {}
        try { if (http) await new Promise((resolve) => http.server.close(resolve)); } catch {}
        try { await equipment?.close(); } catch {}
      },
    };
  }
}

function rangeEq(pair, want) {
  if (!Array.isArray(pair)) return false;
  return Math.abs(pair[0] - want[0]) < 1e-6 && Math.abs(pair[1] - want[1]) < 1e-6;
}
function rangePair(r, want) {
  return r && Math.abs(r.lo - want[0]) < 1e-6 && Math.abs(r.hi - want[1]) < 1e-6;
}

// CLI 直接运行：打印叙事报告与检查结果。
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href ||
    process.argv[1]?.endsWith('canonical.mjs')) {
  const result = await runCanonicalScenario({ withHttp: true });
  const line = (ok, text) => `${ok ? '✅' : '❌'} ${text}`;
  process.stdout.write('\n=====  canonical 端到端自检 =====\n');
  for (const c of result.checks) process.stdout.write(`${line(c.ok, c.name)}${c.ok ? '' : `  -> ${c.detail ?? ''}\n`}`);
  if (result.fatal) process.stdout.write(`\n💥 致命错误: ${result.fatal.stack ?? result.fatal.message}\n`);
  if (result.report) {
    const r = result.report;
    process.stdout.write('\n--- 两种用秤方式的净重范围（客户可见）---\n');
    process.stdout.write(`田头分筐法合计 : ${formatRange(r.routes.fieldSeparate.totalNet)}\n`);
    process.stdout.write(`分拣共称法合计 : ${formatRange(r.routes.receivingCombined.totalNet)}（稳定值口径 ${formatRange(r.routes.receivingCombined.centralRange)}）\n`);
    process.stdout.write(`差异            : ${formatRange(r.comparison.difference)}（不重叠=${r.comparison.disjoint}）\n`);
    for (const [id, t] of Object.entries(r.totes)) {
      process.stdout.write(`筐 ${id}: ${t.net?.interval ? formatRange(t.net.interval) + ' [' + t.net.routeLabel + ']' : '证据不足'} ` +
        `承诺=${t.promise?.customerId ?? '-'} 交割=${t.settlement ? formatRange(t.settlement.range) : '未交割'}\n`);
    }
    process.stdout.write(`\nHTTP 控制台: ${result.http?.url ?? '-'} /console\n`);
  }
  process.stdout.write(`\n结果: ${result.ok ? '全部检查通过' : '存在失败检查'}（${result.checks.filter((c) => c.ok).length}/${result.checks.length}）\n`);
  await result.close();
  process.exit(result.ok ? 0 : 1);
}
