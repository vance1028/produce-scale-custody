// 公共 API 出口：测试、场景脚本与外部集成统一从这里导入。

export { ReceivingService, DomainError, ErrorCodes } from './core/service.mjs';
export {
  interval, point, add, subtract, scale, intersect, envelope, combineObservations,
  sampleStats, fromPair, formatRange, kg3, width, mid,
} from './core/interval.mjs';
export { CalibrationRegistry, convertMassValue, normalizeCalibration, resolutionKg, JIN_TO_KG } from './core/units.mjs';
export { buildReport, deriveToteNet, buildCustomerReview, buildArchive, siteOf, ROUTE_LABELS } from './core/derive.mjs';
export { evaluatePlacementPlans } from './core/planner.mjs';
export { JsonlJournal } from './core/journal.mjs';
export { createHttpServer, startHttpServer } from './http/server.mjs';
export { EquipmentConnector, ControllerClient } from './devices/equipment-client.mjs';
export { TerminalOutbox } from './devices/terminal-queue.mjs';
export { runCanonicalScenario } from './scenario/canonical.mjs';
