// Render the app icons from icons/icon.svg with headless Chrome:   node scripts/make_icons.mjs
// (needs `npm install` in audit/ for playwright-core, and Chrome: CHROME=path to override). The PNGs are committed;
// run this again only when the SVG changes. audit/test_manifest.mjs checks the files and their sizes.
//   icon-192.png, icon-512.png    the brick as drawn (rounded corners, transparent outside)
//   icon-maskable-512.png         full-bleed background, brick inside the middle 80 % that every mask shape keeps
//   apple-touch-icon.png (180)    full-bleed, no transparency (iPhone and iPad round the corners themselves)
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1')), '..');
const { chromium } = createRequire(path.join(ROOT, 'audit', 'package.json'))('playwright-core');
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const svg = fs.readFileSync(path.join(ROOT, 'icons', 'icon.svg'), 'utf8');
const fullBleed = svg.replace(/ rx="18"/, '');
const masked = fullBleed.replace(/<g /, '<g transform="translate(50 50) scale(0.78) translate(-50 -50)" ');   // corner studs end 40 % from the middle at most
const out = [['icon-192.png', 192, svg], ['icon-512.png', 512, svg], ['icon-maskable-512.png', 512, masked], ['apple-touch-icon.png', 180, fullBleed]];

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
try {
  for (const [name, size, src] of out) {
    const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
    await page.setContent(`<html><body style="margin:0;background:transparent">${src.replace('<svg ', `<svg width="${size}" height="${size}" `)}</body></html>`);
    await page.screenshot({ path: path.join(ROOT, 'icons', name), omitBackground: true });
    await page.close();
    console.log('wrote icons/' + name);
  }
} finally { await browser.close(); }
