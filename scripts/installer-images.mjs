// Renders the pictures for the Windows installer (build/installer/*.bmp and icon.ico) from the
// SVG sources with Chromium (Electron), so they match the app logo.
// Usage: npx electron scripts/installer-images.mjs
// Inno Setup takes several sizes of each picture and picks the one that fits the screen scaling.
import { app, BrowserWindow } from 'electron';
import { readFile, writeFile } from 'node:fs/promises';

const OUT = 'build/installer';
const JOBS = [
  // Side picture on the first and last page: 164 x 314 at 100 %.
  ...[1, 1.5, 2].map((s) => ({ svg: `${OUT}/wizard.svg`, w: 164 * s, h: 314 * s, out: `${OUT}/wizard-${s * 100}.bmp` })),
  // Small picture at the top right of the other pages: 55 x 55 at 100 %.
  ...[1, 1.5, 2].map((s) => ({ svg: 'assets/logo.svg', w: Math.round(55 * s), h: Math.round(55 * s), out: `${OUT}/small-${s * 100}.bmp`, bg: '#FFFFFF' })),
];
const ICON_SIZES = [16, 24, 32, 48, 64, 256];

/** 24-bit bottom-up BMP, the plainest kind, which every Windows version reads. */
function bmp(bgra, w, h, bg) {
  const row = Math.ceil((w * 3) / 4) * 4;
  const buf = Buffer.alloc(54 + row * h);
  buf.write('BM', 0);
  buf.writeUInt32LE(buf.length, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(w, 18);
  buf.writeInt32LE(h, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(row * h, 34);
  const [br, bgc, bb] = [1, 3, 5].map((i) => parseInt(bg.slice(i, i + 2), 16));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const s = (y * w + x) * 4;
      const a = bgra[s + 3] / 255;
      const d = 54 + (h - 1 - y) * row + x * 3;
      // Blend onto the background colour, since the BMP has no transparency.
      buf[d] = Math.round(bgra[s] * a + bb * (1 - a));
      buf[d + 1] = Math.round(bgra[s + 1] * a + bgc * (1 - a));
      buf[d + 2] = Math.round(bgra[s + 2] * a + br * (1 - a));
    }
  }
  return buf;
}

/** .ico file holding PNG pictures (supported since Windows Vista). */
function ico(pngs) {
  const head = Buffer.alloc(6 + 16 * pngs.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(pngs.length, 4);
  let offset = head.length;
  pngs.forEach(({ size, data }, i) => {
    const e = 6 + 16 * i;
    head[e] = size >= 256 ? 0 : size;
    head[e + 1] = size >= 256 ? 0 : size;
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(data.length, e + 8);
    head.writeUInt32LE(offset, e + 12);
    offset += data.length;
  });
  return Buffer.concat([head, ...pngs.map((p) => p.data)]);
}

async function render(svgPath, width, height) {
  const win = new BrowserWindow({ width, height, show: false, frame: false, transparent: true, useContentSize: true,
    webPreferences: { offscreen: true, zoomFactor: 1 } });
  const svg = await readFile(svgPath, 'utf8');
  const html = `<html><body style="margin:0;background:transparent">${svg.replace(/<svg /, `<svg style="width:${width}px;height:${height}px;display:block" `)}</body></html>`;
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await new Promise((r) => setTimeout(r, 300));
  const img = (await win.webContents.capturePage({ x: 0, y: 0, width, height })).resize({ width, height, quality: 'best' });
  win.destroy();
  return img;
}

app.disableHardwareAcceleration();
// Each picture closes its window; do not let that end the script.
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  for (const j of JOBS) {
    const img = await render(j.svg, j.w, j.h);
    await writeFile(j.out, bmp(img.toBitmap(), j.w, j.h, j.bg ?? '#0A1A2D'));
    console.log(j.out);
  }
  const pngs = [];
  for (const size of ICON_SIZES) pngs.push({ size, data: (await render('assets/logo.svg', size, size)).toPNG() });
  await writeFile(`${OUT}/icon.ico`, ico(pngs));
  console.log(`${OUT}/icon.ico`);
  app.quit();
});
