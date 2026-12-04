// Brick2Print's service worker: the installed app (and the site) opens and works without a connection for what it
// has already used. Registered by app.js as sw.js?v=<commit> (scripts/stamp.mjs), so each published version is a new
// worker with its own copy of the app's files; it takes over only once every window of the old version is closed,
// so a page that is open keeps its own version's files until it is reloaded. Unstamped (run from the source folder)
// it is not registered, and does nothing if it is.
//
// What is kept, and for how long (audit/test_sw.mjs checks the rules below without a browser):
//   app files    the files of this version, fetched when it installs; older versions' copies deleted when it takes over
//   library list ldraw/files.json?lib=<library release> (scripts/list_ldraw.mjs): kept for good, since its address
//                changes with the library; the last 2 kept
//   set data     data/*.json as fetched (newest answer first, the saved one when there is no connection), at most 300
//   LDraw parts  each library file as a build fetches it (saved one first, refreshed after 30 days), at most 6000
//   libraries    three.js and JSZip from cdn.jsdelivr.net, pinned versions only, at most 40
// The oldest entries go first once a store passes its limit. Only a whole, good answer is ever saved or served from a
// save: never a 5xx, 429, 404, network error, opaque answer or HTML page where a file was asked for. A refusal, network
// error or HTML page is passed on as it came (so the page's retries and shared pause in net.js still see it) unless a
// good saved copy exists, which is served instead; a 404 is always passed on, and removes the saved copy. If storage is refused or full, every request goes to the network, as on a plain page.
//
// The browser stops this worker when idle and starts it again for the next request, so nothing here may rely on
// memory kept between requests: everything below is derived from its own address at each start (VERSION, APP_FILES,
// LIMITS) except `trimmed`, which only makes the first save after each start trim its store, and `inflight`, which
// only merges requests made at the same moment (audit/test_sw.mjs).

const HERE = new URL(self.location.href);
const VERSION = HERE.searchParams.get('v') || '';
// Every file of the published site the page may ask for, exactly as it asks (stamped ones with ?v=); written by
// scripts/stamp.mjs at publish.
const APP_FILES = [];
const APP = 'b2p-app-' + VERSION, LIST = 'b2p-list', DATA = 'b2p-data', PARTS = 'b2p-ldraw', LIBS = 'b2p-libs', PAGES = 'b2p-pages';
const LIMITS = { [LIST]: 2, [DATA]: 300, [PARTS]: 6000, [LIBS]: 40, [PAGES]: 50 };
// Tests may lower the limits by registering sw.js?v=x&data=5&ldraw=20&libs=3 (the site registers it with ?v= only).
for (const [k, name] of [['data', DATA], ['ldraw', PARTS], ['libs', LIBS]]) {
  const n = Number(HERE.searchParams.get(k));
  if (n > 0 && n < LIMITS[name]) LIMITS[name] = Math.max(1, Math.floor(n));   // lower only, never below 1
}
const PART_FRESH_MS = 30 * 864e5;

/** Which store a request belongs to, or null to leave it to the network untouched. */
function kindOf(url, scope, mode, method) {
  const u = new URL(url);
  if (u.origin !== new URL(scope).origin) return /^https:\/\/cdn\.jsdelivr\.net\/npm\/[^/]+@\d[^/]*\//.test(u.href) && method === 'GET' ? 'libs' : null;
  if (!u.pathname.startsWith(new URL(scope).pathname)) return null;
  const path = u.pathname.slice(new URL(scope).pathname.length);
  if (/^ldraw\/files\.json$/.test(path)) return method !== 'GET' ? null : u.searchParams.get('lib') ? 'list' : 'data';   // unversioned: newest first
  if (path.startsWith('ldraw/')) return method === 'GET' || method === 'HEAD' ? 'parts' : null;
  if (method !== 'GET') return null;
  if (mode === 'navigate') return 'page';
  if (path.startsWith('data/')) return 'data';
  return 'app';
}
/** May this answer be saved, or served from a save? Only a whole good file: never a refusal, error or error page. */
function storable(res, kind) {
  if (!res || res.status !== 200 || res.type === 'opaque' || res.type === 'error') return false;
  const type = res.headers.get('content-type') || '';
  return kind === 'page' || !/text\/html/i.test(type);   // GitHub's error pages are HTML; no file the app asks for is
}
/** Set data and library files are kept under their address without ?v=, so a save outlives a new version. */
function keyOf(url, kind) {
  if (kind !== 'data' && kind !== 'parts') return url;
  const u = new URL(url); u.search = ''; return u.href;
}
function fresh(res, now = Date.now()) {
  const d = Date.parse(res.headers.get('date') || '');
  return !Number.isFinite(d) || now - d < PART_FRESH_MS;
}
/** Stores to delete when this version takes over: anything not ours any more. Other versions' app files are deleted
 *  once no page of theirs can be open (oldApps). */
function stale(name) { return name.startsWith('b2p-') && !name.startsWith('b2p-app-') && !(name in LIMITS); }
/** Older versions' app files no open page needs: inUse holds the versions of the open windows (each page says its
 *  version when it loads: PAGES). An open page of an older version keeps its store, since it still asks for its own
 *  files (found by their exact ?v= address in any app store); a window that hasn't said yet is loading the newest page.
 *  Only stores made before this version's: an old worker still answering while a new one installs must not delete
 *  the new one's (seen in Chrome). */
async function oldApps(inUse) {
  const names = await caches.keys(), mine = names.indexOf(APP);   // stores are listed in the order they were made
  return mine < 0 ? [] : names.slice(0, mine).filter((n) => n.startsWith('b2p-app-') && !inUse.has(n.slice(8)));
}
/** Is this page this worker's own version? Its scripts carry ?v=<this version> (scripts/stamp.mjs). */
const ownPage = async (res) => (await res.clone().text()).includes('?v=' + VERSION + '"');

// ---- storage that may be refused: every call falls back to "nothing saved" ----
const quiet = (p) => Promise.resolve().then(p).catch(() => undefined);
// reads never create a store (caches.open would, bringing back one just deleted)
const saved = (name, key) => quiet(() => caches.match(key, name ? { cacheName: name } : undefined));
// a worker replaced while it was still answering must not write into storage any more
const current = () => !self.registration?.active || self.registration.active.scriptURL === self.location.href;
async function trim(name) {
  const c = await caches.open(name), keys = await c.keys();
  for (const k of keys.slice(0, Math.max(0, keys.length - LIMITS[name]))) await c.delete(k);   // oldest first
}
const trimmed = {};   // saves since this start, per store: the first trims, then every 25th (memory is lost at each stop)
function save(name, key, res) {
  return quiet(async () => {
    if (!current()) return;
    await (await caches.open(name)).put(key, res);
    const n = trimmed[name] = (trimmed[name] ?? -1) + 1;
    if (LIMITS[name] && n % 25 === 0) await trim(name);
  });
}
const storeOf = { app: APP, list: LIST, data: DATA, parts: PARTS, libs: LIBS };

async function answer(req, kind) {
  const key = keyOf(req.url, kind), store = storeOf[kind];
  if (kind === 'page') {   // newest page first, so a visit picks up a new version; the saved one with no connection
    const s = await saved(APP, './');
    let r;
    try { r = await fetch(req); } catch (e) { if (s) return s; throw e; }
    if (!s && storable(r, kind) && await ownPage(r)) save(APP, './', r.clone());   // not saved at install: save it now
    dropOld();
    return r.status < 500 || !s ? r : s;
  }
  if (req.method === 'HEAD') {   // parts.js asks HEAD to see which LDraw file exists (when there is no library list)
    const s = await saved(PARTS, key);
    if (s && storable(s, kind)) return new Response(null, { status: 200, headers: s.headers });
    const r = await answerFresh(new Request(req.url), kind, key, store, null);   // fetched whole and saved: asked once
    return new Response(null, { status: r.status, statusText: r.statusText, headers: r.headers });
  }
  // app files: by exact address in any version's store, so an open page of an older version keeps its own files
  const s = await saved(kind === 'app' ? null : store, key), good = s && storable(s, kind) ? s : null;
  if (kind === 'list' && !good) return shared(key, () => answerFresh(req, kind, key, store, null));   // one download for all workers
  return answerFresh(req, kind, key, store, good);
}
// Simultaneous requests for one address share one download (the library list: each worker asks on a first build).
const inflight = new Map();
function shared(key, make) {
  if (!inflight.has(key)) inflight.set(key, make().finally(() => inflight.delete(key)));
  return inflight.get(key).then((r) => r.clone());
}
async function answerFresh(req, kind, key, store, good) {
  if (good && kind !== 'data' && (kind !== 'parts' || fresh(good))) return good;
  let r;
  try { r = await fetch(req); } catch (e) { if (good) return good; throw e; }
  // an app file of another version (a newer page loaded while this worker still answers) is not this version's to
  // keep: saving it would also bring back this store just as the new version deletes it (seen in Chrome)
  const mine = kind !== 'app' || [VERSION, null].includes(new URL(req.url).searchParams.get('v'));
  if (storable(r, kind)) { if (mine) save(store, key, r.clone()); return r; }
  // a refusal (5xx, 429) or a page where a file was asked for (a portal, an error page): a good saved copy beats it.
  // Anything else (a 404 above all) is the real answer: passed on, and a saved copy of a file that is gone is dropped.
  const refused = r.status >= 500 || r.status === 429 || r.type === 'opaque' || (r.status === 200 && !storable(r, kind));
  if (good && refused) return good;
  if (good && r.status === 404) quiet(async () => (await caches.open(store)).delete(key));
  return r;
}

function dropOld() {
  return quiet(async () => {
    const inUse = new Set();
    for (const w of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) {
      const said = await saved(PAGES, 'client/' + w.id);
      if (said) inUse.add(await said.text());
    }
    const old = await oldApps(inUse);
    for (const n of old) await caches.delete(n);
  });
}
/** Save these pinned jsDelivr files and the jsDelivr files they import (their +esm builds import by /npm/ address). */
async function keepLibs(urls) {
  const seen = new Set();
  const todo = urls.filter((u) => kindOf(u, self.registration.scope, 'cors', 'GET') === 'libs');
  while (todo.length && seen.size < 60) {
    const u = todo.shift();
    if (seen.has(u)) continue;
    seen.add(u);
    let r = await saved(LIBS, u);
    if (!r) {
      r = await fetch(u, { mode: 'cors' }).catch(() => null);
      if (!storable(r, 'libs')) continue;
      await save(LIBS, u, r.clone());
    }
    const text = await r.text().catch(() => '');
    for (const m of text.matchAll(/(?:from|import)\s*["'](\/npm\/[^"']+)["']/g)) todo.push(new URL(m[1], u).href);
  }
}

if (VERSION && typeof self.addEventListener === 'function' && typeof caches !== 'undefined') {
  self.addEventListener('install', (ev) => ev.waitUntil(quiet(async () => {
    const c = await caches.open(APP);
    for (let i = 0; i < APP_FILES.length; i += 4) {   // a few at a time: the host refuses bursts
      await Promise.all(APP_FILES.slice(i, i + 4).map(async (f) => {
        for (let n = 0; n < 3; n++) {
          const r = await fetch(f, { cache: f.includes('?v=') ? 'default' : 'no-cache' }).catch(() => null);   // a stamped file may come from the browser's cache; others are checked
          if (storable(r, f === './' ? 'page' : 'app') && (f !== './' || await ownPage(r))) { await c.put(f, r); return; }
          await new Promise((ok) => setTimeout(ok, 1000 * 2 ** n));
        }
      }));   // a file that still fails is saved later, when the page uses it (the page: on the next visit)
    }
    // Take over at once: the page that registered this version is a page of this version, and an open page of an
    // older one still gets its own files (by exact address, from its version's store, kept while it may be open).
    await dropOld();   // Chrome shows this worker as the page's controller up to a second before its activate runs: clear the old store before that
    await self.skipWaiting();
  })));
  self.addEventListener('activate', (ev) => ev.waitUntil(quiet(async () => {
    await dropOld();   // first, and before taking control: a page that sees this worker in control must not still see the old store
    for (const n of await caches.keys()) if (stale(n)) await caches.delete(n);
    for (const n of Object.keys(LIMITS)) await quiet(() => trim(n));   // slow on a full library store
    await self.clients.claim();   // a first visit is looked after from now on, not from its next reload
  })));
  // The page lists the jsDelivr files it loaded before this worker was in control (a first visit), and the files its
  // workers will import: they are saved here, with what they import, so the app opens and builds offline.
  self.addEventListener('message', (ev) => ev.waitUntil(quiet(async () => {
    if (ev.data?.activate) await self.skipWaiting();   // a page asks a waiting version to take over (app.js)
    if (ev.data?.page && ev.source?.id) { await save(PAGES, 'client/' + ev.source.id, new Response(String(ev.data.page))); await dropOld(); }
    if (Array.isArray(ev.data?.keep)) await keepLibs(ev.data.keep);
  })));
  self.addEventListener('fetch', (ev) => {
    const kind = kindOf(ev.request.url, self.registration.scope, ev.request.mode, ev.request.method);
    if (kind) ev.respondWith(answer(ev.request, kind));
  });
}
