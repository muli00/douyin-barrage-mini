'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const DEFAULT_SPLIT_RATIO = 0.5;
const MIN_SPLIT_RATIO = 0.2;
const MAX_SPLIT_RATIO = 0.8;
const MIN_PANEL_WIDTH = 320;
const DIVIDER_WIDTH = 8;

// Keep the director fixed in split view, and remap stale live tabs on mode changes.
function liveLayout(mode, selected, tab, sideTab, split) {
  const liveTabs = mode === 'dual' ? ['douyin', 'kuaishou'] : [selected];
  const allowed = (key) => key === 'product' || liveTabs.includes(key) ? key : selected;
  tab = tab === 'director' ? tab : allowed(tab);
  sideTab = allowed(sideTab);
  const visible = split ? sideTab : tab;
  const active = liveTabs.includes(visible) ? visible : selected;
  return { tab, sideTab, liveTabs, visible, active };
}

function splitLayout(width, split, ratio, revealCaptureEdge = false) {
  const visibleWidth = Math.max(0, width - (revealCaptureEdge ? 2 : 0));
  if (!split) {
    return {
      directorWidth: visibleWidth, sideX: 0, sideWidth: visibleWidth, dividerX: 0, dividerWidth: 0,
      splitRatio: ratio, splitMinRatio: MIN_SPLIT_RATIO, splitMaxRatio: MAX_SPLIT_RATIO,
    };
  }

  const dividerWidth = Math.min(visibleWidth, DIVIDER_WIDTH);
  const panelWidth = visibleWidth - dividerWidth;
  const splitMinRatio = Math.min(0.5, Math.max(MIN_SPLIT_RATIO, MIN_PANEL_WIDTH / panelWidth));
  const splitMaxRatio = Math.min(MAX_SPLIT_RATIO, 1 - splitMinRatio);
  const splitRatio = Math.min(splitMaxRatio, Math.max(splitMinRatio, ratio));
  const directorWidth = Math.round(panelWidth * splitRatio);
  return {
    directorWidth, sideX: directorWidth + dividerWidth, sideWidth: panelWidth - directorWidth,
    dividerX: directorWidth, dividerWidth, splitRatio, splitMinRatio, splitMaxRatio,
  };
}

function validRatio(ratio) {
  return Number.isFinite(ratio) && ratio >= MIN_SPLIT_RATIO && ratio <= MAX_SPLIT_RATIO;
}

function readSplitRatio(dataDir) {
  try {
    const ratio = JSON.parse(fs.readFileSync(path.join(dataDir, 'desktop-prefs.json'), 'utf8'))?.splitRatio;
    if (validRatio(ratio)) return ratio;
  } catch {
    // Missing or invalid preferences use the default.
  }
  return DEFAULT_SPLIT_RATIO;
}

function writeSplitRatio(dataDir, ratio) {
  if (!validRatio(ratio)) return false;
  const destination = path.join(dataDir, 'desktop-prefs.json');
  const temporary = destination + '.' + randomUUID() + '.tmp';
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(temporary, JSON.stringify({ splitRatio: ratio }) + '\n', { flag: 'wx' });
    fs.renameSync(temporary, destination);
    return true;
  } catch (error) {
    console.warn('[桌面偏好] 保存分屏比例失败:', error.message);
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      // Leave the last saved preferences intact if the file system is unavailable.
    }
    return false;
  }
}

module.exports = { liveLayout, DEFAULT_SPLIT_RATIO, splitLayout, readSplitRatio, writeSplitRatio };
