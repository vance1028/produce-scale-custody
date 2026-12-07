// 仅追加的 JSONL 事件日志：中心重开后按序重放即可恢复全部业务状态。
// 设备来件与终端离线操作都先规范化为领域事件再落日志，保证重放确定。

import { appendFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export class JsonlJournal {
  constructor(filePath = null) {
    this.filePath = filePath;
    this.events = []; // 内存镜像（无文件或测试时使用）
    if (filePath) {
      const dir = dirname(filePath);
      if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
      if (existsSync(filePath)) {
        const text = readFileSync(filePath, 'utf8');
        for (const line of text.split('\n')) {
          const trimmed = line.trim();
          if (trimmed) this.events.push(JSON.parse(trimmed));
        }
      }
    }
  }

  append(event) {
    this.events.push(event);
    if (this.filePath) {
      appendFileSync(this.filePath, JSON.stringify(event) + '\n', 'utf8');
    }
    return event;
  }

  all() {
    return this.events;
  }
}
