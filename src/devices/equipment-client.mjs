// 合成设备接入客户端：按 equipment.address 连接各设备端口，
// 复用 tools/equipment.mjs 的报文编解码（line / binary / udp）。
// 负责：hello/listen 订阅、断线重连、按 boot+position 回读保留来件、
// 把设备消息交给 ReceivingService.ingestDeviceMessage；业务去重在服务端。

import { createConnection } from 'node:net';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { encode, reader } from '../../tools/equipment.mjs';

const HOST = '127.0.0.1';

export class EquipmentConnector {
  /**
   * @param {object} opts
   * @param {object} opts.address equipment.start() 返回的 address
   * @param { {ingestDeviceMessage: Function} } opts.service
   * @param {number} [opts.reconnectMs] TCP 重连间隔
   * @param {number} [opts.pollMs] 周期 read 回读间隔（0 关闭；UDP 还会周期重发 listen）
   * @param {Function} [opts.onError]
   */
  constructor({ address, service, reconnectMs = 40, pollMs = 1000, onError = null }) {
    this.address = address;
    this.service = service;
    this.reconnectMs = reconnectMs;
    this.pollMs = pollMs;
    this.onError = onError ?? ((err) => { console.error('[equipment-connector]', err?.message ?? err); });
    this.links = new Map(); // deviceId -> link state
    this.closed = false;
    this.readyPromise = this.start();
    if (pollMs > 0) this.pollTimer = setInterval(() => this.pollAll(), pollMs).unref?.();
  }

  pollAll() {
    if (this.closed) return;
    for (const [deviceId, state] of this.links) {
      if (state.wire === 'udp' && state.socket) {
        // UDP 无连接：周期重发 listen，防止设备端订阅表被清理后丢推送。
        this.send(deviceId, { op: 'listen', id: `listen-${deviceId}-${++state.readSeq}` });
      }
      if (state.connected || state.wire === 'udp') {
        this.send(deviceId, { op: 'read', id: `read-poll-${deviceId}-${++state.readSeq}`,
          boot: state.boot ?? undefined, after: state.position });
      }
    }
  }

  async start() {
    await Promise.all(Object.entries(this.address.devices).map(([id, addr]) => this.connectDevice(id, addr)));
  }

  ready(timeoutMs = 3000) {
    return Promise.race([
      this.readyPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('设备连接超时')), timeoutMs)),
    ]);
  }

  connectDevice(deviceId, addr) {
    const wire = addr.wire ?? 'line';
    const state = {
      deviceId, wire, port: addr.port, socket: null, connected: false,
      boot: null, position: 0, reconnectTimer: null, readSeq: 0, stopped: false,
    };
    this.links.set(deviceId, state);

    const handleMessage = (message) => this.dispatch(deviceId, message, state);
    const decode = reader(wire, handleMessage);

    if (wire === 'udp') {
      const socket = createSocket('udp4');
      state.socket = socket;
      socket.on('message', (buffer) => {
        try { decode(buffer); } catch (err) { this.onError(err); }
      });
      socket.on('error', (err) => this.onError(err));
      // UDP 无连接：直接发 listen 订阅，设备收到后回 online 并开始推送。
      this.sendRaw(state, encode({ op: 'listen', id: `listen-${deviceId}-${Date.now()}` }, 'udp'));
      state.connected = true;
      return Promise.resolve();
    }

    const socket = createConnection({ port: addr.port, host: HOST });
    state.socket = socket;
    socket.on('data', (chunk) => {
      try { decode(chunk); } catch (err) { this.onError(err); }
    });
    socket.on('error', (err) => this.onError(err));
    socket.on('connect', () => {
      state.connected = true;
      this.send(deviceId, { op: 'hello', id: `hello-${deviceId}-${++state.readSeq}` });
      // 回读当前代次保留的来件（服务端按 boot/after 过滤，gap 时通知缺口）。
      this.send(deviceId, { op: 'read', id: `read-${deviceId}-${++state.readSeq}`, boot: state.boot ?? undefined, after: state.position });
    });
    socket.on('close', () => {
      state.connected = false;
      if (!this.closed && !state.stopped) {
        state.reconnectTimer = setTimeout(() => {
          if (!this.closed && !state.stopped) this.connectDevice(deviceId, addr);
        }, this.reconnectMs);
      }
    });
    return once(socket, 'connect').catch(() => {
      // 端口可能在测试收尾时关闭；重连逻辑会继续尝试，close() 时停止。
    });
  }

  dispatch(deviceId, message, state) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'online') {
      if (state.boot != null && message.boot != null && message.boot !== state.boot) {
        state.position = 0; // 设备重新上电：position 按新代次从 1 重新计数
      }
      state.boot = message.boot ?? state.boot;
      return;
    }
    if (message.type === 'read') {
      if (message.gap) {
        this.onError({ message: `设备 ${deviceId} 回读存在缺口（boot=${message.boot}, after=${state.position}），部分旧来件已超出保留深度` });
      }
      for (const notice of message.notice ?? []) {
        if (Number.isInteger(notice.position)) state.position = Math.max(state.position, notice.position);
        if (notice.boot != null) state.boot = notice.boot;
        this.ingestOne(notice);
      }
      return;
    }
    if (message.type === 'accepted' || message.type === 'invalid' || message.type === 'control' ||
        message.type === 'advance' || message.type === 'injected' || message.type === 'requests') {
      return;
    }
    if (message.kind) {
      if (Number.isInteger(message.position)) state.position = Math.max(state.position, message.position);
      if (message.boot != null) state.boot = message.boot;
      this.ingestOne(message);
    }
  }

  ingestOne(message) {
    try {
      const result = this.service.ingestDeviceMessage(message);
      if (result?.error) this.onError(result.error);
    } catch (err) {
      this.onError(err);
    }
  }

  send(deviceId, command) {
    const state = this.links.get(deviceId);
    if (!state?.socket || state.socket.destroyed) return false;
    const buffer = encode(command, state.wire);
    if (state.wire === 'udp') state.socket.send(buffer, state.port, HOST);
    else state.socket.write(buffer);
    return true;
  }

  sendRaw(state, buffer) {
    if (state.wire === 'udp') state.socket.send(buffer, state.port, HOST);
    else state.socket.write(buffer);
  }

  async close() {
    this.closed = true;
    clearInterval(this.pollTimer);
    await Promise.all([...this.links.values()].map((state) => new Promise((resolve) => {
      clearTimeout(state.reconnectTimer);
      state.stopped = true;
      try {
        if (state.wire === 'udp') state.socket?.close(() => resolve());
        else { state.socket?.destroy(); resolve(); }
      } catch { resolve(); }
    })));
  }
}

/** 场景控制端客户端：JSON 行协议，串行请求/应答，可 advance/inject/isolate/restart。 */
export class ControllerClient {
  constructor(port, { host = HOST } = {}) {
    this.port = port;
    this.host = host;
    this.queue = [];
    this.waiters = [];
    this.chain = Promise.resolve();
    this.socket = createConnection({ port, host });
    const decode = reader('line', (message) => {
      const waiter = this.waiters.shift();
      if (waiter) waiter(message);
      else this.queue.push(message);
    });
    this.socket.on('data', (chunk) => { try { decode(chunk); } catch {} });
    this.socket.on('error', () => {});
  }

  ready() { return once(this.socket, 'connect'); }

  request(command, { timeoutMs = 5000 } = {}) {
    const run = this.chain.then(() => new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(fulfill);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error(`控制端应答超时: ${command.op}`));
      }, timeoutMs);
      const fulfill = (message) => { clearTimeout(timer); resolve(message); };
      this.waiters.push(fulfill);
      this.socket.write(encode(command, 'line'));
    }));
    this.chain = run.catch(() => {});
    return run;
  }

  advance(to) { return this.request({ op: 'advance', to }); }
  inject(device, kind, body) { return this.request({ op: 'inject', device, kind, body }); }
  isolate(device) { return this.request({ op: 'isolate', device }); }
  connectDevice(device) { return this.request({ op: 'connect', device }); }
  restart(device) { return this.request({ op: 'restart', device }); }
  dropReply(device) { return this.request({ op: 'drop-reply', device }); }
  requests() { return this.request({ op: 'requests' }); }

  close() { try { this.socket.destroy(); } catch {} }
}
