// 秤端单位与校准代次。
// 关键规则（来自现场要求）：
// 1) 重新上电后秤可能恢复出厂单位（千克 / 市斤 / 原始分度），以秤端实际发来的
//    calibrate 标定说明为准，不能假设读数一定是 kg。
// 2) 每条 mass 读数带 boot（校准代次）。换算时按 (scale, boot) 找到当时生效的标定；
//    旧代次的标定即使被新代次覆盖，仍保留在登记册中，旧班读数继续可作为旧单依据。
// 3) unit=division 且没有给出分度对应的千克量时，读数是原始分度，不能换算成 kg；
//    它只能在同一校准代次内做原始对账，不得进入千克净重交割。

import { kg3, point, interval } from './interval.mjs';

export const JIN_TO_KG = 0.5;

export class CalibrationRegistry {
  constructor() {
    /** @type {Map<string, object>} key = scale#boot -> calibration */
    this.byGeneration = new Map();
    /** @type {Map<string, object[]>} scale -> 按到达顺序的标定历史 */
    this.history = new Map();
  }

  static key(scale, boot) {
    return `${scale}#${boot ?? 'unknown'}`;
  }

  /** 登记一条 calibrate 来件（幂等：同一 scale+boot+validFrom 重复到达不覆盖历史）。 */
  record(cal) {
    const normalized = normalizeCalibration(cal);
    const key = CalibrationRegistry.key(normalized.scale, normalized.boot);
    const existing = this.byGeneration.get(key);
    if (existing && existing.validFrom === normalized.validFrom &&
        existing.unit === normalized.unit && existing.division === normalized.division) {
      return { calibration: existing, duplicated: true };
    }
    this.byGeneration.set(key, normalized);
    if (!this.history.has(normalized.scale)) this.history.set(normalized.scale, []);
    const list = this.history.get(normalized.scale);
    list.push(normalized);
    list.sort((a, b) => (a.validFrom ?? 0) - (b.validFrom ?? 0));
    return { calibration: normalized, duplicated: false };
  }

  get(scale, boot) {
    return this.byGeneration.get(CalibrationRegistry.key(scale, boot)) ?? null;
  }

  historyOf(scale) {
    return this.history.get(scale) ?? [];
  }

  /** 序列化（随服务状态/归档使用）。 */
  toJSON() {
    return {
      byGeneration: Object.fromEntries(this.byGeneration),
      history: Object.fromEntries(this.history),
    };
  }

  static fromJSON(data) {
    const reg = new CalibrationRegistry();
    if (!data) return reg;
    for (const cal of Object.values(data.byGeneration ?? {})) reg.record(cal);
    return reg;
  }
}

export function normalizeCalibration(body) {
  if (!body || typeof body.scale !== 'string') {
    throw new TypeError('calibrate 缺少 scale');
  }
  const unit = ['kg', 'jin', 'division'].includes(body.unit) ? body.unit : String(body.unit ?? 'unknown');
  return {
    scale: body.scale,
    boot: body.boot ?? null,
    unit,
    kind: body.kind ?? 'unknown', // stable | default | ...
    division: body.division ?? null,
    // 可选：原始分度每个分度对应的千克数（某些标定说明会给出）。
    kgPerDivision: Number.isFinite(Number(body.kgPerDivision)) ? Number(body.kgPerDivision) : null,
    validFrom: Number.isFinite(Number(body.validFrom)) ? Number(body.validFrom) : null,
    source: body.source ?? 'device-calibrate',
  };
}

/**
 * 把一条 mass 读数的原始 value 换算为千克区间。
 * @returns {{kg: object|null, conversion: object}}
 *   kg 为归一化区间（带样本包络时由调用方合并）；conversion 记录依据与可换算性。
 */
export function convertMassValue({ value, unit: bodyUnit, scale, boot, calibration, samples }) {
  const rawValue = Number(value);
  if (!Number.isFinite(rawValue)) {
    return { kg: null, conversion: { convertible: false, reason: 'bad-value', rawValue: value } };
  }
  const cal = calibration ?? null;
  const declaredUnit = bodyUnit ?? cal?.unit ?? 'unknown';

  // 优先使用与读数同代次的秤端标定说明。
  if (cal) {
    if (cal.unit === 'kg') {
      return done(point(rawValue), {
        convertible: true, factor: 1, basis: 'calibration', calKey: CalibrationRegistry.key(scale, boot),
        calUnit: 'kg', declaredUnit,
      });
    }
    if (cal.unit === 'jin') {
      return done(point(kg3(rawValue * JIN_TO_KG)), {
        convertible: true, factor: JIN_TO_KG, basis: 'calibration', calKey: CalibrationRegistry.key(scale, boot),
        calUnit: 'jin', declaredUnit, rawInJin: rawValue,
      });
    }
    if (cal.unit === 'division') {
      if (cal.kgPerDivision && cal.kgPerDivision > 0) {
        return done(point(kg3(rawValue * cal.kgPerDivision)), {
          convertible: true, factor: cal.kgPerDivision, basis: 'calibration-division',
          calKey: CalibrationRegistry.key(scale, boot), calUnit: 'division', declaredUnit,
          division: cal.division, rawDivisions: rawValue,
        });
      }
      // 原始分度且无千克锚点：保留原值，不换算。
      return {
        kg: null,
        conversion: {
          convertible: false, reason: 'raw-division-without-kg-anchor',
          basis: 'calibration', calKey: CalibrationRegistry.key(scale, boot),
          calUnit: 'division', declaredUnit, division: cal.division, rawDivisions: rawValue,
        },
      };
    }
  }

  // 没有该代次标定：退而使用 mass 报文自带 unit（新型秤逐点读数通常自带 kg）。
  if (declaredUnit === 'kg') {
    return done(point(rawValue), { convertible: true, factor: 1, basis: 'mass-body-unit', declaredUnit });
  }
  if (declaredUnit === 'jin') {
    return done(point(kg3(rawValue * JIN_TO_KG)), {
      convertible: true, factor: JIN_TO_KG, basis: 'mass-body-unit', declaredUnit, rawInJin: rawValue,
    });
  }
  if (declaredUnit === 'division') {
    return {
      kg: null,
      conversion: {
        convertible: false, reason: 'raw-division-without-calibration', basis: 'mass-body-unit',
        declaredUnit, division: null, rawDivisions: rawValue,
      },
    };
  }
  return {
    kg: null,
    conversion: { convertible: false, reason: 'unknown-unit', basis: 'none', declaredUnit, rawValue },
  };

  function done(kgInterval, conversion) {
    // 若带逐点样本，样本同样按同一因子换算并取观测包络，作为保守的可证区间。
    if (Array.isArray(samples) && samples.length > 0) {
      const nums = samples.map(Number).filter(Number.isFinite);
      if (nums.length > 0) {
        const f = conversion.factor ?? 1;
        kgInterval = interval(Math.min(...nums) * f, Math.max(...nums) * f);
        conversion.sampleEnvelope = true;
      }
    }
    return { kg: kgInterval, conversion };
  }
}

/** 分辨率（半个分度）的千克量，仅作质量元数据。 */
export function resolutionKg(cal, bodyUnit) {
  if (!cal?.division) return null;
  if (cal.unit === 'jin') return kg3((cal.division * JIN_TO_KG) / 2);
  if (cal.unit === 'kg') return kg3(cal.division / 2);
  return null; // 原始分度无法映射到 kg
}
