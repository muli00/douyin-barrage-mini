'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createWindowsUpdater, isNsisInstall, WindowsUpdater } = require('../updater');

function deferred() {
  return Promise.withResolvers();
}

function fixture(t, { installed = true, currentVersion = '0.1.0-beta.3' } = {}) {
  const client = new EventEmitter();
  const events = [];
  const log = [];
  const logger = { warn: (message) => log.push(message), error: (message) => log.push(message) };
  Object.assign(client, {
    setFeedURL: (feed) => { client.feed = feed; },
    checkForUpdates: t.mock.fn(async () => ({
      isUpdateAvailable: true, updateInfo: { version: '0.1.0-beta.4', tag: 'v0.1.0-beta.4' },
    })),
    downloadUpdate: t.mock.fn(async () => ['setup.exe']),
    quitAndInstall: t.mock.fn((...args) => { events.push(['install', ...args]); }),
  });
  const lifecycle = {
    beginQuit: () => { events.push('quitting'); },
    stopBackend: async () => { events.push('backend stopped'); return true; },
    cancelQuit: () => { events.push('quit canceled'); },
    closeDesktop: async () => { events.push('views and tray closed'); },
    quitAfterInstallError: () => { events.push('app quit after installer failure'); },
  };
  const updater = new WindowsUpdater({
    client, installed, currentVersion, logger, lifecycle,
    onChange() {}, openExternal: async (url) => { events.push(url); },
  });
  t.after(() => updater.stop());
  return { client, events, lifecycle, log, updater };
}

test('loading the Windows updater does not activate it on other platforms or in development', () => {
  const app = { isPackaged: process.platform !== 'win32' };
  assert.equal(createWindowsUpdater({ app }), null);
});

test('only packaged apps beside a real NSIS uninstaller and update config can install', async (t) => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'nsis-detection-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const resources = path.join(folder, 'resources');
  await fs.mkdir(resources);
  const paths = { packaged: true, executable: path.join(folder, 'DouyinBarrageMini.exe'), resources };
  assert.equal(isNsisInstall(paths), false);
  await fs.writeFile(path.join(resources, 'app-update.yml'), 'channel: latest');
  await fs.mkdir(path.join(folder, 'Uninstall unrelated.exe'));
  assert.equal(isNsisInstall(paths), false);
  await fs.writeFile(path.join(folder, 'Uninstall DouyinBarrageMini.exe'), '');
  assert.equal(isNsisInstall({ ...paths, packaged: false }), false);
  assert.equal(isNsisInstall(paths), true);
});

test('startup checks once after eight seconds and failures are silent unless requested manually', async (t) => {
  const { client, updater, log } = fixture(t, { currentVersion: '0.1.0' });
  t.mock.method(global, 'setTimeout', (callback, interval) => ({ callback, interval, unref() {} }));
  t.mock.method(global, 'clearTimeout', () => {});
  assert.equal(client.allowPrerelease, false);
  client.checkForUpdates.mock.mockImplementation(async () => { throw new Error('network unavailable'); });
  updater.schedule();
  assert.equal(updater.startupTimer.interval, 8000);
  assert.equal(client.checkForUpdates.mock.callCount(), 0);
  updater.startupTimer.callback();
  await updater.checkTask;
  assert.equal(updater.snapshot().notice, '');
  assert.match(log[0], /network unavailable/);
  await updater.check(true);
  assert.match(updater.snapshot().notice, /检查更新失败/);
  client.checkForUpdates.mock.mockImplementation(async () => ({ isUpdateAvailable: false }));
  await updater.check(true);
  assert.equal(updater.snapshot().notice, '当前已是最新版');
});

test('NSIS updates check, download, and install only once and wait for backend and renderer closure', async (t) => {
  const { client, events, lifecycle, updater } = fixture(t);
  assert.equal(client.autoDownload, false);
  assert.equal(client.autoInstallOnAppQuit, false);
  assert.equal(client.autoRunAppAfterInstall, true);
  assert.equal(client.allowPrerelease, true);
  assert.equal(client.allowDowngrade, false);
  assert.equal(client.channel, undefined);
  assert.equal(client.feed, undefined);

  const version = deferred();
  client.checkForUpdates.mock.mockImplementation(() => version.promise);
  const check = updater.check();
  assert.equal(updater.check(true), check);
  assert.equal(client.checkForUpdates.mock.callCount(), 1);
  version.resolve({ isUpdateAvailable: true, updateInfo: { version: '0.1.0-beta.4' } });
  await check;
  assert.equal(updater.snapshot().phase, 'available');
  assert.equal(client.downloadUpdate.mock.callCount(), 0);

  const download = deferred();
  client.downloadUpdate.mock.mockImplementation(() => download.promise);
  const downloading = updater.activate();
  await updater.activate();
  assert.equal(client.downloadUpdate.mock.callCount(), 1);
  client.emit('download-progress', { percent: 45.9 });
  assert.equal(updater.snapshot().percent, 45);
  assert.equal(updater.snapshot().phase, 'downloading');
  download.resolve(['setup.exe']);
  await downloading;
  assert.equal(updater.snapshot().phase, 'ready');

  const backend = deferred();
  const desktop = deferred();
  lifecycle.stopBackend = async () => {
    await backend.promise;
    events.push('backend stopped');
    return true;
  };
  lifecycle.closeDesktop = async () => {
    events.push('closing views and tray');
    await desktop.promise;
    events.push('views and tray closed');
  };
  const installing = updater.activate();
  await updater.activate();
  assert.deepEqual(events, ['quitting']);
  backend.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['quitting', 'backend stopped', 'closing views and tray']);
  assert.equal(client.quitAndInstall.mock.callCount(), 0);
  desktop.resolve();
  await installing;
  assert.deepEqual(events, [
    'quitting', 'backend stopped', 'closing views and tray', 'views and tray closed', ['install', false, true],
  ]);
});

test('download errors allow retry and a backend still holding locks blocks installation', async (t) => {
  const { client, events, lifecycle, updater } = fixture(t);
  await updater.check();
  client.downloadUpdate.mock.mockImplementationOnce(async () => { throw new Error('bad checksum'); });
  await updater.activate();
  assert.equal(updater.snapshot().phase, 'available');
  assert.match(updater.snapshot().notice, /下载更新失败/);
  await updater.activate();
  assert.equal(updater.snapshot().phase, 'ready');
  lifecycle.stopBackend = async () => false;
  await updater.activate();
  assert.deepEqual(events, ['quitting', 'quit canceled']);
  assert.match(updater.snapshot().notice, /无法安全关闭后端/);
  assert.equal(client.quitAndInstall.mock.callCount(), 0);
});

test('portable builds use the same feed and only open the matching GitHub release', async (t) => {
  const { client, events, updater } = fixture(t, { installed: false });
  assert.deepEqual(client.feed, require('../package.json').build.publish);
  assert.equal(client.autoDownload, false);
  assert.equal(client.autoInstallOnAppQuit, false);
  await updater.check();
  assert.equal(updater.snapshot().installed, false);
  await updater.activate();
  assert.deepEqual(events, ['https://github.com/muli00/douyin-barrage-mini/releases/tag/v0.1.0-beta.4']);
  assert.equal(client.downloadUpdate.mock.callCount(), 0);
  assert.equal(client.quitAndInstall.mock.callCount(), 0);
});
