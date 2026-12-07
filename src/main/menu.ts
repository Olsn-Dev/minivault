// The menu bar on macOS. The commands are carried out by the UI, which also says which of them
// can be used right now (a vault is open, the selected files can be checked out, and so on).
import { Menu, type BrowserWindow, type MenuItemConstructorOptions } from 'electron';
import { t, type Lang, type MessageKey } from '../i18n/index.ts';
import type { MenuCommand, MenuState } from '../shared/api.ts';

export const MENU_CHANNEL = 'mv:menu';

export function setAppMenu(lang: Lang, state: MenuState, win: () => BrowserWindow | null): void {
  if (process.platform !== 'darwin') return;
  const L = (key: MessageKey) => t(lang, key);
  const cmd = (id: MenuCommand, key: MessageKey, accelerator?: string): MenuItemConstructorOptions => ({
    id,
    label: L(key),
    accelerator,
    enabled: state.vault && state.enabled[id] !== false,
    click: () => win()?.webContents.send(MENU_CHANNEL, id),
  });
  const sep: MenuItemConstructorOptions = { type: 'separator' };
  const template: MenuItemConstructorOptions[] = [
    {
      label: 'MiniVault',
      submenu: [
        { role: 'about', label: L('menu.about') },
        sep,
        cmd('checkUpdate', 'update.check'),
        cmd('settings', 'action.settings', 'Cmd+,'),
        sep,
        { role: 'services', label: L('menu.services') },
        sep,
        { role: 'hide', label: L('menu.hide') },
        { role: 'hideOthers', label: L('menu.hideOthers') },
        { role: 'unhide', label: L('menu.showAll') },
        sep,
        { role: 'quit', label: L('menu.quit') },
      ],
    },
    {
      label: L('menu.file'),
      submenu: [
        cmd('addFiles', 'action.addFiles', 'Cmd+O'),
        cmd('newFolder', 'action.newFolder', 'Shift+Cmd+N'),
        cmd('getLatest', 'action.getLatest', 'Shift+Cmd+L'),
        sep,
        cmd('open', 'action.open', 'Cmd+Down'),
        cmd('showInFolder', 'action.showInFinder', 'Shift+Cmd+R'),
        cmd('copyLink', 'action.copyLink', 'Alt+Cmd+L'),
        sep,
        cmd('team', 'action.team'),
        cmd('switchVault', 'common.switchVault'),
        sep,
        { role: 'close', label: L('menu.closeWindow') },
      ],
    },
    {
      label: L('menu.edit'),
      submenu: [
        { role: 'undo', label: L('menu.undo') },
        { role: 'redo', label: L('menu.redo') },
        sep,
        { role: 'cut', label: L('menu.cut') },
        { role: 'copy', label: L('menu.copy') },
        { role: 'paste', label: L('menu.paste') },
        { role: 'selectAll', label: L('menu.selectAll') },
        sep,
        cmd('find', 'menu.find', 'Cmd+F'),
      ],
    },
    {
      label: L('menu.actions'),
      submenu: [
        cmd('getSelected', 'action.getSelected', 'Alt+Cmd+G'),
        sep,
        cmd('checkout', 'action.checkout', 'Shift+Cmd+O'),
        cmd('checkin', 'action.checkin', 'Shift+Cmd+I'),
        cmd('undo', 'action.undo'),
        cmd('snapshot', 'action.snapshot'),
        cmd('requestFile', 'action.requestFile'),
        sep,
        cmd('favorite', 'fav.toggle', 'Cmd+D'),
        cmd('comments', 'action.comments', 'Alt+Cmd+C'),
        cmd('history', 'action.history', 'Alt+Cmd+H'),
        sep,
        cmd('release', 'action.release'),
        sep,
        cmd('move', 'action.move'),
        cmd('delete', 'action.delete'),
        cmd('forceUnlock', 'action.forceUnlock'),
      ],
    },
    {
      label: L('menu.view'),
      submenu: [
        cmd('tab:files', 'tab.files', 'Cmd+1'),
        cmd('tab:structure', 'tab.structure', 'Cmd+2'),
        cmd('tab:todo', 'tab.todo', 'Cmd+3'),
        cmd('tab:changes', 'tab.changes', 'Cmd+4'),
        cmd('tab:activity', 'tab.activity', 'Cmd+5'),
        cmd('tab:check', 'tab.check', 'Cmd+6'),
        sep,
        { role: 'resetZoom', label: L('menu.actualSize') },
        { role: 'zoomIn', label: L('menu.zoomIn') },
        { role: 'zoomOut', label: L('menu.zoomOut') },
        sep,
        { role: 'togglefullscreen', label: L('menu.fullScreen') },
      ],
    },
    {
      role: 'windowMenu',
      label: L('menu.window'),
      submenu: [
        { role: 'minimize', label: L('menu.minimize') },
        { role: 'zoom', label: L('menu.zoom') },
        sep,
        { role: 'front', label: L('menu.front') },
      ],
    },
    {
      role: 'help',
      label: L('menu.help'),
      submenu: [cmd('guide', 'guide.title')],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
