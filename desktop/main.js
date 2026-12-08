'use strict';

const { app, BrowserWindow, ipcMain, Menu, nativeImage, session, shell, Tray, WebContentsView } = require('electron');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');
const { Backend } = require('./backend');
const { LiveBrowser, liveUrl, restrictNavigation, withDeadline } = require('./live-browser');

const ui = (file) => path.join(__dirname, 'ui', file);
const asset = (file) => path.join(__dirname, 'assets', file);
const NAV_URL = pathToFileURL(ui('nav.html')).href;
const STATUS_URL = pathToFileURL(ui('status.html')).href;
const NAV_HEIGHT = 58;
const prefs = { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false };

app.setName('DouyinBarrageMini');
if (process.platform === 'win32') app.setAppUserModelId('com.muli00.douyinbarragemini');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let mainWindow;
let directorView;
let liveView;
let live;
let tray;
let backend;
let dataDir;
let directorUrl;
let quitting = false;
let tab = 'director';
let split = false;
let muted = true;
let capturingLive = false;
let trayCapture = false;
let startupError = '';

function snapshot() {
  return { tab, split, muted, liveAvailable: Boolean(live?.currentUrl), startupError };
}

function broadcastNavigation() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('navigation:state', snapshot());
  }
}

function layout() {
  const [width, height] = mainWindow.getContentSize();
  const showDirector = split || tab === 'director';
  const showLive = split || tab === 'live';
  const divider = Math.floor(width / 2);
  const bodyHeight = Math.max(0, height - NAV_HEIGHT);
  const revealCaptureEdge = capturingLive && !showLive;
  directorView.setVisible(showDirector);
  if (revealCaptureEdge) mainWindow.contentView.addChildView(directorView);
  liveView.setVisible(showLive || capturingLive);
  const directorWidth = split ? divider : width - (revealCaptureEdge ? 2 : 0);
  directorView.setBounds({ x: 0, y: NAV_HEIGHT, width: directorWidth, height: bodyHeight });
  liveView.setBounds({
    x: split ? divider + 1 : 0, y: NAV_HEIGHT,
    width: split ? Math.max(0, width - divider - 1) : width, height: bodyHeight,
  });
  broadcastNavigation();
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
  if (!mainWindow || mainWindow.isDestroyed()) return;
  finishTrayCapture(true);
  if (section) {
    tab = section;
    layout();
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

function registerIpc() {
  ipcMain.handle('navigation:get', (event) => {
    if (!allowedFrame(event, mainWindow.webContents, NAV_URL)) throw new Error('请求来源无效');
    return snapshot();
  });
  ipcMain.handle('navigation:act', async (event, action) => {
    if (!allowedFrame(event, mainWindow.webContents, NAV_URL)) throw new Error('请求来源无效');
    switch (action) {
      case 'director':
      case 'live':
        showWindow(action);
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
      case 'data':
        await reveal(dataDir);
        break;
      default:
        throw new Error('未知导航操作');
    }
    return snapshot();
  });

  ipcMain.handle('director:data', (event) => {
    if (!directorUrl || !allowedFrame(event, directorView.webContents, directorUrl)) {
      throw new Error('请求来源无效');
    }
    return reveal(dataDir);
  });
  ipcMain.handle('director:status', (event) => {
    if (!allowedFrame(event, directorView.webContents, STATUS_URL)) throw new Error('请求来源无效');
    return startupError;
  });
  ipcMain.handle('director:log', (event) => {
    if (!allowedFrame(event, directorView.webContents, STATUS_URL)) throw new Error('请求来源无效');
    return reveal(backend.logPath);
  });
}

function chromeAgent(original) {
  return original.replace(/Chrome\/[\d.]+.*$/, `Chrome/${process.versions.chrome} Safari/537.36`);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440, height: 920, minWidth: 780, minHeight: 500, show: false,
    title: '抖音直播助播', backgroundColor: '#0b1120',
    icon: asset('icon.png'), autoHideMenuBar: true,
    webPreferences: { ...prefs, preload: path.join(__dirname, 'nav-preload.js') },
  });
  if (process.platform !== 'darwin') mainWindow.removeMenu();
  restrictNavigation(mainWindow.webContents, (url) => url === NAV_URL);

  directorView = new WebContentsView({
    webPreferences: { ...prefs, preload: path.join(__dirname, 'director-preload.js') },
  });
  restrictNavigation(directorView.webContents, (url) => url === STATUS_URL || url === directorUrl);
  directorView.setBackgroundColor('#0b1120');

  const liveSession = session.fromPartition('persist:douyin');
  liveSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  liveSession.setPermissionCheckHandler(() => false);
  liveSession.on('will-download', (event) => event.preventDefault());
  liveView = new WebContentsView({
    webPreferences: { ...prefs, partition: 'persist:douyin', preload: path.join(__dirname, 'live-preload.js') },
  });
  liveView.setBackgroundColor('#151f32');
  live = new LiveBrowser(liveView.webContents, {
    userAgent: chromeAgent(liveSession.getUserAgent()), dataDir, idlePage: ui('live-idle.html'),
    sendEvent: (message) => backend?.send(message), roomChanged: broadcastNavigation,
    capturePage: captureLivePage,
  });

  mainWindow.contentView.addChildView(directorView);
  mainWindow.contentView.addChildView(liveView);
  mainWindow.on('resize', layout);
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
}

function createTray() {
  const name = process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png';
  const icon = nativeImage.createFromPath(asset(name));
  if (process.platform === 'darwin') icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip('抖音直播助播');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示主窗口', click: () => showWindow() },
    { label: '切换到直播间', click: () => showWindow('live') },
    { label: '打开数据目录', click: () => { void reveal(dataDir).catch(console.error); } },
    { type: 'separator' },
    { label: '彻底退出', click: () => app.quit() },
  ]));
  tray.on('double-click', () => showWindow());
}

function dispatch(command) {
  switch (command.command) {
    case 'room_connect': return live.connect(command);
    case 'room_disconnect': return live.disconnect(command.session_id);
    case 'send_chat': return live.sendChat(command);
    case 'extract_product': return live.extractProduct(command.url);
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

async function start() {
  dataDir = app.getPath('userData');
  createWindow();
  createTray();
  backend = new Backend(dataDir, dispatch,
    () => { void live.disconnect().catch(console.error); }, showBackendError);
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
    void (async () => {
      try {
        await backend?.stop();
      } finally {
        live?.close();
        for (const view of [directorView, liveView]) {
          if (view && !view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false });
        }
        tray?.destroy();
        mainWindow?.destroy();
        app.quit();
      }
    })();
  });
  void app.whenReady().then(start).catch((error) => {
    console.error(error);
    app.quit();
  });
}
