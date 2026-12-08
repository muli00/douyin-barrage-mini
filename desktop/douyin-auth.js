'use strict';

const DOUYIN_LOGIN_URL = 'https://live.douyin.com/';
const DOUYIN_LOGIN_COOKIES = new Set([
  'sessionid',
  'sessionid_ss',
  'sid_tt',
  'uid_tt',
  'uid_tt_ss',
]);

function isDouyinDomain(domain) {
  if (typeof domain !== 'string') return false;
  const host = domain.trim().toLowerCase().replace(/^\.+/, '');
  return host === 'douyin.com' || host.endsWith('.douyin.com');
}

function isLoginCookie(cookie, nowSeconds = Date.now() / 1000) {
  if (!cookie || !DOUYIN_LOGIN_COOKIES.has(cookie.name)) return false;
  if (!isDouyinDomain(cookie.domain)) return false;
  if (typeof cookie.value !== 'string' || !cookie.value.trim()) return false;
  if (Number.isFinite(cookie.expirationDate) && cookie.expirationDate <= nowSeconds) return false;
  return true;
}

function hasDouyinLoginCookie(cookies, nowSeconds = Date.now() / 1000) {
  return Array.isArray(cookies) && cookies.some((cookie) => isLoginCookie(cookie, nowSeconds));
}

class DouyinAuthMonitor {
  constructor(cookieStore, { onChange = () => {}, now = () => Date.now() / 1000 } = {}) {
    this.cookieStore = cookieStore;
    this.onChange = onChange;
    this.now = now;
    this.loggedIn = false;
    this.initialized = false;
    this.refreshQueue = Promise.resolve();
    this.handleCookieChanged = (_event, cookie) => {
      if (!cookie || !DOUYIN_LOGIN_COOKIES.has(cookie.name) || !isDouyinDomain(cookie.domain)) return;
      void this.refresh().catch((error) => console.error('[抖音登录检测]', error.message));
    };
    this.cookieStore?.on?.('changed', this.handleCookieChanged);
  }

  refresh() {
    const task = this.refreshQueue.then(async () => {
      const cookies = await this.cookieStore.get({});
      const next = hasDouyinLoginCookie(cookies, this.now());
      const previous = this.loggedIn;
      const first = !this.initialized;
      this.loggedIn = next;
      this.initialized = true;
      if (first || next !== previous) {
        this.onChange({ loggedIn: next, previous, initial: first });
      }
      return next;
    });
    this.refreshQueue = task.catch(() => {});
    return task;
  }

  async clearSession(browserSession) {
    if (browserSession?.clearStorageData) {
      await browserSession.clearStorageData({ storages: ['cookies', 'localstorage'] });
    }
    return this.refresh();
  }

  stop() {
    this.cookieStore?.removeListener?.('changed', this.handleCookieChanged);
  }
}

module.exports = {
  DOUYIN_LOGIN_URL,
  DOUYIN_LOGIN_COOKIES,
  isDouyinDomain,
  isLoginCookie,
  hasDouyinLoginCookie,
  DouyinAuthMonitor,
};
