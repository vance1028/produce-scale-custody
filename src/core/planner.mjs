// 便携秤调度：田头与分拣点之间只有一台便携秤，截单前只允许搬一趟。
// 依据 fixtures/session.json parameters.shared 的现场耗时参数，评估两种摆放策略
// 在截止时间前能否完成各自的关键证据链。这里只做时间可行性判断；
// 实际设备来件的时间戳由 derive 报告与实际里程碑核对。

/**
 * @param {object} shared { decisionAt, packNeededBy, outboundMoveMs,
 *   fieldSingleWeighMs, receivingWholeMs }
 * @param {number} deadline 订单截单时间（order.deadline）
 */
export function evaluatePlacementPlans(shared = {}, deadline = Number.POSITIVE_INFINITY) {
  const s = {
    decisionAt: num(shared.decisionAt, 0),
    packNeededBy: num(shared.packNeededBy, null),
    moveMs: num(shared.outboundMoveMs, 0),
    fieldWeighMs: num(shared.fieldSingleWeighMs, 0),
    receivingWholeMs: num(shared.receivingWholeMs, 0),
  };

  // 方案 A：便携秤先放田头，逐筐单独拆称，保住分筐依据；
  // 之后搬一趟到分拣点做整体复核（若时间允许）。
  const fieldBasisReadyAt = s.decisionAt + s.fieldWeighMs;
  const moveArriveSortingAt = fieldBasisReadyAt + s.moveMs;
  const receivingVerifiedAt = moveArriveSortingAt + s.receivingWholeMs;
  const planFieldFirst = {
    id: 'field-first',
    title: '便携秤先在田头逐筐拆称',
    allowsPerToteNet: true,
    milestones: [
      { key: 'decision', at: s.decisionAt, label: '决定摆放方案（依据田头组合称重单）' },
      { key: 'field-split', at: fieldBasisReadyAt, label: '田头单筐毛重与空筐皮重完成，分筐依据成立' },
      { key: 'move', at: moveArriveSortingAt, label: '便携秤搬抵分拣点（唯一一趟搬运）' },
      { key: 'receiving-whole', at: receivingVerifiedAt, label: '分拣点整体/拆筐复核完成' },
    ],
    fieldBasisBeforeDeadline: fieldBasisReadyAt <= deadline,
    receivingBeforeDeadline: receivingVerifiedAt <= deadline,
    // 田头分筐依据在截单前成立，即可按筐签独立范围；分拣复核是加分项。
    settleableParts: fieldBasisReadyAt <= deadline
      ? ['每只筐的可证净重区间（满足 minIndependentKg 时可各自交割）']
      : [],
    tradeoff: '分筐依据最强；分拣端整体复核可能赶不上截单，需先按田头区间签独立范围。',
  };

  // 方案 B：便携秤先放分拣点，及时证实总量与拆筐后剩余物料；
  // 田头只有组合单时，任何“原始分筐单”都只能挂待复核。
  const moveToSortingAt = s.decisionAt + s.moveMs;
  const receivingDoneAt = moveToSortingAt + s.receivingWholeMs;
  const planReceivingFirst = {
    id: 'receiving-first',
    title: '便携秤先在分拣点证实总量与拆筐剩余',
    allowsPerToteNet: false,
    milestones: [
      { key: 'decision', at: s.decisionAt, label: '决定摆放方案' },
      { key: 'move', at: moveToSortingAt, label: '便携秤搬抵分拣点（唯一一趟搬运）' },
      { key: 'receiving-whole', at: receivingDoneAt, label: '共同毛重/共同皮重/拆筐后物料称重完成' },
      ...(s.packNeededBy != null ? [{
        key: 'pack-need', at: s.packNeededBy, label: '分拣打包需要读数的时点',
      }] : []),
    ],
    receivingBeforeDeadline: receivingDoneAt <= deadline,
    beforePackNeed: s.packNeededBy != null ? receivingDoneAt <= s.packNeededBy : null,
    settleableParts: receivingDoneAt <= deadline
      ? ['批次合计净重区间（共同毛重−共同皮重），可对客户签合计范围']
      : [],
    pendingReview: ['田头原始分筐单（若无单筐实测支撑，改为待复核，不得据此分筐交割）'],
    tradeoff: '总量与拆筐剩余最及时；没有单筐分度时不能把共同皮重摊到各筐。',
  };

  return {
    deadline,
    moveAllowedTrips: 1,
    plans: [planFieldFirst, planReceivingFirst],
    recommendation: recommend(planFieldFirst, planReceivingFirst, s, deadline),
  };
}

function recommend(a, b, s, deadline) {
  // 若田头方案能在截单前立住分筐依据，优先 A（满足“各自交割”）；
  // 否则若分拣方案能赶上打包需要，选 B 先保总量承诺。
  if (a.fieldBasisBeforeDeadline) {
    return {
      planId: 'field-first',
      reason: `田头逐筐依据可在 t=${a.milestones[1].at} 成立，早于截单 t=${deadline}，可保住分筐依据并按筐独立交割。`,
    };
  }
  if (b.beforePackNeed === true) {
    return { planId: 'receiving-first', reason: `分拣复核可在打包时点 t=${s.packNeededBy} 前完成，先证实总量与拆筐剩余。` };
  }
  return { planId: null, reason: '两种方案的关键节点都紧张，需人工按实际来件决定先签可证部分' };
}

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}
