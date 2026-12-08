'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { splitLayout, readSplitRatio, writeSplitRatio } = require('../split-layout');

test('split geometry keeps the divider flush with the views across widths and ratios', () => {
  for (const width of [0, 1, 500, 648, 779, 1025, 1440, 1920]) {
    for (const ratio of [0.2, 0.35, 0.5, 0.67, 0.8]) {
      for (const capture of [false, true]) {
        const bounds = splitLayout(width, true, ratio, capture);
        const { directorWidth, dividerX, dividerWidth, sideX, sideWidth } = bounds;
        const visibleWidth = Math.max(0, width - (capture ? 2 : 0));
        assert.equal(dividerX, directorWidth);
        assert.equal(sideX, dividerX + dividerWidth);
        assert.equal(sideX + sideWidth, visibleWidth);
        assert.equal(dividerWidth, Math.min(visibleWidth, 8));
        assert.ok(directorWidth >= 0 && sideWidth >= 0);
        if (visibleWidth >= 648) assert.ok(directorWidth >= 320 && sideWidth >= 320);
      }
    }
  }
});

test('layout restores the preferred ratio when the window grows and hides the unsplit gutter', () => {
  const preferred = 0.7;
  const compact = splitLayout(780, true, preferred);
  assert.equal(compact.sideWidth, 320);
  const expanded = splitLayout(1440, true, preferred);
  assert.equal(expanded.splitRatio, preferred);
  assert.equal(expanded.directorWidth, Math.round((1440 - 8) * preferred));
  const unsplit = splitLayout(1440, false, preferred);
  assert.equal(unsplit.dividerWidth, 0);
  assert.equal(unsplit.sideX, 0);
  assert.equal(unsplit.directorWidth, 1440);
  assert.equal(unsplit.sideWidth, 1440);
  assert.equal(unsplit.splitRatio, preferred);
});

test('split ratio persists through replacement and falls back on invalid input', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'split-layout-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const file = path.join(dataDir, 'desktop-prefs.json');
  assert.equal(readSplitRatio(dataDir), 0.5);
  assert.equal(writeSplitRatio(dataDir, 0.2), true);
  assert.equal(readSplitRatio(dataDir), 0.2);
  assert.equal(writeSplitRatio(dataDir, 0.8), true);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { splitRatio: 0.8 });
  assert.deepEqual(await fs.readdir(dataDir), ['desktop-prefs.json']);

  for (const invalid of [NaN, Infinity, '0.7', 0.19, 0.81]) {
    assert.equal(writeSplitRatio(dataDir, invalid), false);
    assert.equal(readSplitRatio(dataDir), 0.8);
  }
  for (const contents of ['{', '{"splitRatio":"0.5"}', '{"splitRatio":1}', 'null']) {
    await fs.writeFile(file, contents);
    assert.equal(readSplitRatio(dataDir), 0.5);
  }
});

test('an unsuccessful atomic replacement cleans up its temporary file', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'split-layout-failed-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dataDir, 'desktop-prefs.json'));
  const warning = t.mock.method(console, 'warn', () => {});
  assert.equal(writeSplitRatio(dataDir, 0.6), false);
  assert.equal(warning.mock.callCount(), 1);
  assert.deepEqual(await fs.readdir(dataDir), ['desktop-prefs.json']);
  assert.equal(readSplitRatio(dataDir), 0.5);
});
