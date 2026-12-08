'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { attachContextMenu, buildContextMenuTemplate } = require('../context-menu');

function mockContents() {
  const calls = [];
  const contents = new EventEmitter();
  for (const name of ['undo', 'redo', 'cut', 'copy', 'paste', 'delete', 'selectAll']) {
    contents[name] = () => calls.push(name);
  }
  return { contents, calls };
}

test('editable inputs show Chinese edit actions wired directly to target WebContents', () => {
  const { contents, calls } = mockContents();
  const template = buildContextMenuTemplate(contents, {
    isEditable: true,
    editFlags: {
      canUndo: true, canRedo: false, canCut: true, canCopy: true,
      canPaste: true, canDelete: false, canSelectAll: true,
    },
  });
  const byLabel = Object.fromEntries(template.filter((item) => item.label).map((item) => [item.label, item]));
  assert.deepEqual(Object.keys(byLabel), ['撤销', '重做', '剪切', '复制', '粘贴', '删除', '全选']);
  assert.equal(byLabel['撤销'].enabled, true);
  assert.equal(byLabel['重做'].enabled, false);
  assert.equal(byLabel['粘贴'].enabled, true);
  assert.equal(byLabel['删除'].enabled, false);
  byLabel['粘贴'].click();
  byLabel['全选'].click();
  assert.deepEqual(calls, ['paste', 'selectAll']);
});

test('non-editable selection shows copy only and blank areas suppress menu', () => {
  const { contents, calls } = mockContents();
  assert.deepEqual(buildContextMenuTemplate(contents, { isEditable: false, selectionText: '   ' }), []);
  const selectionMenu = buildContextMenuTemplate(contents, {
    isEditable: false, selectionText: 'https://live.douyin.com/123', editFlags: { canCopy: true },
  });
  assert.equal(selectionMenu.length, 1);
  assert.equal(selectionMenu[0].label, '复制');
  selectionMenu[0].click();
  assert.deepEqual(calls, ['copy']);
});

test('attachContextMenu pops up only when template is non-empty', () => {
  const { contents } = mockContents();
  const popups = [];
  const fakeWin = { isDestroyed: () => false };
  const fakeMenu = {
    buildFromTemplate: (template) => ({
      popup: (options) => popups.push({ count: template.length, options }),
    }),
  };
  attachContextMenu(contents, fakeMenu, () => fakeWin);
  contents.emit('context-menu', {}, { isEditable: false, selectionText: '' });
  assert.equal(popups.length, 0);
  contents.emit('context-menu', {}, { isEditable: true, editFlags: { canPaste: true } });
  assert.equal(popups.length, 1);
  assert.equal(popups[0].count, 9);
  assert.equal(popups[0].options.window, fakeWin);
});
