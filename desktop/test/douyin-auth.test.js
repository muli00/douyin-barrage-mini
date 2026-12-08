'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  DOUYIN_LOGIN_URL,
  DouyinAuthMonitor,
  hasDouyinLoginCookie,
  isDouyinDomain,
} = require('../douyin-auth');
const { LiveBrowser } = require('../live-browser');

test('isDouyinDomain matches douyin root and subdomains only', () => {
  assert.equal(isDouyinDomain('.douyin.com'), true);
  assert.equal(isDouyinDomain('live.douyin.com'), true);
  assert.equal(isDouyinDomain('douyin.com'), true);
  assert.equal(isDouyinDomain('notdouyin.com'), false);
  assert.equal(isDouyinDomain('douyin.com.evil.test'), false);
  assert.equal(isDouyinDomain(''), false);
});

test('hasDouyinLoginCookie ignores guest, expired, empty, and foreign cookies', () => {
  const now = 1_700_000_000;
  assert.equal(hasDouyinLoginCookie([
    { name: 'ttwid', value: 'guest-token', domain: '.douyin.com' },
    { name: 'sessionid', value: '   ', domain: '.douyin.com' },
    { name: 'sessionid_ss', value: 'expired', domain: '.douyin.com', expirationDate: now - 10 },
    { name: 'sid_tt', value: 'foreign', domain: '.example.com' },
  ], now), false);

  assert.equal(hasDouyinLoginCookie([
    { name: 'sessionid_ss', value: 'abc123', domain: '.douyin.com', expirationDate: now + 3600 },
  ], now), true);

  assert.equal(hasDouyinLoginCookie([
    { name: 'uid_tt', value: 'user-hash', domain: 'live.douyin.com' },
  ], now), true);
});

test('DouyinAuthMonitor tracks initial state, cookie changes, and clearSession', async () => {
  const store = new EventEmitter();
  let cookies = [{ name: 'ttwid', value: 'guest', domain: '.douyin.com' }];
  store.get = async () => cookies;

  const events = [];
  const monitor = new DouyinAuthMonitor(store, {
    onChange: (event) => events.push(event),
    now: () => 1_700_000_000,
  });

  assert.equal(await monitor.refresh(), false);
  assert.deepEqual(events, [{ loggedIn: false, previous: false, initial: true }]);

  // Irrelevant guest cookie change should not fire duplicate notifications.
  store.emit('changed', {}, { name: 'ttwid', value: 'guest2', domain: '.douyin.com' });
  await monitor.refreshQueue;
  assert.equal(events.length, 1);

  // Authenticated cookie arrives -> fires transition to loggedIn: true.
  cookies = [{ name: 'sessionid', value: 'live-token', domain: '.douyin.com' }];
  store.emit('changed', {}, cookies[0]);
  await monitor.refreshQueue;
  assert.equal(monitor.loggedIn, true);
  assert.deepEqual(events.at(-1), { loggedIn: true, previous: false, initial: false });

  // Clearing session clears cookies + localstorage and reports loggedOut.
  const cleared = [];
  const fakeSession = {
    clearStorageData: async (opts) => {
      cleared.push(opts);
      cookies = [];
    },
  };
  assert.equal(await monitor.clearSession(fakeSession), false);
  assert.deepEqual(cleared, [{ storages: ['cookies', 'localstorage'] }]);
  assert.deepEqual(events.at(-1), { loggedIn: false, previous: true, initial: false });

  monitor.stop();
  cookies = [{ name: 'sessionid', value: 'after-stop', domain: '.douyin.com' }];
  store.emit('changed', {}, cookies[0]);
  await monitor.refreshQueue;
  assert.equal(monitor.loggedIn, false);
});

test('LiveBrowser openLogin navigates when idle and preserves active room', async () => {
  const loaded = [];
  let reloaded = 0;
  const contents = new EventEmitter();
  contents.debugger = new EventEmitter();
  contents.debugger.isAttached = () => false;
  contents.setUserAgent = () => {};
  contents.setAudioMuted = () => {};
  contents.setWindowOpenHandler = () => {};
  contents.stop = () => {};
  contents.isDestroyed = () => false;
  contents.reload = () => { reloaded += 1; };
  contents.loadURL = async (url) => { loaded.push(url); };

  let changes = 0;
  const browser = new LiveBrowser(contents, {
    userAgent: 'TestUA',
    dataDir: '/tmp',
    idlePage: '/tmp/live-idle.html',
    sendEvent: () => {},
    roomChanged: () => { changes += 1; },
    capturePage: async () => Buffer.alloc(0),
  });

  const idleResult = await browser.openLogin(DOUYIN_LOGIN_URL);
  assert.deepEqual(idleResult, { inRoom: false });
  assert.deepEqual(loaded, [DOUYIN_LOGIN_URL]);
  assert.equal(browser.currentUrl, DOUYIN_LOGIN_URL);
  assert.equal(changes, 1);
  assert.equal(browser.reloadIfConnected(), false);

  browser.room = { id: 'room-1', url: 'https://live.douyin.com/123', connected: true, sockets: new Set() };
  const activeResult = await browser.openLogin(DOUYIN_LOGIN_URL);
  assert.deepEqual(activeResult, { inRoom: true });
  assert.equal(loaded.length, 1);
  assert.equal(browser.reloadIfConnected(), true);
  assert.equal(reloaded, 1);
});
