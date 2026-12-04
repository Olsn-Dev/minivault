// Electron main process.
import { app, BrowserWindow, ipcMain } from 'electron';
import path from 'node:path';

// Point dugite at the bundled Git folder. In the packaged app it lives in resources/git.
process.env.LOCAL_GIT_DIRECTORY = app.isPackaged
  ? path.join(process.resourcesPath, 'git')
  : path.join(app.getAppPath(), 'node_modules', 'dugite', 'git');

const { git } = await import('../core/git.ts');
const { loadSettings, saveSettings } = await import('./settings.ts');
const { isLang } = await import('../i18n/index.ts');

async function versions() {
  const cwd = app.getPath('temp');
  const g = await git(['--version'], cwd, {});
  const l = await git(['lfs', 'version'], cwd, {});
  return { git: g.stdout.trim(), lfs: l.stdout.trim(), app: app.getVersion() };
}

// `MiniVault --selftest`: checks that the bundled Git/LFS can run, then exits (used in CI).
if (process.argv.includes('--selftest')) {
  try {
    const v = await versions();
    console.log(`SELFTEST OK\n${v.git}\n${v.lfs}`);
    app.exit(0);
  } catch (e) {
    console.error('SELFTEST FAIL', e);
    app.exit(1);
  }
}

let settings = loadSettings();

ipcMain.handle('versions', versions);
ipcMain.handle('settings:get', () => settings);
ipcMain.handle('settings:setLanguage', (_e, lang: unknown) => {
  if (!isLang(lang)) throw new Error(`Unknown language: ${String(lang)}`);
  settings = { ...settings, language: lang };
  saveSettings(settings);
  return settings;
});

function createWindow() {
  const win = new BrowserWindow({
    width: 1100,
    height: 720,
    title: 'MiniVault',
    webPreferences: {
      preload: path.join(import.meta.dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
    },
  });
  win.removeMenu();
  win.loadFile(path.join(import.meta.dirname, 'index.html'));
}

if (!process.argv.includes('--selftest')) app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());
