// 区间运算与千克归一化。
// 所有业务重量内部统一为千克（kg），区间为闭区间 [lo, hi]，满足 lo <= hi。
// 输出时统一保留到克（3 位小数），避免 0.1 斤换算带来的浮点噪声。

export const KG_DIGITS = 3;

/** 把任意数值四舍五入到克；对边界采用向外取整由调用方决定。 */
export function kg3(value) {
  if (!Number.isFinite(value)) throw new RangeError(`非法重量: ${value}`);
  return Math.round((value + Number.EPSILON) * 1000) / 1000;
}

/** 构造一个归一化区间；自动纠正颠倒的上下界。 */
export function interval(lo, hi) {
  const a = kg3(lo);
  const b = kg3(hi);
  return { lo: Math.min(a, b), hi: Math.max(a, b) };
}

/** 单点（精确读数）区间。 */
export function point(value) {
  const v = kg3(value);
  return { lo: v, hi: v };
}

export function isInterval(x) {
  return x && typeof x === 'object' && Number.isFinite(x.lo) && Number.isFinite(x.hi) && x.lo <= x.hi + 1e-9;
}

export function width(i) {
  return kg3(i.hi - i.lo);
}

export function mid(i) {
  return kg3((i.lo + i.hi) / 2);
}

/** 区间相加。 */
export function add(a, b) {
  return interval(a.lo + b.lo, a.hi + b.hi);
}

/** 毛重区间减皮重区间：净重 = 毛 - 皮，界点交叉相减。 */
export function subtract(gross, tare) {
  return interval(gross.lo - tare.hi, gross.hi - tare.lo);
}

/** 数乘（用于斤->kg 等换算）。 */
export function scale(i, factor) {
  return interval(i.lo * factor, i.hi * factor);
}

/** 两个区间的交集；不相交返回 null。 */
export function intersect(a, b) {
  const lo = Math.max(a.lo, b.lo);
  const hi = Math.min(a.hi, b.hi);
  if (lo > hi + 1e-9) return null;
  return interval(lo, hi);
}

/** 包络：取覆盖若干区间的最小外接区间（保守的“可能范围”）。 */
export function envelope(...items) {
  const list = items.flat().filter(Boolean);
  if (list.length === 0) return null;
  return interval(Math.min(...list.map((i) => i.lo)), Math.max(...list.map((i) => i.hi)));
}

export function contains(i, value) {
  return value >= i.lo - 1e-9 && value <= i.hi + 1e-9;
}

/**
 * 合并同一项物理量的多次区间观测。
 * - 若各区间两两/共同相交，取交集（所有误差界同时成立时最紧的可证范围）；
 * - 若互相矛盾，返回包络并标记 conflict，由上层决定是否挂起复核。
 */
export function combineObservations(items) {
  const valid = items.filter(isInterval);
  if (valid.length === 0) return { interval: null, conflict: false, count: 0 };
  if (valid.length === 1) return { interval: valid[0], conflict: false, count: 1 };
  const common = valid.reduce((acc, cur) => (acc ? intersect(acc, cur) : cur), valid[0]);
  if (common) return { interval: common, conflict: false, count: valid.length };
  return { interval: envelope(...valid), conflict: true, count: valid.length };
}

/** 样本原始读数的观测包络与统计量。 */
export function sampleStats(samples) {
  if (!Array.isArray(samples) || samples.length === 0) return null;
  const nums = samples.map(Number).filter(Number.isFinite);
  if (nums.length === 0) return null;
  const sum = nums.reduce((a, b) => a + b, 0);
  const mean = sum / nums.length;
  const variance = nums.reduce((a, b) => a + (b - mean) ** 2, 0) / nums.length;
  return {
    count: nums.length,
    min: Math.min(...nums),
    max: Math.max(...nums),
    mean: kg3(mean),
    std: kg3(Math.sqrt(variance)),
    envelope: interval(Math.min(...nums), Math.max(...nums)),
  };
}

/** 把 [lo, hi] 形式的原始数组安全转成区间。 */
export function fromPair(pair) {
  if (!Array.isArray(pair) || pair.length !== 2) return null;
  return interval(Number(pair[0]), Number(pair[1]));
}

/** 客户可读的区间文本，例如 "10.64–10.66 kg"。 */
export function formatRange(i, unit = 'kg') {
  if (!i) return '范围不足';
  if (Math.abs(i.lo - i.hi) < 0.0005) return `${i.lo.toFixed(3)} ${unit}`;
  return `${i.lo.toFixed(3)}–${i.hi.toFixed(3)} ${unit}`;
}
