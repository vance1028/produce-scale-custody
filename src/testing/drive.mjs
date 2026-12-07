// 测试/场景共用的驱动辅助：加载合成场景、把 fixture 事件包装成设备消息喂给服务，
// 以及构建标准 B1 基础资料。放在 src/testing 下，避免被 node --test 当作测试文件发现。
import { readFile } from 'node:fs/promises';
import { ReceivingService } from '../core/service.mjs';

export const fixtureUrl = new URL('../../fixtures/session.json', import.meta.url);

export async function loadFixture() {
  return JSON.parse(await readFile(fixtureUrl, 'utf8'));
}

/** 把 fixture 事件按设备内 position 包装成 equipment deliver 的消息形态。 */
export function fixtureMessages(fixture) {
  const positions = new Map();
  const profiles = new Map(fixture.devices.map((d) => [d.id, d]));
  return fixture.events.map((event) => {
    const pos = (positions.get(event.device) ?? 0) + 1;
    positions.set(event.device, pos);
    return {
      device: event.device,
      boot: profiles.get(event.device)?.boot ?? null,
      position: pos,
      at: event.at,
      kind: event.kind,
      body: event.body,
    };
  });
}

export function ingestFixture(service, fixture, messages = fixtureMessages(fixture)) {
  const results = [];
  for (const message of messages) results.push(service.ingestDeviceMessage(message));
  return results;
}

export function newService(options = {}) {
  return new ReceivingService(options);
}

/** 注册 canonical 场景的秤目录、客户、筐登记并开 B1（不含任何设备事件）。 */
export function openCanonicalBatch(service, fixture, { batchId = 'B1', customerId = 'buyer-a' } = {}) {
  const p = fixture.parameters;
  for (const [id, info] of Object.entries(p.totes)) {
    service.registerTote({ id, registeredTareKg: info.tareKg, source: 'warehouse-registry' });
  }
  service.registerCustomer({ id: customerId, name: '直播客户', commitmentKg: p.order.wantedKg });
  service.registerScale({ scale: 'field', device: 'field-old', site: 'field', model: 'old-stable' });
  service.registerScale({ scale: 'pack', device: 'pack-new', site: 'sorting', model: 'new-samples' });
  service.registerScale({ scale: 'carry', device: 'roaming-scale', site: null, model: 'portable' });
  service.openBatch({
    id: batchId, at: 0, customerId,
    order: { ...p.order }, planParams: { ...p.shared },
    totes: ['r1', 'r2'], note: 'test batch',
  });
  // 与 canonical 主叙事一致：便携秤先在田头（t=0），t=31 搬抵分拣点。
  service.recordPlacement({ batchId, scale: 'carry', at: 0, site: 'field' });
  service.recordPlacement({ batchId, scale: 'carry', at: 31, site: 'sorting' });
  return service;
}

/** 数字区间断言辅助，同时接受 {lo,hi} 区间对象与 [lo,hi] 数组。 */
export function approxRange(t, want, eps = 1e-6) {
  if (!t) return false;
  const lo = Array.isArray(t) ? t[0] : t.lo;
  const hi = Array.isArray(t) ? t[1] : t.hi;
  return Number.isFinite(lo) && Number.isFinite(hi) &&
    Math.abs(lo - want[0]) <= eps && Math.abs(hi - want[1]) <= eps;
}
