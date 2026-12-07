#!/usr/bin/env node
// 端到端叙事自检：启动合成设备台架 + 收货交割服务（含 HTTP 控制台），
// 按现场时序回放 fixtures/session.json 并注入关键来件，执行全部业务不变量检查。
// 用法：node tools/scenario.mjs
// 退出码 0 表示所有检查通过。

import { runCanonicalScenario } from '../src/scenario/canonical.mjs';
import { formatRange } from '../src/core/interval.mjs';

const result = await runCanonicalScenario({ withHttp: true });

process.stdout.write('\n╔══════════════════════════════════════════════════════════╗\n');
process.stdout.write('║  合作社地瓜收货与交割 · 合成现场端到端对账演练            ║\n');
process.stdout.write('╚══════════════════════════════════════════════════════════╝\n');

for (const c of result.checks) {
  process.stdout.write(`${c.ok ? '✅' : '❌'} ${c.name}\n`);
  if (!c.ok && c.detail) process.stdout.write(`     详情: ${c.detail}\n`);
}
if (result.fatal) {
  process.stdout.write(`\n💥 致命错误: ${result.fatal.stack ?? result.fatal.message}\n`);
}
if (result.report) {
  const r = result.report;
  process.stdout.write('\n—— 同一批运输的两种用秤方式（客户可见范围）——\n');
  process.stdout.write(`  田头便携秤逐筐拆称 : ${formatRange(r.routes.fieldSeparate.totalNet)}\n`);
  process.stdout.write(`  分拣点共称+共同皮重: ${formatRange(r.routes.receivingCombined.totalNet)}（稳定值口径 ${formatRange(r.routes.receivingCombined.centralRange)}）\n`);
  process.stdout.write(`  两法差异           : ${formatRange(r.comparison.difference)}（区间不重叠=${r.comparison.disjoint}）\n`);
  process.stdout.write('\n—— 分筐交割 ——\n');
  for (const [id, t] of Object.entries(r.totes)) {
    const net = t.net?.interval ? `${formatRange(t.net.interval)}（${t.net.routeLabel}）` : '证据不足，给出缺口';
    process.stdout.write(`  ${id}: 净重 ${net} | 承诺客户=${t.promise?.customerId ?? '—'} | 交割=${t.settlement ? formatRange(t.settlement.range) : '未交割'} | 实物=${t.physical.receivedAt != null ? '已收' : '无收筐记录'}\n`);
  }
  const rv = result.reviewA;
  process.stdout.write(`\n—— 买方 buyer-a 复查 ——\n  已交割合计: ${rv.totalSettledRange?.text ?? '—'}；承诺 18 kg 下界满足=${rv.commitmentMetAtBound}\n`);
  process.stdout.write(`  HTTP 控制台: ${result.http?.url ?? '—'}/console （Ctrl+C 结束后端口随进程关闭）\n`);
}
if (result.connectorErrors.length) {
  process.stdout.write(`\n⚠️ 设备连接错误 ${result.connectorErrors.length} 条:\n`);
  for (const e of result.connectorErrors.slice(0, 10)) process.stdout.write(`  - ${e}\n`);
}
process.stdout.write(`\n检查结果: ${result.checks.filter((c) => c.ok).length}/${result.checks.length} 通过\n`);

await result.close();
process.exit(result.ok ? 0 : 1);
