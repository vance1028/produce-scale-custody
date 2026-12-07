#!/usr/bin/env node
// 收货与交割服务进程。
//
// 纯中心模式（默认）：
//   node src/cli.mjs [--port 8080] [--host 127.0.0.1] [--journal .runtime/journal.jsonl] [--no-journal]
//
// 一体机台架模式（同时启动合成设备、接入服务、可选回放 fixture）：
//   node src/cli.mjs --with-equipment [fixtures/session.json] [--replay] [--port 8080]
//   - 启动 tools/equipment.mjs 台架，打印控制端/设备端口；
//   - EquipmentConnector 把全部设备来件送入本服务；
//   - --replay 用控制端按场景时钟把 fixture 事件一次性推进到最后时刻。
// 端到端叙事与 40 项自检请用 `npm run scenario`。

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ReceivingService } from './core/service.mjs';
import { startHttpServer } from './http/server.mjs';
import { EquipmentConnector, ControllerClient } from './devices/equipment-client.mjs';
import { start as startEquipment } from '../tools/equipment.mjs';
import { loadFixture, openCanonicalBatch } from './testing/drive.mjs';

function parseArgs(argv) {
  const opts = {
    port: Number(process.env.PORT ?? 8080),
    host: process.env.HOST ?? '127.0.0.1',
    journalPath: '.runtime/journal.jsonl',
    journal: true,
    withEquipment: false,
    fixture: new URL('../fixtures/session.json', import.meta.url),
    replay: false,
    seed: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') opts.port = Number(argv[++i]);
    else if (a === '--host') opts.host = argv[++i];
    else if (a === '--journal') opts.journalPath = argv[++i];
    else if (a === '--no-journal') opts.journal = false;
    else if (a === '--replay') opts.replay = true;
    else if (a === '--seed') opts.seed = true;
    else if (a === '--with-equipment') {
      opts.withEquipment = true;
      if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
        opts.fixture = pathToFileURL(resolve(argv[++i]));
      }
    } else if (a === '--help' || a === '-h') {
      process.stdout.write([
        '用法: node src/cli.mjs [选项]',
        '  --port <n>            HTTP 端口（默认 8080，或 $PORT）',
        '  --host <host>         监听地址（默认 127.0.0.1）',
        '  --journal <path>      JSONL 事件日志（默认 .runtime/journal.jsonl）',
        '  --no-journal          不持久化日志',
        '  --with-equipment [f]  同进程启动合成设备台架（默认 fixtures/session.json）',
        '  --replay              台架模式下推进回放全部 fixture 事件',
        '  --seed                预置 canonical B1 批次/秤目录/筐登记（配合 --replay 即开即看）',
      ].join('\n') + '\n');
      process.exit(0);
    }
  }
  if (!opts.journal) opts.journalPath = null;
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const service = new ReceivingService({ journalPath: opts.journalPath });
const { server, url } = await startHttpServer(service, { port: opts.port, host: opts.host });

const info = {
  service: 'produce-scale-custody', url, api: `${url}/api`, console: `${url}/console`,
  journal: opts.journalPath ?? 'memory', pid: process.pid, equipment: null,
};

let equipment = null;
let connector = null;
let controller = null;

if (opts.withEquipment) {
  const fixture = JSON.parse(await readFile(opts.fixture, 'utf8'));
  if (opts.seed) openCanonicalBatch(service, fixture);
  equipment = await startEquipment(fixture);
  connector = new EquipmentConnector({ address: equipment.address, service });
  await connector.ready(5000);
  controller = new ControllerClient(equipment.address.controller);
  await controller.ready();
  info.equipment = equipment.address;
  info.seededBatch = opts.seed ? 'B1' : null;
  if (opts.replay) {
    const to = Math.max(...fixture.events.map((e) => e.at ?? 0));
    await controller.advance(to);
    info.replayedTo = to;
  }
}

process.stdout.write(JSON.stringify(info) + '\n');

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  try { controller?.close(); } catch {}
  try { await connector?.close(); } catch {}
  try { await equipment?.close(); } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 800).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
