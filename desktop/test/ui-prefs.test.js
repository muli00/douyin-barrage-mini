'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { readTheme, writeTheme } = require('../ui-prefs');

test('theme defaults to dark and stays independent of split preferences', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-prefs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const split = path.join(dir, 'desktop-prefs.json');
  const ui = path.join(dir, 'ui-prefs.json');
  fs.writeFileSync(split, '{"splitRatio":0.6}');
  assert.equal(readTheme(dir), 'dark');
  for (const bad of ['{', 'null', '{"theme":"system"}']) {
    fs.writeFileSync(ui, bad);
    assert.equal(readTheme(dir), 'dark');
  }
  for (const theme of ['light', 'dark']) {
    assert.equal(writeTheme(dir, theme), true);
    assert.equal(writeTheme(dir, 'system'), false);
    assert.equal(readTheme(dir), theme);
    assert.deepEqual(JSON.parse(fs.readFileSync(ui)), { theme });
  }
  assert.equal(fs.readFileSync(split, 'utf8'), '{"splitRatio":0.6}');
});
