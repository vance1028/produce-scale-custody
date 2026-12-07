// 收货与交割服务核心：一个零依赖的领域聚合。
//
// 设计要点：
// - 所有写操作都规范化为领域事件，经 Journal 追加后由 reducer 应用；
//   传入 journalPath 时中心重开可重放恢复（断网终端补传、旧秤迟到都走同一入口）。
// - 设备来件（合成秤台 / 识读器 / 便携秤 / 分拣终端）先归一化再入库，
//   报文里的 boot 是校准代次，position+device+boot 是去重键。
// - 净重区间推导放在 derive.mjs；本类只负责状态与不变量（筐唯一承诺、
//   已交割冻结、终端 clientId 幂等、多批隔离）。

import { JsonlJournal } from './journal.mjs';
import { DomainError, ErrorCodes as C, fail } from './errors.mjs';
import { CalibrationRegistry, normalizeCalibration, convertMassValue, resolutionKg } from './units.mjs';
import { interval as mkInterval, fromPair, kg3 } from './interval.mjs';
import { buildReport, deriveToteNet, buildCustomerReview, buildArchive } from './derive.mjs';

export function initialState() {
  return {
    seq: 0,
    customers: {},
    batches: {},
    toteRegistry: {},   // toteId -> { id, registeredTareKg:[lo,hi]|null, source }
    toteIndex: {},      // toteId -> { batchId, active }
    scales: {},         // scaleId -> { scale, device, site, model, note }
    calibrations: [],   // 标定记录（与 registry 同步，便于归档/序列化）
    readings: [],
    binEvents: [],
    tareRecords: [],
    tareCombinedRecords: [],
    supportEvents: [],
    fieldSlips: [],
    terminalOps: {},    // clientId -> op
    allocations: [],
    settlements: [],
    findings: [],
    ingestedKeys: {},
    unrouted: [],
  };
}

const TERMINAL_PHASE_MAP = {
  arrived: 'arrive', arrive: 'arrive',
  received: 'receive', receive: 'receive',
  split: 'split', opened: 'split',
  returned: 'return', return: 'return',
 退回: 'return',
};
const PHASE_RANK = { arrive: 1, receive: 2, split: 3, return: 4 };

export class ReceivingService {
  constructor({ journalPath = null, journal = null } = {}) {
    this.state = initialState();
    this.registry = new CalibrationRegistry();
    this.journal = journal ?? new JsonlJournal(journalPath);
    for (const event of this.journal.all()) this.applyEvent(event, { replay: true });
  }

  // ---------- 事件提交 / 重放 ----------

  commit(type, payload = {}) {
    const state = this.state;
    state.seq += 1;
    if (payload.id === undefined || payload.id === null) {
      payload.id = `${type.replaceAll('/', '-')}-${state.seq}`;
    }
    const event = { seq: state.seq, type, at: payload.at ?? null, payload };
    this.journal.append(event);
    this.applyEvent(event);
    return payload;
  }

  applyEvent(event, { replay = false } = {}) {
    const s = this.state;
    const p = event.payload ?? {};
    s.seq = Math.max(s.seq, event.seq ?? 0);
    if (p.messageKey) s.ingestedKeys[p.messageKey] = event.seq;
    switch (event.type) {
      case 'customer/register':
        s.customers[p.id] = { id: p.id, name: p.name ?? p.id, commitmentKg: p.commitmentKg ?? null };
        break;
      case 'batch/open': {
        const totes = {};
        for (const t of p.totes ?? []) {
          const id = typeof t === 'string' ? t : t.id;
          const registered = typeof t === 'object' && t.registeredTareKg ? fromPair(t.registeredTareKg) : null;
          totes[id] = {
            id,
            registeredTareKg: registered ? [registered.lo, registered.hi] : null,
            declaredAt: p.at ?? null,
            physical: {},
            clientIds: [],
          };
          if (registered) s.toteRegistry[id] = { id, registeredTareKg: [registered.lo, registered.hi], source: 'warehouse' };
          s.toteIndex[id] = { batchId: p.id, active: true };
        }
        s.batches[p.id] = {
          id: p.id,
          at: p.at ?? null,
          status: 'open',
          customerId: p.customerId ?? null,
          order: p.order ?? null,
          planParams: p.planParams ?? null,
          note: p.note ?? '',
          sites: p.sites ?? [],
          totes,
          placements: [],
          createdAtSeq: event.seq,
        };
        break;
      }
      case 'tote/register':
        s.toteRegistry[p.id] = {
          id: p.id,
          registeredTareKg: p.registeredTareKg ? [mkInterval(...p.registeredTareKg).lo, mkInterval(...p.registeredTareKg).hi] : null,
          source: p.source ?? 'warehouse',
        };
        break;
      case 'scale/register':
        s.scales[p.scale] = {
          scale: p.scale, device: p.device ?? null, site: p.site ?? null,
          model: p.model ?? null, note: p.note ?? '',
        };
        break;
      case 'scale/placement': {
        const batch = s.batches[p.batchId];
        batch?.placements.push({ scale: p.scale, at: p.at ?? null, site: p.site });
        break;
      }
      case 'calibration/record': {
        const cal = normalizeCalibration(p);
        const { duplicated } = this.registry.record(cal);
        if (!duplicated) s.calibrations.push(cal);
        break;
      }
      case 'reading/record':
        s.readings.push(p);
        if (p.messageKey) s.ingestedKeys[p.messageKey] = event.seq;
        break;
      case 'bin/record':
        s.binEvents.push(p);
        break;
      case 'tare/record':
        s.tareRecords.push(p);
        break;
      case 'tare-combined/record':
        s.tareCombinedRecords.push(p);
        break;
      case 'support/record':
        s.supportEvents.push(p);
        break;
      case 'slip/record':
        s.fieldSlips.push(p);
        break;
      case 'slip/review': {
        const slip = s.fieldSlips.find((x) => x.id === p.slipId && x.batchId === p.batchId);
        if (slip) {
          slip.status = p.decision === 'confirm' ? 'confirmed' : 'rejected';
          slip.reviewedAt = p.at ?? null;
          slip.reviewNote = p.note ?? '';
        }
        break;
      }
      case 'terminal-op/record': {
        s.terminalOps[p.clientId] = p;
        const batch = s.batches[p.batchId];
        if (batch) {
          if (!batch.totes[p.tote]) {
            batch.totes[p.tote] = { id: p.tote, registeredTareKg: s.toteRegistry[p.tote]?.registeredTareKg ?? null,
              declaredAt: p.at ?? null, physical: {}, clientIds: [] };
            s.toteIndex[p.tote] = { batchId: p.batchId, active: true };
          }
          const tote = batch.totes[p.tote];
          if (!tote.clientIds.includes(p.clientId)) tote.clientIds.push(p.clientId);
          tote.physical[p.type] = { at: p.at ?? null, clientId: p.clientId };
        }
        if (p.messageKey) s.ingestedKeys[p.messageKey] = event.seq;
        break;
      }
      case 'allocation/promise':
        s.allocations.push(p);
        break;
      case 'settlement/create':
        s.settlements.push(p);
        if (p.allocationId) {
          const alloc = s.allocations.find((a) => a.id === p.allocationId);
          if (alloc) alloc.status = p.kind === 'settled' ? 'fulfilled' : 'signed';
        }
        break;
      case 'settlement/supersede': {
        const old = s.settlements.find((x) => x.id === p.supersedesId);
        if (old) old.status = 'superseded';
        s.settlements.push(p);
        break;
      }
      case 'finding/raise':
        s.findings.push(p);
        break;
      case 'batch/close':
        if (s.batches[p.batchId]) {
          s.batches[p.batchId].status = 'closed';
          for (const toteId of Object.keys(s.batches[p.batchId].totes)) {
            if (s.toteIndex[toteId]?.batchId === p.batchId) s.toteIndex[toteId].active = false;
          }
        }
        break;
      default:
        if (!replay) throw new Error(`未知事件类型: ${event.type}`);
    }
  }

  // ---------- 基础登记 ----------

  registerCustomer(input) {
    if (!input?.id) throw fail(C.VALIDATION, 'customer.id 必填');
    return this.commit('customer/register', {
      id: input.id, name: input.name ?? input.id,
      commitmentKg: input.commitmentKg ?? null, at: input.at ?? null,
    });
  }

  registerTote(input) {
    if (!input?.id) throw fail(C.VALIDATION, 'tote.id 必填');
    let range = null;
    if (input.registeredTareKg) range = [kg3(input.registeredTareKg[0]), kg3(input.registeredTareKg[1])];
    return this.commit('tote/register', {
      id: input.id, registeredTareKg: range, source: input.source ?? 'warehouse', at: input.at ?? null,
    });
  }

  registerScale(input) {
    if (!input?.scale) throw fail(C.VALIDATION, 'scale.scale 必填');
    return this.commit('scale/register', {
      scale: input.scale, device: input.device ?? null, site: input.site ?? null,
      model: input.model ?? null, note: input.note ?? '', at: input.at ?? null,
    });
  }

  recordPlacement(input) {
    const batch = this.requireBatch(input.batchId);
    return this.commit('scale/placement', {
      batchId: batch.id, scale: input.scale, at: input.at ?? null, site: input.site,
    });
  }

  openBatch(input) {
    if (!input?.id) throw fail(C.VALIDATION, 'batch.id 必填');
    if (this.state.batches[input.id]) throw fail(C.VALIDATION, `批次已存在: ${input.id}`);
    const totes = input.totes ?? [];
    for (const t of totes) {
      const id = typeof t === 'string' ? t : t.id;
      const idx = this.state.toteIndex[id];
      if (idx?.active && idx.batchId !== input.id) {
        throw fail(C.TOTE_IN_ACTIVE_BATCH, `实体筐 ${id} 已在活跃批次 ${idx.batchId} 中`, { toteId: id, batchId: idx.batchId });
      }
    }
    if (input.customerId && !this.state.customers[input.customerId]) {
      this.registerCustomer({ id: input.customerId, name: input.customerId, at: input.at });
    }
    return this.commit('batch/open', {
      id: input.id, at: input.at ?? null, status: 'open', customerId: input.customerId ?? null,
      order: input.order ?? null, planParams: input.planParams ?? null, note: input.note ?? '',
      sites: input.sites ?? [], totes,
    });
  }

  closeBatch(batchId, at = null) {
    this.requireBatch(batchId);
    return this.commit('batch/close', { batchId, at });
  }

  // ---------- 设备来件入口 ----------

  /**
   * 接入合成设备报文（tools/equipment.mjs deliver 的消息形态，或同构对象）。
   * 控制应答（type=online/read/accepted/...）直接忽略。
   */
  ingestDeviceMessage(message, options = {}) {
    if (!message || typeof message !== 'object') return { ignored: true, reason: 'empty' };
    if (message.type && !message.kind) return { ignored: true, type: message.type };
    const key = message.device != null && message.position != null
      ? `${message.device}#${message.boot ?? '?'}#${message.position}`
      : (message.messageKey ?? null);
    if (key && this.state.ingestedKeys[key]) {
      return { duplicated: true, messageKey: key };
    }
    const body = message.body ?? {};
    const at = body.at ?? body.observedAt ?? message.at ?? null;
    const batchId = options.batchId ?? body.batchId ?? this.routeBatch(message.kind, body);
    const ctx = { device: message.device ?? body.device ?? null, envelopeAt: message.at ?? null, messageKey: key };

    switch (message.kind) {
      case 'calibrate':
        return this.recordCalibration({ ...body, ...ctx, at: body.validFrom ?? at });
      case 'mass':
        return this.recordMass({ ...body, ...ctx, at, batchId: batchId ?? undefined });
      case 'bin':
        return this.recordBin({ ...body, ...ctx, at: body.observedAt ?? at, batchId: batchId ?? undefined });
      case 'tare':
        return this.recordTare({ ...body, ...ctx, at: body.at ?? at, batchId: batchId ?? undefined });
      case 'tareCombined':
        return this.recordTareCombined({ ...body, ...ctx, at: body.at ?? at, batchId: batchId ?? undefined });
      case 'claim':
        return this.recordTerminalClaim({ ...body, ...ctx, at: body.at ?? at, batchId: batchId ?? undefined });
      case 'tray':
      case 'support':
        return this.recordSupport({ ...body, ...ctx, at: body.removedAt ?? body.at ?? at, batchId: batchId ?? undefined });
      case 'slip':
        return this.recordSlip({ ...body, ...ctx, at: body.at ?? at, batchId: batchId ?? undefined });
      case 'placement':
        if (!batchId) return this.routeUnrouted(message, 'placement 需要 batchId');
        return this.recordPlacement({ batchId, scale: body.scale, at: body.at ?? at, site: body.site });
      case 'terminal':
        return this.syncTerminalOps({ batchId: batchId ?? body.batchId, ops: body.ops ?? [body], source: message.device });
      default:
        this.state.unrouted.push({ at, device: message.device, kind: message.kind, body });
        return { ignored: true, kind: message.kind, reason: 'unknown-kind' };
    }
  }

  routeBatch(kind, body) {
    const ids = new Set();
    const add = (v) => { if (typeof v === 'string') ids.add(v); };
    (body.loadIds ?? []).forEach(add);
    (body.totes ?? []).forEach(add);
    if (body.tote) add(body.tote);
    if (Array.isArray(body.entries)) for (const e of body.entries) add(e?.tote);
    if (body.id && kind === 'claim') add(body.tote);
    const batches = new Set();
    for (const id of ids) {
      const idx = this.state.toteIndex[id];
      if (idx) batches.add(idx.batchId);
    }
    if (batches.size === 1) return [...batches][0];
    return null;
  }

  routeUnrouted(message, reason) {
    this.state.unrouted.push({ at: message.at ?? null, device: message.device, kind: message.kind, body: message.body, reason });
    return { routed: false, reason };
  }

  recordCalibration(input) {
    const cal = normalizeCalibration(input);
    const payload = { ...cal, device: input.device ?? null, messageKey: input.messageKey ?? null, at: cal.validFrom };
    const event = this.commit('calibration/record', payload);
    return { calibration: event, duplicated: false };
  }

  recordMass(input) {
    if (!input.scale) throw fail(C.VALIDATION, 'mass.scale 必填');
    const batchId = input.batchId ?? this.routeBatch('mass', input);
    if (!batchId) {
      this.state.unrouted.push({ kind: 'mass', body: input, reason: '无法路由到批次' });
      return { routed: false };
    }
    this.requireBatch(batchId);
    const cal = this.registry.get(input.scale, input.boot);
    const { kg, conversion } = convertMassValue({
      value: input.value, unit: input.unit, scale: input.scale, boot: input.boot,
      calibration: cal, samples: input.samples,
    });
    const stats = Array.isArray(input.samples) && input.samples.length
      ? summarizeSamples(input.samples, conversion.factor ?? 1) : null;
    const reading = this.commit('reading/record', {
      batchId,
      device: input.device ?? null,
      scale: input.scale,
      boot: input.boot ?? null,
      eventCode: input.event ?? input.eventCode ?? null,
      at: input.at ?? null,
      receivedAt: input.receivedAt ?? null,
      loadIds: Array.isArray(input.loadIds) ? [...input.loadIds] : [],
      purpose: input.purpose ?? 'gross',
      raw: { value: input.value, unit: input.unit ?? null, samples: input.samples ?? null },
      kg,
      conversion,
      sampleStats: stats,
      resolutionKg: resolutionKg(cal, input.unit),
      messageKey: input.messageKey ?? null,
      note: input.note ?? '',
    });
    // 迟到读数落到已交割筐：留痕，但绝不改写已冻结的交割区间。
    if (reading.loadIds.length === 1) {
      const toteId = reading.loadIds[0];
      const settled = this.state.settlements.some((st) =>
        st.kind === 'settled' && st.status === 'settled' && st.toteId === toteId && st.batchId === batchId);
      if (settled) {
        this.commit('finding/raise', {
          batchId, toteId, code: 'LATE_READING_FOR_SETTLED_TOTE', severity: 'info',
          message: `已交割筐 ${toteId} 又收到秤读数 ${reading.eventCode ?? reading.id}；交割区间冻结，不重新分配、不再变成可发。`,
          readingId: reading.id, at: reading.at,
        });
      }
    }
    return { reading };
  }

  recordBin(input) {
    if (!input.tote) throw fail(C.VALIDATION, 'bin.tote 必填');
    const batchId = input.batchId ?? this.routeBatch('bin', input);
    if (!batchId) return this.routeUnrouted({ kind: 'bin', body: input }, 'bin 无法路由');
    this.requireBatch(batchId);
    const delta = Array.isArray(input.deltaKg) ? fromPair(input.deltaKg) : null;
    const rec = this.commit('bin/record', {
      batchId, tote: input.tote, observedAt: input.observedAt ?? input.at ?? null,
      state: input.state ?? 'unknown', deltaKg: delta ? [delta.lo, delta.hi] : null,
      scale: input.scale ?? null, device: input.device ?? null, messageKey: input.messageKey ?? null,
      at: input.observedAt ?? input.at ?? null,
    });
    return { bin: rec };
  }

  recordTare(input) {
    const batchId = input.batchId ?? this.routeBatch('tare', input);
    if (!batchId) return this.routeUnrouted({ kind: 'tare', body: input }, 'tare 无法路由');
    this.requireBatch(batchId);
    const totes = input.totes ?? (Array.isArray(input.entries) ? input.entries.map((e) => e.tote) : []);
    const ranges = input.emptyRangeKg;
    const entries = (totes ?? []).map((tote, i) => {
      const pair = Array.isArray(ranges?.[i]) ? ranges[i] : (Array.isArray(ranges) && ranges.length === 2 && !Array.isArray(ranges[0]) ? ranges : null);
      const r = pair ? fromPair(pair) : null;
      return { tote, emptyRangeKg: r ? [r.lo, r.hi] : null };
    }).filter((e) => e.tote);
    const rec = this.commit('tare/record', {
      batchId, device: input.device ?? null, scale: input.scale ?? null, boot: input.boot ?? null,
      at: input.at ?? null, entries, raw: input.raw ?? null, messageKey: input.messageKey ?? null,
    });
    return { tare: rec };
  }

  recordTareCombined(input) {
    const batchId = input.batchId ?? this.routeBatch('tareCombined', input);
    if (!batchId) return this.routeUnrouted({ kind: 'tareCombined', body: input }, 'tareCombined 无法路由');
    this.requireBatch(batchId);
    const range = fromPair(input.emptyRangeKg);
    const rec = this.commit('tare-combined/record', {
      batchId, device: input.device ?? null, scale: input.scale ?? null, boot: input.boot ?? null,
      at: input.at ?? null, totes: [...(input.totes ?? [])],
      emptyRangeKg: range ? [range.lo, range.hi] : null,
      messageKey: input.messageKey ?? null,
    });
    return { tareCombined: rec };
  }

  recordSupport(input) {
    const batchId = input.batchId ?? this.routeBatch('tray', input);
    if (!batchId) return this.routeUnrouted({ kind: 'tray', body: input }, 'tray 无法路由');
    this.requireBatch(batchId);
    const mass = input.massKg != null ? mkInterval(Number(input.massKg), Number(input.massKg))
      : (Array.isArray(input.rangeKg) ? fromPair(input.rangeKg) : null);
    const rec = this.commit('support/record', {
      batchId, id: input.id ?? null, kind: input.kind ?? 'bottom-tray',
      toteIds: [...(input.totes ?? input.toteIds ?? [])],
      removedAt: input.removedAt ?? input.at ?? null,
      scannedAt: input.scannedAt ?? null,
      massKg: mass ? [mass.lo, mass.hi] : null,
      note: input.note ?? '', device: input.device ?? null,
      messageKey: input.messageKey ?? null, at: input.removedAt ?? input.at ?? null,
    });
    return { support: rec };
  }

  /**
   * 田头原始分筐单（纸质单/司机单/终端录入的分筐数）。
   * 它只是“声称”的分筐依据：在没有单筐秤读数与实际皮重关系印证前，
   * 一律 pending-review，绝不参与净重推导或交割，避免把估计分摊当成实测。
   */
  recordSlip(input) {
    const batchId = input.batchId ?? this.routeBatch('slip', input);
    if (!batchId) return this.routeUnrouted({ kind: 'slip', body: input }, 'slip 无法路由');
    this.requireBatch(batchId);
    const claims = (input.claims ?? input.toteClaims ?? []).map((c) => {
      const gross = c.grossKg != null
        ? (Array.isArray(c.grossKg) ? fromPair(c.grossKg) : mkInterval(Number(c.grossKg), Number(c.grossKg)))
        : null;
      const net = c.netKg != null
        ? (Array.isArray(c.netKg) ? fromPair(c.netKg) : mkInterval(Number(c.netKg), Number(c.netKg)))
        : null;
      return { toteId: c.toteId ?? c.tote, grossKg: gross ? [gross.lo, gross.hi] : null, netKg: net ? [net.lo, net.hi] : null, note: c.note ?? '' };
    });
    const rec = this.commit('slip/record', {
      batchId, id: input.id ?? null, source: input.source ?? 'field-paper-slip',
      documentNo: input.documentNo ?? null, at: input.at ?? null,
      claims, status: 'pending-review', note: input.note ?? '',
      device: input.device ?? null, messageKey: input.messageKey ?? null,
    });
    this.commit('finding/raise', {
      batchId, code: 'FIELD_SLIP_PENDING_REVIEW', severity: 'warning', slipId: rec.id,
      message: `田头分筐单 ${rec.documentNo ?? rec.id} 含 ${claims.length} 条分筐声称，在真实单筐读数/皮重印证前置为待复核，不得据此分筐交割`,
      at: input.at ?? null,
    });
    return { slip: rec };
  }

  reviewSlip(input) {
    const batch = this.requireBatch(input.batchId);
    const slip = this.state.fieldSlips.find((x) => x.id === input.slipId && x.batchId === batch.id);
    if (!slip) throw fail(C.UNKNOWN_TOTE, `分筐单不存在: ${input.slipId}`);
    if (!['confirm', 'reject'].includes(input.decision)) {
      throw fail(C.VALIDATION, "decision 必须是 confirm 或 reject");
    }
    const rec = this.commit('slip/review', {
      batchId: batch.id, slipId: slip.id, decision: input.decision,
      at: input.at ?? null, note: input.note ?? '',
    });
    this.commit('finding/raise', {
      batchId: batch.id, code: input.decision === 'confirm' ? 'FIELD_SLIP_CONFIRMED' : 'FIELD_SLIP_REJECTED',
      severity: input.decision === 'confirm' ? 'info' : 'warning', slipId: slip.id,
      message: `分筐单 ${slip.documentNo ?? slip.id} 经复核${input.decision === 'confirm' ? '确认（仍以秤端读数为交割依据）' : '驳回'}：${input.note ?? ''}`,
      at: input.at ?? null,
    });
    return { slip: this.state.fieldSlips.find((x) => x.id === slip.id), review: rec };
  }

  recordTerminalClaim(input) {
    const phase = TERMINAL_PHASE_MAP[input.phase] ?? TERMINAL_PHASE_MAP[input.type] ?? 'arrive';
    const clientId = input.id ?? input.clientId ?? `${input.device ?? 'desk'}:${input.messageKey ?? input.at ?? Math.random()}`;
    return this.recordTerminalOp({
      clientId, batchId: input.batchId, type: phase, tote: input.tote,
      at: input.at ?? input.observedAt ?? null, operator: input.operator ?? null,
      source: 'receiving-desk-device', device: input.device ?? null,
      payload: input.payload ?? null, messageKey: input.messageKey ?? null,
    });
  }

  /** 分拣手持终端断网补传：clientId 幂等，重复同步不会重复收筐。 */
  recordTerminalOp(op) {
    if (!op?.clientId) throw fail(C.VALIDATION, 'terminal op.clientId 必填');
    const existing = this.state.terminalOps[op.clientId];
    if (existing) return { duplicated: true, op: existing };
    const batchId = op.batchId ?? this.routeBatch('claim', { tote: op.tote });
    if (!batchId) throw fail(C.UNKNOWN_BATCH, `终端操作 ${op.clientId} 无法定位批次`, { op });
    this.requireBatch(batchId);
    if (!op.tote) throw fail(C.VALIDATION, 'terminal op.tote 必填');
    const type = TERMINAL_PHASE_MAP[op.type] ?? op.type;
    if (!PHASE_RANK[type]) throw fail(C.VALIDATION, `未知终端操作类型: ${op.type}`);
    const rec = this.commit('terminal-op/record', {
      clientId: op.clientId, batchId, type, tote: op.tote,
      at: op.at ?? null, operator: op.operator ?? null,
      source: op.source ?? 'terminal', device: op.device ?? null,
      payload: op.payload ?? null, messageKey: op.messageKey ?? null,
    });
    return { op: rec, applied: true };
  }

  syncTerminalOps({ batchId, ops = [], source = 'terminal-sync' } = {}) {
    this.requireBatch(batchId);
    const results = [];
    for (const op of ops) {
      try {
        const r = this.recordTerminalOp({ ...op, batchId, source: op.source ?? source });
        results.push({ clientId: op.clientId, status: r.duplicated ? 'duplicated' : 'applied' });
      } catch (err) {
        results.push({ clientId: op.clientId, status: 'error', code: err.code, message: err.message });
      }
    }
    return { results, applied: results.filter((r) => r.status === 'applied').length,
      duplicated: results.filter((r) => r.status === 'duplicated').length, errors: results.filter((r) => r.status === 'error') };
  }

  // ---------- 承诺与交割 ----------

  /**
   * 把一只实体筐承诺给某位客户（直播订单）。
   * 强不变量：同一只实体筐在任一时刻只能有一个有效承诺；
   * 已承诺/已交割的筐不能再分配给第二位客户（除非显式 void）。
   */
  allocateTote(input) {
    const batch = this.requireBatch(input.batchId);
    if (!input.toteId) throw fail(C.VALIDATION, 'allocation.toteId 必填');
    if (!batch.totes[input.toteId]) {
      // 终端可能先收了筐、批次声明里没有；以实物为准补登记。
      batch.totes[input.toteId] = { id: input.toteId, registeredTareKg: null, declaredAt: input.at ?? null, physical: {}, clientIds: [] };
      this.state.toteIndex[input.toteId] = { batchId: batch.id, active: true };
    }
    if (input.customerId && !this.state.customers[input.customerId]) {
      this.registerCustomer({ id: input.customerId, name: input.customerId, at: input.at });
    }
    const existing = this.state.allocations.find((a) =>
      a.toteId === input.toteId && ['active', 'promised', 'signed', 'fulfilled'].includes(a.status));
    if (existing && existing.customerId !== input.customerId) {
      throw fail(C.TOTE_ALREADY_PROMISED,
        `实体筐 ${input.toteId} 已承诺给客户 ${existing.customerId}（分配 ${existing.id}），不能同时成为 ${input.customerId} 的承诺`,
        { toteId: input.toteId, existingCustomerId: existing.customerId, allocationId: existing.id });
    }
    if (existing) return { allocation: existing, duplicated: true };
    const net = safeToteNet(this, batch.id, input.toteId);
    const alloc = this.commit('allocation/promise', {
      batchId: batch.id, customerId: input.customerId ?? batch.customerId ?? null,
      toteId: input.toteId, scope: 'tote', at: input.at ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
      netSnapshot: net ? { interval: [net.interval.lo, net.interval.hi], route: net.route } : null,
      note: input.note ?? '', status: 'promised',
    });
    return { allocation: alloc };
  }

  /** 批次合计范围先签（方案 B / 初步合计）：只承诺可证的合计区间，不拆到筐。 */
  signBatchRange(input) {
    const batch = this.requireBatch(input.batchId);
    if (input.idempotencyKey) {
      const old = this.state.settlements.find((s) => s.idempotencyKey === input.idempotencyKey && s.status !== 'superseded');
      if (old) return { settlement: old, duplicated: true };
    }
    if (input.customerId && !this.state.customers[input.customerId]) {
      this.registerCustomer({ id: input.customerId, name: input.customerId, at: input.at });
    }
    const report = buildReport(this.state, batch.id);
    const routeId = input.route ?? report.bestTotalRouteId;
    const route = report.routes[routeId];
    const range = route?.totalNet ?? report.totals?.provableNet;
    if (!range) {
      throw fail(C.INSUFFICIENT_NET, '当前没有任何可证合计净重，不能签范围', { report: report.short });
    }
    const rec = this.commit('settlement/create', {
      kind: 'signed-range', batchId: batch.id, customerId: input.customerId ?? batch.customerId ?? null,
      toteId: null, scope: 'total', route: routeId,
      range: [range.lo, range.hi], at: input.at ?? null,
      idempotencyKey: input.idempotencyKey ?? null, note: input.note ?? '按可证合计先签独立范围',
      status: 'provisional', basisRefs: route?.refs ?? [],
    });
    return { settlement: rec };
  }

  /**
   * 单筐交割净重：必须存在可唯一归因到该筐的净重区间（单筐毛重−实际皮重、
   * 拆筐后直接称物料、或同秤可证实的差值拆分）。组合共称只有总量时拒绝，
   * 并把可证区间与缺口一并返回——绝不把组合误差平均给已分批交割的筐。
   */
  settleToteNet(input) {
    const batch = this.requireBatch(input.batchId);
    if (!input.toteId) throw fail(C.VALIDATION, 'settlement.toteId 必填');
    if (input.idempotencyKey) {
      const old = this.state.settlements.find((s) => s.idempotencyKey === input.idempotencyKey && s.status === 'settled');
      if (old) return { settlement: old, duplicated: true };
    }
    const net = deriveToteNet(this.state, batch.id, input.toteId);
    if (!net) {
      const report = buildReport(this.state, batch.id);
      throw fail(C.INSUFFICIENT_NET,
        `筐 ${input.toteId} 给不出唯一净重；只可证批次合计范围，缺口已列出`,
        { toteId: input.toteId, gaps: report.totes[input.toteId]?.net?.gaps ?? [],
          provableTotals: report.totals });
    }
    const customerId = input.customerId ?? batch.customerId;
    const alloc = this.state.allocations.find((a) =>
      a.batchId === batch.id && a.toteId === input.toteId &&
      ['active', 'promised', 'signed', 'fulfilled'].includes(a.status));
    if (alloc && customerId && alloc.customerId !== customerId) {
      throw fail(C.PROMISE_TO_OTHER_CUSTOMER, `筐 ${input.toteId} 属于客户 ${alloc.customerId}，不能交割给 ${customerId}`);
    }
    if (!alloc && customerId) {
      this.allocateTote({ batchId: batch.id, customerId, toteId: input.toteId, at: input.at });
    }
    const confirmed = input.confirmedKg != null ? kg3(input.confirmedKg) : null;
    const rec = this.commit('settlement/create', {
      kind: 'settled', batchId: batch.id, customerId: customerId ?? null,
      toteId: input.toteId, scope: 'tote', route: net.route,
      range: [net.interval.lo, net.interval.hi],
      confirmedKg: confirmed,
      at: input.at ?? null, idempotencyKey: input.idempotencyKey ?? null,
      basisRefs: net.refs, note: input.note ?? '', status: 'settled',
      allocationId: alloc?.id ?? null,
    });
    return { settlement: rec, net };
  }

  /** 作废一个承诺（仅在实物/客户关系纠正时使用），释放实体筐的唯一性占用。 */
  voidAllocation({ allocationId, reason, at = null }) {
    const alloc = this.state.allocations.find((a) => a.id === allocationId);
    if (!alloc) throw fail(C.UNKNOWN_BATCH, `分配不存在: ${allocationId}`);
    if (this.state.settlements.some((s) => s.allocationId === allocationId && s.status === 'settled')) {
      throw fail(C.INVALID_OPERATION, '已交割的承诺不能作废');
    }
    alloc.status = 'voided';
    this.commit('finding/raise', { code: 'ALLOCATION_VOIDED', severity: 'warning', allocationId, reason, at });
    return { allocation: alloc };
  }

  // ---------- 查询 ----------

  requireBatch(batchId) {
    const batch = this.state.batches[batchId];
    if (!batch) throw fail(C.UNKNOWN_BATCH, `批次不存在: ${batchId}`);
    return batch;
  }

  report(batchId, options = {}) {
    return buildReport(this.state, batchId, options);
  }

  customerReview(customerId) {
    // 延迟引入避免循环依赖观感；derive 是纯模块，直接顶部导入亦可。
    return buildCustomerReview(this.state, customerId);
  }

  archive(batchId) {
    this.requireBatch(batchId);
    return buildArchive(this.state, batchId, this.registry);
  }

  snapshot() {
    return { state: this.state, calibrations: this.registry.toJSON() };
  }

  waitFor(predicate, { timeoutMs = 2000, intervalMs = 5 } = {}) {
    const start = Date.now();
    return new Promise((resolve, reject) => {
      const tick = () => {
        try {
          if (predicate(this.state)) return resolve(this.state);
        } catch (err) { return reject(err); }
        if (Date.now() - start > timeoutMs) return reject(new Error('waitFor 超时'));
        setTimeout(tick, intervalMs);
      };
      tick();
    });
  }
}

function safeToteNet(service, batchId, toteId) {
  try { return deriveToteNet(service.state, batchId, toteId); } catch { return null; }
}

function summarizeSamples(samples, factor) {
  const nums = samples.map(Number).filter(Number.isFinite).map((n) => kg3(n * factor));
  if (!nums.length) return null;
  return { count: nums.length, min: Math.min(...nums), max: Math.max(...nums),
    mean: kg3(nums.reduce((a, b) => a + b, 0) / nums.length) };
}

// derive.mjs 是纯推导模块（不导入本模块），无循环依赖。
export { DomainError, C as ErrorCodes };
