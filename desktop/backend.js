'use strict';

const { app } = require('electron');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { setTimeout: sleep } = require('node:timers/promises');
const WebSocket = require('ws');
const { withDeadline } = require('./live-browser');

const READY_PREFIX = 'DOUYIN_BACKEND_READY ';

class Backend {
  constructor(dataDir, dispatch, bridgeLost, failed) {
    this.dataDir = dataDir;
    this.logPath = path.join(dataDir, 'backend.log');
    this.dispatch = dispatch;
    this.bridgeLost = bridgeLost;
    this.failed = failed;
    this.token = randomBytes(32).toString('hex');
  }

  launchOptions() {
    const exe = process.platform === 'win32' ? 'douyin-backend.exe' : 'douyin-backend';
    const resources = app.isPackaged ? process.resourcesPath : path.join(__dirname, 'resources');
    const packaged = path.join(resources, 'backend', exe);
    const python = process.env.DOUYIN_DESKTOP_PYTHON;
    if (!app.isPackaged && python) {
      return [python, ['-u', path.join(__dirname, '..', 'desktop_backend.py')]];
    }
    return [packaged, []];
  }

  async start() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    if (fs.existsSync(this.logPath) && fs.statSync(this.logPath).size > 2 * 1024 * 1024) {
      fs.rmSync(`${this.logPath}.old`, { force: true });
      fs.renameSync(this.logPath, `${this.logPath}.old`);
    }
    this.log = fs.createWriteStream(this.logPath, { flags: 'a' });
    this.log.on('error', (error) => console.error('[日志]', error.message));
    this.log.write(`\n[${new Date().toISOString()}] 启动桌面后端\n`);

    const [command, args] = this.launchOptions();
    this.child = spawn(command, args, {
      cwd: this.dataDir,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', DOUYIN_DATA_DIR: this.dataDir,
        DESKTOP_BRIDGE_MODE: '1', DESKTOP_BRIDGE_TOKEN: this.token, SKIP_PROTO_COMPILE: '1',
        WEB_HOST: '127.0.0.1', WEB_PORT: '0',
        WS_HOST: process.env.WS_HOST || '127.0.0.1', WS_PORT: process.env.WS_PORT || '0',
        DOUYIN_WATCH_STDIN: '1',
      },
    });
    const child = this.child;
    child.stdin.on('error', () => {});
    child.stderr.pipe(this.log, { end: false });
    const lines = readline.createInterface({ input: child.stdout });
    this.closed = new Promise((resolve) => child.once('close', resolve));
    let ready;
    const startup = new Promise((resolve, reject) => {
      child.once('error', (error) => {
        reject(new Error(`无法启动后端：${error.message}`));
        this.log?.write(`[后端] ${error.message}\n`);
      });
      child.once('exit', (code, signal) => {
        const error = new Error(`桌面后端已退出 (${signal || code})`);
        reject(error);
        if (ready && !this.stopping) {
          this.cancelBridge();
          this.failed(error);
        }
      });
      lines.on('line', (line) => {
        this.log?.write(`${line}\n`);
        if (!line.startsWith(READY_PREFIX)) return;
        try {
          const ports = JSON.parse(line.slice(READY_PREFIX.length));
          if (![ports.web_port, ports.ws_port].every((port) =>
            Number.isInteger(port) && port > 0 && port <= 65535)) {
            throw new Error('后端返回了无效端口');
          }
          resolve(ports);
        } catch (error) {
          reject(error);
        }
      });
    });

    const ports = await withDeadline(startup, 30000, '后端未在 30 秒内就绪');
    this.url = `http://127.0.0.1:${ports.web_port}`;
    const response = await fetch(`${this.url}/api/health`, { signal: AbortSignal.timeout(5000) });
    const health = await response.json();
    if (!response.ok || health.ok !== true || health.desktop_bridge !== true ||
        health.web_port !== ports.web_port || health.ws_port !== ports.ws_port) {
      throw new Error('桌面后端健康检查失败');
    }
    await this.connectBridge(ports.web_port);
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('桌面后端已退出');
    ready = true;
    return this.url;
  }

  connectBridge(port) {
    if (this.stopping) return Promise.reject(new Error('桌面后端正在退出'));
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/desktop-bridge`, {
      headers: { 'X-Desktop-Bridge-Token': this.token },
      handshakeTimeout: 4000,
      maxPayload: 2 * 1024 * 1024,
    });
    this.socket = socket;
    let opened = false;
    socket.on('message', (message) => {
      if (this.socket === socket) void this.handleCommand(socket, message);
    });
    socket.on('error', (error) => this.log?.write(`[桥接] ${error.message}\n`));
    socket.on('close', () => {
      if (this.socket !== socket || this.stopping) return;
      if (opened) this.bridgeLost();
      this.reconnect = setTimeout(() => {
        if (!this.stopping) void this.connectBridge(port).catch(() => {});
      }, 1000);
    });
    return new Promise((resolve, reject) => {
      socket.once('open', () => {
        opened = true;
        resolve();
      });
      socket.once('error', reject);
      socket.once('close', () => reject(new Error('桌面浏览器桥接未建立')));
    });
  }

  async handleCommand(socket, message) {
    let command;
    try {
      command = JSON.parse(message.toString());
    } catch {
      return;
    }
    if (command.type !== 'command' || typeof command.request_id !== 'string') return;
    const result = { type: 'result', request_id: command.request_id };
    try {
      Object.assign(result, await this.dispatch(command), { ok: true });
    } catch (error) {
      Object.assign(result, { ok: false, error: String(error.message || error) });
      this.log?.write(`[桥接] ${command.command}: ${result.error}\n`);
    }
    if (this.socket === socket) this.send(result);
  }

  send(message) {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) return;
    if (message.type === 'frame' && socket.bufferedAmount > 8 * 1024 * 1024) return;
    socket.send(JSON.stringify(message), (error) => {
      if (error && !this.stopping) this.log?.write(`[桥接] ${error.message}\n`);
    });
  }

  cancelBridge() {
    clearTimeout(this.reconnect);
    const socket = this.socket;
    this.socket = null;
    socket?.terminate();
  }

  stop() {
    if (!this.stopPromise) this.stopPromise = this.stopChild();
    return this.stopPromise;
  }

  async stopChild() {
    this.stopping = true;
    this.cancelBridge();
    const child = this.child;
    let stopped = true;
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.stdin.end('shutdown\n');
      const graceful = await Promise.race([this.closed.then(() => true), sleep(6500, false)]);
      const stillRunning = child.exitCode === null && child.signalCode === null;
      if (!graceful && (stillRunning || process.platform === 'win32')) {
        if (stillRunning) {
          if (process.platform === 'win32') {
            const taskkill = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], {
              windowsHide: true, stdio: 'ignore',
            });
            const killed = new Promise((resolve) => {
              taskkill.once('exit', (code) => resolve(code === 0));
              taskkill.once('error', () => resolve(false));
            });
            if (!await Promise.race([killed, sleep(2500, false)])) {
              stopped = false;
              child.kill();
            }
          } else {
            child.kill('SIGKILL');
          }
        }
        const closed = await Promise.race([this.closed.then(() => true), sleep(1500, false)]);
        stopped = stopped && closed;
      }
    } else if (child?.pid && process.platform === 'win32') {
      stopped = await Promise.race([this.closed.then(() => true), sleep(1500, false)]);
    }
    this.log?.end();
    return stopped;
  }
}

module.exports = { Backend };
