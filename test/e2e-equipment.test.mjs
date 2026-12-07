import test from 'node:test';
import assert from 'node:assert/strict';
import { start } from '../tools/equipment.mjs';
import { ReceivingService } from '../src/core/service.mjs';
import { EquipmentConnector, ControllerClient } from '../src/devices/equipment-client.mjs';
import { runCanonicalScenario } from '../src/scenario/canonical.mjs';

test('canonical 叙事经真实设备端口跑完 40 项业务检查（含 HTTP）', async () => {
  const result = await runCanonicalScenario({ withHttp: true, timeoutMs: 6000 });
  try {
    if (result.fatal) throw result.fatal;
    const failed = result.checks.filter((c) => !c.ok);
    assert.equal(result.ok, true, failed.map((c) => `${c.name} -> ${c.detail ?? ''}`).join('\n'));
    assert.ok(result.checks.length >= 40, `检查数 ${result.checks.length}`);
    assert.equal(result.connectorErrors.length, 0, result.connectorErrors.slice(0, 5).join('\n'));
  } finally {
    await result.close();
  }
}, { timeout: 30000 });

test('UDP 订阅推送、TCP 斤标定换算与设备重启代次恢复', async () => {
  const fixture = {
    devices: [
      { id: 'udp-reader', wire: 'udp', boot: 3, retained: 6, requests: 1 },
      { id: 'tcp-scale', wire: 'line', boot: 2, retained: 6, requests: 1 },
    ],
    events: [],
  };
  const equipment = await start(fixture);
  const service = new ReceivingService();
  service.openBatch({
    id: 'E2E', at: 0, customerId: 'c',
    order: { wantedKg: 5, minIndependentKg: 2, deadline: 99 }, totes: ['u1', 't1'],
  });
  const connector = new EquipmentConnector({
    address: equipment.address, service, reconnectMs: 20, pollMs: 40,
    onError: () => {}, // 重启跨代次回读缺口是预期信号，不影响本用例断言
  });
  await connector.ready(5000);
  const controller = new ControllerClient(equipment.address.controller);
  await controller.ready();
  try {
    await controller.inject('udp-reader', 'mass', {
      scale: 'u', boot: 3, event: 'u-m1', loadIds: ['u1'], value: 6, unit: 'kg', at: 1,
    });
    await service.waitFor((s) => s.readings.some((r) => r.eventCode === 'u-m1'), { timeoutMs: 3000 });

    await controller.inject('tcp-scale', 'calibrate', {
      scale: 't', boot: 2, unit: 'jin', kind: 'stable', division: 0.1, validFrom: 0,
    });
    await controller.inject('tcp-scale', 'mass', {
      scale: 't', boot: 2, event: 't-m1', loadIds: ['t1'], value: 10, unit: 'jin', at: 2,
    });
    await service.waitFor((s) => s.readings.some((r) => r.eventCode === 't-m1'), { timeoutMs: 3000 });
    const tm1 = service.state.readings.find((r) => r.eventCode === 't-m1');
    assert.deepEqual(tm1.kg, { lo: 5, hi: 5 }, '10 斤按实测标定换算为 5kg');

    // 设备换电重启：boot 2 -> 3，连接断开后连接器自动重连并接收新代次来件
    await controller.restart('tcp-scale');
    await new Promise((r) => setTimeout(r, 250));
    await controller.inject('tcp-scale', 'calibrate', {
      scale: 't', boot: 3, unit: 'kg', kind: 'default', division: 1, validFrom: 10,
    });
    await controller.inject('tcp-scale', 'mass', {
      scale: 't', boot: 3, event: 't-m2', loadIds: ['t1'], value: 7, unit: 'kg', at: 11,
    });
    await service.waitFor((s) => s.readings.some((r) => r.eventCode === 't-m2'), { timeoutMs: 4000 });
    const tm2 = service.state.readings.find((r) => r.eventCode === 't-m2');
    assert.equal(tm2.boot, 3);
    assert.deepEqual(tm2.kg, { lo: 7, hi: 7 });
    // 旧代次标定仍在登记册
    assert.equal(service.registry.get('t', 2)?.unit, 'jin');
    assert.equal(service.registry.get('t', 3)?.unit, 'kg');

    // UDP 设备短暂隔离（订阅表清空）后恢复，周期 listen 重新订阅，推送继续
    await controller.isolate('udp-reader');
    await controller.connectDevice('udp-reader');
    await new Promise((r) => setTimeout(r, 200));
    await controller.inject('udp-reader', 'mass', {
      scale: 'u', boot: 3, event: 'u-m2', loadIds: ['u1'], value: 6.2, unit: 'kg', at: 3,
    });
    await service.waitFor((s) => s.readings.some((r) => r.eventCode === 'u-m2'), { timeoutMs: 4000 });
    assert.ok(service.state.readings.map((r) => r.eventCode).includes('u-m2'));
  } finally {
    controller.close();
    await connector.close();
    await equipment.close();
  }
}, { timeout: 20000 });
