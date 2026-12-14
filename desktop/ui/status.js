'use strict';

const api = window.douyinDesktop;
const openLog = document.getElementById('open-log');
const logError = document.getElementById('log-error');

api.onTheme((theme) => { document.documentElement.dataset.theme = theme; });

function showFailure(message) {
  document.getElementById('status-title').textContent = '导播台启动失败';
  document.getElementById('status-message').textContent = message;
  document.getElementById('status-progress').hidden = true;
  openLog.hidden = false;
}

api.startupError().then((error) => {
  if (error) showFailure(error);
}).catch((error) => showFailure(error.message));
openLog.addEventListener('click', () => {
  api.openLog().catch((error) => {
    logError.hidden = false;
    logError.textContent = error.message;
  });
});
