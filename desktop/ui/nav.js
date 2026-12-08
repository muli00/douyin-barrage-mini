'use strict';

const api = window.desktopNavigation;
const buttons = Object.fromEntries(Array.from(document.querySelectorAll('[data-action]'),
  (button) => [button.dataset.action, button]));
const errorLabel = document.getElementById('nav-error');
const productStatus = document.getElementById('product-status');
let updateNotice;

function render(state) {
  buttons.director.setAttribute('aria-pressed', state.tab === 'director');
  buttons.live.setAttribute('aria-pressed', state.tab === 'live');
  buttons.product.setAttribute('aria-pressed', state.tab === 'product');
  buttons.split.setAttribute('aria-checked', state.split);
  buttons.mute.setAttribute('aria-pressed', state.muted);
  buttons.mute.textContent = state.muted ? '🔇 直播间已静音' : '🔊 直播间有声';
  buttons.external.disabled = !state.liveAvailable;
  buttons['read-product'].hidden = !state.productVisible;
  buttons['read-product'].disabled = state.productBusy;
  const status = state.productVisible ? state.productStatus : '';
  if (productStatus.textContent !== status) productStatus.textContent = status;
  productStatus.hidden = !status;

  if (state.update) renderUpdate(state.update);
}

function renderUpdate(update) {
  if (!buttons.update) {
    const template = document.getElementById('update-controls');
    const controls = template.content.cloneNode(true);
    buttons.update = controls.querySelector('button');
    updateNotice = controls.querySelector('p');
    buttons.update.addEventListener('click', () => act('update'));
    template.after(controls);
  }

  const updateButton = buttons.update;
  const labels = {
    available: update.installed ? `⬇️ 更新 v${update.version}` : `↗ 新版本 v${update.version}`,
    downloading: `⬇️ 下载中 ${update.percent}%`,
    ready: '🔄 重启并更新',
    installing: '🔄 正在退出并更新…',
  };
  const updateLabel = labels[update.phase] || '';
  updateButton.hidden = !updateLabel;
  updateButton.disabled = ['downloading', 'installing'].includes(update.phase);
  if (updateButton.textContent !== updateLabel) updateButton.textContent = updateLabel;
  const notice = update.notice;
  updateNotice.hidden = !notice;
  if (updateNotice.textContent !== notice) updateNotice.textContent = notice;
}

function showError(error) {
  errorLabel.hidden = false;
  errorLabel.textContent = error.message;
}

function act(action) {
  errorLabel.hidden = true;
  api.act(action).then(render).catch(showError);
}

api.onState(render);
api.getState().then(render).catch(showError);
for (const [action, button] of Object.entries(buttons)) {
  button.addEventListener('click', () => act(action));
}
