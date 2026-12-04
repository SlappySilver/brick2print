// Check the installable app's files without a browser: the manifest's fields, the icons it names (real PNGs of the
// stated size), and index.html's links to them.   node audit/test_manifest.mjs
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1')), '..');
const fails = [];
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) fails.push(what); };
const pngSize = (f) => {   // width and height from the PNG header, or null when it isn't a PNG
  const b = fs.readFileSync(f);
  return b.readUInt32BE(0) === 0x89504e47 && b.toString('latin1', 12, 16) === 'IHDR' ? [b.readUInt32BE(16), b.readUInt32BE(20)] : null;
};

const m = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.webmanifest'), 'utf8'));
check(m.name === 'Brick2Print' && m.short_name === 'Brick2Print', 'name and short name are Brick2Print');
check(m.start_url === './' && m.scope === './', 'start and scope are relative (works under any address)');
check(m.display === 'standalone', 'opens in its own window');
const css = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const light = css.match(/:root\{[^}]*--bg:(#[0-9a-f]{6})[^}]*--accent:(#[0-9a-f]{6})/i);
check(!!light && m.background_color === light[1] && m.theme_color === light[2], `colours are the page's own (--bg ${light?.[1]}, --accent ${light?.[2]})`);
const want = [['192x192', 'any'], ['512x512', 'any'], ['512x512', 'maskable']];
for (const [sizes, purpose] of want) {
  const ic = m.icons.find((i) => i.sizes === sizes && i.purpose === purpose);
  const f = ic && path.join(ROOT, ic.src);
  const got = f && fs.existsSync(f) ? pngSize(f) : null;
  check(!!got && `${got[0]}x${got[1]}` === sizes && ic.type === 'image/png', `${purpose} icon ${sizes}: ${ic?.src || 'missing'} is a ${got ? got.join('x') : 'missing'} PNG`);
}
const apple = css.match(/<link rel="apple-touch-icon" href="([^"]+)"/);
const ap = apple && pngSize(path.join(ROOT, apple[1]));
check(!!ap && ap[0] === 180 && ap[1] === 180, `apple-touch-icon is a 180x180 PNG (${ap ? ap.join('x') : 'missing'})`);
check(/<link rel="manifest" href="manifest\.webmanifest">/.test(css), 'index.html links the manifest by a relative address');
check(new RegExp(`<meta name="theme-color" content="${m.theme_color}">`).test(css), 'index.html theme-color matches the manifest');
check(/id="install"[^>]*hidden/.test(css) && /id="installhint"[^>]*hidden/.test(css), 'the install button and iPhone hint start hidden (shown only when the browser offers installing)');
const app = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
check(/const SW = 'sw\.js';/.test(app) && /SW\.includes\('\?v='\)[^{]*\{[^}]*navigator\.serviceWorker\.register\(SW\)/.test(app), 'app.js registers sw.js by a relative address, and only when stamped (a published copy)');
const inst = css.indexOf("addEventListener('beforeinstallprompt'"), appTag = css.indexOf('<script type="module" src="app.js"');
check(inst > 0 && appTag > inst, 'the install offer is listened for in index.html, before the app scripts load (a slow phone keeps it)');

console.log(fails.length ? `FAIL (${fails.length})` : 'PASS');
process.exit(fails.length ? 1 : 0);
