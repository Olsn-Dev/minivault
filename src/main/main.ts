// Electron-huvudprocess. Steg 1: startar appen och visar att inbyggd Git + Git LFS fungerar.
import { app, BrowserWindow, ipcMain } from 'electron';
import path from 'node:path';

// Peka dugite på den inbyggda Git-mappen. I den paketerade appen ligger den under resources/git.
process.env.LOCAL_GIT_DIRECTORY = app.isPackaged
  ? path.join(process.resourcesPath, 'git')
  : path.join(app.getAppPath(), 'node_modules', 'dugite', 'git');

const { git } = await import('../core/git.ts');

ipcMain.handle('versions', async () => {
  const cwd = app.getPath('temp');
  const g = await git(['--version'], cwd, {});
  const l = await git(['lfs', 'version'], cwd, {});
  return { git: g.stdout.trim(), lfs: l.stdout.trim(), app: app.getVersion() };
});

// `MiniVault --selftest`: kontrollerar att inbyggd Git/LFS går att köra och avslutar (används i CI).
if (process.argv.includes('--selftest')) {
  try {
    const cwd = app.getPath('temp');
    const g = await git(['--version'], cwd, {});
    const l = await git(['lfs', 'version'], cwd, {});
    console.log(`SELFTEST OK\n${g.stdout.trim()}\n${l.stdout.trim()}`);
    app.exit(0);
  } catch (e) {
    console.error('SELFTEST FAIL', e);
    app.exit(1);
  }
}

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
