// Check the installable app in headless Chrome: what only a browser shows about manifest.webmanifest, icons/ and sw.js
// (audit/test_manifest.mjs and audit/test_sw.mjs check the files and the rules without one). Exits 1 on any failure.
//   node audit/test_app.mjs   (needs `npm install` in audit/, Chrome (CHROME=path), the LDraw library (LDRAW_DIR, else
//   ldraw/ next to the repository) and the set data in data/)
// The site is published stamped (scripts/stamp.mjs fills sw.js's file list and adds ?v=), so this serves stamped copies
// of this checkout from audit/out/app-test/<version>, on a free 127.0.0.1 port, with a server that can refuse files,
// go down, play a captive portal and count requests. The library is served with its file list (ldraw/files.json, as
// published) unless a check turns it off. Each part runs in its own browser profile: its own worker and storage.
// Covers: installable (manifest, icons, worker, Chrome's installability errors, the Install button, also when the
// browser's offer comes before the app has loaded, and the iPhone hint); offline; refusals and portal pages never saved
// or used; a new version replaces the old one and its storage; storage refused; store limits, also across worker
// restarts; a repeat build asks the library for nothing.
// On the GitHub runner (no GPU, 4 cores, no slicer): every check here can run (nothing slices or needs a GPU beyond
// what test_site already uses there); set LDRAW_DIR to the downloaded library and CHROME=/usr/bin/google-chrome.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS ??= '1';   // let routes and request events see the service worker's own requests
import { chromium } from 'playwright-core';
import { pointPartsAtList } from '../scripts/list_ldraw.mjs';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'));
const REPO = path.join(HERE, '..');
// SITE_DIR: a built site (the publish workflow's _site): its data/ and ldraw/ are served; the app's own files are
// always fresh copies of this checkout, made the way the workflow makes them, as versions A and B.
const BUILT = process.env.SITE_DIR ? path.resolve(process.env.SITE_DIR) : null;
const LDRAW = BUILT && fs.existsSync(path.join(BUILT, 'ldraw', 'LDConfig.ldr')) ? path.join(BUILT, 'ldraw') : process.env.LDRAW_DIR || path.join(REPO, '..', 'ldraw');
const DATA = path.join(BUILT || REPO, 'data');
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const OUT = path.join(HERE, 'out', 'app-test');
const t0 = Date.now();

const failures = [];
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what); return ok; };

// ---- site copies, as the publish workflow makes them ----
// The publish workflow's steps for a site copy, in its order: copy the site's files, point parts.js at this library
// release's file list (scripts/list_ldraw.mjs), stamp the version (scripts/stamp.mjs). Set data and the library are
// served beside the copy, not copied.
// The rename is scripts/list_ldraw.mjs's own (pointPartsAtList); it runs before stamping, as stamp.mjs requires.
function listRelease(siteDir, tag) {
  const f = path.join(siteDir, 'parts.js');
  pointPartsAtList(f, tag);   // rewrites parts.js in place
}
function publishedCopy(dir, ver, libTag = 'testlib1') {
  fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(REPO)) if (/\.(js|html|webmanifest)$/.test(f)) fs.copyFileSync(path.join(REPO, f), path.join(dir, f));
  for (const d of ['icons', 'vendor', 'bambu']) fs.cpSync(path.join(REPO, d), path.join(dir, d), { recursive: true });
  listRelease(dir, libTag);
  const r = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'stamp.mjs'), dir, ver], { encoding: 'utf8' });
  if (r.status !== 0 || !/sw\.js lists \d+ app files/.test(r.stdout)) throw new Error(`stamping ${ver} failed: ${r.stdout}${r.stderr}`);
  return dir;
}
const A = 'verA1', B = 'verB2';
const SITE = { [A]: publishedCopy(path.join(OUT, A), A), [B]: publishedCopy(path.join(OUT, B), B) };
// The library's file list, made the way scripts/list_ldraw.mjs makes it (every file under the library, relative,
// sorted, files.json left out). That script writes into the library folder, which is shared and not this test's to
// change, so the same walk runs here and the list is served from memory.
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
const LIST = JSON.stringify(walk(LDRAW).map((f) => path.relative(LDRAW, f).split(path.sep).join('/')).filter((f) => f !== 'files.json').sort());
check(LIST.includes('"parts/3001.dat"') && LIST.includes('"LDConfig.ldr"'), `library list made: ${JSON.parse(LIST).length} files`);

// ---- the test server ----
// site: which stamped copy answers; list: serve ldraw/files.json; down: drop every connection (and count the
// attempts); faults: refuse a path with these codes, in turn, then serve it; portal: answer 200 text/html for data
// and library files, as a captive portal or login page does; swPrefix: a line put in front of sw.js as served (a
// test-only edit); log: every request.
const srv = { site: SITE[A], swPrefix: '', list: true, down: false, downTries: [], portal: false, faults: [], log: [] };
const types = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const server = http.createServer((req, res) => {
  if (srv.down) { srv.downTries.push(decodeURIComponent(new URL(req.url, 'http://x/').pathname)); req.socket.destroy(); return; }
  const u = new URL(req.url, 'http://x/'), rel = decodeURIComponent(u.pathname);
  const entry = { rel, v: u.searchParams.get('v'), method: req.method, code: 0 };
  srv.log.push(entry);
  const f = srv.faults.find((x) => x.re.test(rel) && x.codes.length);
  if (f) { f.hits++; entry.code = f.codes.shift(); res.writeHead(entry.code, { 'Retry-After': '1' }).end(); return; }
  if (srv.portal && /^\/(data|ldraw)\//.test(rel)) { entry.code = 200; res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Sign in to the Wi-Fi</title>'); return; }
  if (rel === '/ldraw/files.json') {
    entry.code = srv.list ? 200 : 404;
    if (srv.list) res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(req.method === 'HEAD' ? undefined : LIST); else res.writeHead(404).end();
    return;
  }
  let p = rel.startsWith('/ldraw/') ? path.join(LDRAW, rel.slice(7)) : rel.startsWith('/data/') ? path.join(DATA, rel.slice(6)) : path.join(srv.site, rel);
  if (rel.endsWith('/')) p = path.join(p, 'index.html');
  if (!fs.existsSync(p) || !fs.statSync(p).isFile()) { entry.code = 404; res.writeHead(404).end(); return; }
  entry.code = 200;
  res.writeHead(200, { 'Content-Type': types[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  const body = rel === '/sw.js' && srv.swPrefix ? srv.swPrefix + fs.readFileSync(p, 'utf8') : fs.readFileSync(p);
  res.end(req.method === 'HEAD' ? undefined : body);
});
await new Promise((ok, no) => server.once('error', no).listen(0, '127.0.0.1', ok));
server.unref();
const url = `http://127.0.0.1:${server.address().port}/`;
const libReqs = (from) => srv.log.slice(from).filter((e) => e.rel.startsWith('/ldraw/'));
const tally = (es) => { const k = {}; for (const e of es) k[`${e.method} ${e.code}`] = (k[`${e.method} ${e.code}`] || 0) + 1; return Object.entries(k).map(([a, n]) => `${n} ${a}`).join(', ') || 'none'; };

// ---- page helpers ----
const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const newCtx = (opt = {}) => browser.newContext({ acceptDownloads: true, viewport: { width: 1200, height: 900 }, ...opt });
const ready = (pg, timeout = 60000) => pg.waitForFunction(() => document.documentElement.dataset.ready === '1', null, { timeout }).then(() => true, () => false);
async function open(ctx) {
  const pg = await ctx.newPage();
  await pg.goto(url, { waitUntil: 'load' });
  await ready(pg);
  return pg;
}
const controlled = (pg, v, ms = 30000) => pg.waitForFunction((v) => navigator.serviceWorker?.controller?.scriptURL.includes('v=' + v), v, { timeout: ms }).then(() => true, () => false);
// waitForFunction takes a returned promise as a true answer at once, so checks that must await are polled from here
async function until(pg, fn, arg, ms) {
  for (const end = Date.now() + ms; ; await pg.waitForTimeout(200)) { if (await pg.evaluate(fn, arg).catch(() => false)) return true; if (Date.now() > end) return false; }
}
async function build(pg, how) {
  if (how.set) { await pg.click('#tab-set'); await pg.fill('#setnum', how.set); } else { await pg.click('#tab-list'); await pg.fill('#listtext', how.list); }
  await pg.click('#go');
  await pg.waitForFunction(() => !document.getElementById('go').disabled, null, { timeout: 10 * 60000, polling: 500 });
  return {
    status: (await pg.textContent('#status')).trim(), tabs: await pg.locator('#platetabs button').count(), dl: await pg.isVisible('#dl'),
    rows: await pg.$$eval('#rows tr', (trs) => trs.map((tr) => [...tr.children].map((td) => td.textContent.trim()))),
  };
}
const stuck = (r) => r.rows.filter((x) => /^(waiting|loading)$/.test(x[4] || '')).length;
const failedRows = (r) => r.rows.filter((x) => /failed|could not|not saved/.test(x[4] || '')).length;
// every saved answer, read from Cache Storage itself
const cacheReport = (pg) => pg.evaluate(async () => {
  const out = [];
  for (const name of await caches.keys()) {
    const c = await caches.open(name);
    for (const k of await c.keys()) { const r = await c.match(k); out.push({ store: name, url: k.url, status: r.status, type: r.headers.get('content-type') || '' }); }
  }
  return out;
});
const badSaves = (saved) => saved.filter((e) => /\.(dat|js|json|ldr)(\?|$)/.test(e.url) && (e.status !== 200 || /text\/html/i.test(e.type)));
const sayBad = (bad) => (bad.length ? ': ' + bad.slice(0, 3).map((e) => `${e.url} ${e.status} ${e.type}`).join('; ') : '');
const settle = (pg) => pg.waitForTimeout(2000);   // sw.js saves after answering: let the saves land before reading them

try {
  // ---- T-A1: installable ----
  console.log('-- installable');
  {
    const ctx = await newCtx(), pg = await open(ctx);
    const man = await pg.evaluate(async () => {
      const href = document.querySelector('link[rel="manifest"]')?.href;
      if (!href) return null;
      const r = await fetch(href), m = r.ok ? await r.json() : null;
      const size = (src) => new Promise((ok) => { const i = new Image(); i.onload = () => ok(`${i.naturalWidth}x${i.naturalHeight}`); i.onerror = () => ok('failed'); i.src = src; });
      const icons = m ? await Promise.all(m.icons.map(async (ic) => ({ ...ic, got: await size(new URL(ic.src, href).href) }))) : [];
      const apple = document.querySelector('link[rel="apple-touch-icon"]')?.href;
      return { href, status: r.status, m, icons, apple: apple ? await size(apple) : 'no link' };
    });
    check(!!man && man.status === 200 && !!man.m, `manifest linked and loads (${man ? man.href + ' ' + man.status : 'no <link rel="manifest">'})`);
    check(!!man?.icons.length && man.icons.every((ic) => ic.got === ic.sizes), `every manifest icon loads at its stated size (${man?.icons.map((ic) => `${ic.src} ${ic.sizes}: ${ic.got}`).join(', ')})`);
    check(man?.apple === '180x180', `apple-touch-icon loads at 180x180 (${man?.apple})`);
    const m = man?.m || {};
    const anyIcon = (n) => (m.icons || []).some((ic) => ic.sizes === `${n}x${n}` && /any/.test(ic.purpose || 'any'));
    check(!!(m.name || m.short_name) && !!m.start_url && /^(standalone|fullscreen|minimal-ui)$/.test(m.display) && anyIcon(192) && anyIcon(512),
      `manifest meets Chrome's install criteria: name, start_url, display ${m.display}, 192 and 512 icons`);
    await pg.reload({ waitUntil: 'load' });
    check(await controlled(pg, A), 'the service worker registers and controls the page after a reload');
    const cdp = await ctx.newCDPSession(pg);
    const inst = await cdp.send('Page.getInstallabilityErrors').then((r) => r.installabilityErrors, (e) => e);
    // headless Chrome is a private window, and 'in-incognito' only says so (it is not about the page): ignored; any other id fails
    const real = Array.isArray(inst) ? inst.filter((e) => e.errorId !== 'in-incognito') : [];
    if (Array.isArray(inst)) check(!real.length, `Chrome reports no installability errors besides the private-window one (${real.map((e) => e.errorId).join(', ') || 'none'}; all reported: ${inst.map((e) => e.errorId).join(', ') || 'none'})`);
    else console.log(`skip Chrome's installability errors: headless could not answer (${inst.message}); the criteria above stand in`);
    await ctx.close();
  }
  // The Install button and the iPhone hint. The browser's own install offer is held back (an init script stops it
  // before the page sees it), so the button's state depends only on the offer this test dispatches.
  const holdOffer = () => addEventListener('beforeinstallprompt', (e) => { if (!e.fromTest) e.stopImmediatePropagation(); }, true);
  const makeOffer = () => {
    const e = new Event('beforeinstallprompt', { cancelable: true });
    Object.assign(e, { fromTest: true, prompt: () => { window.prompted = (window.prompted || 0) + 1; }, userChoice: Promise.resolve({ outcome: 'dismissed' }) });
    dispatchEvent(e);
  };
  const standalone = () => { const mm = window.matchMedia.bind(window); window.matchMedia = (q) => (/display-mode:\s*standalone/.test(q) ? { matches: true, media: q, addEventListener() {}, removeEventListener() {} } : mm(q)); };
  const IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
  const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
  for (const [label, ua, alone] of [['desktop', null, false], ['Android', ANDROID, false], ['iPhone Safari', IOS, false], ['installed (standalone), iPhone', IOS, true], ['installed (standalone), desktop', null, true]]) {
    const ctx = await newCtx(ua ? { userAgent: ua } : {});
    await ctx.addInitScript(holdOffer);
    if (alone) await ctx.addInitScript(standalone);
    const pg = await open(ctx);
    await pg.waitForTimeout(1000);
    const before = await pg.isVisible('#install'), hint = await pg.isVisible('#installhint');
    await pg.evaluate(makeOffer);
    const after = await pg.isVisible('#install');
    let clicked = 'not clicked';
    if (after) { await pg.click('#install'); clicked = `prompt called ${await pg.evaluate(() => window.prompted || 0)} time(s), button ${await pg.isVisible('#install') ? 'still shown' : 'hidden'}`; }
    const wantHint = ua === IOS && !alone;
    check(!before && after === !alone && hint === wantHint && (!after || /prompt called 1 time\(s\), button hidden/.test(clicked)),
      `${label}: Install ${before ? 'shown' : 'hidden'} without an offer, ${after ? 'shown' : 'hidden'} with one (want ${alone ? 'hidden' : 'shown'}; ${clicked}); iPhone hint ${hint ? 'shown' : 'hidden'} (want ${wantHint ? 'shown' : 'hidden'})`);
    await ctx.close();
  }
  // the offer comes before the app's scripts have run: three.js is held 4 s, and the offer is dispatched as soon as
  // the page is parsed (readyState "interactive": before deferred and module scripts run)
  {
    const ctx = await newCtx();
    await ctx.addInitScript(holdOffer);
    await ctx.addInitScript(`(${(make) => document.addEventListener('readystatechange', () => {
      if (document.readyState !== 'interactive') return;
      window.offeredBeforeApp = !document.documentElement.dataset.ready;
      make();
    })})(${makeOffer})`);
    await ctx.route('**/three.module.js', (route) => setTimeout(() => route.continue().catch(() => {}), 4000));
    const pg = await ctx.newPage();
    await pg.goto(url, { waitUntil: 'commit' });
    const up = await ready(pg);
    const early = await pg.evaluate(() => window.offeredBeforeApp);
    check(up && early === true && await pg.isVisible('#install'), `offer before the app loaded (dispatched before the app started: ${early}): Install ${await pg.isVisible('#install') ? 'shown' : 'hidden'} once the app is up`);
    await ctx.close();
  }

  // ---- T-A2: offline ----
  // Offline means no request leaves the browser: the context is set offline, jsDelivr is aborted at the route level
  // (Playwright's offline mode may not cover the service worker's own fetches), and the server drops and counts any
  // connection that still arrives.
  console.log('-- offline');
  {
    const ctx = await newCtx();
    let swCdn = 0;   // jsDelivr requests made by the service worker itself that this context saw: proves it sees them
    ctx.on('request', (q) => { if (/^https:\/\/cdn\.jsdelivr\.net\//.test(q.url()) && q.serviceWorker?.()) swCdn++; });
    const pg = await open(ctx);
    check(await controlled(pg, A), 'offline: the service worker controls the page before building');
    const a = await build(pg, { set: '11926-1' });
    check(/^Done/.test(a.status) && a.tabs > 0 && a.dl, `online: set 11926 builds (${a.tabs} plates, "${a.status.slice(0, 60)}")`);
    await settle(pg);
    let cdn = 0;
    await ctx.route(/^https:\/\/cdn\.jsdelivr\.net\//, (route) => { cdn++; route.abort('internetdisconnected'); });
    await ctx.setOffline(true); srv.down = true; srv.downTries = [];
    await pg.reload({ waitUntil: 'load' }).catch(() => {});
    const opened = await ready(pg, 30000);
    check(opened && await pg.isVisible('#offline'), `offline: the app opens from this device and shows the offline note (${opened ? 'opened' : 'did not open'})`);
    const b = await build(pg, { set: '11926-1' });
    const dl = b.dl && await Promise.all([pg.waitForEvent('download', { timeout: 60000 }), pg.click('#dl')]).then(([d]) => d.suggestedFilename(), () => null);
    check(/^Done/.test(b.status) && b.tabs === a.tabs && !!dl && stuck(b) === 0 && !failedRows(b), `offline: set 11926 builds again, ${b.tabs} plates (online ${a.tabs}), download ${dl || 'none'} ("${b.status.slice(0, 80)}")`);
    const c = await build(pg, { set: '11023-1' });   // never used on this device
    check(/offline/i.test(c.status) && !/^Done/.test(c.status) && stuck(c) === 0, `offline: a set never used says so, nothing stuck loading ("${c.status.slice(0, 100)}")`);
    // the browser's own update check of the worker script (GET /sw.js) is made by no page or worker code: listed, not counted
    const swChecks = srv.downTries.filter((p) => p === '/sw.js'), others = srv.downTries.filter((p) => p !== '/sw.js');
    check(others.length === 0 && cdn === 0, `offline: no request left the browser (${others.length} reached the test server${others.length ? ': ' + others.join(', ') : ''}, ${cdn} to jsDelivr stopped at the route; ${swChecks.length} browser update checks of /sw.js not counted)`);
    if (!swCdn) console.log('unproven: no jsDelivr request by the service worker itself was seen while online, so this context may not see them; a jsDelivr request it made offline would then go uncounted');
    srv.down = false; await ctx.setOffline(false); await ctx.unroute(/^https:\/\/cdn\.jsdelivr\.net\//);
    await pg.waitForFunction(() => document.getElementById('offline').hidden, null, { timeout: 10000 }).catch(() => {});
    const d = await build(pg, { set: '11023-1' });
    check(/^Done/.test(d.status) && !(await pg.isVisible('#offline')), `back online: set 11023 builds, offline note gone ("${d.status.slice(0, 80)}")`);
    await ctx.close();
  }

  // ---- refusals never saved: read Cache Storage while 3001.dat is still being refused, then after it is served ----
  console.log('-- refusals never saved');
  {
    const ctx = await newCtx(), pg = await open(ctx);
    await controlled(pg, A);
    const f = { re: /^\/ldraw\/parts\/3001\.dat$/i, codes: Array.from({ length: 400 }, (_, k) => (k % 2 ? 429 : 503)), hits: 0 };
    srv.faults.push(f);
    const r1 = await build(pg, { list: '3001,4,1' });   // refused until the page gives up on it
    await settle(pg);
    const during = await cacheReport(pg), badDuring = badSaves(during), partDuring = during.filter((e) => /\/3001\.dat$/i.test(e.url));
    srv.faults.splice(srv.faults.indexOf(f), 1);
    check(f.hits >= 2 && !badDuring.length && !partDuring.length,
      `while 3001.dat is refused (${f.hits} times, 503 and 429): nothing about it saved (${partDuring.length}), no refusal or HTML saved (${badDuring.length}${sayBad(badDuring)}); build "${r1.status.slice(0, 70)}"`);
    const r2 = await build(pg, { list: '3001,4,1' });
    await settle(pg);
    const after = await cacheReport(pg), part = after.find((e) => /\/ldraw\/parts\/3001\.dat$/i.test(e.url));
    check(/^Done/.test(r2.status) && !failedRows(r2) && part?.status === 200 && !badSaves(after).length, `served again: the build is whole and 3001.dat is saved as ${part ? part.status : 'missing'}, nothing bad saved (${after.length} entries)`);
    await ctx.close();
  }

  // ---- captive portal: 200 text/html where data and library files were asked for ----
  console.log('-- captive portal');
  {
    const ctx = await newCtx(), errs = [];
    const p1 = await open(ctx);
    await controlled(p1, A);
    const a = await build(p1, { set: '11926-1' });
    await settle(p1); await p1.close();
    srv.portal = true;
    const from = srv.log.length;
    const p2 = await open(ctx);
    p2.on('pageerror', (e) => errs.push(e.message));
    p2.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errs.push(m.text()); });
    const b = await build(p2, { set: '11926-1' });
    const portalHits = srv.log.slice(from).filter((e) => /^\/(data|ldraw)\//.test(e.rel)).length;
    await settle(p2);
    const saved = await cacheReport(p2), bad = badSaves(saved);
    srv.portal = false;
    check(/^Done/.test(a.status) && /^Done/.test(b.status) && b.tabs === a.tabs && !failedRows(b) && !errs.length && !bad.length,
      `behind a portal (${portalHits} data/library requests answered with a sign-in page): 11926 builds from its saved copies, ${b.tabs} plates (want ${a.tabs}), ${errs.length} page errors${errs.length ? ' (' + errs[0].slice(0, 80) + ')' : ''}, ${bad.length} HTML or refusals saved${sayBad(bad)}`);
    await ctx.close();
  }

  // ---- T-A3: a new version replaces the old one ----
  console.log('-- update from version A to B');
  {
    srv.site = SITE[A];
    const ctx = await newCtx(), oldFiles = [];
    const p1 = await open(ctx);
    check(await controlled(p1, A), 'update: version A installed and in control');
    await p1.close();
    srv.site = SITE[B];
    const watch = (pg) => pg.on('request', (q) => { if (q.url().includes('v=' + A)) oldFiles.push(q.url()); });
    const p2 = await ctx.newPage(); watch(p2);
    await p2.goto(url, { waitUntil: 'load' });
    const bPage = await p2.evaluate((v) => [...document.scripts].some((s) => s.src.includes('v=' + v)), B);
    const waiting = await until(p2, async (v) => { const g = await navigator.serviceWorker.getRegistration(); return [g?.waiting, g?.active].some((w) => w?.scriptURL.includes('v=' + v)); }, B, 60000);
    check(bPage && waiting, `reopened: the page is version B (${bPage}) and B's worker is installed (${waiting})`);
    await p2.close();
    const p3 = await ctx.newPage(); watch(p3);
    await p3.goto(url, { waitUntil: 'load' });
    const inB = await controlled(p3, B);
    // the old store is deleted as B takes over, which can finish just after B shows as the controller: wait up to 10 s
    const t0 = Date.now(), aGone = await until(p3, (n) => caches.keys().then((k) => !k.includes(n)), 'b2p-app-' + A, 10000);
    const stores = await p3.evaluate(() => caches.keys());
    check(inB && aGone && stores.includes('b2p-app-' + B), `closed and reopened: B's worker controls the page (${inB}), A's store is gone (${aGone ? `after ${Date.now() - t0} ms` : 'STILL THERE after 10 s'}; stores: ${stores.join(' ')})`);
    const r = await build(p3, { set: '11926-1' });
    check(/^Done/.test(r.status) && !oldFiles.length, `version B builds 11926 and asks for no version-A file (${oldFiles.length}${oldFiles.length ? ': ' + oldFiles.slice(0, 3).join(' ') : ''})`);
    await ctx.close();
    srv.site = SITE[A];
  }

  // ---- T-A3b: the tab is closed while the new version is still installing (Chrome then may leave B waiting for
  // minutes after its skipWaiting; app.js asks a waiting version again). Repeated: without the fix it happened in 2 of 30 probe tries. ----
  console.log('-- update: tab closed while the new version installs');
  {
    const TRIES = 30, LIMIT = 15000, res = [];
    for (let i = 0; i < TRIES; i++) {
      srv.site = SITE[A];
      const ctx = await newCtx(), logs = [], t00 = Date.now();
      ctx.on('page', (pg) => pg.on('console', (m) => logs.push(m.text())));   // kept for the diagnostic below
      const p1 = await open(ctx);
      if (!await controlled(p1, A)) {
        // diagnostic only: the check still fails; this says what state the first tab was in
        const st = await p1.evaluate(async () => {
          const g = await navigator.serviceWorker.getRegistration();
          return `installing=${g?.installing?.state ?? 'none'} waiting=${g?.waiting?.state ?? 'none'} active=${g?.active?.state ?? 'none'} controller=${navigator.serviceWorker.controller ? 'present' : 'absent'}`;
        }).catch((e) => 'state unreadable: ' + e.message);
        res.push(`A not in control (${st}; ${Date.now() - t00} ms since the context opened; last console lines: ${JSON.stringify(logs.slice(-5))})`);
        await ctx.close(); continue;
      }
      await p1.close();
      srv.site = SITE[B];
      const p2 = await ctx.newPage(); await p2.goto(url, { waitUntil: 'load' });
      const mid = await p2.evaluate(async () => !!(await navigator.serviceWorker.getRegistration())?.installing);
      await p2.close();
      const p3 = await ctx.newPage(); await p3.goto(url, { waitUntil: 'load' });
      const t0 = Date.now(), inB = await controlled(p3, B, LIMIT);
      const aGone = inB && await until(p3, (n) => caches.keys().then((k) => !k.includes(n)), 'b2p-app-' + A, Math.max(1000, LIMIT - (Date.now() - t0)));
      res.push(`${mid ? 'mid-install' : 'installed'}: ${inB ? `B in control after ${Date.now() - t0} ms` : `B NOT in control after ${LIMIT / 1000} s`}${inB && !aGone ? ", A's store STILL THERE" : ''}`);
      await ctx.close();
    }
    srv.site = SITE[A];
    const bad = res.filter((r) => /NOT|STILL|not in/.test(r)).length, mids = res.filter((r) => r.startsWith('mid')).length;
    check(!bad && mids > 0, `tab closed mid-install, reopened: B controls the page and A's store is gone within ${LIMIT / 1000} s in ${TRIES - bad} of ${TRIES} tries (${mids} closed mid-install): ${res.join('; ')}`);
  }

  // ---- T-A4: storage refused ----
  // caches.open is made to reject inside the worker: the served sw.js gets one line in front (a test-only edit)
  console.log('-- storage refused');
  {
    srv.swPrefix = "caches.open = () => Promise.reject(new Error('test: storage refused'));\n";
    const from = srv.log.length;
    const ctx = await newCtx(), pg = await open(ctx);
    const inControl = await controlled(pg, A);
    const r = await build(pg, { set: '11926-1' });
    const stores = await pg.evaluate(() => caches.keys()), edited = srv.log.slice(from).filter((e) => e.rel === '/sw.js' && e.code === 200).length;
    srv.swPrefix = '';
    check(edited > 0 && inControl && /^Done/.test(r.status) && r.dl && !stores.length, `storage refused (edited sw.js served ${edited}x, worker in control ${inControl}, ${stores.length} stores made): set 11926 still builds ("${r.status.slice(0, 60)}")`);
    await ctx.close();
  }

  // ---- T-A5: store limits, with the real trim (every 25 saves) ----
  // The limits are lowered through sw.js's own hook (sw.js?...&ldraw=n): the page's register() call is wrapped so the
  // worker it registers carries the lowered limits; the controller's address shows the hook was used. Only the library
  // store gets enough saves in a test to need trimming (data and libraries stay under 25 saves), so it is the one
  // checked. Saves run side by side, so up to 24 saves after the last trim plus a few in flight may sit over the limit.
  console.log('-- store limits');
  const limited = (q) => `(() => { const reg = ServiceWorkerContainer.prototype.register;
    ServiceWorkerContainer.prototype.register = function (u, o) { return reg.call(this, u + '${q}', o); }; })()`;
  const ldrawCount = async (pg) => (await cacheReport(pg)).filter((e) => e.store === 'b2p-ldraw').length;
  {
    const LIM = 5, OVER = 24 + 4;
    const ctx = await newCtx();
    await ctx.addInitScript(limited('&ldraw=' + LIM));
    const pg = await open(ctx);
    const hooked = await pg.waitForFunction((q) => navigator.serviceWorker?.controller?.scriptURL.includes(q), 'ldraw=' + LIM, { timeout: 30000 }).then(() => true, () => false);
    const from = srv.log.length;
    for (const set of ['11926-1', '11023-1']) await build(pg, { set });
    await settle(pg);
    const asked = new Set(libReqs(from).filter((e) => e.method === 'GET' && e.code === 200).map((e) => e.rel)).size, n = await ldrawCount(pg);
    check(hooked && asked > LIM + OVER && n > 0 && n <= LIM + OVER, `library store, one long visit: ${n} saved after ${asked} different files fetched, limit ${LIM} (+${OVER} between trims and in flight; hook used: ${hooked})`);
    await ctx.close();
  }
  // the worker restarted again and again after fewer saves than the trim interval: the store must still end within
  // its limit. Each round builds one new part, then CDP stops every service worker.
  {
    const LIM = 1, OVER = 24 + 4;
    const ctx = await newCtx();
    await ctx.addInitScript(limited('&ldraw=' + LIM));
    const pg = await open(ctx);
    const hooked = await pg.waitForFunction((q) => navigator.serviceWorker?.controller?.scriptURL.includes(q), 'ldraw=' + LIM, { timeout: 30000 }).then(() => true, () => false);
    const cdp = await ctx.newCDPSession(pg);
    let stops = 0;
    cdp.on('ServiceWorker.workerVersionUpdated', (e) => { for (const v of e.versions) if (v.runningStatus === 'stopped') stops++; });
    await cdp.send('ServiceWorker.enable');
    const parts = ['3001', '3003', '3004', '3005', '3010', '3020', '3022', '3023', '3024', '3040', '3062b', '3069b', '3070b', '3665', '4286'];
    const from = srv.log.length, perRound = [];
    for (const p of parts) {
      const k = srv.log.length;
      await build(pg, { list: `${p},4,1` });
      await settle(pg);
      perRound.push(new Set(libReqs(k).filter((e) => e.method === 'GET' && e.code === 200).map((e) => e.rel)).size);
      await cdp.send('ServiceWorker.stopAllWorkers');
      await pg.waitForTimeout(500);
    }
    const asked = new Set(libReqs(from).filter((e) => e.method === 'GET' && e.code === 200).map((e) => e.rel)).size, n = await ldrawCount(pg);
    check(hooked && stops >= parts.length && Math.max(...perRound) < 25 && asked > LIM + OVER && n <= LIM + OVER,
      `library store across ${parts.length} worker restarts (${stops} stops seen; saves per round ${perRound.join(' ')}, all under 25): ${n} saved after ${asked} files fetched, limit ${LIM} (+${OVER})`);
    await ctx.close();
  }

  // ---- T-A7: a repeat build asks the library for nothing ----
  // The live site drew 429s from GitHub Pages when set 11374 was built three times in a row (25 parts failed after
  // 336 s). With the library's file list, once the service worker has a set's parts, building it again in a new page
  // (nothing kept in memory) must make no library request at all: no file, no list, no lookup.
  console.log('-- repeat build: no library requests');
  for (const withList of [true, false]) {
    srv.list = withList;
    const ctx = await newCtx(), p1 = await open(ctx);
    await controlled(p1, A);
    let from = srv.log.length;
    const a = await build(p1, { set: '11926-1' });
    const first = libReqs(from);
    await settle(p1); await p1.close();
    const p2 = await open(ctx);
    from = srv.log.length;
    const b = await build(p2, { set: '11926-1' });
    const again = libReqs(from), fetched = again.filter((e) => e.method === 'GET' && e.code === 200);   // fallback case: counts downloads (GET 200); a HEAD has no body, and is listed in the tally
    const ok = /^Done/.test(a.status) && /^Done/.test(b.status) && first.length > 0;
    const said = `first build ${first.length} library requests (${tally(first)}), second ${again.length} (${tally(again)}${again.length ? ', e.g. ' + again.slice(0, 3).map((e) => e.rel).join(' ') : ''})`;
    // without a list the loader's lookups in the wrong folders are 404s the worker does not keep: those may repeat,
    // but no file that exists may be fetched again
    if (withList) check(ok && again.length === 0, `with the library list, set 11926 built twice: ${said}`);
    else check(ok && fetched.length === 0, `library published without a list (files.json 404), set 11926 built twice: FALLBACK (the published site always has a list): no existing file downloaded again (GET 200 count ${fetched.length}; HEAD lookups are not downloads, tallied below); ${said}`);
    await ctx.close();
  }
  srv.list = true;
} catch (e) {
  check(false, 'test stopped: ' + e.message.split('\n')[0]);
} finally { await browser.close(); }
console.log(`${((Date.now() - t0) / 1000).toFixed(0)} s`);
console.log(failures.length ? `FAIL (${failures.length})` : 'PASS');
process.exit(failures.length ? 1 : 0);
