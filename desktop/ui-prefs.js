'use strict';

const fs = require('node:fs');
const path = require('node:path');

function readTheme(dataDir) {
  try {
    const prefs = JSON.parse(fs.readFileSync(path.join(dataDir, 'ui-prefs.json'), 'utf8'));
    return prefs?.theme === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

function writeTheme(dataDir, theme) {
  if (theme !== 'dark' && theme !== 'light') return false;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'ui-prefs.json'), JSON.stringify({ theme }) + '\n');
    return true;
  } catch (error) {
    console.warn('[桌面偏好] 保存主题失败', error.message);
    return false;
  }
}

module.exports = { readTheme, writeTheme };
