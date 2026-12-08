'use strict';

const api = window.desktopNavigation;
const buttons = Object.fromEntries(Array.from(document.querySelectorAll('[data-action]'),
  (button) => [button.dataset.action, button]));
const errorLabel = document.getElementById('nav-error');
const productStatus = document.getElementById('product-status');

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
}

function showError(error) {
  errorLabel.hidden = false;
  errorLabel.textContent = error.message;
}

api.onState(render);
api.getState().then(render).catch(showError);
for (const [action, button] of Object.entries(buttons)) {
  button.addEventListener('click', () => {
    errorLabel.hidden = true;
    api.act(action).then(render).catch(showError);
  });
}
