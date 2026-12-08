'use strict';

const fs = require('node:fs');
const path = require('node:path');

const GITHUB_FEED = { provider: 'github', owner: 'muli00', repo: 'douyin-barrage-mini', channel: 'latest' };
const STARTUP_DELAY = 8000;
const NOTICE_DURATION = 5000;

function isNsisInstall({ packaged, executable, resources }) {
  if (!packaged) return false;
  try {
    if (!fs.statSync(path.join(resources, 'app-update.yml')).isFile()) return false;
    return fs.readdirSync(path.dirname(executable), { withFileTypes: true })
      .some((entry) => entry.isFile() && /^Uninstall .+\.exe$/i.test(entry.name));
  } catch {
    return false;
  }
}

function createUpdateLogger(logPath) {
  function write(level, message) {
    fs.appendFile(logPath, '[' + new Date().toISOString() + '] [更新/' + level + '] ' +
      String(message) + '\n', (error) => {
      if (error) console.error('[更新日志]', error.message);
    });
  }
  return Object.fromEntries(['info', 'warn', 'error', 'debug'].map((level) =>
    [level, (message) => write(level, message)]));
}

class WindowsUpdater {
  constructor({ client, installed, currentVersion, logger, onChange, lifecycle, openExternal }) {
    this.client = client;
    this.installed = installed;
    this.logger = logger;
    this.onChange = onChange;
    this.lifecycle = lifecycle;
    this.openExternal = openExternal;
    this.state = { phase: 'idle', version: '', percent: 0, notice: '', installed };
    client.logger = logger;
    client.autoDownload = false;
    client.autoInstallOnAppQuit = false;
    client.autoRunAppAfterInstall = true;
    client.allowPrerelease = currentVersion.includes('-');
    client.allowDowngrade = false;
    client.disableWebInstaller = true;

    // Leave client.channel unset. GitHub uses the installed beta version to select
    // beta and stable tags, and uses the packaged feed's channel for stable metadata.
    if (!installed) client.setFeedURL(GITHUB_FEED);

    client.on('download-progress', ({ percent }) => {
      if (this.state.phase !== 'downloading' || !Number.isFinite(percent)) return;
      this.setState({ percent: Math.max(0, Math.min(100, Math.floor(percent))) });
    });
    client.on('error', (error) => {
      logger.error(error.stack || error.message);
      if (this.installerStarted) lifecycle.quitAfterInstallError();
    });
  }

  snapshot() {
    return { ...this.state };
  }

  setState(change) {
    Object.assign(this.state, change);
    if (!this.stopped) this.onChange();
  }

  showNotice(notice, temporary = true) {
    clearTimeout(this.noticeTimer);
    this.setState({ notice });
    if (notice && temporary) {
      this.noticeTimer = setTimeout(() => this.setState({ notice: '' }), NOTICE_DURATION);
      this.noticeTimer.unref();
    }
  }

  schedule() {
    this.startupTimer = setTimeout(() => { void this.check(); }, STARTUP_DELAY);
    this.startupTimer.unref();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.startupTimer);
    clearTimeout(this.noticeTimer);
  }

  check(manual = false) {
    if (this.stopped || !['idle', 'available'].includes(this.state.phase)) return;
    this.manualCheck = Boolean(this.checkTask && this.manualCheck) || manual;
    if (manual) this.showNotice('正在检查更新…', false);
    if (this.checkTask) return this.checkTask;
    clearTimeout(this.startupTimer);
    this.checkTask = this.runCheck().finally(() => { this.checkTask = null; });
    return this.checkTask;
  }

  async runCheck() {
    try {
      const result = await this.client.checkForUpdates();
      if (this.stopped) return;
      if (result?.isUpdateAvailable) {
        const { version, tag } = result.updateInfo;
        this.releaseTag = tag === version ? tag : 'v' + version;
        this.setState({ phase: 'available', version, percent: 0 });
        this.showNotice('');
      } else {
        this.setState({ phase: 'idle', version: '', percent: 0 });
        if (this.manualCheck) this.showNotice('当前已是最新版');
      }
    } catch (error) {
      this.logger.warn('检查更新失败：' + error.message);
      if (this.manualCheck && !this.stopped) this.showNotice('检查更新失败，请稍后重试');
    }
  }

  async activate() {
    if (this.stopped || this.checkTask) return;
    if (this.state.phase === 'ready') return this.install();
    if (this.state.phase !== 'available') return;
    if (!this.installed) {
      const { owner, repo } = GITHUB_FEED;
      try {
        await this.openExternal('https://github.com/' + owner + '/' + repo +
          '/releases/tag/' + encodeURIComponent(this.releaseTag));
      } catch (error) {
        this.logger.warn('打开发布页面失败：' + error.message);
        this.showNotice('无法打开下载页面，请稍后重试');
      }
      return;
    }

    this.showNotice('');
    this.setState({ phase: 'downloading', percent: 0 });
    try {
      await this.client.downloadUpdate();
      if (!this.stopped) this.setState({ phase: 'ready', percent: 100 });
    } catch (error) {
      this.logger.warn('下载更新失败：' + error.message);
      if (!this.stopped) {
        this.setState({ phase: 'available', percent: 0 });
        this.showNotice('下载更新失败，可点击重试');
      }
    }
  }

  async install() {
    this.setState({ phase: 'installing' });
    const { lifecycle } = this;
    try {
      lifecycle.beginQuit();
      try {
        if (!await lifecycle.stopBackend()) throw new Error('后端仍未完全退出');
      } catch (error) {
        lifecycle.cancelQuit();
        throw error;
      }
    } catch (error) {
      this.logger.error('更新前停止后端失败：' + error.message);
      this.setState({ phase: 'ready' });
      this.showNotice('无法安全关闭后端，请彻底退出应用后重试');
      return;
    }

    try {
      await lifecycle.closeDesktop();
      this.installerStarted = true;
      this.client.quitAndInstall(false, true);
    } catch (error) {
      this.logger.error('启动更新安装失败：' + error.message);
      lifecycle.quitAfterInstallError();
    }
  }
}

function createWindowsUpdater({ app, lifecycle, logPath, onChange, openExternal }) {
  if (process.platform !== 'win32' || !app.isPackaged) return null;
  const { autoUpdater } = require('electron-updater');
  return new WindowsUpdater({
    client: autoUpdater,
    installed: isNsisInstall({
      packaged: app.isPackaged, executable: app.getPath('exe'), resources: process.resourcesPath,
    }),
    currentVersion: app.getVersion(),
    logger: createUpdateLogger(logPath),
    lifecycle,
    onChange,
    openExternal,
  });
}

module.exports = { createWindowsUpdater, isNsisInstall, WindowsUpdater };
