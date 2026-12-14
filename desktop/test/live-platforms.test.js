'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { platforms, hasLoginCookie, AuthMonitor } = require('../douyin-auth');
const { liveLayout, splitLayout } = require('../split-layout');
const { LiveBrowser, barrageSocket, liveNavigationAllowed, liveUrl } = require('../live-browser');

const douyin = 'https://live.douyin.com/123';
const kuaishou = 'https://live.kuaishou.com/u/abc';
const socket = 'wss://live-ws-pg-group1.kuaishou.com/websocket';

test('sessions and login cookies are isolated by platform and domain', async () => {
  assert.equal(platforms.douyin.partition, 'persist:douyin');
  assert.equal(platforms.kuaishou.partition, 'persist:kuaishou');
  const dy = { domain: '.douyin.com', name: 'sessionid', value: 'yes' };
  const ks = { domain: 'live.kuaishou.com', name: 'userId', value: '1234' };
  assert.equal(hasLoginCookie([dy], 1, 'kuaishou'), false);
  assert.equal(hasLoginCookie([ks], 1, 'douyin'), false);
  assert.equal(hasLoginCookie([ks], 1, 'kuaishou'), true);
  assert.equal(hasLoginCookie([{ ...ks, name: 'kuaishou.live.web_st' }], 1, 'kuaishou'), true);
  for (const changes of [{ value: '0' }, { name: 'did' }, { expirationDate: 1 },
    { domain: 'kuaishou.com.example.org' }, { domain: 'notkuaishou.com' }]) {
    assert.equal(hasLoginCookie([{ ...ks, ...changes }], 2, 'kuaishou'), false);
  }
  const store = new EventEmitter();
  let cookies = [];
  store.get = async () => cookies;
  const auth = new AuthMonitor(store, { platform: 'kuaishou' });
  await auth.refresh();
  cookies = [ks];
  store.emit('changed', {}, dy);
  await auth.refreshQueue;
  assert.equal(auth.loggedIn, false);
  store.emit('changed', {}, ks);
  await auth.refreshQueue;
  assert.equal(auth.loggedIn, true);
  await auth.clearSession({ clearStorageData: async () => { cookies = []; } });
  assert.equal(auth.loggedIn, false);
  auth.stop();
  assert.equal(store.listenerCount('changed'), 0);
});

test('single mode remaps stale tabs and dual split preserves the director and chosen side', () => {
  const single = liveLayout('single', 'kuaishou', 'douyin', 'douyin', true);
  assert.deepEqual(single.liveTabs, ['kuaishou']);
  assert.equal(single.tab, 'kuaishou');
  assert.equal(single.visible, 'kuaishou');
  assert.equal(single.active, 'kuaishou');
  for (const sideTab of ['douyin', 'kuaishou', 'product']) {
    const split = liveLayout('dual', 'douyin', 'director', sideTab, true);
    assert.deepEqual(split.liveTabs, ['douyin', 'kuaishou']);
    assert.equal(split.tab, 'director');
    assert.equal(split.visible, sideTab);
    assert.equal(split.active, sideTab === 'product' ? 'douyin' : sideTab);
    assert.equal(liveLayout('dual', 'douyin', 'director', sideTab, false).visible, 'director');
  }
  const layout = splitLayout(780, true, 0.2);
  assert.ok(layout.directorWidth >= 320 && layout.sideWidth >= 320);
});

test('URL allowlists and WebSockets stay scoped to each live view', () => {
  assert.equal(liveUrl(douyin), douyin);
  assert.equal(liveUrl(kuaishou, 'kuaishou'), kuaishou);
  assert.equal(liveUrl('https://v.kuaishou.com/abcd', 'kuaishou'), 'https://v.kuaishou.com/abcd');
  for (const value of [douyin, 'http://live.kuaishou.com/u/a', 'https://live.kuaishou.com.bad.com/',
    'https://user@live.kuaishou.com/', 'https://live.kuaishou.com:8000/']) {
    assert.equal(liveUrl(value, 'kuaishou'), null);
    assert.equal(liveNavigationAllowed(value, 'kuaishou'), false);
  }
  assert.equal(liveNavigationAllowed('https://id.kuaishou.com/', 'kuaishou'), true);
  assert.equal(liveNavigationAllowed(kuaishou), false);
  assert.equal(barrageSocket(socket, 'douyin'), false);
  assert.equal(barrageSocket(socket, 'kuaishou'), true);
  assert.equal(barrageSocket('wss://livejs-ws.kuaishou.cn/group2', 'kuaishou'), true);
  assert.equal(barrageSocket('wss://livejs-ws.kuaishou.cn/group2', 'douyin'), false);
  assert.equal(barrageSocket('wss://webcast.douyin.com/push', 'douyin'), true);
  assert.equal(barrageSocket('wss://live.kuaishou.com.bad.com/websocket', 'kuaishou'), false);
  assert.equal(barrageSocket('wss://evil-kuaishou.cn/websocket', 'kuaishou'), false);
});

function createBrowser(platform) {
  const contents = new EventEmitter();
  const events = [];
  const commands = [];
  contents.debugger = Object.assign(new EventEmitter(), {
    isAttached: () => false, attach() {},
    sendCommand: async (method, params) => commands.push([method, params]),
  });
  Object.assign(contents, {
    setUserAgent() {}, setWindowOpenHandler() {}, stop() {},
    setAudioMuted(value) { this.muted = value; },
    loadURL: async (url) => { contents.url = url; },
    getURL: () => contents.url,
    loadFile: async (url) => { contents.url = url; },
  });
  const browser = new LiveBrowser(contents, {
    platform, idlePage: 'idle.html', sendEvent: (event) => events.push(event), roomChanged() {},
  });
  return { browser, contents, events, commands };
}

test('binary capture and idle reset operate independently, including late disconnects', async () => {
  const dy = createBrowser('douyin');
  const ks = createBrowser('kuaishou');
  await dy.browser.connect({ session_id: 'one', url: douyin });
  await ks.browser.connect({ session_id: 'two', url: kuaishou });
  assert.ok(ks.contents.muted && dy.contents.muted);
  for (const { browser } of [dy, ks]) {
    browser.networkEvent('Network.webSocketCreated', { requestId: 'a', url: socket });
    for (const opcode of [1, 2]) {
      browser.networkEvent('Network.webSocketFrameReceived',
        { requestId: 'a', response: { opcode, payloadData: 'AA==' } });
    }
  }
  assert.deepEqual(ks.events.at(-1), { type: 'frame', platform: 'kuaishou', session_id: 'two', payload: 'AA==' });
  assert.equal(dy.events.some((event) => event.type === 'frame'), false);
  await ks.browser.disconnect('stale');
  assert.equal(ks.contents.url, kuaishou);
  await ks.browser.disconnect('two');
  assert.equal(ks.contents.url, 'idle.html');
  assert.equal(ks.browser.room, null);
  assert.equal(dy.browser.room.connected, true);
});

test('chat uses bridge selectors on the matching session with Enter fallback', async () => {
  const { browser, contents, commands } = createBrowser('kuaishou');
  await browser.connect({ session_id: 'two', url: kuaishou });
  const command = {
    platform: 'kuaishou', session_id: 'two', text: '好',
    input_selectors: ['.comment-input textarea'], send_selectors: ['.comment-input .submit-button'],
  };
  assert.throws(() => browser.sendChat({ ...command, platform: 'douyin' }), /平台/);
  await assert.rejects(browser.typeChat({ ...command, session_id: 'one' }, browser.room, Infinity), /断开/);
  const scripts = [];
  contents.executeJavaScript = async (script) => {
    scripts.push(script);
    return scripts.length === 1;
  };
  await browser.sendChat(command);
  assert.ok(scripts[0].includes(command.input_selectors[0]));
  assert.ok(scripts[1].includes(command.send_selectors[0]));
  assert.deepEqual(commands.slice(1).map(([method, payload]) => [method, payload.text || payload.key]),
    [['Input.insertText', '好'], ['Input.dispatchKeyEvent', 'Enter'], ['Input.dispatchKeyEvent', 'Enter']]);
});
