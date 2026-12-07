// 分拣点手持终端的断网发件箱：
// 网络中断时收筐/拆筐/退回操作先写入本地 JSONL 队列；中心重开后批量同步，
// 服务端按 clientId 幂等去重。flush 在请求失败时保留队列，可反复重试。

import { appendFileSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export class TerminalOutbox {
  /**
   * @param {object} opts
   * @param {string} opts.file 本地队列文件
   * @param {string} opts.endpoint 中心同步 URL，例如 http://127.0.0.1:8080
   * @param {string} opts.batchId
   * @param {Function} [opts.fetchImpl]
   */
  constructor({ file, endpoint, batchId, fetchImpl = globalThis.fetch }) {
    this.file = file;
    this.endpoint = endpoint.replace(/\/$/, '');
    this.batchId = batchId;
    this.fetch = fetchImpl;
    if (file) {
      const dir = dirname(file);
      if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
      if (!existsSync(file)) writeFileSync(file, '', 'utf8');
    }
  }

  /** 本地写入一条终端操作（断网也可调用）。clientId 由终端生成。 */
  enqueue(op) {
    const record = { ...op, queuedAt: new Date().toISOString() };
    if (this.file) appendFileSync(this.file, JSON.stringify(record) + '\n', 'utf8');
    return record;
  }

  pending() {
    if (!this.file || !existsSync(this.file)) return [];
    return readFileSync(this.file, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean).map(JSON.parse);
  }

  /** 尝试把全部待发操作同步到中心；成功后清空本地队列。 */
  async flush() {
    const ops = this.pending();
    if (ops.length === 0) return { ok: true, sent: 0, results: [] };
    const url = `${this.endpoint}/api/batches/${encodeURIComponent(this.batchId)}/terminal/sync`;
    let res;
    try {
      res = await this.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ops }),
      });
    } catch (err) {
      throw new Error(`终端同步失败（网络不可达，队列保留 ${ops.length} 条）: ${err?.message ?? err}`);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`终端同步失败 HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    const body = await res.json();
    // 服务端幂等接受后才清队列；若有单条错误则保留全部以便人工处理（实际终端可逐条重试）。
    if (body.errors?.length) {
      return { ok: false, ...body };
    }
    if (this.file) writeFileSync(this.file, '', 'utf8');
    return { ok: true, sent: ops.length, ...body };
  }
}
