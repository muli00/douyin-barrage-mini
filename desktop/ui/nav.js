'use strict';

const api = window.desktopNavigation;
const buttons = Object.fromEntries(Array.from(document.querySelectorAll('[data-action]'),
  (button) => [button.dataset.action, button]));
const errorLabel = document.getElementById('nav-error');
const productStatus = document.getElementById('product-status');
const liveStatus = document.getElementById('live-status');
const divider = document.getElementById('split-divider');
let updateNotice;
let splitState;
let keyboardRatio;
let drag;

api.onTheme((theme) => {
  document.documentElement.dataset.theme = theme;
  buttons.theme.title = theme === 'light' ? '切换至深色主题' : '切换至浅色主题';
});

function render(state) {
  buttons.director.setAttribute('aria-pressed', state.tab === 'director');
  for (const key of ['douyin', 'kuaishou']) {
    buttons[key].hidden = !state.liveTabs.includes(key);
    buttons[key].setAttribute('aria-pressed', state.tab === key);
  }
  buttons.product.setAttribute('aria-pressed', state.tab === 'product');
  buttons.split.setAttribute('aria-checked', state.split);
  buttons.mute.setAttribute('aria-pressed', state.muted);
  buttons.mute.querySelector('span').textContent = state.muted ? '直播间已静音' : '直播间有声';
  buttons.external.disabled = !state.liveAvailable;
  const { loggedIn, name } = state;
  buttons.external.title = `外部打开${name}直播间`;
  buttons.mute.title = name + (state.muted ? '直播间已静音，点击恢复声音' : '直播间有声，点击静音');
  buttons.login.querySelector('span').textContent = loggedIn ? `${name}已登录` : `登录${name}`;
  buttons.login.dataset.auth = loggedIn ? 'in' : 'out';
  buttons.login.title = loggedIn
    ? `已记住本机${name}登录态，点击查看直播间，系统设置或托盘中可切换账号`
    : `点击打开${name}扫码登录（建议用助播小号）`;
  buttons['read-product'].hidden = !state.productVisible;
  buttons['read-product'].disabled = state.productBusy;
  const status = state.productVisible ? state.productStatus : '';
  if (productStatus.textContent !== status) productStatus.textContent = status;
  productStatus.hidden = !status;
  const liveMessage = status ? '' : (state.liveStatus || '');
  if (liveStatus.textContent !== liveMessage) liveStatus.textContent = liveMessage;
  liveStatus.dataset.tone = state.liveStatusTone || 'info';
  liveStatus.hidden = !liveMessage;

  renderDivider(state);
  if (state.update) renderUpdate(state.update);
}

function renderDivider(state) {
  splitState = state;
  keyboardRatio = state.splitRatio;
  divider.hidden = !state.split || state.dividerWidth === 0;
  if (divider.hidden) {
    if (drag) finishDrag();
    return;
  }
  divider.style.left = state.dividerX + 'px';
  divider.style.width = state.dividerWidth + 'px';
  divider.setAttribute('aria-valuemin', Math.round(state.splitMinRatio * 100));
  divider.setAttribute('aria-valuemax', Math.round(state.splitMaxRatio * 100));
  divider.setAttribute('aria-valuenow', Math.round(state.splitRatio * 100));
}

function sendDragRatio() {
  const panelWidth = splitState.directorWidth + splitState.sideWidth;
  if (panelWidth > 0) api.setSplitRatio((drag.lastX - drag.offsetX) / panelWidth);
}

function finishDrag(event) {
  if (!drag || (event && event.pointerId !== drag.id)) return;
  const { id, frame, lastX } = drag;
  cancelAnimationFrame(frame);
  if (event?.type === 'pointerup' && event.clientX !== lastX) {
    drag.lastX = event.clientX;
    sendDragRatio();
  } else if (event && frame) {
    sendDragRatio();
  }
  drag = undefined;
  divider.classList.remove('dragging');
  if (divider.hasPointerCapture(id)) divider.releasePointerCapture(id);
}

divider.addEventListener('pointerdown', (event) => {
  if (drag || event.button !== 0) return;
  divider.setPointerCapture(event.pointerId);
  drag = {
    id: event.pointerId, lastX: event.clientX,
    offsetX: event.clientX - divider.getBoundingClientRect().left, frame: 0,
  };
  divider.classList.add('dragging');
});
divider.addEventListener('pointermove', (event) => {
  if (event.pointerId !== drag?.id || event.clientX === drag.lastX) return;
  drag.lastX = event.clientX;
  if (drag.frame) return;
  drag.frame = requestAnimationFrame(() => {
    drag.frame = 0;
    sendDragRatio();
  });
});
for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  divider.addEventListener(event, finishDrag);
}
divider.addEventListener('dblclick', () => api.setSplitRatio(0.5));
divider.addEventListener('keydown', (event) => {
  const step = { ArrowLeft: -0.02, ArrowRight: 0.02 }[event.key];
  if (event.key !== 'Home' && !step) return;
  event.preventDefault();
  if (event.key === 'Home') {
    keyboardRatio = 0.5;
  } else {
    keyboardRatio = Math.min(splitState.splitMaxRatio, Math.max(splitState.splitMinRatio, keyboardRatio + step));
  }
  api.setSplitRatio(keyboardRatio);
});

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
    available: update.installed ? `更新 v${update.version}` : `新版本 v${update.version}`,
    downloading: `下载中 ${update.percent}%`,
    ready: '重启并更新',
    installing: '正在退出并更新…',
  };
  const updateLabel = labels[update.phase] || '';
  updateButton.hidden = !updateLabel;
  updateButton.disabled = ['downloading', 'installing'].includes(update.phase);
  const label = updateButton.querySelector('span');
  if (label.textContent !== updateLabel) label.textContent = updateLabel;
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
