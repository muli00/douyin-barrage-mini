'use strict';

const DOUYIN_LOGIN_URL = 'https://live.douyin.com/';
const DOUYIN_LOGIN_COOKIES = new Set([
  'sessionid',
  'sessionid_ss',
  'sid_tt',
  'uid_tt',
  'uid_tt_ss',
]);

const platforms = {
  douyin: { name: '抖音', partition: 'persist:douyin', login: DOUYIN_LOGIN_URL, cookies: DOUYIN_LOGIN_COOKIES },
  kuaishou: {
    name: '快手', partition: 'persist:kuaishou', login: 'https://live.kuaishou.com/',
    cookies: new Set(['userId', 'kuaishou.live.web_st', 'kuaishou.live.web_ph']),
  },
};

function isPlatformDomain(domain, platform) {
  if (typeof domain !== 'string') return false;
  const host = domain.trim().toLowerCase().replace(/^\.+/, '');
  return host === `${platform}.com` || host.endsWith(`.${platform}.com`);
}

function isAuthCookie(cookie, platform) {
  return platforms[platform]?.cookies?.has(cookie?.name) && isPlatformDomain(cookie.domain, platform);
}

function isLoginCookie(cookie, nowSeconds = Date.now() / 1000, platform = 'douyin') {
  if (!isAuthCookie(cookie, platform)) return false;
  if (typeof cookie.value !== 'string' || !cookie.value.trim()) return false;
  if (cookie.name === 'userId' && cookie.value === '0') return false;
  return !Number.isFinite(cookie.expirationDate) || cookie.expirationDate > nowSeconds;
}

function hasLoginCookie(cookies, nowSeconds, platform = 'douyin') {
  return Array.isArray(cookies) && cookies.some((cookie) => isLoginCookie(cookie, nowSeconds, platform));
}

class AuthMonitor {
  constructor(cookieStore, { platform = 'douyin', onChange = () => {}, now = () => Date.now() / 1000 } = {}) {
    this.platform = platform;
    this.cookieStore = cookieStore;
    this.onChange = onChange;
    this.now = now;
    this.loggedIn = false;
    this.initialized = false;
    this.refreshQueue = Promise.resolve();
    this.handleCookieChanged = (_event, cookie) => {
      if (!isAuthCookie(cookie, platform)) return;
      void this.refresh().catch((error) => console.error('[登录检测]', error.message));
    };
    this.cookieStore?.on?.('changed', this.handleCookieChanged);
  }

  refresh() {
    const task = this.refreshQueue.then(async () => {
      const cookies = await this.cookieStore.get({});
      const next = hasLoginCookie(cookies, this.now(), this.platform);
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
  platforms, AuthMonitor, hasLoginCookie,
  isDouyinDomain: (domain) => isPlatformDomain(domain, 'douyin'),
  isLoginCookie,
  hasDouyinLoginCookie: hasLoginCookie,
  DouyinAuthMonitor: AuthMonitor,
};
