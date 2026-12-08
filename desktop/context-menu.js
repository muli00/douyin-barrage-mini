'use strict';

function buildContextMenuTemplate(contents, params = {}) {
  const flags = params.editFlags || {};
  if (params.isEditable) {
    return [
      { label: '撤销', enabled: Boolean(flags.canUndo), click: () => contents.undo() },
      { label: '重做', enabled: Boolean(flags.canRedo), click: () => contents.redo() },
      { type: 'separator' },
      { label: '剪切', enabled: Boolean(flags.canCut), click: () => contents.cut() },
      { label: '复制', enabled: Boolean(flags.canCopy), click: () => contents.copy() },
      { label: '粘贴', enabled: Boolean(flags.canPaste), click: () => contents.paste() },
      { label: '删除', enabled: Boolean(flags.canDelete), click: () => contents.delete() },
      { type: 'separator' },
      { label: '全选', enabled: Boolean(flags.canSelectAll), click: () => contents.selectAll() },
    ];
  }
  if (typeof params.selectionText === 'string' && params.selectionText.trim().length > 0) {
    return [
      { label: '复制', enabled: flags.canCopy !== false, click: () => contents.copy() },
    ];
  }
  return [];
}

function attachContextMenu(contents, Menu, getWindow) {
  contents.on('context-menu', (_event, params) => {
    const template = buildContextMenuTemplate(contents, params);
    if (!template.length) return;
    const win = getWindow?.();
    const menu = Menu.buildFromTemplate(template);
    menu.popup(win && !win.isDestroyed() ? { window: win } : undefined);
  });
}

module.exports = { attachContextMenu, buildContextMenuTemplate };
