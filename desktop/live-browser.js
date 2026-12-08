'use strict';

const { BrowserWindow } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');

function liveUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
        ['live.douyin.com', 'v.douyin.com'].includes(url.hostname)) {
      return url.href;
    }
  } catch {
    return null;
  }
  return null;
}

function liveNavigationAllowed(value) {
  if (value === 'about:blank') return true;
  try {
    const { protocol, username, password, port, hostname } = new URL(value);
    if (protocol !== 'https:' || username || password || port) return false;
    return hostname === 'douyin.com' || ['douyin.com', 'snssdk.com', 'bytedance.com'].some(
      (domain) => hostname.length > domain.length + 1 && hostname.endsWith(`.${domain}`),
    );
  } catch {
    return false;
  }
}

function webUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
      ? url.href : null;
  } catch {
    return null;
  }
}

function restrictNavigation(contents, allowed) {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  for (const eventName of ['will-navigate', 'will-redirect']) {
    contents.on(eventName, (event, details, _isInPlace, isMainFrame) => {
      const mainFrame = event.isMainFrame ?? details?.isMainFrame ?? isMainFrame;
      if (mainFrame === false) return;
      const url = event.url || (typeof details === 'string' ? details : details?.url);
      if (!allowed(url)) event.preventDefault();
    });
  }
}

function rendererAction(selectors, action) {
  const visible = (element) => !!element.getClientRects().length &&
    getComputedStyle(element).visibility === 'visible';
  const editable = (element) => (element.matches('textarea,input') && !element.readOnly && !element.disabled) ||
    element.isContentEditable;
  for (const selector of selectors) {
    const needle = selector.match(/:has-text\("([^"]+)"\)$/);
    const css = needle ? selector.slice(0, needle.index) : selector;
    for (const found of document.querySelectorAll(css)) {
      if (!visible(found) || (needle && !found.textContent.includes(needle[1]))) continue;
      if (action === 'input') {
        const element = editable(found) ? found : found.querySelector('textarea,input,[contenteditable="true"]');
        if (!element || !editable(element) || !visible(element)) continue;
        element.scrollIntoView({ block: 'nearest' });
        element.focus();
        element.click();
        return document.activeElement === element || element.contains(document.activeElement);
      }
      if (found.matches(':disabled,[aria-disabled="true"]')) continue;
      found.click();
      return true;
    }
  }
  return false;
}

function withDeadline(promise, milliseconds, message) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), milliseconds);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function jitter(min, max) {
  return sleep(min + Math.floor(Math.random() * (max - min + 1)));
}

class LiveBrowser {
  constructor(contents, { userAgent, dataDir, idlePage, sendEvent, roomChanged, capturePage }) {
    this.contents = contents;
    this.userAgent = userAgent;
    this.dataDir = dataDir;
    this.idlePage = idlePage;
    this.sendEvent = sendEvent;
    this.roomChanged = roomChanged;
    this.capturePage = capturePage;
    this.room = null;
    this.sendQueue = Promise.resolve();
    this.productWindows = new Set();
    contents.setUserAgent(userAgent);
    contents.setAudioMuted(true);
    restrictNavigation(contents, liveNavigationAllowed);
    contents.debugger.on('message', (_event, method, params) => this.networkEvent(method, params));
    contents.debugger.on('detach', (_event, reason) => {
      if (this.room) this.failRoom(this.room, new Error(`直播间调试连接已断开 (${reason})`));
    });
    contents.on('render-process-gone', (_event, details) => {
      if (this.room) this.failRoom(this.room, new Error(`直播间渲染进程已退出 (${details.reason})`));
    });
    contents.on('did-navigate', (_event, url) => {
      if (this.room && liveUrl(url)) {
        this.room.url = url;
        this.currentUrl = url;
        this.roomChanged();
      }
    });
  }

  emit(room, type, payload) {
    if (this.room === room) this.sendEvent({ type, session_id: room.id, ...payload });
  }

  networkEvent(method, params) {
    const room = this.room;
    if (!room) return;
    if (method === 'Network.webSocketCreated') {
      const url = params.url || '';
      if (url.includes('webcast') && url.includes('push')) {
        if (!room.sockets.size) this.emit(room, 'capture', { active: true });
        room.sockets.add(params.requestId);
      }
    } else if (method === 'Network.webSocketFrameReceived') {
      const frame = params.response;
      if (room.sockets.has(params.requestId) && frame?.opcode === 2 &&
          typeof frame.payloadData === 'string' && frame.payloadData.length <= 4 * 1024 * 1024) {
        this.emit(room, 'frame', { payload: frame.payloadData });
      }
    } else if (method === 'Network.webSocketClosed' &&
        room.sockets.delete(params.requestId) && !room.sockets.size) {
      this.emit(room, 'capture', { active: false });
    }
  }

  ensureCurrent(room) {
    if (!room || this.room !== room) throw new Error('直播间已切换或断开');
  }

  failRoom(room, error) {
    if (this.room !== room) return;
    this.emit(room, 'room_status', { status: 'error', error: error.message });
    this.resetRoom();
  }

  resetRoom() {
    this.room = null;
    this.contents.stop();
    if (this.contents.debugger.isAttached()) this.contents.debugger.detach();
    this.roomChanged();
  }

  async importCookies(cookies) {
    if (!Array.isArray(cookies) || !cookies.length || this.cookiesImported) return;
    const store = this.contents.session.cookies;
    for (const cookie of cookies) {
      const domain = cookie.domain.replace(/^\./, '');
      const url = `https://${domain}${cookie.path}`;
      const existing = await store.get({ url, name: cookie.name });
      if (existing.length) continue;
      const sameSite = { Strict: 'strict', Lax: 'lax', None: 'no_restriction' }[cookie.sameSite];
      if (cookie.expires && cookie.expires <= Date.now() / 1000) continue;
      await store.set({
        url, name: cookie.name, value: cookie.value, domain: cookie.domain, path: cookie.path,
        secure: cookie.secure, httpOnly: cookie.httpOnly, sameSite,
        ...(cookie.expires ? { expirationDate: cookie.expires } : {}),
      }).catch((error) => console.error('[Cookie]', error.message));
    }
    this.cookiesImported = true;
  }

  async connect(command) {
    const url = liveUrl(command.url);
    if (!url) throw new Error('请填写抖音直播间 HTTPS 地址');
    this.resetRoom();
    const room = { id: command.session_id, url, sockets: new Set(), connected: false };
    this.room = room;
    this.currentUrl = url;
    this.roomChanged();
    this.emit(room, 'room_status', { status: 'connecting' });
    try {
      await this.importCookies(command.cookies);
      this.ensureCurrent(room);
      const cdp = this.contents.debugger;
      cdp.attach('1.3');
      await cdp.sendCommand('Network.enable');
      this.ensureCurrent(room);
      await withDeadline(this.contents.loadURL(url, { userAgent: this.userAgent }), 58000, '直播间加载超时');
      this.ensureCurrent(room);
      room.connected = true;
      this.emit(room, 'room_status', { status: 'connected' });
      return {};
    } catch (error) {
      this.failRoom(room, error);
      throw error;
    }
  }

  async disconnect(sessionId) {
    const room = this.room;
    if (room && sessionId && room.id !== sessionId) return {};
    if (room) this.emit(room, 'room_status', { status: 'idle' });
    this.currentUrl = null;
    this.resetRoom();
    await this.contents.loadFile(this.idlePage).catch(() => {});
    return {};
  }

  sendChat(command) {
    const room = this.room;
    const deadline = Date.now() + 32000;
    const pending = this.sendQueue.then(async () => {
      try {
        return await this.typeChat(command, room, deadline);
      } catch (error) {
        if (room && this.room === room) {
          try {
            const png = await this.capturePage();
            if (this.room === room) await fs.writeFile(path.join(this.dataDir, 'debug_send.png'), png);
          } catch (captureError) {
            console.error('[截图]', captureError.message);
          }
        }
        throw error;
      }
    });
    this.sendQueue = pending.catch(() => {});
    return pending;
  }

  async typeChat(command, room, deadline) {
    const url = this.contents.getURL();
    const check = () => {
      this.ensureCurrent(room);
      if (room.id !== command.session_id || !room.connected || this.contents.getURL() !== url) {
        throw new Error('直播间已断开或页面已更换');
      }
      if (Date.now() > deadline) throw new Error('发送超时，请重试');
    };
    const run = (selectors, action) => this.contents.executeJavaScript(
      `(${rendererAction.toString()})(${JSON.stringify(selectors)}, ${JSON.stringify(action)})`,
    );
    check();
    await jitter(1200, 2500);
    check();
    if (!await run(command.input_selectors, 'input')) {
      throw new Error('未找到可用的弹幕输入框，请查看直播间登录状态和排障截图');
    }
    await jitter(200, 400);
    for (const character of command.text) {
      check();
      await this.contents.debugger.sendCommand('Input.insertText', { text: character });
      await jitter(40, 90);
    }
    await jitter(300, 600);
    check();
    if (!await run(command.send_selectors, 'send')) {
      for (const type of ['keyDown', 'keyUp']) {
        check();
        await this.contents.debugger.sendCommand('Input.dispatchKeyEvent', {
          type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
        });
      }
    }
    return {};
  }

  async extractProduct(value) {
    const url = webUrl(value);
    if (!url) throw new Error('商品链接必须为 HTTP 或 HTTPS 地址');
    if (this.productWindows.size >= 3) throw new Error('正在抓取多个商品，请稍后重试');
    const worker = new BrowserWindow({
      show: false,
      paintWhenInitiallyHidden: true,
      webPreferences: {
        session: this.contents.session,
        sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      },
    });
    this.productWindows.add(worker);
    const contents = worker.webContents;
    restrictNavigation(contents, webUrl);
    contents.setAudioMuted(true);
    try {
      return await withDeadline((async () => {
        await contents.loadURL(url, { userAgent: this.userAgent });
        await sleep(3000);
        return contents.executeJavaScript(`({
          title: document.title.slice(0, 400),
          text: (document.body?.innerText || '').slice(0, 12000)
        })`);
      })(), 50000, '读取商品页面超时');
    } finally {
      this.productWindows.delete(worker);
      if (!worker.isDestroyed()) worker.destroy();
    }
  }

  close() {
    this.resetRoom();
    for (const worker of this.productWindows) worker.destroy();
  }
}

module.exports = { LiveBrowser, liveUrl, restrictNavigation, withDeadline };
