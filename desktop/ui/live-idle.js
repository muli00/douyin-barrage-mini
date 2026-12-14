'use strict';

const api = window.douyinLiveIdle;
const authBadge = document.getElementById('auth-badge');
const authDesc = document.getElementById('auth-desc');
const openLoginBtn = document.getElementById('open-login-btn');
const switchAccountBtn = document.getElementById('switch-account-btn');
const openDirectorBtn = document.getElementById('open-director-btn');
const idleError = document.getElementById('idle-error');

function render(state) {
  document.title = state.name + '直播间';
  for (const label of document.querySelectorAll('[data-name]')) label.textContent = state.name;
  document.getElementById('link-example').textContent = state.platform === 'kuaishou'
    ? 'https://live.kuaishou.com/u/快手号' : 'https://live.douyin.com/房间号';
  const loggedIn = Boolean(state?.loggedIn);
  authBadge.textContent = loggedIn ? '已登录' : '待登录';
  authBadge.className = loggedIn ? 'step-badge ready' : 'step-badge pending';
  authDesc.textContent = loggedIn
    ? `已记住本机${state.name}登录态。现在可以回到导播台粘贴直播间链接并连接。`
    : '建议使用助播小号扫码登录，避免弹幕抓取受限或公屏无法自动打字。';
  openLoginBtn.hidden = loggedIn;
  switchAccountBtn.hidden = !loggedIn;
}

function showError(error) {
  idleError.hidden = false;
  idleError.textContent = error?.message || String(error);
}

async function run(action) {
  idleError.hidden = true;
  openLoginBtn.disabled = true;
  switchAccountBtn.disabled = true;
  try {
    await action();
  } catch (error) {
    showError(error);
  } finally {
    openLoginBtn.disabled = false;
    switchAccountBtn.disabled = false;
  }
}

if (api) {
  api.onTheme((theme) => { document.documentElement.dataset.theme = theme; });
  api.onState(render);
  api.getState().then(render).catch(showError);
  openLoginBtn.addEventListener('click', () => run(() => api.openLogin()));
  switchAccountBtn.addEventListener('click', () => run(() => api.switchAccount()));
  openDirectorBtn.addEventListener('click', () => run(() => api.openDirector()));
}
