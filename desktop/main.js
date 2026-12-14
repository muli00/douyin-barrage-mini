'use strict';

const { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, session, shell, Tray, WebContentsView } = require('electron');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');
const { Backend } = require('./backend');
const { attachContextMenu } = require('./context-menu');
const { DOUYIN_LOGIN_URL, DouyinAuthMonitor } = require('./douyin-auth');
const { LiveBrowser, liveUrl, restrictNavigation, webUrl, withDeadline } = require('./live-browser');
const { ProductBrowser } = require('./product-browser');
const { DEFAULT_SPLIT_RATIO, splitLayout, readSplitRatio, writeSplitRatio } = require('./split-layout');
const { readTheme, writeTheme } = require('./ui-prefs');

const ui = (file) => path.join(__dirname, 'ui', file);
const asset = (file) => path.join(__dirname, 'assets', file);
const NAV_URL = pathToFileURL(ui('nav.html')).href;
const STATUS_URL = pathToFileURL(ui('status.html')).href;
const LIVE_IDLE_URL = pathToFileURL(ui('live-idle.html')).href;
const NAV_HEIGHT = 58;
const prefs = { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false };
const PRODUCT_LOGIN_URL = 'https://login.taobao.com/';
const PRODUCT_GUIDANCE = '请扫码登录淘宝/电商平台或完成安全验证，看到商品详情后点「读取当前页写稿」。';

app.setName('DouyinBarrageMini');
if (process.platform === 'win32') app.setAppUserModelId('com.muli00.douyinbarragemini');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let mainWindow;
let directorView;
let liveView;
let productView;
let live;
let liveSession;
let douyinAuth;
let product;
let tray;
let backend;
let updater;
let dataDir;
let directorUrl;
let quitting = false;
let tab = 'director';
let sideTab = 'live';
let split = false;
let theme = 'dark';
let splitRatio = DEFAULT_SPLIT_RATIO;
let splitGeometry = splitLayout(0, false, splitRatio);
let splitSaveTimer;
let muted = true;
let capturingLive = false;
let trayCapture = false;
let startupError = '';
let douyinLoggedIn = false;
let liveStatus = '';
let liveStatusTone = 'info';
let liveStatusTimer;
let productBusy = false;
let productStatus = '';
let layoutTimer;

function snapshot() {
  return {
    tab, split, muted, liveAvailable: Boolean(live?.currentUrl), startupError,
    douyinLoggedIn, liveStatus, liveStatusTone,
    productVisible: tab === 'product' || (split && sideTab === 'product'),
    productBusy, productStatus,
    ...splitGeometry,
    ...(updater && { update: updater.snapshot() }),
  };
}

function setLiveStatus(message, { tone = 'info', autoClearMs = 0 } = {}) {
  clearTimeout(liveStatusTimer);
  liveStatusTimer = undefined;
  liveStatus = message || '';
  liveStatusTone = tone;
  broadcastNavigation();
  if (autoClearMs > 0 && liveStatus) {
    liveStatusTimer = setTimeout(() => {
      liveStatusTimer = undefined;
      liveStatus = '';
      broadcastNavigation();
    }, autoClearMs);
  }
}

function broadcastDouyinAuth() {
  broadcastNavigation();
  refreshTrayMenu();
  if (directorUrl && directorView && !directorView.webContents.isDestroyed() &&
      directorView.webContents.getURL() === directorUrl) {
    directorView.webContents.send('director:douyin-auth', { loggedIn: douyinLoggedIn });
  }
  if (liveView && !liveView.webContents.isDestroyed() &&
      liveView.webContents.getURL() === LIVE_IDLE_URL) {
    liveView.webContents.send('live-idle:state', { loggedIn: douyinLoggedIn });
  }
}

function handleDouyinAuthChange({ loggedIn, previous, initial }) {
  douyinLoggedIn = loggedIn;
  if (!initial && loggedIn && !previous) {
    if (live?.reloadIfConnected()) {
      setLiveStatus('抖音登录成功！已自动刷新直播间激活公屏发言框。', { tone: 'success', autoClearMs: 9000 });
    } else {
      setLiveStatus('抖音登录成功！已记住登录态，现在可回「导播台」连接直播间。', { tone: 'success', autoClearMs: 9000 });
    }
  } else if (!initial && !loggedIn && previous) {
    setLiveStatus('抖音登录态已退出，如需完整弹幕或公屏发言请重新扫码登录。', { tone: 'info', autoClearMs: 7000 });
  }
  broadcastDouyinAuth();
}

async function openDouyinLogin() {
  showWindow('live');
  const result = await live.openLogin(DOUYIN_LOGIN_URL);
  if (result.inRoom) {
    setLiveStatus('请点击直播间页面右上角「登录」用抖音 App 扫码（建议用助播小号），登录后将自动刷新。');
  } else {
    setLiveStatus('请在抖音页面右上角点击「登录」扫码（建议用助播小号），登录一次后永久记住。');
  }
  return { loggedIn: douyinLoggedIn };
}

async function switchDouyinAccount() {
  if (!douyinLoggedIn) {
    await openDouyinLogin();
    return { switched: false, loggedIn: douyinLoggedIn };
  }
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    buttons: ['取消', '清除并重新登录'],
    defaultId: 0,
    cancelId: 0,
    title: '切换抖音账号',
    message: '将清除当前保存的抖音登录状态并打开扫码页面，确认继续吗？',
  });
  if (response !== 1) return { switched: false, loggedIn: douyinLoggedIn };
  await douyinAuth.clearSession(liveSession);
  showWindow('live');
  if (!live.reloadIfConnected()) {
    await live.openLogin(DOUYIN_LOGIN_URL);
  }
  setLiveStatus('已清除原抖音登录态，请扫码登录新账号。');
  return { switched: true, loggedIn: douyinLoggedIn };
}

function broadcastNavigation() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('navigation:state', snapshot());
  }
}

function layout() {
  if (!mainWindow || mainWindow.isDestroyed() || quitting) return;
  const bounds = mainWindow.getContentBounds();
  const width = Math.max(0, Math.trunc(bounds.width));
  const height = Math.max(0, Math.trunc(bounds.height));
  const showDirector = split || tab === 'director';
  const showLive = split ? sideTab === 'live' : tab === 'live';
  const showProduct = split ? sideTab === 'product' : tab === 'product';
  const bodyHeight = Math.max(0, height - NAV_HEIGHT);
  const revealCaptureEdge = capturingLive && !showLive;
  splitGeometry = splitLayout(width, split, splitRatio, revealCaptureEdge);
  const { directorWidth, sideX, sideWidth } = splitGeometry;
  const sideBounds = { x: sideX, y: NAV_HEIGHT, width: sideWidth, height: bodyHeight };

  directorView.setVisible(showDirector);
  liveView.setVisible(showLive || capturingLive);
  productView.setVisible(showProduct);
  directorView.setBounds({ x: 0, y: NAV_HEIGHT, width: directorWidth, height: bodyHeight });
  productView.setBounds(sideBounds);
  // Paint the hidden live view under the right panel so it never covers the divider.
  liveView.setBounds(revealCaptureEdge ? { ...sideBounds, width: width - sideX } : sideBounds);

  const sideView = showProduct ? productView : liveView;
  const foreground = split
    ? (tab === 'director' ? [sideView, directorView] : [directorView, sideView])
    : [showDirector ? directorView : sideView];
  const root = mainWindow.contentView;
  if (root.children.slice(-foreground.length).some((view, index) => view !== foreground[index])) {
    for (const view of foreground) root.addChildView(view);
  }
  broadcastNavigation();
}

function scheduleLayout() {
  layout();
  clearTimeout(layoutTimer);
  layoutTimer = setTimeout(layout, 60);
}

function saveSplitRatio() {
  if (!splitSaveTimer) return;
  clearTimeout(splitSaveTimer);
  splitSaveTimer = undefined;
  writeSplitRatio(dataDir, splitRatio);
}

async function captureLivePage() {
  // Expose a narrow edge so Chromium paints the live compositor without covering the director.
  capturingLive = true;
  try {
    if (!mainWindow.isVisible()) {
      // A tray-hidden window has no compositor surface. Paint without taking focus or showing an entry.
      trayCapture = true;
      mainWindow.setOpacity(0);
      mainWindow.setSkipTaskbar(true);
      mainWindow.showInactive();
    }
    layout();
    for (const wait of [100, 300]) {
      await delay(wait);
      const image = await withDeadline(liveView.webContents.capturePage(), 2500, '直播间截图超时')
        .catch(() => null);
      if (image && !image.isEmpty()) return image.toPNG();
    }
    throw new Error('直播间未返回截图');
  } finally {
    capturingLive = false;
    if (!quitting) {
      finishTrayCapture(false);
      layout();
    }
  }
}

function finishTrayCapture(keepVisible) {
  if (!trayCapture) return;
  trayCapture = false;
  if (!keepVisible) mainWindow.hide();
  mainWindow.setSkipTaskbar(false);
  mainWindow.setOpacity(1);
}

function showWindow(section) {
  if (!mainWindow || mainWindow.isDestroyed() || (updater && quitting)) return;
  finishTrayCapture(true);
  if (section) {
    tab = section;
    if (section !== 'director') sideTab = section;
    scheduleLayout();
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

async function reveal(file) {
  const message = await shell.openPath(file);
  if (message) throw new Error(message);
}

function allowedFrame(event, contents, url) {
  return event.sender === contents && event.senderFrame === contents.mainFrame &&
    event.senderFrame.url === url;
}

async function withProductView(action) {
  if (productBusy) throw new Error('正在读取商品页，请稍后重试');
  productBusy = true;
  broadcastNavigation();
  try {
    return await action();
  } finally {
    productBusy = false;
    broadcastNavigation();
  }
}

function guideProduct(result) {
  if (result.reason === 'no_product_content') {
    productStatus = '未读到商品正文。请打开商品详情或展开规格/参数后点「读取当前页写稿」。';
  } else if (result.reason === 'page_unavailable') {
    productStatus = '商品页尚未加载完成。看到商品详情后点「读取当前页写稿」。';
  } else {
    productStatus = PRODUCT_GUIDANCE;
  }
}

async function extractProduct(value) {
  const url = webUrl(value);
  if (!url) throw new Error('商品链接必须为 HTTP 或 HTTPS 地址');
  return withProductView(async () => {
    const result = await product.extractProduct(url);
    if (result.needs_login) {
      guideProduct(result);
      showWindow('product');
    } else {
      productStatus = '';
    }
    return result;
  });
}

async function sendCurrentProduct() {
  if (!directorUrl || directorView.webContents.getURL() !== directorUrl) {
    throw new Error('导播台尚未就绪，请稍后重试');
  }
  await withProductView(async () => {
    const result = await product.readCurrent(3, { allowBodyFallback: true });
    if (result.needs_login) {
      guideProduct(result);
      return;
    }
    productStatus = '';
    showWindow('director');
    directorView.webContents.send('director:product-extracted', result);
  });
}

function themeBackground() {
  return theme === 'light' ? '#f4f6f9' : '#0c0f14';
}

function toggleTheme() {
  theme = theme === 'dark' ? 'light' : 'dark';
  nativeTheme.themeSource = theme;
  writeTheme(dataDir, theme);
  for (const view of [mainWindow, directorView, liveView, productView]) {
    view.setBackgroundColor(themeBackground());
  }
  // Send theme events only to our pages. The script-free product guide follows nativeTheme.
  mainWindow.webContents.send('ui:theme', theme);
  const director = directorView.webContents;
  if (director.getURL() === STATUS_URL || director.getURL() === directorUrl) {
    director.send('ui:theme', theme);
  }
  if (liveView.webContents.getURL() === LIVE_IDLE_URL) {
    liveView.webContents.send('ui:theme', theme);
  }
}

function registerIpc() {
  ipcMain.handle('navigation:get', (event) => {
    if (!allowedFrame(event, mainWindow.webContents, NAV_URL)) throw new Error('请求来源无效');
    return snapshot();
  });
  ipcMain.on('navigation:split-ratio', (event, ratio) => {
    if (quitting || !split || mainWindow.isDestroyed() ||
        !allowedFrame(event, mainWindow.webContents, NAV_URL) || !Number.isFinite(ratio)) return;
    const { splitMinRatio, splitMaxRatio } = splitGeometry;
    const next = Math.min(splitMaxRatio, Math.max(splitMinRatio, ratio));
    if (next === splitRatio) return;
    splitRatio = next;
    layout();
    clearTimeout(splitSaveTimer);
    splitSaveTimer = setTimeout(saveSplitRatio, 200);
  });
  ipcMain.handle('navigation:act', async (event, action) => {
    if (!allowedFrame(event, mainWindow.webContents, NAV_URL)) throw new Error('请求来源无效');
    switch (action) {
      case 'director':
      case 'live':
      case 'product':
        showWindow(action);
        break;
      case 'read-product':
        if (snapshot().productVisible) await sendCurrentProduct();
        break;
      case 'douyin-login':
        if (douyinLoggedIn) {
          showWindow('live');
        } else {
          await openDouyinLogin();
        }
        break;
      case 'theme':
        toggleTheme();
        break;
      case 'split':
        split = !split;
        layout();
        break;
      case 'mute':
        muted = !muted;
        liveView.webContents.setAudioMuted(muted);
        broadcastNavigation();
        break;
      case 'external': {
        const url = liveUrl(live.currentUrl);
        if (url) await shell.openExternal(url);
        break;
      }
      case 'update':
        if (!updater) throw new Error('更新功能不可用');
        await updater.activate();
        break;
      default:
        throw new Error('未知导航操作');
    }
    return snapshot();
  });

  ipcMain.handle('director:toggle-theme', (event) => {
    if (!directorUrl || !allowedFrame(event, directorView.webContents, directorUrl)) {
      throw new Error('请求来源无效');
    }
    toggleTheme();
  });
  ipcMain.handle('director:data', (event) => {
    if (!directorUrl || !allowedFrame(event, directorView.webContents, directorUrl)) {
      throw new Error('请求来源无效');
    }
    return reveal(dataDir);
  });
  ipcMain.handle('director:open-product', async (event, value) => {
    if (!directorUrl || !allowedFrame(event, directorView.webContents, directorUrl)) {
      throw new Error('请求来源无效');
    }
    const url = webUrl(value || PRODUCT_LOGIN_URL);
    if (!url) throw new Error('商品链接必须为 HTTP 或 HTTPS 地址');
    return withProductView(async () => {
      productStatus = value ? '打开商品详情后点「读取当前页写稿」。' : PRODUCT_GUIDANCE;
      showWindow('product');
      try {
        await product.load(url);
      } catch {
        guideProduct({ reason: 'page_unavailable' });
      }
    });
  });
  ipcMain.handle('director:status', (event) => {
    if (!allowedFrame(event, directorView.webContents, STATUS_URL)) throw new Error('请求来源无效');
    return startupError;
  });
  ipcMain.handle('director:log', (event) => {
    if (!allowedFrame(event, directorView.webContents, STATUS_URL)) throw new Error('请求来源无效');
    return reveal(backend.logPath);
  });
  ipcMain.handle('director:douyin-auth-state', (event) => {
    if (!directorUrl || !allowedFrame(event, directorView.webContents, directorUrl)) {
      throw new Error('请求来源无效');
    }
    return { loggedIn: douyinLoggedIn };
  });
  ipcMain.handle('director:douyin-login', async (event) => {
    if (!directorUrl || !allowedFrame(event, directorView.webContents, directorUrl)) {
      throw new Error('请求来源无效');
    }
    return openDouyinLogin();
  });
  ipcMain.handle('director:douyin-switch', async (event) => {
    if (!directorUrl || !allowedFrame(event, directorView.webContents, directorUrl)) {
      throw new Error('请求来源无效');
    }
    return switchDouyinAccount();
  });
  ipcMain.handle('live-idle:get', (event) => {
    if (!allowedFrame(event, liveView.webContents, LIVE_IDLE_URL)) throw new Error('请求来源无效');
    return { loggedIn: douyinLoggedIn };
  });
  ipcMain.handle('live-idle:login', async (event) => {
    if (!allowedFrame(event, liveView.webContents, LIVE_IDLE_URL)) throw new Error('请求来源无效');
    return openDouyinLogin();
  });
  ipcMain.handle('live-idle:switch', async (event) => {
    if (!allowedFrame(event, liveView.webContents, LIVE_IDLE_URL)) throw new Error('请求来源无效');
    return switchDouyinAccount();
  });
  ipcMain.handle('live-idle:director', (event) => {
    if (!allowedFrame(event, liveView.webContents, LIVE_IDLE_URL)) throw new Error('请求来源无效');
    showWindow('director');
    return { ok: true };
  });
}

function chromeAgent(original) {
  return original.replace(/Chrome\/[\d.]+.*$/, `Chrome/${process.versions.chrome} Safari/537.36`);
}

function browsingSession(partition) {
  const browserSession = session.fromPartition(partition);
  browserSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  browserSession.setPermissionCheckHandler(() => false);
  browserSession.on('will-download', (event) => event.preventDefault());
  return browserSession;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440, height: 920, minWidth: 780, minHeight: 500, show: false,
    title: '抖音直播助播', backgroundColor: themeBackground(),
    icon: asset('icon.png'), autoHideMenuBar: true,
    webPreferences: { ...prefs, preload: path.join(__dirname, 'nav-preload.js') },
  });
  if (process.platform !== 'darwin') mainWindow.removeMenu();
  restrictNavigation(mainWindow.webContents, (url) => url === NAV_URL);

  directorView = new WebContentsView({
    webPreferences: { ...prefs, preload: path.join(__dirname, 'director-preload.js') },
  });
  restrictNavigation(directorView.webContents, (url) => url === STATUS_URL || url === directorUrl);
  directorView.setBackgroundColor(themeBackground());

  liveSession = browsingSession('persist:douyin');
  douyinAuth = new DouyinAuthMonitor(liveSession.cookies, { onChange: handleDouyinAuthChange });
  liveView = new WebContentsView({
    webPreferences: { ...prefs, partition: 'persist:douyin', preload: path.join(__dirname, 'live-preload.js') },
  });
  liveView.setBackgroundColor(themeBackground());
  live = new LiveBrowser(liveView.webContents, {
    userAgent: chromeAgent(liveSession.getUserAgent()), dataDir, idlePage: ui('live-idle.html'),
    sendEvent: (message) => backend?.send(message), roomChanged: broadcastNavigation,
    capturePage: captureLivePage,
  });
  void douyinAuth.refresh().catch((error) => console.error('[抖音登录检测]', error.message));

  const productSession = browsingSession('persist:product');
  productView = new WebContentsView({
    webPreferences: { ...prefs, partition: 'persist:product', preload: path.join(__dirname, 'live-preload.js') },
  });
  productView.setBackgroundColor(themeBackground());
  product = new ProductBrowser(productView.webContents, chromeAgent(productSession.getUserAgent()));

  mainWindow.contentView.addChildView(directorView);
  mainWindow.contentView.addChildView(liveView);
  mainWindow.contentView.addChildView(productView);
  for (const view of [directorView, liveView, productView]) {
    attachContextMenu(view.webContents, Menu, () => mainWindow);
  }
  for (const event of ['resize', 'resized', 'maximize', 'unmaximize', 'restore', 'show',
    'enter-full-screen', 'leave-full-screen', 'moved']) {
    mainWindow.on(event, scheduleLayout);
  }
  mainWindow.on('closed', () => clearTimeout(layoutTimer));
  mainWindow.on('close', (event) => {
    if (!quitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.once('ready-to-show', () => showWindow());
  registerIpc();
  layout();
  void mainWindow.loadFile(ui('nav.html'));
  void directorView.webContents.loadFile(ui('status.html'));
  void liveView.webContents.loadFile(ui('live-idle.html'));
  void productView.webContents.loadFile(ui('product-idle.html'));
}

function refreshTrayMenu() {
  if (!tray || tray.isDestroyed()) return;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示主窗口', click: () => showWindow() },
    { label: '切换到直播间', click: () => showWindow('live') },
    {
      label: douyinLoggedIn ? '切换 / 退出抖音账号' : '登录抖音账号',
      click: () => {
        if (quitting) return;
        const action = douyinLoggedIn ? switchDouyinAccount() : openDouyinLogin();
        void action.catch(console.error);
      },
    },
    { label: '打开数据目录', click: () => { void reveal(dataDir).catch(console.error); } },
    ...(updater ? [{
      label: `检查更新（当前 v${app.getVersion()}）`,
      click: () => {
        if (quitting) return;
        showWindow();
        void updater.check(true);
      },
    }] : []),
    { type: 'separator' },
    { label: '彻底退出', click: () => app.quit() },
  ]));
}

function createTray() {
  const name = process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png';
  const icon = nativeImage.createFromPath(asset(name));
  if (process.platform === 'darwin') icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip('抖音直播助播');
  refreshTrayMenu();
  tray.on('double-click', () => showWindow());
}

function dispatch(command) {
  switch (command.command) {
    case 'room_connect': return live.connect(command);
    case 'room_disconnect': return live.disconnect(command.session_id);
    case 'send_chat': return live.sendChat(command);
    case 'extract_product': return extractProduct(command.url);
    default: throw new Error('未知的桌面桥接指令');
  }
}

function showBackendError(error) {
  if (quitting) return;
  startupError = error.message;
  void live.disconnect().catch(console.error);
  directorUrl = null;
  tab = 'director';
  layout();
  void directorView.webContents.loadFile(ui('status.html'));
}

function destroyDesktop() {
  clearTimeout(liveStatusTimer);
  saveSplitRatio();
  douyinAuth?.stop();
  live?.close();
  for (const view of [directorView, liveView, productView]) {
    if (view && !view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false });
  }
  tray?.destroy();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
}

async function closeForUpdate() {
  const closed = [directorView, liveView, productView]
    .map((view) => view?.webContents)
    .filter((contents) => contents && !contents.isDestroyed())
    .map((contents) => new Promise((resolve) => contents.once('destroyed', resolve)));
  destroyDesktop();
  await withDeadline(Promise.all(closed), 8000, '桌面视图仍未完全关闭');
}

async function start() {
  dataDir = app.getPath('userData');
  theme = readTheme(dataDir);
  nativeTheme.themeSource = theme;
  splitRatio = readSplitRatio(dataDir);
  createWindow();
  backend = new Backend(dataDir, dispatch,
    () => { void live.disconnect().catch(console.error); }, showBackendError);
  if (process.platform === 'win32' && app.isPackaged) {
    const { createWindowsUpdater } = require('./updater');
    updater = createWindowsUpdater({
      app, logPath: backend.logPath, onChange: broadcastNavigation,
      openExternal: (url) => shell.openExternal(url),
      lifecycle: {
        beginQuit: () => {
          if (quitting) throw new Error('应用正在退出');
          quitting = true;
        },
        stopBackend: () => backend.stop(),
        cancelQuit: () => { quitting = false; },
        closeDesktop: closeForUpdate,
        quitAfterInstallError: () => app.quit(),
      },
    });
  }
  createTray();
  updater?.schedule();
  try {
    directorUrl = `${await backend.start()}/`;
    if (!quitting) await directorView.webContents.loadURL(directorUrl);
  } catch (error) {
    showBackendError(error);
    await backend.stop();
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.on('activate', () => showWindow());
  app.on('window-all-closed', () => {});
  app.on('before-quit', (event) => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    updater?.stop();
    void (async () => {
      try {
        await backend?.stop();
      } finally {
        destroyDesktop();
        app.quit();
      }
    })();
  });
  void app.whenReady().then(start).catch((error) => {
    console.error(error);
    app.quit();
  });
}
