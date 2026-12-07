// 净重还原与交割对账（纯推导，不修改状态）。
//
// 核心立场：
// - 仓库登记的统一筐重只作参考，绝不参与抵扣；扣量只认实际空筐称重
//   （单筐区间 / 共同皮重区间）与识读器报告的皮重变化区间。
// - 组合共称只证明总量。没有单筐毛重或可证实的差值拆分时，
//   只能给批次合计区间，不能把共同误差平均到各筐，更不能摊给已交割筐。
// - 两种用秤方式（田头逐筐拆称 / 分拣点共称）各自产出区间，差异并列展示，
//   由复核与后续真正完成的读数修订，而不是静默取平均。

import {
  interval as iv, point as pt, add, subtract, intersect, envelope,
  combineObservations, mid, width, formatRange,
} from './interval.mjs';
import { evaluatePlacementPlans } from './planner.mjs';
import { DomainError, ErrorCodes as C } from './errors.mjs';

export const ROUTE_LABELS = {
  'direct-product': '拆筐后直接称物料',
  'field-separate': '田头便携秤单筐毛重−该筐实际皮重',
  'receiving-per-tote': '分拣端单筐毛重−该筐实际皮重',
  'derived-split': '同秤可证实差值拆分',
  'per-tote-actual-tare': '单筐称重−实际皮重',
};

function getBatch(state, batchId) {
  const batch = state.batches[batchId];
  if (!batch) throw new DomainError(C.UNKNOWN_BATCH, `批次不存在: ${batchId}`);
  return batch;
}

/** 便携秤等移动秤在某业务时刻所处地点：优先实际摆放记录，其次秤目录/设备名推断。 */
export function siteOf(state, batch, ref = {}) {
  const placements = (batch.placements ?? [])
    .filter((p) => p.scale === ref.scale && p.at != null && ref.at != null && p.at <= ref.at)
    .sort((a, b) => b.at - a.at);
  if (placements[0]?.site) return placements[0].site;
  const dir = state.scales?.[ref.scale];
  if (dir?.site) return dir.site;
  const device = ref.device ?? '';
  if (device.startsWith('field-')) return 'field';
  if (device.startsWith('pack-') || device.startsWith('receiving-')) return 'sorting';
  if (ref.scale === 'field') return 'field';
  if (ref.scale === 'pack') return 'sorting';
  return null;
}

function readingSummary(r) {
  return {
    id: r.id, scale: r.scale, device: r.device, boot: r.boot, eventCode: r.eventCode,
    at: r.at, loadIds: r.loadIds, purpose: r.purpose, kg: r.kg,
    raw: r.raw ?? null,
    convertible: r.conversion?.convertible !== false, conversion: r.conversion,
    sampleStats: r.sampleStats, routeSite: null,
  };
}

function toteTerminalOps(state, batchId, toteId) {
  return Object.values(state.terminalOps).filter((op) => op.batchId === batchId && op.tote === toteId)
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
}

function toteSupports(state, batchId, toteId) {
  return state.supportEvents.filter((s) => s.batchId === batchId &&
    (s.toteIds?.includes(toteId) || s.id === toteId));
}

/** 收集某筐的全部“单筐实际皮重区间”观测（来自逐筐 tare 报文）。 */
function directTareObservations(state, batchId, toteId) {
  const out = [];
  for (const tr of state.tareRecords) {
    if (tr.batchId !== batchId) continue;
    const entry = tr.entries?.find((e) => e.tote === toteId && e.emptyRangeKg);
    if (entry) {
      out.push({
        interval: iv(entry.emptyRangeKg[0], entry.emptyRangeKg[1]),
        ref: { kind: 'tare', id: tr.id, scale: tr.scale, boot: tr.boot, at: tr.at, device: tr.device },
        site: siteOf(state, getBatch(state, batchId), { scale: tr.scale, at: tr.at, device: tr.device }),
      });
    }
  }
  return out;
}

function binObservations(state, batchId, toteId) {
  return state.binEvents.filter((b) => b.batchId === batchId && b.tote === toteId);
}

/**
 * 推导单筐唯一净重。返回 null 表示证据不足（调用方必须给出区间与缺口）。
 * 这是交割闸门使用的唯一入口；报告也复用它。
 */
export function deriveToteNet(state, batchId, toteId) {
  const batch = getBatch(state, batchId);
  const readings = state.readings.filter((r) => r.batchId === batchId && r.kg);
  const singles = readings.filter((r) => r.loadIds.length === 1 && r.loadIds[0] === toteId && r.purpose !== 'product');
  const products = readings.filter((r) => r.loadIds.length === 1 && r.loadIds[0] === toteId && r.purpose === 'product');

  // 路线 1：拆筐后直接称物料（最直接的净重证据）。
  if (products.length > 0) {
    const merged = combineObservations(products.map((r) => r.kg));
    if (merged.interval) {
      return {
        interval: merged.interval, route: 'direct-product',
        refs: products.map((r) => r.id), conflict: merged.conflict,
        methodId: 'direct-split',
      };
    }
  }

  // 路线 2：单筐毛重区间 − 该筐实际皮重区间。
  const grossMerge = combineObservations(singles.map((r) => r.kg));
  const tares = directTareObservations(state, batchId, toteId);
  const tareMerge = combineObservations(tares.map((t) => t.interval));
  if (grossMerge.interval && tareMerge.interval) {
    const net = subtract(grossMerge.interval, tareMerge.interval);
    const sites = new Set([
      ...singles.map((r) => siteOf(state, batch, { scale: r.scale, at: r.at, device: r.device })),
      ...tares.map((t) => t.site),
    ]);
    let route = 'per-tote-actual-tare';
    let methodId = 'per-tote-weighing';
    if (sites.has('field') && !sites.has('sorting')) { route = 'field-separate'; methodId = 'field-separate'; }
    else if (sites.has('sorting') && !sites.has('field')) { route = 'receiving-per-tote'; methodId = 'receiving-combined'; }
    return {
      interval: net, route, methodId, conflict: grossMerge.conflict || tareMerge.conflict,
      refs: [...singles.map((r) => r.id), ...tares.map((t) => t.ref.id)],
      grossInterval: grossMerge.interval, tareInterval: tareMerge.interval,
    };
  }

  // 路线 3：同秤可证实的差值拆分：C(r1,r2) − G(另一筐) = 本筐。
  const chain = derivedSplit(state, batch, toteId, readings);
  if (chain) return chain;

  return null;
}

/** 同秤差值拆分：要求组合读数与另一筐单筐读数来自同一秤（同校准代次族），避免跨秤系统差被当成精确分摊。 */
function derivedSplit(state, batch, toteId, readings) {
  const combined = readings.filter((r) => r.loadIds.length > 1 && r.loadIds.includes(toteId));
  for (const c of combined) {
    for (const other of c.loadIds.filter((id) => id !== toteId)) {
      const otherSingle = readings.find((r) =>
        r.loadIds.length === 1 && r.loadIds[0] === other &&
        r.scale === c.scale && (r.boot ?? null) === (c.boot ?? null) && r.purpose !== 'product');
      if (!otherSingle) continue;
      const netGross = subtract(c.kg, otherSingle.kg);
      const tares = directTareObservations(state, batch.id, toteId);
      const tareMerge = combineObservations(tares.map((t) => t.interval));
      if (tareMerge.interval) {
        return {
          interval: subtract(netGross, tareMerge.interval), route: 'derived-split', methodId: 'derived-split',
          refs: [c.id, otherSingle.id, ...tares.map((t) => t.ref.id)],
          chain: { combinedReading: c.id, otherTote: other, otherSingleReading: otherSingle.id },
        };
      }
      // 没有皮重时，差值给出的是该筐毛重；仍可作为毛重拆分证据。
      return {
        interval: netGross, route: 'derived-split', methodId: 'derived-split', grossOnly: true,
        refs: [c.id, otherSingle.id], chain: { combinedReading: c.id, otherTote: other, otherSingleReading: otherSingle.id },
      };
    }
  }
  return null;
}

function collectFindings(state, batchId, report) {
  const findings = [...state.findings.filter((f) => f.batchId === batchId)];
  for (const r of state.readings.filter((x) => x.batchId === batchId && x.conversion?.convertible === false)) {
    findings.push({
      code: 'UNCONVERTIBLE_READING', severity: 'warning', batchId, readingId: r.id,
      message: `读数 ${r.eventCode ?? r.id}（${r.scale} boot=${r.boot}）是${r.conversion.reason}，已保留原始值但不进入千克交割`,
      refs: [r.id],
    });
  }
  for (const [toteId, view] of Object.entries(report.totes)) {
    if (view.net?.conflict) {
      findings.push({ code: 'EVIDENCE_CONFLICT', severity: 'error', batchId, toteId,
        message: `筐 ${toteId} 的重复区间观测互不相交，需要复称/人工复核`, refs: view.net.refs });
    }
    if (!view.net?.interval && report.routes.receivingCombined?.totalNet) {
      findings.push({ code: 'PER_TOTE_NOT_ATTRIBUTABLE', severity: 'info', batchId, toteId,
        message: `筐 ${toteId} 缺少单筐毛重或单筐皮重，组合证据只能证明批次合计，不能给出该筐唯一净重` });
    }
  }
  const cmp = report.comparison;
  if (cmp?.disjoint) {
    findings.push({
      code: 'METHOD_RANGE_DISCREPANCY', severity: 'warning', batchId,
      message: `田头分筐法区间 ${formatRange(cmp.field)} 与分拣共称法区间 ${formatRange(cmp.receiving)} 不重叠，差异 ${formatRange(cmp.difference)}；并列展示待复核，禁止平均分摊`,
      details: { field: cmp.field, receiving: cmp.receiving, difference: cmp.difference },
    });
  }
  for (const slip of state.fieldSlips.filter((s) => s.batchId === batchId && s.status === 'pending-review')) {
    findings.push({
      code: 'FIELD_SLIP_PENDING_REVIEW', severity: 'warning', batchId, slipId: slip.id,
      message: `田头分筐单 ${slip.documentNo ?? slip.id} 仍为待复核：其中分筐数是单据声称，不是秤端可证读数，不能用于单筐交割`,
    });
  }
  const recv = report.commitment?.target?.receiving;
  const wanted = report.batch.order?.wantedKg;
  if (recv && wanted != null && recv.range.lo < wanted && recv.range.hi >= wanted) {
    findings.push({
      code: 'COMMITMENT_BORDERLINE', severity: 'warning', batchId,
      message: `分拣共称保守下界 ${recv.range.lo} kg 低于承诺 ${wanted} kg（差 ${(wanted - recv.range.lo).toFixed(3)} kg），按样本包络不能证明合计足额；按秤端稳定值则为 ${recv.centralRange?.lo} kg`,
    });
  }
  return findings;
}

export function buildReport(state, batchId, options = {}) {
  const batch = getBatch(state, batchId);
  const order = batch.order ?? null;
  const planParams = options.shared ?? batch.planParams ?? null;
  const planner = planParams ? evaluatePlacementPlans(planParams, order?.deadline ?? Infinity) : null;

  const batchReadings = state.readings.filter((r) => r.batchId === batchId);
  const combinedReadings = batchReadings.filter((r) => r.loadIds.length > 1 && r.kg);

  // ---------- 方法一：田头逐筐拆称 ----------
  const fieldCombined = combinedReadings
    .filter((r) => siteOf(state, batch, { scale: r.scale, at: r.at, device: r.device }) === 'field')
    .map((r) => ({ ...readingSummary(r), site: 'field' }));
  const fieldTareObs = [];
  for (const tr of state.tareRecords.filter((t) => t.batchId === batchId)) {
    const site = siteOf(state, batch, { scale: tr.scale, at: tr.at, device: tr.device });
    if (site !== 'field') continue;
    for (const e of tr.entries ?? []) {
      if (e.emptyRangeKg) fieldTareObs.push({ tote: e.tote, interval: iv(...e.emptyRangeKg), refId: tr.id });
    }
  }
  const fieldRoute = buildFieldRoute(state, batch, fieldCombined, fieldTareObs);

  // ---------- 方法二：分拣点共称（共同毛重 + 共同皮重） ----------
  const sortingCombined = combinedReadings
    .filter((r) => siteOf(state, batch, { scale: r.scale, at: r.at, device: r.device }) === 'sorting')
    .map((r) => ({ ...readingSummary(r), site: 'sorting' }));
  const sortingCombinedTares = state.tareCombinedRecords
    .filter((t) => t.batchId === batchId &&
      siteOf(state, batch, { scale: t.scale, at: t.at, device: t.device }) === 'sorting');
  const receivingRoute = buildReceivingRoute(sortingCombined, sortingCombinedTares);

  // ---------- 各筐视图 ----------
  const toteIds = new Set([
    ...Object.keys(batch.totes),
    ...state.allocations.filter((a) => a.batchId === batchId && a.toteId).map((a) => a.toteId),
    ...batchReadings.flatMap((r) => r.loadIds),
    ...state.tareRecords.filter((t) => t.batchId === batchId).flatMap((t) => t.entries?.map((e) => e.tote) ?? []),
    ...state.tareCombinedRecords.filter((t) => t.batchId === batchId).flatMap((t) => t.totes),
    ...state.binEvents.filter((b) => b.batchId === batchId).map((b) => b.tote),
    ...Object.values(state.terminalOps).filter((o) => o.batchId === batchId).map((o) => o.tote),
  ]);

  const totes = {};
  for (const toteId of [...toteIds].sort()) {
    totes[toteId] = buildToteView(state, batch, toteId);
  }

  // ---------- 两法差异 ----------
  const comparison = compareMethods(fieldRoute, receivingRoute);

  // ---------- 承诺 / 可领取 ----------
  const commitment = buildCommitment(state, batch, totes, fieldRoute, receivingRoute, comparison);

  const routes = {
    fieldSeparate: fieldRoute,
    receivingCombined: receivingRoute,
  };
  const candidateIds = ['fieldSeparate', 'receivingCombined'].filter((id) => routes[id]?.totalNet);
  const bestTotalRouteId = fieldRoute?.perToteComplete && fieldRoute?.crossCheck?.consistent
    ? 'fieldSeparate' : (candidateIds[0] ?? null);

  const report = {
    batch: {
      id: batch.id, status: batch.status, at: batch.at, customerId: batch.customerId,
      order, note: batch.note, sites: batch.sites, placements: batch.placements,
    },
    planner,
    routes,
    bestTotalRouteId,
    comparison,
    totes,
    fieldSlips: state.fieldSlips.filter((s) => s.batchId === batchId).map((s) => ({
      id: s.id, documentNo: s.documentNo, source: s.source, at: s.at,
      status: s.status, reviewNote: s.reviewNote ?? null, claims: s.claims,
    })),
    totals: {
      methodNet: {
        fieldSeparate: fieldRoute?.totalNet ?? null,
        receivingCombined: receivingRoute?.totalNet ?? null,
      },
      provableNet: routes[bestTotalRouteId]?.totalNet ?? null,
    },
    commitment,
    evidenceIndex: buildEvidenceIndex(state, batchId),
    short: {
      toteCount: Object.keys(totes).length,
      provableTotes: Object.values(totes).filter((t) => t.net?.interval).length,
      hasFieldRoute: !!fieldRoute?.totalNet,
      hasReceivingRoute: !!receivingRoute?.totalNet,
    },
  };
  report.findings = collectFindings(state, batchId, report);
  return report;
}

function buildFieldRoute(state, batch, combinedGrossEvidence, fieldTareObs) {
  if (combinedGrossEvidence.length === 0 && fieldTareObs.length === 0) return null;
  const grossMerge = combineObservations(combinedGrossEvidence.map((r) => r.kg));
  const tareByTote = new Map();
  for (const t of fieldTareObs) {
    const cur = tareByTote.get(t.tote);
    if (!cur) tareByTote.set(t.tote, [t.interval]);
    else cur.push(t.interval);
  }
  let tareTotal = pt(0);
  const perToteTare = {};
  for (const [tote, intervals] of tareByTote) {
    const m = combineObservations(intervals);
    perToteTare[tote] = { interval: m.interval, conflict: m.conflict, refs: fieldTareObs.filter((t) => t.tote === tote).map((t) => t.refId) };
    if (m.interval) tareTotal = add(tareTotal, m.interval);
  }
  let totalNet = null;
  if (grossMerge.interval && tareByTote.size > 0) {
    totalNet = subtract(grossMerge.interval, tareTotal);
  }
  // 逐筐：田头单筐毛重 + 田头皮重
  const perTote = {};
  for (const toteId of new Set([...tareByTote.keys(),
    ...state.readings.filter((r) => r.batchId === batch.id && r.loadIds.length === 1 && r.loadIds[0]).map((r) => r.loadIds[0])])) {
    const singles = state.readings.filter((r) => r.batchId === batch.id && r.kg &&
      r.loadIds.length === 1 && r.loadIds[0] === toteId && r.purpose !== 'product' &&
      siteOf(state, batch, { scale: r.scale, at: r.at, device: r.device }) === 'field');
    const gm = combineObservations(singles.map((r) => r.kg));
    const tm = perToteTare[toteId];
    if (gm.interval && tm?.interval) {
      perTote[toteId] = {
        gross: gm.interval, tare: tm.interval, net: subtract(gm.interval, tm.interval),
        grossRefs: singles.map((r) => r.id), tareRefs: tm.refs,
      };
    }
  }
  const perToteComplete = Object.keys(perTote).length === Object.keys(batch.totes).length &&
    Object.keys(batch.totes).length > 0;
  // 交叉核对：单筐毛重之和 vs 田头组合单（允许稳定读数/分度级偏差）。
  const singleCount = Object.keys(perTote).length;
  const singleGrossSum = Object.values(perTote).reduce((acc, t) => add(acc, t.gross), pt(0));
  let crossCheck = null;
  if (grossMerge.interval && singleCount > 0) {
    const tolerance = Math.max(0.05, width(grossMerge.interval) / 2, width(singleGrossSum) / 2);
    const consistent = Math.abs(mid(singleGrossSum) - mid(grossMerge.interval)) <= tolerance;
    crossCheck = { combinedGross: grossMerge.interval, sumSingleGross: singleGrossSum, consistent, toleranceKg: kg3_(tolerance) };
  }
  return {
    id: 'fieldSeparate',
    label: '田头便携秤单独拆称（分筐依据）',
    combinedGross: grossMerge.interval,
    combinedGrossEvidence: combinedGrossEvidence.map((r) => ({ id: r.id, eventCode: r.eventCode, scale: r.scale, kg: r.kg, at: r.at })),
    tareTotal: tareByTote.size ? tareTotal : null,
    perToteTare,
    totalNet,
    perTote,
    perToteComplete,
    crossCheck,
    gaps: [
      ...(grossMerge.conflict ? ['田头组合毛重重复观测矛盾'] : []),
      ...(tareByTote.size === 0 ? ['缺少田头逐筐空筐皮重'] : []),
      ...(Object.keys(perTote).length < Object.keys(batch.totes).length ? ['部分筐缺少田头单筐毛重，尚不能逐筐交割'] : []),
    ],
    refs: [...combinedGrossEvidence.map((r) => r.id), ...fieldTareObs.map((t) => t.refId)],
  };
}

function buildReceivingRoute(combinedGrossEvidence, combinedTares) {
  if (combinedGrossEvidence.length === 0 && combinedTares.length === 0) return null;
  const grossMerge = combineObservations(combinedGrossEvidence.map((r) => r.kg));
  const tareMerge = combineObservations(combinedTares.map((t) => iv(...t.emptyRangeKg)));
  const gross = grossMerge.interval;
  const tare = tareMerge.interval;
  let totalNet = null;
  let centralRange = null;
  if (gross && tare) totalNet = subtract(gross, tare);
  // 以秤端稳定报值（value）为准的区间（样本包络仅作保守观测界）；
  // 多次收车时取业务时刻最晚的一条稳定报值。
  const stableEvidence = combinedGrossEvidence
    .filter((r) => Number.isFinite(Number(r.raw?.value)))
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  const latestStable = stableEvidence[stableEvidence.length - 1];
  if (latestStable && tare) {
    centralRange = subtract(pt(Number(latestStable.raw.value)), tare);
  }
  return {
    id: 'receivingCombined',
    label: '分拣点共称（共同毛重 + 共同皮重，无单筐分度）',
    combinedGross: gross,
    combinedGrossEvidence: combinedGrossEvidence.map((r) => ({ id: r.id, eventCode: r.eventCode, scale: r.scale, kg: r.kg,
      stableValue: r.raw?.value, samples: r.raw?.samples ?? null, sampleStats: r.sampleStats, at: r.at })),
    combinedTare: tare,
    combinedTareEvidence: combinedTares.map((t) => ({ id: t.id, scale: t.scale, at: t.at, totes: t.totes, range: t.emptyRangeKg })),
    totalNet,
    centralRange,
    perTote: null,
    gaps: [
      'tareCombined 只有两只空筐的共同皮重范围，没有单筐分度',
      '组合共称受纵向偏载/摆放影响时只能证明总体，不能把共同皮重或组合误差摊到 r1/r2',
      ...(combinedTares.length === 0 ? ['缺少分拣端共同皮重'] : []),
    ],
    refs: [...combinedGrossEvidence.map((r) => r.id), ...combinedTares.map((t) => t.id)],
  };
}

function buildToteView(state, batch, toteId) {
  const tote = batch.totes[toteId] ?? { id: toteId, registeredTareKg: state.toteRegistry[toteId]?.registeredTareKg ?? null, physical: {}, clientIds: [] };
  const net = deriveToteNet(state, batch.id, toteId);
  const ops = toteTerminalOps(state, batch.id, toteId);
  const supports = toteSupports(state, batch.id, toteId);

  const registeredPair = tote.registeredTareKg ?? state.toteRegistry[toteId]?.registeredTareKg ?? null;
  const bin = binObservations(state, batch.id, toteId);
  const tareObs = directTareObservations(state, batch.id, toteId);
  const combinedTareRefs = state.tareCombinedRecords
    .filter((t) => t.batchId === batch.id && t.totes?.includes(toteId))
    .map((t) => ({ id: t.id, range: t.emptyRangeKg, at: t.at, scale: t.scale }));

  // 条件皮重估计：仓库登记区间 + 识读器皮重变化区间（仅在没有直接空筐称重时作为降级依据）。
  let conditionTare = null;
  const deltaMerge = combineObservations(bin.map((b) => b.deltaKg ? iv(...b.deltaKg) : null).filter(Boolean));
  if (registeredPair && deltaMerge.interval) {
    conditionTare = add(iv(...registeredPair), deltaMerge.interval);
  }

  const allocations = state.allocations.filter((a) => a.batchId === batch.id && a.toteId === toteId);
  const settlements = state.settlements.filter((s) => s.batchId === batch.id && s.toteId === toteId && s.status !== 'superseded');
  const slipClaims = state.fieldSlips
    .filter((s) => s.batchId === batch.id)
    .flatMap((s) => s.claims.filter((c) => c.toteId === toteId).map((c) => ({
      slipId: s.id, documentNo: s.documentNo, status: s.status,
      grossKg: c.grossKg, netKg: c.netKg, at: s.at,
    })));
  const settled = settlements.find((s) => s.kind === 'settled' && s.status === 'settled') ?? null;

  const phaseAt = (phase) => ops.filter((o) => o.type === phase).map((o) => o.at).filter((v) => v != null);
  const arrivedAt = phaseAt('arrive')[0] ?? null;
  const receivedAt = phaseAt('receive')[0] ?? arrivedAt;
  const splitAt = phaseAt('split')[0] ?? null;
  const returnedAt = phaseAt('return')[0] ?? null;
  const trayRemovedAt = supports.map((s) => s.removedAt).filter((v) => v != null)[0] ?? null;
  const scanReleaseAt = receivedAt ?? arrivedAt;

  const order = batch.order;
  const minIndependent = order?.minIndependentKg ?? null;

  return {
    id: toteId,
    registeredTare: registeredPair ? iv(...registeredPair) : null,
    registeredTareUsableForDeduction: false, // 仓库统一筐重永远不直接抵扣
    tareEvidence: [
      ...tareObs.map((t) => ({ source: 'measured-per-tote', grade: 'authoritative', interval: t.interval, at: t.ref.at, scale: t.ref.scale, refId: t.ref.id })),
      ...combinedTareRefs.map((t) => ({ source: 'measured-combined-only', grade: 'aggregate', interval: t.range ? iv(...t.range) : null, at: t.at, scale: t.scale, refId: t.id })),
      ...(conditionTare ? [{ source: 'registry-plus-reader-delta', grade: 'condition-estimate', interval: conditionTare,
        delta: deltaMerge.interval, binStates: bin.map((b) => b.state), refIds: bin.map((b) => b.id) }] : []),
      ...bin.map((b) => ({ source: 'reader-condition', grade: 'condition-change', interval: b.deltaKg ? iv(...b.deltaKg) : null, state: b.state, at: b.observedAt, refId: b.id })),
    ],
    physical: {
      ops: ops.map((o) => ({ clientId: o.clientId, type: o.type, at: o.at, source: o.source, operator: o.operator })),
      arrivedAt, receivedAt, splitAt, returnedAt,
      trayRemovedAt, scanReleaseAt,
      timelineSeparation: trayRemovedAt != null && scanReleaseAt != null
        ? { trayRemovedAt, scanReleaseAt, distinct: trayRemovedAt !== scanReleaseAt } : null,
      clientIds: [...new Set([...(tote.clientIds ?? []), ...ops.map((o) => o.clientId)])],
    },
    net: net ? {
      interval: net.interval, route: net.route, routeLabel: ROUTE_LABELS[net.route] ?? net.route,
      methodId: net.methodId, refs: net.refs, conflict: !!net.conflict,
      minIndependentCleared: minIndependent != null ? net.interval.lo >= minIndependent : null,
    } : {
      interval: null, route: null, gaps: toteGaps(state, batch.id, toteId),
    },
    promise: allocations.find((a) => ['active', 'promised', 'signed', 'fulfilled'].includes(a.status)) ?? null,
    allocations,
    slipClaims,
    settlement: settled ? {
      id: settled.id, customerId: settled.customerId, range: iv(...settled.range),
      confirmedKg: settled.confirmedKg, route: settled.route, at: settled.at, basisRefs: settled.basisRefs,
      idempotencyKey: settled.idempotencyKey,
    } : null,
    settlements,
  };
}

function toteGaps(state, batchId, toteId) {
  const gaps = [];
  const hasSingleGross = state.readings.some((r) => r.batchId === batchId && r.loadIds.length === 1 && r.loadIds[0] === toteId && r.kg);
  const hasDirectTare = state.tareRecords.some((t) => t.batchId === batchId && t.entries?.some((e) => e.tote === toteId && e.emptyRangeKg));
  const inCombinedGross = state.readings.some((r) => r.batchId === batchId && r.loadIds.length > 1 && r.loadIds.includes(toteId) && r.kg);
  const inCombinedTare = state.tareCombinedRecords.some((t) => t.batchId === batchId && t.totes?.includes(toteId));
  if (!hasSingleGross && inCombinedGross) gaps.push('只有组合毛重（偏载共称得不到单筐质量），缺该筐单筐毛重或同秤差值拆分');
  if (!hasDirectTare) gaps.push(inCombinedTare ? '只有两只筐的共同皮重范围，没有该筐单筐皮重分度' : '缺少该筐实际空筐称重');
  if (!hasSingleGross && !hasDirectTare) gaps.push('田头原始分筐单若来自估计/分摊，只能置为待复核');
  return gaps;
}

function compareMethods(fieldRoute, receivingRoute) {
  const f = fieldRoute?.totalNet ?? null;
  const r = receivingRoute?.totalNet ?? null;
  if (!f || !r) return { field: f, receiving: r, difference: null, disjoint: false, overlap: null };
  const difference = subtract(f, r);
  const overlap = intersect(f, r);
  return {
    field: f, receiving: r, difference,
    fieldMid: mid(f), receivingMid: mid(r), midpointDifference: mid(difference),
    overlap, disjoint: overlap === null,
    note: '两种用秤方式的区间并列展示；差异不得平均到已分批交割的筐。',
  };
}

function buildCommitment(state, batch, totes, fieldRoute, receivingRoute, comparison) {
  const order = batch.order;
  const customerId = batch.customerId;
  const signed = state.settlements.filter((s) => s.batchId === batch.id && s.kind === 'signed-range' && s.status !== 'superseded');
  const settledTotes = Object.values(totes).filter((t) => t.settlement);
  let settledSum = pt(0);
  for (const t of settledTotes) settledSum = add(settledSum, t.settlement.range);
  const hasSettled = settledTotes.length > 0;

  const wanted = order?.wantedKg ?? null;
  const evalRange = (range) => {
    if (!range || wanted == null) return null;
    return {
      range,
      metAtBound: range.lo >= wanted - 1e-9,
      metAtCentral: mid(range) >= wanted - 1e-9,
      marginAtBound: kg3_(range.lo - wanted),
      shortfallAtBound: range.lo < wanted ? kg3_(wanted - range.lo) : 0,
    };
  };
  const claimableToteRanges = Object.values(totes)
    .filter((t) => t.net?.interval && !t.settlement)
    .map((t) => ({ toteId: t.id, interval: t.net.interval, route: t.net.route }));
  let claimableSum = null;
  if (claimableToteRanges.length) {
    claimableSum = claimableToteRanges.reduce((acc, x) => add(acc, x.interval), pt(0));
  }

  return {
    customerId,
    wantedKg: wanted,
    minIndependentKg: order?.minIndependentKg ?? null,
    deadline: order?.deadline ?? null,
    signedRanges: signed.map((s) => ({ id: s.id, customerId: s.customerId, range: iv(...s.range), route: s.route, at: s.at, status: s.status, note: s.note })),
    toteSettlements: settledTotes.map((t) => ({ toteId: t.id, ...t.settlement })),
    settledTotal: hasSettled ? settledSum : null,
    target: {
      field: evalRange(fieldRoute?.totalNet ?? null),
      receiving: evalRange(receivingRoute?.totalNet ?? null),
      receivingReportedValue: receivingRoute?.centralRange ? evalRange(receivingRoute.centralRange) : null,
      settled: hasSettled ? evalRange(settledSum) : null,
    },
    independentTotes: Object.values(totes)
      .filter((t) => t.net?.interval && order?.minIndependentKg != null && t.net.interval.lo >= order.minIndependentKg)
      .map((t) => ({ toteId: t.id, range: t.net.interval, route: t.net.route, settlement: !!t.settlement })),
    claimableToteRanges,
    claimableTotal: claimableSum,
    methodDifference: comparison.difference,
  };
}

function kg3_(x) {
  return Math.round((x + Number.EPSILON) * 1000) / 1000;
}

function buildEvidenceIndex(state, batchId) {
  return {
    readings: state.readings.filter((r) => r.batchId === batchId).map((r) => ({
      id: r.id, device: r.device, scale: r.scale, boot: r.boot, event: r.eventCode, at: r.at,
      loadIds: r.loadIds, convertible: r.conversion?.convertible !== false,
    })),
    calibrations: state.calibrations.filter((c) =>
      state.readings.some((r) => r.batchId === batchId && r.scale === c.scale && (r.boot ?? null) === (c.boot ?? null)) ||
      state.readings.filter((r) => r.batchId === batchId).some((r) => r.scale === c.scale)),
    binReadings: state.binEvents.filter((b) => b.batchId === batchId).map((b) => b.id),
    tareRecords: state.tareRecords.filter((t) => t.batchId === batchId).map((t) => t.id),
    tareCombinedRecords: state.tareCombinedRecords.filter((t) => t.batchId === batchId).map((t) => t.id),
    supportEvents: state.supportEvents.filter((s) => s.batchId === batchId).map((s) => s.id),
    fieldSlips: state.fieldSlips.filter((s) => s.batchId === batchId).map((s) => s.id),
    terminalClientIds: Object.values(state.terminalOps).filter((o) => o.batchId === batchId).map((o) => o.clientId),
    allocations: state.allocations.filter((a) => a.batchId === batchId).map((a) => a.id),
    settlements: state.settlements.filter((s) => s.batchId === batchId).map((s) => s.id),
  };
}

/** 买方复查：跨批次汇总某位客户真正收到的区间与证据。 */
export function buildCustomerReview(state, customerId) {
  const customer = state.customers[customerId] ?? { id: customerId, name: customerId };
  const batchIds = new Set([
    ...Object.values(state.batches).filter((b) => b.customerId === customerId).map((b) => b.id),
    ...state.allocations.filter((a) => a.customerId === customerId).map((a) => a.batchId),
    ...state.settlements.filter((s) => s.customerId === customerId).map((s) => s.batchId),
  ]);
  const batches = [];
  let settledSum = null;
  for (const batchId of batchIds) {
    const report = buildReport(state, batchId);
    const mine = report.commitment.toteSettlements.filter((s) => s.customerId === customerId);
    for (const s of mine) settledSum = settledSum ? add(settledSum, s.range) : s.range;
    const mySigned = report.commitment.signedRanges.filter((s) => s.customerId === customerId);
    batches.push({
      batchId,
      status: report.batch.status,
      order: report.batch.order,
      myToteDeliveries: mine.map((s) => ({ toteId: s.toteId, range: formatRange(s.range), rangeKg: s.range, route: s.route, at: s.at, basisRefs: s.basisRefs })),
      mySignedRanges: mySigned.map((s) => ({ range: formatRange(s.range), rangeKg: s.range, route: s.route, at: s.at })),
      methods: {
        fieldSeparate: report.routes.fieldSeparate?.totalNet ? formatRange(report.routes.fieldSeparate.totalNet) : null,
        receivingCombined: report.routes.receivingCombined?.totalNet ? formatRange(report.routes.receivingCombined.totalNet) : null,
        difference: report.comparison.difference ? formatRange(report.comparison.difference) : null,
        disjoint: report.comparison.disjoint,
      },
      physical: Object.fromEntries(Object.entries(report.totes).map(([id, t]) => [id, {
        arrivedAt: t.physical.arrivedAt, receivedAt: t.physical.receivedAt,
        splitAt: t.physical.splitAt, returnedAt: t.physical.returnedAt,
        trayRemovedAt: t.physical.trayRemovedAt, scanReleaseAt: t.physical.scanReleaseAt,
      }])),
      findings: report.findings.map((f) => ({ code: f.code, severity: f.severity, message: f.message })),
      evidenceIndex: report.evidenceIndex,
    });
  }
  const commitment = customer.commitmentKg ?? batches[0]?.order?.wantedKg ?? null;
  return {
    customer: { id: customer.id, name: customer.name, commitmentKg: commitment },
    batches,
    totalSettledRange: settledSum ? { ...settledSum, text: formatRange(settledSum) } : null,
    commitmentMetAtBound: commitment != null && settledSum ? settledSum.lo >= commitment : null,
    note: '区间来自秤端实际读数与实际皮重；仓库统一筐重未参与抵扣；两种用秤方式的差异已逐批并列。',
  };
}

/** 批次归档：取回该批当时采用的秤、校准代次、筐与扣量依据（另一批独立办理时可对照）。 */
export function buildArchive(state, batchId, registry) {
  const batch = getBatch(state, batchId);
  const report = buildReport(state, batchId);
  const index = report.evidenceIndex;
  const scaleIds = [...new Set(state.readings.filter((r) => r.batchId === batchId).map((r) => r.scale).filter(Boolean))];
  const scales = scaleIds.map((scale) => {
    // 既包括读数引用到的 boot 代次，也包括批内收到过标定说明的代次
    // （换电恢复出厂单位的那一代可能尚无读数，但属于当时秤状态的一部分）。
    const readingBoots = state.readings.filter((r) => r.batchId === batchId && r.scale === scale).map((r) => r.boot);
    const calibrationBoots = state.calibrations.filter((c) => c.scale === scale).map((c) => c.boot);
    const usedBoots = [...new Set([...readingBoots, ...calibrationBoots])];
    return {
      scale,
      directory: state.scales[scale] ?? null,
      generations: usedBoots.map((boot) => ({
        boot,
        calibration: state.calibrations.find((c) => c.scale === scale && (c.boot ?? null) === (boot ?? null))
          ?? registry?.get?.(scale, boot) ?? null,
        readingCount: state.readings.filter((r) => r.batchId === batchId && r.scale === scale && (r.boot ?? null) === (boot ?? null)).length,
      })),
    };
  });
  return {
    batchId,
    archivedAtSeq: state.seq,
    batch: { id: batch.id, at: batch.at, status: batch.status, customerId: batch.customerId, order: batch.order, planParams: batch.planParams },
    scales,
    totes: Object.values(report.totes).map((t) => ({
      toteId: t.id,
      registeredTareReference: t.registeredTare ? [t.registeredTare.lo, t.registeredTare.hi] : null,
      registeredTareNotDeducted: true,
      deductionBasis: t.tareEvidence.filter((e) => e.grade === 'authoritative' || e.grade === 'condition-estimate').map((e) => ({
        source: e.source, grade: e.grade, interval: e.interval ? [e.interval.lo, e.interval.hi] : null, refId: e.refId ?? null, at: e.at ?? null,
      })),
      netRoute: t.net.route, netRange: t.net.interval ? [t.net.interval.lo, t.net.interval.hi] : null,
      settlement: t.settlement ? { id: t.settlement.id, range: [t.settlement.range.lo, t.settlement.range.hi], route: t.settlement.route } : null,
    })),
    evidenceIndex: index,
    planner: report.planner,
  };
}
