// 收货与交割服务的 HTTP 接口（Node 内置 http，无第三方依赖）。
// 同时托管 /console 买方/现场复核页面。所有写操作走 ReceivingService 的同一套领域入口，
// 因此 HTTP、设备接入、终端补传、脚本场景的行为完全一致。

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { DomainError, ErrorCodes as C } from '../core/errors.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const MAX_BODY = 2 * 1024 * 1024;

const STATUS_BY_CODE = {
  [C.UNKNOWN_BATCH]: 404,
  [C.UNKNOWN_TOTE]: 404,
  [C.UNKNOWN_CUSTOMER]: 404,
  [C.TOTE_ALREADY_PROMISED]: 409,
  [C.PROMISE_TO_OTHER_CUSTOMER]: 409,
  [C.TOTE_IN_ACTIVE_BATCH]: 409,
  [C.INSUFFICIENT_NET]: 409,
  [C.CONFLICTING_EVIDENCE]: 409,
  [C.BATCH_CLOSED]: 409,
  [C.IDEMPOTENCY_CONFLICT]: 409,
  [C.INVALID_OPERATION]: 409,
  [C.VALIDATION]: 400,
  [C.UNCONVERTIBLE_READING]: 422,
};

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new DomainError(C.VALIDATION, '请求体超过容量');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new DomainError(C.VALIDATION, '请求体不是合法 JSON');
  }
}

function route(pathname, method) {
  // 返回 { name, params } 或 null
  let m;
  if (pathname === '/api/health' && method === 'GET') return { name: 'health' };
  if (pathname === '/api/state' && method === 'GET') return { name: 'state' };
  if (pathname === '/api/customers' && method === 'POST') return { name: 'customer-create' };
  if (pathname === '/api/totes' && method === 'POST') return { name: 'tote-register' };
  if (pathname === '/api/scales' && method === 'POST') return { name: 'scale-register' };
  if (pathname === '/api/batches' && method === 'POST') return { name: 'batch-open' };
  if (pathname === '/api/batches' && method === 'GET') return { name: 'batch-list' };
  m = pathname.match(/^\/api\/customers\/([^/]+)\/review$/);
  if (m && method === 'GET') return { name: 'customer-review', params: { customerId: decodeURIComponent(m[1]) } };
  m = pathname.match(/^\/api\/batches\/([^/]+)(?:\/(archive|report|events|placements|readings|bin|tare|tare-combined|support|slips|slip-review|terminal\/sync|allocations|range-sign|settlements|close))?$/);
  if (m) {
    const [, batchId, sub] = m;
    const map = {
      undefined: method === 'GET' ? 'batch-report' : null,
      report: 'batch-report',
      archive: 'batch-archive',
      events: 'device-event',
      placements: 'placement',
      readings: 'reading',
      bin: 'bin',
      tare: 'tare',
      'tare-combined': 'tare-combined',
      support: 'support',
      slips: 'slip-create',
      'slip-review': 'slip-review',
      'terminal/sync': 'terminal-sync',
      allocations: 'allocation',
      'range-sign': 'range-sign',
      settlements: 'settlement',
      close: 'batch-close',
    };
    const name = map[sub ?? undefined];
    if (name) {
      const allowed = method === 'GET' ? ['batch-report', 'batch-archive'] : null;
      if (method === 'GET' && (name === 'batch-report' || name === 'batch-archive')) return { name, params: { batchId } };
      if (method === 'POST' && !allowed) return { name, params: { batchId } };
    }
  }
  if (pathname === '/' || pathname === '/console' || pathname === '/console.html') return { name: 'console' };
  return null;
}

export function createHttpServer(service) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const r = route(url.pathname, req.method);
    try {
      if (!r) { sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `${req.method} ${url.pathname} 无此接口` } }); return; }
      if (r.name === 'console') {
        const html = await readFile(join(here, 'console.html'), 'utf8');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }
      const body = ['GET', 'HEAD'].includes(req.method) ? {} : await readJson(req);
      const p = r.params ?? {};
      switch (r.name) {
        case 'health':
          sendJson(res, 200, { ok: true, service: 'produce-scale-custody', seq: service.state.seq, time: Date.now() });
          return;
        case 'state':
          sendJson(res, 200, service.snapshot());
          return;
        case 'customer-create':
          sendJson(res, 201, service.registerCustomer(body));
          return;
        case 'tote-register':
          sendJson(res, 201, service.registerTote(body));
          return;
        case 'scale-register':
          sendJson(res, 201, service.registerScale(body));
          return;
        case 'batch-open':
          sendJson(res, 201, service.openBatch(body));
          return;
        case 'batch-list':
          sendJson(res, 200, {
            batches: Object.values(service.state.batches).map((b) => ({
              id: b.id, status: b.status, at: b.at, customerId: b.customerId, order: b.order,
              toteCount: Object.keys(b.totes).length,
              report: service.report(b.id).short,
            })),
          });
          return;
        case 'batch-report':
          sendJson(res, 200, service.report(p.batchId, body.options ?? {}));
          return;
        case 'batch-archive':
          sendJson(res, 200, service.archive(p.batchId));
          return;
        case 'customer-review':
          sendJson(res, 200, service.customerReview(p.customerId));
          return;
        case 'device-event': {
          // 允许直接投递设备消息：{message:{...}} 或消息本体（含 kind/body）。
          const message = body.message ?? body;
          const result = service.ingestDeviceMessage(message, { batchId: body.batchId ?? p.batchId });
          sendJson(res, 200, result);
          return;
        }
        case 'placement':
          sendJson(res, 201, service.recordPlacement({ ...body, batchId: p.batchId }));
          return;
        case 'reading':
          sendJson(res, 201, service.recordMass({ ...body, batchId: p.batchId }));
          return;
        case 'bin':
          sendJson(res, 201, service.recordBin({ ...body, batchId: p.batchId }));
          return;
        case 'tare':
          sendJson(res, 201, service.recordTare({ ...body, batchId: p.batchId }));
          return;
        case 'tare-combined':
          sendJson(res, 201, service.recordTareCombined({ ...body, batchId: p.batchId }));
          return;
        case 'support':
          sendJson(res, 201, service.recordSupport({ ...body, batchId: p.batchId }));
          return;
        case 'slip-create':
          sendJson(res, 201, service.recordSlip({ ...body, batchId: p.batchId }));
          return;
        case 'slip-review':
          sendJson(res, 200, service.reviewSlip({ ...body, batchId: p.batchId }));
          return;
        case 'terminal-sync':
          sendJson(res, 200, service.syncTerminalOps({ batchId: p.batchId, ops: body.ops ?? [], source: body.source ?? 'http-terminal' }));
          return;
        case 'allocation':
          sendJson(res, 201, service.allocateTote({ ...body, batchId: p.batchId }));
          return;
        case 'range-sign':
          sendJson(res, 201, service.signBatchRange({ ...body, batchId: p.batchId }));
          return;
        case 'settlement':
          sendJson(res, 201, service.settleToteNet({ ...body, batchId: p.batchId }));
          return;
        case 'batch-close':
          sendJson(res, 200, service.closeBatch(p.batchId, body.at ?? null));
          return;
        default:
          sendJson(res, 500, { error: { code: 'UNHANDLED_ROUTE', message: r.name } });
      }
    } catch (err) {
      if (err instanceof DomainError) {
        sendJson(res, STATUS_BY_CODE[err.code] ?? 400, { error: { code: err.code, message: err.message, details: err.details } });
      } else {
        sendJson(res, 500, { error: { code: 'INTERNAL', message: err?.message ?? String(err) } });
      }
    }
  });
  return server;
}

export function startHttpServer(service, { port = 0, host = '127.0.0.1' } = {}) {
  const server = createHttpServer(service);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const address = server.address();
      resolve({ server, port: address.port, host, url: `http://${host}:${address.port}` });
    });
  });
}
