// Renderar SVG till PNG med Chromium (Electron), så att färgövergångar och typsnitt blir rätt.
// Användning: npx electron scripts/render-svg.mjs in.svg ut.png bredd höjd
import { app, BrowserWindow } from 'electron';
import { readFile, writeFile } from 'node:fs/promises';

const [input, output, w, h] = process.argv.slice(-4);
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const width = Number(w), height = Number(h);
  const win = new BrowserWindow({ width, height, show: false, frame: false, transparent: true, useContentSize: true,
    webPreferences: { offscreen: true, zoomFactor: 1 } });
  const svg = await readFile(input, 'utf8');
  const html = `<html><body style="margin:0;background:transparent">${svg.replace(/<svg /, `<svg style="width:${width}px;height:${height}px;display:block" `)}</body></html>`;
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await new Promise((r) => setTimeout(r, 400));
  const img = await win.webContents.capturePage({ x: 0, y: 0, width, height });
  await writeFile(output, img.resize({ width, height }).toPNG());
  app.quit();
});
