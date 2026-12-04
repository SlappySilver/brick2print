// Check sw.js's rules without a browser: sw.js runs in a Node sandbox with a fake network and fake storage.
//   node audit/test_sw.mjs
// Covers: which requests it looks after; never saving or serving a refusal, error, opaque answer or HTML error page;
// refusals passed on as they came (so net.js still pauses and retries); saved files served with no connection;
// LDraw HEAD lookups answered from a save; old versions' stores deleted, the others kept; stores trimmed to their
// limit; storage that throws leaves plain network answers.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1')), '..');
const SRC = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
const SCOPE = 'https://example.test/brick2print/';
const fails = [];
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) fails.push(what); };

function res(status, body = 'x', type = 'application/octet-stream', extra = {}) {
  const r = new Response(status === 204 || status === 304 ? null : body, { status, headers: { 'content-type': type, ...extra } });
  return r;
}
// fake CacheStorage: Map of name -> Map(url -> Response); insertion order is age
function fakeCaches({ broken = false } = {}) {
  const stores = new Map();
  const open = async (name) => {
    if (broken) throw new Error('storage refused');
    if (!stores.has(name)) stores.set(name, new Map());
    const m = stores.get(name), k = (q) => new URL(typeof q === 'string' ? q : q.url, SCOPE + 'sw.js').href;
    return {
      match: async (q) => m.get(k(q))?.clone(),
      put: async (q, r) => { m.delete(k(q)); m.set(k(q), r.clone()); },
      keys: async () => [...m.keys()].map((u) => new Request(u)),
      delete: async (q) => m.delete(k(q)),
    };
  };
  const key = (q) => new URL(typeof q === 'string' ? q : q.url, SCOPE + 'sw.js').href;
  // caches.match never creates a store, as in the browser
  const match = async (q, o) => { if (broken) throw new Error('storage refused'); for (const [n, m] of stores) if (!o?.cacheName || o.cacheName === n) { const r = m.get(key(q)); if (r) return r.clone(); } };
  return { stores, open, match, keys: async () => [...stores.keys()], delete: async (n) => stores.delete(n) };
}
function load({ version = 'abc', caches = fakeCaches(), net, on } = {}) {
  const ctx = vm.createContext({ self: { location: { href: SCOPE + 'sw.js' + (version ? '?v=' + version : '') }, addEventListener: on }, caches, fetch: (q) => net(q), URL, Response, Request, Promise, setTimeout, console });
  const api = vm.runInContext(SRC + '\n;({ kindOf, storable, keyOf, fresh, stale, oldApps, answer, save, APP, LIMITS })', ctx);
  return { ...api, caches };
}
const req = (u, { method = 'GET', mode = 'cors' } = {}) => ({ url: SCOPE + u, method, mode });   // what answer() reads of a request
const settle = () => new Promise((ok) => setTimeout(ok, 20));

// 1. which requests it looks after
let sw = load({ net: async () => res(200) });
check(sw.kindOf(SCOPE + 'app.js?v=abc', SCOPE, 'cors', 'GET') === 'app', 'its own script is an app file');
check(sw.kindOf(SCOPE, SCOPE, 'navigate', 'GET') === 'page', 'opening the app is the page');
check(sw.kindOf(SCOPE + 'data/sets/12.json?v=abc', SCOPE, 'cors', 'GET') === 'data', 'set data is data');
check(sw.kindOf(SCOPE + 'ldraw/parts/3001.dat', SCOPE, 'cors', 'HEAD') === 'parts', 'an LDraw HEAD lookup is a part');
check(sw.kindOf('https://cdn.jsdelivr.net/npm/three@0.169.0/+esm', SCOPE, 'cors', 'GET') === 'libs', 'pinned three.js is a library');
check(sw.kindOf('https://cdn.jsdelivr.net/npm/three/+esm', SCOPE, 'cors', 'GET') === null, 'an unpinned library is left alone');
check(sw.kindOf('https://fonts.googleapis.com/css2?x', SCOPE, 'no-cors', 'GET') === null, 'other sites are left alone');
check(sw.kindOf(SCOPE + 'app.js', SCOPE, 'cors', 'POST') === null, 'a POST is left alone');
check(sw.kindOf('https://example.test/other/app.js', SCOPE, 'cors', 'GET') === null, 'pages outside the app are left alone');
check(sw.keyOf(SCOPE + 'data/sets/12.json?v=abc', 'data') === SCOPE + 'data/sets/12.json', 'set data is kept without its ?v= (outlives a new version)');
check(sw.keyOf(SCOPE + 'app.js?v=abc', 'app') === SCOPE + 'app.js?v=abc', "app files are kept with their ?v= (one version's files only)");

// 2. what may be saved or served from a save
check(sw.storable(res(200), 'parts'), 'a good file may be saved');
for (const s of [503, 500, 429, 404, 206]) check(!sw.storable(res(s), 'parts'), `a ${s} is never saved`);
check(!sw.storable(res(200, '<html>', 'text/html; charset=utf-8'), 'data'), 'an HTML page where data was asked for is never saved');
check(sw.storable(res(200, '<html>', 'text/html'), 'page'), 'the page itself is HTML and may be saved');
check(!sw.storable(Response.error(), 'libs'), 'a network error is never saved');
check(!sw.storable({ status: 0, type: 'opaque', headers: new Headers() }, 'libs'), 'an opaque answer (no way to see it is good) is never saved');

// 3. answers: refusals pass through and are not saved; good answers are saved and served offline
let online = true, calls = 0, next = () => res(200, 'part', 'text/plain');
sw = load({ net: async () => { calls++; if (!online) throw new TypeError('Failed to fetch'); return next(); } });
next = () => res(503, 'busy', 'text/html', { 'retry-after': '2' });
let r = await sw.answer(req('ldraw/parts/3001.dat'), 'parts'); await settle();
check(r.status === 503 && r.headers.get('retry-after') === '2', 'a 503 reaches the page as it came (net.js pauses and retries)');
check(!sw.caches.stores.get('b2p-ldraw')?.size, 'and is not saved');
next = () => res(200, '<html>404</html>', 'text/html');
await sw.answer(req('ldraw/parts/3001.dat'), 'parts'); await settle();
check(!sw.caches.stores.get('b2p-ldraw')?.size, 'an HTML error page with status 200 is not saved');
next = () => res(200, '1 16 0 0 0', 'text/plain', { date: new Date().toUTCString() });
await sw.answer(req('ldraw/parts/3001.dat'), 'parts'); await settle();
check(sw.caches.stores.get('b2p-ldraw')?.size === 1, 'a good part file is saved');
online = false; calls = 0;
r = await sw.answer(req('ldraw/parts/3001.dat'), 'parts');
check(r.status === 200 && (await r.text()) === '1 16 0 0 0' && calls === 0, 'a saved part is served without asking the network');
r = await sw.answer(req('ldraw/parts/3001.dat', { method: 'HEAD' }), 'parts');
check(r.status === 200 && calls === 0, 'a HEAD lookup for a saved part is answered 200 offline');
let threw = false; try { await sw.answer(req('ldraw/parts/9999.dat', { method: 'HEAD' }), 'parts'); } catch { threw = true; }
check(threw, 'an unsaved part offline is a network error (net.js stops at once when offline), never a made-up answer');
online = true;
next = () => res(503, 'busy', 'text/html');
const old = res(200, 'old', 'text/plain', { date: new Date(Date.now() - 40 * 864e5).toUTCString() });
await (await sw.caches.open('b2p-ldraw')).put(SCOPE + 'ldraw/parts/3002.dat', old);
r = await sw.answer(req('ldraw/parts/3002.dat'), 'parts');
check((await r.text()) === 'old', 'a part saved over 30 days ago is asked for again, and kept when the host refuses');
next = () => res(200, 'new', 'text/plain', { date: new Date().toUTCString() });
r = await sw.answer(req('ldraw/parts/3002.dat'), 'parts'); await settle();
check((await r.text()) === 'new', 'and replaced when the host answers');

// set data: newest first, the saved copy offline
next = () => res(200, '{"a":1}', 'application/json');
await sw.answer(req('data/sets/1.json?v=abc'), 'data'); await settle();
next = () => res(200, '{"a":2}', 'application/json'); calls = 0;
r = await sw.answer(req('data/sets/1.json?v=def'), 'data'); await settle();
check((await r.text()) === '{"a":2}' && calls === 1, 'set data is asked for again when online (newest answer)');
online = false;
r = await sw.answer(req('data/sets/1.json?v=zzz'), 'data');
check((await r.text()) === '{"a":2}', 'offline, the saved set data is served, whichever version asks');

// the page: newest first, the saved one offline; a refused page falls back to the saved one
online = true; next = () => res(200, '<html>new</html>', 'text/html');
await (await sw.caches.open(sw.APP)).put('./', res(200, '<html>saved</html>', 'text/html'));
r = await sw.answer(req('', { mode: 'navigate' }), 'page');
check((await r.text()) === '<html>new</html>', 'opening the app online gets the newest page (a new version is picked up)');
online = false;
r = await sw.answer(req('?set=1', { mode: 'navigate' }), 'page');
check((await r.text()) === '<html>saved</html>', 'opening the app offline gets the saved page');
online = true; next = () => res(503, 'busy', 'text/html');
r = await sw.answer(req('', { mode: 'navigate' }), 'page');
check((await r.text()) === '<html>saved</html>', 'a refused page falls back to the saved one');

// 4. a new version: old app stores go, the others stay
check(sw.stale('b2p-old-store') && !sw.stale('b2p-app-old') && !sw.stale(sw.APP) && !sw.stale('b2p-ldraw') && !sw.stale('b2p-data') && !sw.stale('b2p-libs') && !sw.stale('other-site'), "taking over deletes stores no longer used, and leaves other versions' app files to oldApps");
{   // an older store made before this version's, a newer one after it: only the older one may go
  const c = fakeCaches(), w = load({ caches: c, net: async () => res(200) });
  await c.open('b2p-app-old'); await c.open(w.APP); await c.open('b2p-app-newer');
  const gone = await w.oldApps(new Set());
  check(gone.join() === 'b2p-app-old', `a newer version's store, made while this worker still answers, is never deleted by it (would delete: ${gone.join(' ')})`);
}
sw = load({ net: async () => res(200) });   // fresh storage: the old version's store first, then this one's
await (await sw.caches.open('b2p-app-old')).put(SCOPE + 'app.js?v=old', res(200, 'old app', 'text/javascript'));
await sw.caches.open(sw.APP);
const one = await sw.oldApps(new Set(['abc'])), two = await sw.oldApps(new Set(['abc', 'old']));
check(one.includes('b2p-app-old') && !one.includes(sw.APP) && two.length === 0, `an older version's app files go once no open page is of that version, and stay while one is (${one.join(' ')} | ${two.join(' ') || 'kept'})`);
{   // a newer version's file, asked through this (older) worker: passed on, not kept in this version's store
  const w = load({ net: async () => res(200, 'new app', 'text/javascript') });
  await w.answer(req('app.js?v=zzz-newer'), 'app'); await w.answer(req('app.js?v=abc'), 'app'); await settle();
  const kept = [...(w.caches.stores.get(w.APP)?.keys() || [])];
  check(kept.length === 1 && kept[0].endsWith('v=abc'), `only this version's own app files are kept in its store (${kept.join(' ')})`);
}
r = await sw.answer(req('app.js?v=old'), 'app');
check((await r.text()) === 'old app', "an open page of an older version gets its own files from its version's store, not the network");
{
  const w = load({ net: async () => res(404) });   // nothing to save: only reads happen
  for (const [u, k] of [['ldraw/parts/none.dat', 'parts'], ['data/sets/x.json', 'data'], ['app.js?v=abc', 'app']]) await w.answer(req(u), k);
  check(w.caches.stores.size === 0, `reading never creates a store, so a deleted one stays deleted (${[...w.caches.stores.keys()].join(' ') || 'none made'})`);
}

check(sw.kindOf(SCOPE + 'ldraw/files.json?v=abc', SCOPE, 'cors', 'GET') === 'data' && sw.keyOf(SCOPE + 'ldraw/files.json?v=abc', 'data') === SCOPE + 'ldraw/files.json', "the library's list is newest-first like set data, kept without ?v=");
// tests may lower the limits through sw.js's address; never raise them
{
  const ctx = (q) => vm.runInContext(SRC + '\n;LIMITS', vm.createContext({ self: { location: { href: SCOPE + 'sw.js?v=a' + q } }, URL, Response, Request, Promise, setTimeout }));
  const low = ctx('&data=5&ldraw=20&libs=3'), high = ctx('&ldraw=99999&data=-1'), none = ctx(''), tiny = ctx('&ldraw=0.5&libs=1.7');
  check(tiny['b2p-ldraw'] === 1 && tiny['b2p-libs'] === 1, `a fractional limit is at least 1, never 0 (${tiny['b2p-ldraw']}, ${tiny['b2p-libs']})`);
  check(low['b2p-data'] === 5 && low['b2p-ldraw'] === 20 && low['b2p-libs'] === 3, 'sw.js?data=5&ldraw=20&libs=3 lowers the limits (for tests)');
  check(high['b2p-ldraw'] === 6000 && high['b2p-data'] === 300 && none['b2p-ldraw'] === 6000, 'an address can never raise them, and the site keeps 300 / 6000 / 40');
}

// the library list, versioned by release: kept for good (no request once saved); unversioned: newest first
{
  let n = 0;
  const w = load({ net: async () => { n++; return res(200, '["parts/3001.dat"]', 'application/json'); } });
  check(w.kindOf(SCOPE + 'ldraw/files.json?lib=abc12', SCOPE, 'cors', 'GET') === 'list', 'files.json?lib=<release> is the library list');
  await w.answer(req('ldraw/files.json?lib=abc12'), 'list'); await settle();
  await w.answer(req('ldraw/files.json?lib=abc12'), 'list');
  check(n === 1, `a versioned list is asked for once, then served from the save (${n} requests)`);
}
// workers asking for the list at the same moment share one download
{
  let n = 0;
  const w = load({ net: async () => { n++; await new Promise((ok) => setTimeout(ok, 30)); return res(200, '["p/x.dat"]', 'application/json'); } });
  const both = await Promise.all([1, 2, 3].map(() => w.answer(req('ldraw/files.json?lib=r2'), 'list').then((r) => r.text())));
  check(n === 1 && both.every((t) => t === '["p/x.dat"]'), `3 workers asking for the list at once: one download, all answered (${n} downloads)`);
}
// a 404 is the real answer: passed on even when a saved copy exists, and the saved copy is dropped
{
  const w = load({ net: async () => res(404, 'gone', 'text/html') });
  await (await w.caches.open('b2p-ldraw')).put(SCOPE + 'ldraw/parts/old.dat', res(200, 'part', 'text/plain', { date: new Date(Date.now() - 40 * 864e5).toUTCString() }));
  const r404 = await w.answer(req('ldraw/parts/old.dat'), 'parts'); await settle();
  check(r404.status === 404 && !w.caches.stores.get('b2p-ldraw').size, `a file gone from the site answers 404 and its saved copy is dropped (${r404.status}, ${w.caches.stores.get('b2p-ldraw').size} kept)`);
}
// a captive portal (or any error page) answering 200 HTML: a good saved copy is served instead
{
  const w = load({ net: async () => res(200, '<html>log in to the wifi</html>', 'text/html') });
  await (await w.caches.open('b2p-ldraw')).put(SCOPE + 'ldraw/parts/1.dat', res(200, 'part', 'text/plain', { date: new Date(Date.now() - 40 * 864e5).toUTCString() }));
  await (await w.caches.open('b2p-data')).put(SCOPE + 'data/sets/9.json', res(200, '{"s":1}', 'application/json'));
  const p1 = await (await w.answer(req('ldraw/parts/1.dat'), 'parts')).text(), d1 = await (await w.answer(req('data/sets/9.json?v=a'), 'data')).text();
  check(p1 === 'part' && d1 === '{"s":1}', `an HTML page where a file was asked for gives way to the saved copy (${p1}, ${d1})`);
}
// the page: saved when it is this version's own (its scripts carry ?v=<this version>), not another version's
{
  const w = load({ net: async () => res(200, '<script src="app.js?v=abc"></script>', 'text/html') });
  await w.answer(req('', { mode: 'navigate' }), 'page'); await settle();
  const own = !!w.caches.stores.get(w.APP)?.size;
  const w2 = load({ net: async () => res(200, '<script src="app.js?v=newer"></script>', 'text/html') });
  await w2.answer(req('', { mode: 'navigate' }), 'page'); await settle();
  check(own && !w2.caches.stores.get(w2.APP)?.size, "a page missed at install is saved on a later visit, only if it is this version's own");
}
// unstamped (run from the source folder): the worker does nothing
{
  const heard = [];
  load({ version: '', on: (t) => heard.push(t), net: async () => res(200) });
  const stamped = [];
  load({ version: 'abc', on: (t) => stamped.push(t), net: async () => res(200) });
  check(heard.length === 0 && stamped.includes('fetch'), `unstamped, it answers nothing (${heard.length} listeners; stamped: ${stamped.join(', ')})`);
}

// 5. limits: a store never passes its limit for long
sw = load({ net: async () => res(200) });
const lim = sw.LIMITS['b2p-libs'];
for (let k = 0; k < lim + 30; k++) await sw.save('b2p-libs', `https://cdn.jsdelivr.net/npm/x@1/${k}.js`, res(200));
const kept = [...sw.caches.stores.get('b2p-libs').keys()];
check(kept.length <= lim + 25 && kept.includes(`https://cdn.jsdelivr.net/npm/x@1/${lim + 29}.js`) && !kept.includes('https://cdn.jsdelivr.net/npm/x@1/0.js'), `a store over its limit drops its oldest entries (${kept.length} kept, limit ${lim}, checked every 25 saves)`);
// the browser stops the worker when idle: a store grown past its limit by earlier runs is trimmed by the first save
// after a start, however few saves each run makes
{
  const shared = fakeCaches();
  for (let run = 0; run < 12; run++) {   // 12 short runs of 10 saves each: 120 saves, limit 40
    const w = load({ caches: shared, net: async () => res(200) });
    for (let k = 0; k < 10; k++) await w.save('b2p-libs', `https://cdn.jsdelivr.net/npm/y@1/${run * 10 + k}.js`, res(200));
  }
  const n = shared.stores.get('b2p-libs').size;
  check(n <= lim + 10, `short runs (stopped after 10 saves each) never let a store grow past its limit for long (${n} kept, limit ${lim})`);
}

// 6. storage refused: every request still gets the network's answer
sw = load({ caches: fakeCaches({ broken: true }), net: async () => res(200, 'net', 'text/plain') });
r = await sw.answer(req('ldraw/parts/3001.dat'), 'parts');
check((await r.text()) === 'net', 'with storage refused, a part still comes from the network');
r = await sw.answer(req('app.js?v=abc'), 'app');
check((await r.text()) === 'net', 'and so does an app file');

console.log(fails.length ? `FAIL (${fails.length})` : 'PASS');
process.exit(fails.length ? 1 : 0);
