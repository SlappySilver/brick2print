// Check how the page and its workers fetch from a host that refuses bursts, as GitHub Pages does (503s, Retry-After):
// requests to the parts library (parts.js, which wraps fetch for three.js too) and the page's own JSON (net.js).
//   node audit/test_fetch.mjs   (no network: a local server plays the host)
import http from 'node:http';
import './polyfill.mjs';
import { setLibrary } from '../parts.js';
import { Worker } from 'node:worker_threads';
import { fetchRetry, once, getJSON, setDeadline, tabId, IN_FLIGHT } from '../net.js';

let mode = 'ok', refuseUntil = 0, hits = [];
const server = http.createServer((req, res) => {
  const now = Date.now();
  if (req.url.endsWith('files.json')) { res.writeHead(404, { Connection: 'close' }).end(); return; }   // no library list: these checks are about the pause (test_listing.mjs covers the list)
  hits.push(now);
  if (mode === 'window' && now < refuseUntil) { res.writeHead(503, { 'Retry-After': '1', Connection: 'close' }).end(); return; }
  if (mode === 'always') { res.writeHead(503, { Connection: 'close' }).end(); return; }
  if (req.url.includes('missing')) { res.writeHead(404, { Connection: 'close' }).end(); return; }
  if (req.url.includes('html')) { res.writeHead(200, { 'Content-Type': 'text/html', Connection: 'close' }).end('<html>'); return; }
  res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' }).end('{"ok":1}');
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
server.unref();
const base = `http://127.0.0.1:${server.address().port}/`;
setLibrary(base + 'ldraw/');

const fails = [];
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) fails.push(what); };

// 1. a burst of 20 library requests while the host refuses for 1 s with Retry-After: 1. Each request must wait out
//    the one shared pause instead of knocking on its own schedule, and all must succeed.
mode = 'window'; hits = []; refuseUntil = Date.now() + 1000;
const t0 = Date.now();
const rs = await Promise.all(Array.from({ length: 20 }, (_, i) => fetch(base + `ldraw/parts/x${i}.dat`)));
const during = hits.filter((t) => t < refuseUntil).length;
check(rs.every((r) => r.ok), `burst of 20 during a 1 s refusal: ${rs.filter((r) => r.ok).length} of 20 succeed`);
check(during <= 20, `the host sees ${during} requests while refusing (20 at most: one each, then everyone waits for Retry-After)`);
check(Date.now() - t0 >= 900, `requests wait out Retry-After: done after ${Date.now() - t0} ms (at least 900)`);

// 1b. the waiting requests go again spread out, not all in the same instant after the pause
const after = hits.filter((t) => t >= refuseUntil).sort((a, b) => a - b);
check(after.length >= 20 && after[after.length - 1] - after[0] >= 150, `after the pause the 20 requests come back spread over ${after.length ? after[after.length - 1] - after[0] : 0} ms (at least 150)`);

// 1c. the pause is shared with the other threads (the page's workers): one thread is told 503 + Retry-After: 1, and
//     a request another thread makes right after waits for the end of that pause instead of knocking at once
mode = 'window'; hits = []; refuseUntil = Date.now() + 1000;
await fetchRetry(base + 'data/a.json', undefined, { capMs: 0 });   // gets the 503 and sets the pause, gives up at once
const w = new Worker(`import { fetchRetry } from ${JSON.stringify(new URL('../net.js', import.meta.url).href)};
  import { parentPort } from 'node:worker_threads';
  const t = Date.now(); const r = await fetchRetry(${JSON.stringify(base + 'data/b.json')});
  parentPort.postMessage({ status: r.status, waited: Date.now() - t });`, { eval: true });
const wr = await new Promise((ok) => w.once('message', ok));
await w.terminate();
check(wr.status === 200 && hits.length === 2, `another thread waits out the shared pause: ${hits.length} requests seen (want 2), it waited ${wr.waited} ms and got ${wr.status}`);

// 1c2. a pause belongs to the server that asked for it: host A answers 503 + Retry-After: 1; a request to host B made
//      during that pause goes out at once, a request to host A waits it out
const seen = [];
const fake = async (u) => { const h = new URL(String(u)).host; seen.push(h); return h === 'a.test' && seen.filter((x) => x === 'a.test').length === 1 ? new Response('', { status: 503, headers: { 'Retry-After': '1' } }) : new Response('{}', { status: 200 }); };
await fetchRetry('http://a.test/x', undefined, { capMs: 0, realFetch: fake });   // A refuses and sets its pause, gives up at once
const tB = Date.now(); const rB = await fetchRetry('http://b.test/y', undefined, { realFetch: fake }); const msB = Date.now() - tB;
const tA = Date.now(); const rA = await fetchRetry('http://a.test/z', undefined, { realFetch: fake }); const msA = Date.now() - tA;
check(rB.status === 200 && msB < 300, `host B during host A's pause goes out at once: ${msB} ms (under 300)`);
check(rA.status === 200 && msA >= 900, `host A waits out its own pause: ${msA} ms (at least 900)`);

// 1d. the build's deadline caps every request, whatever its own cap
mode = 'always'; hits = [];
setDeadline(Date.now() + 1200);
const t2 = Date.now();
const rd = await fetchRetry(base + 'data/c.json', undefined, { capMs: 60000, base: 100 });
setDeadline(null);
check(rd.status === 503 && Date.now() - t2 < 2500, `the build deadline (1.2 s) ends a request whose own cap is 60 s: gave up after ${Date.now() - t2} ms`);

// 1e. the deadline belongs to one tab: a worker of this tab is held to it, a worker of another tab of the site is not
//     (the pause stays shared by every tab)
mode = 'always';
const tabWorker = (tab) => new Worker(`globalThis.name = ${JSON.stringify(JSON.stringify({ tab }))};
  const { fetchRetry } = await import(${JSON.stringify(new URL('../net.js', import.meta.url).href)});
  const { parentPort } = await import('node:worker_threads');
  await new Promise((ok) => setTimeout(ok, 100));   // joined and heard before the deadline is set
  parentPort.postMessage('ready');
  await new Promise((ok) => parentPort.once('message', ok));
  const t = Date.now(); await fetchRetry(${JSON.stringify(base + 'data/d.json')}, undefined, { capMs: 5000, base: 100 });
  parentPort.postMessage(Date.now() - t);`, { eval: true });
const mineW = tabWorker(tabId), otherW = tabWorker('another-tab');
await Promise.all([mineW, otherW].map((w) => new Promise((ok) => w.once('message', ok))));
setDeadline(Date.now() + 800);
mineW.postMessage('go'); otherW.postMessage('go');
const [mineMs, otherMs] = await Promise.all([mineW, otherW].map((w) => new Promise((ok) => w.once('message', ok))));
setDeadline(null);
await Promise.all([mineW.terminate(), otherW.terminate()]);
check(mineMs < 1300 && otherMs >= 1800, `this tab's 0.8 s deadline: its worker gave up after ${mineMs} ms (under 1.3 s), another tab's worker kept its own 5 s limit (${otherMs} ms, at least 1.8 s)`);

// 2. a host that never recovers: the request gives up within its time cap with the host's answer
mode = 'always'; hits = [];
const t1 = Date.now();
const r2 = await fetchRetry(base + 'data/index.json', undefined, { capMs: 2000, base: 100 });
check(r2.status === 503 && Date.now() - t1 < 4000, `a host refusing for good: gives up with 503 after ${Date.now() - t1} ms (cap 2 s), ${hits.length} tries`);

// 3. a 404 is an answer, not a failure to retry
mode = 'ok'; hits = [];
const r3 = await fetchRetry(base + 'missing.json');
check(r3.status === 404 && hits.length === 1, `404 comes back at once (${hits.length} request)`);

// 4. JSON helpers: a 404 or a page that isn't JSON is an error, and a cached failure is forgotten
let attempts = 0;
const shouldFail = { v: true };
const get = once(async () => { attempts++; if (shouldFail.v) throw new Error('down'); return 'data'; });
await get().catch(() => {});
shouldFail.v = false;
check((await get()) === 'data' && attempts === 2, `a failed load is tried again on the next call (${attempts} attempts)`);
check(await getJSON(base + 'missing.json').then(() => false, () => true), 'getJSON: 404 is an error, not an empty result');
check(await getJSON(base + 'html').then(() => false, () => true), 'getJSON: an HTML page is an error');

// at most IN_FLIGHT requests at once (Web Locks: Node's own, as in a browser), the first free slot taken, the wait for
// a slot and a hung request both bounded by the request's time limit
{
  const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
  let now = 0, most = 0;
  const slow = (ms) => async () => { now++; most = Math.max(most, now); await wait(ms); now--; return new Response('x'); };
  const rs = await Promise.all(Array.from({ length: 40 }, () => fetchRetry('http://x/', undefined, { realFetch: slow(20) })));
  check(rs.every((r) => r.status === 200) && most <= IN_FLIGHT && most >= IN_FLIGHT - 1, `40 requests at once: at most ${IN_FLIGHT} in flight (${most}), all answered`);
  const times = [];
  for (let k = 0; k < 4; k++) {   // 5 slots busy for 800 ms, one for 20 ms: a new request must get that one
    const busy = [...Array.from({ length: IN_FLIGHT - 1 }, () => fetchRetry('http://x/', undefined, { realFetch: slow(800) })), fetchRetry('http://x/', undefined, { realFetch: slow(20) })];
    await wait(5);
    const t = Date.now();
    await fetchRetry('http://x/', undefined, { realFetch: slow(20) });
    times.push(Date.now() - t);
    await Promise.all(busy);
  }
  check(times.every((t) => t < 400), `a waiting request takes the first slot to come free (${times.join(', ')} ms; a busy slot holds 800)`);
  // queueing for a slot is not the request's own time: a request with a 150 ms limit, queued 1 s behind busy slots,
  // still gets its turn (a slow phone queues hundreds of healthy requests)
  const holdAll = (ms) => Array.from({ length: IN_FLIGHT }, () => fetchRetry('http://x/', undefined, { realFetch: slow(ms) }));
  let hold = holdAll(1000);
  await wait(5);
  let t = Date.now();
  const q1 = await fetchRetry('http://x/', undefined, { realFetch: slow(20), capMs: 150 }).catch((e) => e);
  check(q1?.status === 200 && Date.now() - t >= 900, `a request queued past its own limit still gets its turn (${q1?.status || q1?.message} after ${Date.now() - t} ms queued; limit 150)`);
  await Promise.all(hold);
  // only the build's deadline ends a queued wait, and that sets no pause for the others (the host refused nothing)
  hold = holdAll(1500);
  await wait(5);
  setDeadline(Date.now() + 300);
  t = Date.now();
  const q2 = await fetchRetry('http://x/', undefined, { realFetch: slow(20) }).catch((e) => e);
  const waited = Date.now() - t;
  setDeadline(null);
  const t3 = Date.now(); await fetchRetry('http://x/', undefined, { realFetch: slow(1), locks: null }); const after = Date.now() - t3;
  check(q2 instanceof Error && q2.queued && waited < 1400 && after < 100, `a stalled build ends a queued wait at its deadline (${waited} ms; deadline 300, a wait gets 1 s at least: ${q2?.message}), with no pause for others (next request ${after} ms)`);
  await Promise.all(hold);
  // the deadline moves on while the request waits (the build made progress): it is not cut
  hold = holdAll(1000);
  await wait(5);
  setDeadline(Date.now() + 300);
  const moved = setTimeout(() => setDeadline(Date.now() + 5000), 200);
  const q3 = await fetchRetry('http://x/', undefined, { realFetch: slow(20) }).catch((e) => e);
  clearTimeout(moved); setDeadline(null);
  check(q3?.status === 200, `a deadline moved on by progress doesn't cut a queued request (${q3?.status || q3?.message})`);
  await Promise.all(hold);
  check(!!globalThis.navigator?.locks, `this Node (${process.version}) has Web Locks, so the slot checks above exercised the cap (Node 24.5 or later)`);
  const hang = (u, init) => new Promise((ok, no) => init?.signal?.addEventListener('abort', () => no(init.signal.reason)));
  t = Date.now();
  const e2 = await fetchRetry('http://x/', undefined, { realFetch: hang, capMs: 200 }).catch((e) => e);
  check(e2 instanceof Error && Date.now() - t < 6500, `a hung request is cut off at its time limit, freeing its slot (${Date.now() - t} ms; limit 200, at least 5000)`);
  await wait(500);   // the cut-off set the shared pause (as any failed try does): let it pass before the next check
}
// offline (the browser says so): a network error is final at once, no retries and no pause for the others
{
  const had = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: false }, configurable: true });
  let tries = 0; const t0 = Date.now();
  const e = await fetchRetry('http://x/', undefined, { realFetch: async () => { tries++; throw new TypeError('Failed to fetch'); } }).catch((err) => err);
  if (had) Object.defineProperty(globalThis, 'navigator', had); else delete globalThis.navigator;
  check(e instanceof TypeError && tries === 1 && Date.now() - t0 < 200, `offline: one try, the error at once (${tries} tries, ${Date.now() - t0} ms)`);
}
console.log(fails.length ? `FAIL (${fails.length})` : 'PASS');
process.exit(fails.length ? 1 : 0);
