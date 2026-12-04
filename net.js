// Fetching from the site's own host, which refuses bursts: GitHub Pages answered 88 requests with 503 while the live
// site built set 11374 (2026-11-23). Shared by the page (app.js) and the workers (parts.js, site_worker.js).
//
// One pause per host for the whole page and all its workers: a 503, 429 or other 5xx (or a dropped connection) sets "pause
// until", honouring Retry-After, else 0.25, 0.5, 1, 2, 4 s with jitter, and tells every other worker and the page
// (BroadcastChannel). Waiting requests then go again spread over part of the pause, not all at the same instant.
// A request gives up when its own time passes capMs or the build's deadline (setDeadline) passes, whichever is
// first. Other answers (404 included) come back at once.

const pauses = new Map();   // host -> { until, len }: a pause belongs to the server that asked for it
let deadline = Infinity;
// This tab's id: the page makes one, its workers get it in their name (app.js). The pause is shared by every tab of
// the site (they all hit one host), the build deadline only within one tab.
export const tabId = (() => { try { return JSON.parse(globalThis.name || '{}').tab || null; } catch { return null; } })() || Math.random().toString(36).slice(2);
const tabChannel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('brick2print-build-' + tabId) : null;
tabChannel?.unref?.();
if (tabChannel) tabChannel.onmessage = ({ data }) => { if (data && 'deadline' in data) deadline = data.deadline ?? Infinity; };
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('brick2print-host') : null;
channel?.unref?.();   // Node: don't keep a process alive for it
// A worker started after a pause began asks the others what holds now; its first request waits up to 50 ms for an
// answer (one reply is enough).
let heard;
const hello = new Promise((ok) => { heard = ok; setTimeout(ok, channel ? 50 : 0); });
if (channel) {
  channel.onmessage = ({ data }) => {
    if (!data) return;
    if (data.ask) { for (const [host, p] of pauses) if (p.until > Date.now()) channel.postMessage({ host, until: p.until, len: p.len }); if (deadline !== Infinity) tabChannel?.postMessage({ deadline }); return; }
    if (data.until > (pauses.get(data.host)?.until ?? 0)) pauses.set(data.host, { until: data.until, len: data.len || pauses.get(data.host)?.len || 0 });
    heard();
  };
  channel.postMessage({ ask: 1 });
}
const retryAfterMs = (r) => {
  const v = r.headers?.get?.('retry-after');
  if (!v) return 0;
  const s = Number(v);
  return Number.isFinite(s) ? s * 1000 : Math.max(0, Date.parse(v) - Date.now()) || 0;
};
function pause(host, ms) {
  const until = Date.now() + ms;
  if (until <= (pauses.get(host)?.until ?? 0)) return;
  pauses.set(host, { until, len: ms });
  channel?.postMessage({ host, until, len: ms });
}
// The server a request goes to (relative addresses resolve against the page or worker); '' when unreadable.
const hostOf = (input) => { try { return new URL(input?.url ?? String(input), globalThis.location?.href).host; } catch { return ''; } };

/** The build's own time limit, for this tab's page and workers only; null lifts it. */
export function setDeadline(ts) {
  deadline = ts ?? Infinity;
  tabChannel?.postMessage({ deadline: ts ?? null });
}

// At most 6 requests in flight at once across this site's tabs, page and workers (Web Locks, shared by the whole
// site): a browser's usual limit per host, so one visitor's first build of a big set can't draw 429 by itself. The
// shared pause above still handles a refusal. A request takes the first slot to come free. Time spent queued for a
// slot is not the request's own time: on a slow phone hundreds of healthy requests queue behind each other. Only the
// build's deadline (setDeadline, moved on by every answer: app.js) ends a queued wait, and that ends the request
// without telling the others to pause, since the host refused nothing. Without Web Locks nothing is held back.
export const IN_FLIGHT = 6;
const QUEUED_TOO_LONG = 'the build stopped making progress while this request waited for a connection';
function inTurn(fn, locks) {
  if (!locks?.request) return fn();
  return new Promise((ok, no) => {
    let mine = false, late;
    const stop = new AbortController(), from = Date.now();
    const check = () => {   // the deadline moves while we wait: look again when it would pass (a wait gets 1 s at least)
      if (mine) return;
      if (deadline !== Infinity && Date.now() >= Math.max(deadline, from + 1000)) { stop.abort(); no(Object.assign(new Error(QUEUED_TOO_LONG), { queued: true })); return; }
      late = setTimeout(check, deadline === Infinity ? 60000 : Math.min(60000, Math.max(50, Math.max(deadline, from + 1000) - Date.now())));
    };
    check();
    for (let k = 0; k < IN_FLIGHT; k++) {   // queue on every slot; the first one granted runs it, the others are dropped
      locks.request('brick2print-net-' + k, { signal: stop.signal }, async () => {
        if (mine) return;   // another slot came first (granted together): hand this one straight back
        mine = true; clearTimeout(late); stop.abort();
        try { ok(await fn()); } catch (e) { no(e); }
      }).catch(() => {});   // the dropped requests reject with AbortError
    }
  });
}
// A request that gets no answer is cut off at its time limit, so it can't hold its slot for ever. Only the wait for
// the answer is timed: once it starts arriving the timer stops, so a slow download of the file itself is never cut.
// A try once started gets at least 5 s, even a last one.
async function timed(realFetch, input, init, until) {
  const cut = new AbortController(), timer = setTimeout(() => cut.abort(new Error('no answer within the time limit')), Math.max(5000, until - Date.now()));
  const signal = init?.signal ? (AbortSignal.any ? AbortSignal.any([init.signal, cut.signal]) : init.signal) : cut.signal;
  try { return await realFetch(input, { ...init, signal }); } finally { clearTimeout(timer); }
}

/** fetch() that rides out a host refusing a burst. Resolves with the last answer, or throws the last network error.
 *  capMs: the request's own time, counted from when it first holds a connection slot (queueing is not counted). */
export async function fetchRetry(input, init, { capMs = 30000, base = 250, realFetch = fetchRetry.realFetch || globalThis.fetch.bind(globalThis), locks = globalThis.navigator?.locks } = {}) {
  await hello;
  const host = hostOf(input);
  let start = null, r, err;   // start: when it first held a slot
  const giveUp = () => Math.min((start ?? Date.now()) + capMs, deadline);
  for (let n = 0; ; n++) {
    const hold = pauses.get(host), wake = hold && hold.until > Date.now() ? hold.until + Math.random() * Math.max(base, hold.len / 2) : 0;   // spread the wake-ups
    if (n > 0 && wake > giveUp()) { if (r) return r; throw err; }   // the pause (this one's or another worker's) runs past the limit
    if (wake) await sleep(Math.min(wake, giveUp()) - Date.now());   // the first try waits no later than the limit
    const prev = r;
    r = undefined; err = undefined;
    try { r = await inTurn(() => { start ??= Date.now(); return timed(realFetch, input, init, giveUp()); }, locks); } catch (e) { err = e; }
    if (err?.queued) { if (prev) return prev; throw err; }   // the build stalled, not the host: no pause for the others
    if (err && globalThis.navigator?.onLine === false) throw err;   // offline: no retry can help, say so at once
    if (r && !(r.status >= 500 || r.status === 429)) return r;
    const delay = Math.max(r ? retryAfterMs(r) : 0, base * 2 ** Math.min(n, 4) * (0.5 + Math.random()));
    pause(host, delay);   // even when this request gives up, the others are told to hold back
    if (Date.now() + delay > giveUp()) { if (r) return r; throw err; }
  }
}

/** The jsDelivr files a parts worker imports (site_worker.js), from the page's import map: three.js's resolved (+esm)
 *  builds, since a worker has no import map. The page also lists them for sw.js to keep for offline use (app.js). */
export const workerLibs = (imports) => [imports.three.replace(/build\/three\.module\.js$/, '+esm'), imports['three/addons/'] + 'loaders/LDrawLoader.js/+esm'];

/** A cached async result that forgets a failure, so the next call tries again instead of repeating the error. */
export function once(make) {
  let p = null;
  return () => (p ??= make().catch((e) => { p = null; throw e; }));
}

/** JSON from the site's host; a non-2xx answer is an error, never an empty result. */
export async function getJSON(url) {
  const r = await fetchRetry(url);
  if (!r.ok) throw new Error(`${url} answered ${r.status}`);
  return r.json();
}
