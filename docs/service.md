# 收货与交割服务（Node.js，零第三方依赖）

本服务把合成设备台架（`tools/equipment.mjs`）的三类现场来件——秤台/便携秤读数、
周转筐识读器、分拣点收货终端——收敛为同一套收货、拆筐、复称、净重还原与交割对账领域模型，
并提供 HTTP API 与买方复查页面。核心原则：

1. **重量一律按秤端实际标定换算到 kg**；旧代次标定永久保留，旧班读数仍作旧单依据。
2. **仓库登记的统一筐重只作参考，绝不参与抵扣**；扣量只认真实空筐称重与识读器皮重变化区间。
3. **组合共称只证明总量**。没有单筐毛重或同秤可证实差值时，只输出可证区间与缺口，
   不把组合误差平均/摊派给任何筐，尤其不能摊给已分批交割的筐。
4. **一只实体筐同时只能有一个有效客户承诺**；已交割区间冻结，迟到读数只留痕、修订未交割数量。
5. **终端断网可写**（收筐/拆筐/退回），`clientId` 幂等补传；中心 JSONL 日志重放恢复。

## 目录

```
src/
  core/interval.mjs      区间运算（交叉界点相减、交集、包络、样本统计）
  core/units.mjs        标定代次登记与 kg/斤/原始分度换算
  core/planner.mjs      一台便携秤、截单前一趟搬运的两方案时序评估
  core/journal.mjs      仅追加 JSONL 日志（重放恢复）
  core/errors.mjs       DomainError 与稳定 code
  core/service.mjs       ReceivingService：命令、事件提交/重放、设备报文归一化、承诺与交割闸门
  core/derive.mjs       纯推导：单筐/合计净重区间、两法对比、承诺核对、买方复查、批次归档
  devices/equipment-client.mjs  连接合成设备（line/binary/udp）、订阅、重连、boot+position 回读
  devices/terminal-queue.mjs    手持终端断网发件箱（本地 JSONL，恢复后批量同步）
  http/server.mjs       REST API
  http/console.html     买方/现场复核台（区间图 + 明细表 + 复核事项）
  scenario/canonical.mjs  端到端叙事驱动 + 40 项自检（tools/scenario.mjs 与 e2e 测试共用）
  cli.mjs               服务进程入口
  index.mjs             公共 API 导出
test/                   node:test 套件（纯规则、服务规则、HTTP、真实设备 e2e）
tools/scenario.mjs      `npm run scenario`：跑完整叙事并打印中文对账报告
```

## 运行

```bash
npm test                 # 全部测试（含真实本地端口的设备 e2e，约 6 秒）
npm run equipment        # 单独启动合成设备台架，第一行打印控制端与各设备端口
npm run scenario         # 启动设备+服务+HTTP 控制台，回放 fixture 并执行 40 项业务检查
npm start                # 仅启动中心 HTTP 服务（默认 127.0.0.1:8080，日志 .runtime/journal.jsonl）
npm run serve:demo       # 一条命令启动设备台架+接入服务+预置 B1+回放 fixture，常驻并提供 /console
node src/cli.mjs --port 8080 --no-journal
node src/cli.mjs --with-equipment --seed --replay --port 8080
```

`npm run serve:demo` 启动后第一行 JSON 给出 HTTP 地址、控制台地址与各设备/控制端端口；
`--with-equipment [fixture.json]` 可换场景文件，`--seed` 预置 canonical B1
（秤目录、客户、仓库登记筐重、开批与便携秤摆放），`--replay` 把 fixture 事件按场景时钟一次性推进。
不带 `--replay` 时台架保持运行，可用 `ControllerClient`/控制端口继续 `advance`、`inject`、
`isolate`、`restart` 模拟现场来件与断链。

`npm run scenario` 结束时退出码 0 表示全部检查通过；输出包含两种用秤方式的区间差异、
分筐交割结果、买方复查合计与控制台地址（场景进程内的临时端口）。

## 现场报文如何进入领域

设备台架消息形态为 `{device, boot, position, at, kind, body}`（见 `docs/equipment.md`）。
`EquipmentConnector` 按 `tools/equipment.mjs` 的 wire 编解码连接每个设备端口：
TCP line/binary 与 UDP 都支持；连上后发 `hello`/`listen`，并按 `boot+after` 回读保留来件；
TCP 断线自动重连，UDP 周期重发 `listen` 并周期 `read` 补漏。
服务端以 `device#boot#position` 为消息去重键，重复投递不重复入账。

| kind | body 关键字段 | 领域去向 |
|---|---|---|
| `calibrate` | scale, boot, unit(`kg`/`jin`/`division`), kind, division, validFrom | 标定代次登记；换算依据 |
| `mass` | scale, boot, event, loadIds, value, unit, samples? | 毛重/物料读数；单 load 为单筐，多 load 为组合（只证总体） |
| `bin` | tote, observedAt, state(muddy/wet…), deltaKg:[lo,hi] | 识读器皮重变化区间 |
| `tare` | scale, boot, totes[], emptyRangeKg:[[lo,hi]…] | 逐筐实际空筐皮重区间（有单筐分度） |
| `tareCombined` | scale, boot, totes[], emptyRangeKg:[lo,hi] | 两只空筐共同皮重（无单筐分度） |
| `claim` | id(终端本地单号), tote, phase(arrived/received/split/returned), at | 分拣终端实物操作，按 `id` 幂等 |
| `tray`/`support` | id, totes[], removedAt, massKg? | 底托实际移走时刻（独立于扫码解除） |
| `slip` | documentNo, claims[{toteId,grossKg,netKg}] | 田头原始分筐单，默认 `pending-review`，不参与推导 |

业务时间优先取 body 内时间戳（`at/observedAt/removedAt`），外层注入时间 `at` 仅兜底；
因此旧秤迟到（外层晚到、业务时间早）不会打乱证据时序。

## 净重还原规则

内部统一 kg，区间为闭区间 `[lo, hi]`，输出到克。基本运算：

- 净重 = 毛重区间 − 皮重区间：`[G.lo − T.hi, G.hi − T.lo]`（界点交叉相减，保守）。
- 多次重复观测：共同相交取交集（最紧可证范围）；互不相交则保留包络并标 `conflict` 挂复核。
- 新款秤带 `samples` 时，读数区间取样本观测包络 `[min,max]`，稳定报值 `value` 作为中心口径单列。
- 单位换算：`jin × 0.5`；`division` 且无 `kgPerDivision` 锚点时标记 `raw-division-without-kg-anchor`，
  原始值保留、不进 kg 交割；同代次内仍可做原始对账。

每只筐按优先级寻找可归因净重路线：

1. `direct-product`：拆筐后直接称物料（`mass` 带 `purpose:"product"` 的单筐读数）——最强。
2. `field-separate` / `receiving-per-tote`：单筐毛重区间 − 该筐**实际**皮重区间；
   地点由便携秤摆放记录（`scale/placement`）、秤目录或设备名推断。
3. `derived-split`：同一秤、同一校准代次下 `C(a,b) − G(b) = G(a)` 的可证实差值拆分，
   再减该筐皮重；跨秤系统差不做这种精确分摊。
4. 都不成立 → `net.interval = null`，返回具体缺口（缺单筐毛重 / 只有共同皮重 / 分筐单待复核），
   批次合计仍可由“组合毛重 − 合计皮重”给出区间。

### 同一批运输的两种用秤方式（fixture 数值）

- **田头逐筐拆称法**：旧秤组合单 44 斤 = 22.000 kg（`sum1`，boot7 斤标定）与田头逐筐皮重
  r1 `[1.44,1.46]`、r2 `[1.54,1.56]`；补入便携秤单筐毛重 12.1 / 9.9 kg 后：
  r1 净重 `[10.640,10.660]`，r2 `[8.340,8.360]`，合计 `[18.980,19.020]`；
  两筐下界均 ≥ `minIndependentKg=8`，可各自独立交割。
- **分拣共称法**：新款秤组合读数 21.1 kg（样本包络 `[21.07,21.11]`）减共同皮重 `[2.98,3.08]`
  → 合计保守区间 `[17.990,18.130]`；按稳定报值口径为 `[18.020,18.120]`。
- 两法差异 `[0.850,1.030]` 且区间不重叠：报告生成 `METHOD_RANGE_DISCREPANCY`，
  控制台与买方复查并列展示，**不做平均**；共称保守下界 17.99 < 承诺 18（差 0.01）会生成
  `COMMITMENT_BORDERLINE`，由现场用真正完成的读数（复称/拆筐物料称）修订。

### 便携秤调度

`evaluatePlacementPlans(shared, deadline)` 用 `decisionAt / outboundMoveMs / fieldSingleWeighMs /
receivingWholeMs / packNeededBy / deadline` 计算两条路径的里程碑：

- 田头先放：分筐依据在 `decisionAt+fieldSingleWeighMs=28` 成立（≤56，可按筐交割），
  搬抵分拣 50、分拣全复核 60（晚于截单）——所以先保分筐依据，分拣复核后补。
- 分拣先放：搬抵 32、整体/拆筐复核完成 42（≤ `packNeededBy=46` 与截止 56），
  但没有单筐分度，只能签合计范围，田头分筐单转待复核。

实际摆放以 `POST /api/batches/:id/placements` 或设备 `placement` 来件记录，
便携秤在一批运输中只有一次 field→sorting 的移动事实。

## 承诺、交割与防重

- `allocations`（承诺）按 `toteId` 唯一有效：已 `promised/signed/fulfilled` 的筐再分配给
  其他客户抛 `TOTE_ALREADY_PROMISED`（HTTP 409）。作废需 `voidAllocation`，已交割不可作废。
- `settlements`：
  - `kind:"settled"`（单筐交割）必须通过 `deriveToteNet` 闸门，记录冻结区间、路线与证据 refs；
    幂等键重复提交返回原单。
  - `kind:"signed-range"`（合计范围先签）只要求批次存在可证合计区间，状态 `provisional`；
    后续真正完成的读数会改变报告中的 `claimableTotal/claimableToteRanges`，但不自动改写已 settled 记录。
- 交割后到达的该筐读数会生成 `LATE_READING_FOR_SETTLED_TOTE` finding；
  已收筐不会因旧秤迟到重新变成可发（状态机与唯一承诺保证）。
- 终端实物状态按操作相位记录 `arrive < receive < split < return` 的各自时间戳，
  乱序/补传不回滚已发生的物理阶段；底托 `removedAt` 与扫码 `scanReleaseAt` 分别保存，
  `timelineSeparation.distinct` 标明二者不是同一时刻。

## 断网与中心恢复

- 手持终端侧 `TerminalOutbox` 把操作写入本地 JSONL；`flush()` 调
  `POST /api/batches/:id/terminal/sync`，网络失败保留队列，成功后清空；
  服务端按 `clientId` 去重，重复同步返回 `duplicated`。
- 中心服务可用 `--journal <path>` 开启 JSONL 事件日志；每次命令/来件规范化后追加，
  重启时按序重放（含 `ingestedKeys` 与标定登记册），状态完整恢复。
- 设备侧连接器另有 boot/position 回读与 `gap` 告警；台架只保留最近 `retained` 条来件，
  超出深度的缺口会被明确报告而不是静默补齐。

## 多批隔离与归档

`POST /api/batches` 开批时声明 `totes`；实体筐若已在另一活跃批中会抛
`TOTE_IN_ACTIVE_BATCH`。不同批次的读数按 `loadIds/tote` 索引自动路由
（同一台秤、同一台便携秤可同时服务多批）。`GET /api/batches/:id/archive` 返回该批当时：
使用的秤目录与每个校准代次（含批内出现但尚无读数的换电标定）、各筐登记皮重（标注不抵扣）、
实际扣量依据（权威单筐皮重/条件估计）、读数/标定/皮重/终端单号/承诺/交割的证据索引，
以及调度评估——另一批货可在原批仍称重时独立办理并随时取回自己的依据。

## HTTP API 摘要

所有写接口接收 JSON，错误体为 `{error:{code,message,details}}`，冲突/不足为 409，
未知资源 404，校验错误 400。

```
GET  /api/health
GET  /api/state                         # 完整状态快照
POST /api/customers            {id,name?,commitmentKg?}
POST /api/totes               {id,registeredTareKg:[lo,hi]}   # 仓库登记（仅参考）
POST /api/scales              {scale,device?,site?,model?}
POST /api/batches             {id,at?,customerId?,order:{wantedKg,minIndependentKg,deadline},
                               planParams?,totes:[id|{id,registeredTareKg}],note?}
GET  /api/batches             # 列表 + 每批 short 摘要
GET  /api/batches/:id         # 完整对账报告（两法区间、分筐视图、承诺、findings、planner）
GET  /api/batches/:id/archive # 当时秤/筐/扣量依据归档
GET  /api/customers/:id/review# 买方跨批复查
POST /api/batches/:id/events  # 直接投递一条设备消息（消息本体或 {message}）
POST /api/batches/:id/placements {scale,at,site}
POST /api/batches/:id/readings  {scale,boot,event,loadIds,value,unit,samples?,purpose?,at}
POST /api/batches/:id/calibrations（经 events 或内核 recordCalibration；HTTP 可投 /events）
POST /api/batches/:id/bin       {tote,observedAt,state,deltaKg:[lo,hi]}
POST /api/batches/:id/tare      {scale,boot,totes,emptyRangeKg:[[lo,hi]…],at}
POST /api/batches/:id/tare-combined {scale,boot,totes,emptyRangeKg:[lo,hi],at}
POST /api/batches/:id/support    {id,totes,removedAt,massKg?}
POST /api/batches/:id/slips     {documentNo,claims:[{toteId,grossKg?,netKg?}],at}
POST /api/batches/:id/slip-review {slipId,decision:confirm|reject,note?}
POST /api/batches/:id/terminal/sync {ops:[{clientId,type:arrive|receive|split|return,tote,at,…}]}
POST /api/batches/:id/allocations {customerId,toteId,at,idempotencyKey?}
POST /api/batches/:id/range-sign  {customerId,route?,at,idempotencyKey?}
POST /api/batches/:id/settlements {customerId,toteId,at,idempotencyKey?,confirmedKg?}
POST /api/batches/:id/close
GET  /console                   # 复核台页面
```

### 最小流程示例

```bash
# 1) 起服务（带持久日志）
node src/cli.mjs --port 8080 --journal .runtime/journal.jsonl &
# 2) 开批
curl -s localhost:8080/api/batches -d '{"id":"B1","customerId":"buyer-a",
  "order":{"wantedKg":18,"minIndependentKg":8,"deadline":56},
  "planParams":{"decisionAt":10,"packNeededBy":46,"outboundMoveMs":22,
    "fieldSingleWeighMs":18,"receivingWholeMs":10},
  "totes":["r1","r2"]}' -H 'content-type: application/json
# 3) 设备接入由 src/devices/equipment-client.mjs 完成；手工补读数示例：
curl -s localhost:8080/api/batches/B1/readings -d '{"scale":"carry","boot":4,
  "event":"fs-r1","loadIds":["r1"],"value":12.1,"unit":"kg","at":12}' -H 'content-type: application/json'
# 4) 查看报告 / 买方复查
curl -s localhost:8080/api/batches/B1 | jq .comparison
curl -s localhost:8080/api/customers/buyer-a/review | jq .totalSettledRange
```

## 测试覆盖

- `test/interval-units.test.mjs`：区间运算、样本统计、斤/分度标定、planner 时序。
- `test/service-rules.test.mjs`：fixture 原始流结论、方案 B 与待复核分筐单、差值拆分、
  防平均、终端幂等与日志重放、多批隔离、原始分度保留、买方跨批复查。
- `test/http-api.test.mjs`：REST 状态码/错误映射、终端补传、409 闸门、Outbox 断网队列、分筐单复核。
- `test/e2e-equipment.test.mjs`：`runCanonicalScenario` 真实端口 40 项检查（含 HTTP 控制台/API），
  以及 UDP 订阅、TCP 斤换算、设备重启 boot 代次恢复、UDP 隔离重订阅。
- `test/equipment.test.mjs`：台架自带的报文分帧、命令确认/回读/断线行为（原有）。
