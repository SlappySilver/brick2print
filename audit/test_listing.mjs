// Check parts.js with the library's file list (scripts/list_ldraw.mjs) against a local library server:
//   node audit/test_listing.mjs
// With the list, only files that exist are asked for (no 404 probing of parts/, p/, models/, lower case), a part
// the list lacks is "not in LDraw" with no request, and the result matches a load without the list. A list that
// fails to load is asked for again (the load meanwhile works as before); a library without a list (404) works as
// before and the list is not asked for again on every file.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import './polyfill.mjs';
import { loadPart, resolvePart, dropMeshes, setLibrary, newBuild } from '../parts.js';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'));
const ROOT = process.env.LDRAW_DIR || path.join(HERE, '..', '..', 'ldraw');
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
const LIST = JSON.stringify([...['parts', 'p'].flatMap((s) => walk(path.join(ROOT, s))).map((f) => path.relative(ROOT, f).split(path.sep).join('/')), 'LDConfig.ldr']);
const fails = [];
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) fails.push(what); };

let list = 'ok', log = [];   // list: 'ok' | 'none' (404) | 'busy' (503)
const server = http.createServer((req, res) => {
  const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '');
  let status = 404, body = '';
  if (rel === 'files.json') { status = list === 'ok' || list === 'html' ? 200 : list === 'busy' ? 503 : 404; if (status === 200) body = list === 'html' ? '<html>log in</html>' : LIST; }
  else { const f = path.join(ROOT, rel); if (!rel.includes('..') && fs.existsSync(f) && fs.statSync(f).isFile()) { status = 200; body = fs.readFileSync(f); } }
  log.push(`${req.method} ${status} ${rel}`);
  res.writeHead(status, { 'content-type': 'text/plain' });
  res.end(req.method === 'HEAD' ? undefined : body);
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const LIB = `http://127.0.0.1:${server.address().port}/`;
const count = (re) => log.filter((l) => re.test(l)).length;
async function load(id) {   // as the site's worker: resolve, then each file until one has a shape
  for (const f of await resolvePart(id)) { const g = await loadPart(f); dropMeshes(); if (g) return g; }
  return null;
}
const PARTS = ['3001', '3069bpr0001', '6141', '92438', '2780'];

// without a list (404): as before
list = 'none'; setLibrary(LIB); log = [];
const before = [];
for (const p of PARTS) before.push((await load(p))?.mesh.tris.length ?? null);
const probes = count(/ 404 (?!files\.json)/), asks = count(/files\.json/);
check(probes > 0 && asks === 1, `no list: the server is probed as before (${probes} not-found answers), and the list asked for once (${asks})`);

// with the list: the same parts, the same shapes, only files that exist asked for
list = 'ok'; setLibrary(LIB); log = [];
const after = [];
for (const p of PARTS) after.push((await load(p))?.mesh.tris.length ?? null);
check(JSON.stringify(after) === JSON.stringify(before), `with the list, the same shapes (${after.join(', ')})`);
check(count(/ 404 /) === 0 && count(/^HEAD/) === 0, `with the list, no not-found answers and no lookups (${count(/ 404 /)} 404s, ${count(/^HEAD/)} HEADs; ${log.length} requests in all)`);
log = [];
check((await resolvePart('99999zzz')).length === 0 && log.length === 0, `a part the list lacks is not in LDraw, with no request (${log.length})`);
setLibrary(LIB); log = [];   // a fresh page: no loader cache
await load('3001');
check(log.length > 0 && log.every((l) => / 200 /.test(l)), `a part loaded again (fresh caches) asks only for files that exist (${log.length} requests, all 200)`);

// a list that fails to load: the build works as before, and the next build asks for it again
list = 'busy'; setLibrary(LIB); log = [];
check(!!(await load('3001')), 'the list refused (503): parts still load (as before, by probing)');
const tries = count(/files\.json/);   // one ask, retried by net.js while the host refuses
list = 'ok';   // the host recovers mid-build: the failed list is not asked for again in this build
await load('3003'); await load('3010');
check(count(/files\.json/) === tries, `a failed list is remembered for the rest of the build, not asked for again per part (${tries} tries for the first part, ${count(/files\.json/) - tries} more for the next two)`);
newBuild(); log = [];
await load('3004');
check(count(/files\.json/) === 1 && count(/ 404 /) === 0, `the next build asks for it again and uses it (${count(/files\.json/)} asks, ${count(/ 404 /)} 404s)`);
list = 'html'; setLibrary(LIB); log = [];   // a portal or error page answering 200 HTML
await load('3001'); await load('3003');
check(count(/files\.json/) === 1, `an HTML page instead of the list counts as failed and is remembered too (${count(/files\.json/)} asks)`);

server.close();
console.log(fails.length ? `FAIL (${fails.length})` : 'PASS');
process.exit(fails.length ? 1 : 0);
