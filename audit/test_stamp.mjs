// Check scripts/stamp.mjs on a copy of the site's files: afterwards no site-relative .js/.json URL in any page script
// or index.html may lack ?v=, whichever function uses it (import, fetch, getJSON, fetchRetry, Worker, src=), and no
// URL may be glued together from pieces the stamp can't see ('data/' + x + '.json').
//   node audit/test_stamp.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1')), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-'));
const files = fs.readdirSync(ROOT).filter((f) => /\.(js|html)$/.test(f));
for (const f of files) fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
// the rest of a published site, so sw.js's list of app files can be checked against it (data and ldraw: one dummy each)
for (const d of ['bambu', 'vendor', 'icons']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'manifest.webmanifest'), path.join(dir, 'manifest.webmanifest'));
for (const f of ['data/index.json', 'data/sets/1.json', 'ldraw/parts/3001.dat']) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), '{}'); }
// a site with a library: stamping refuses until parts.js points at the versioned list, then goes ahead
const early = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'stamp.mjs'), dir, 'test1'], { encoding: 'utf8' });
const { pointPartsAtList } = await import(new URL('../scripts/list_ldraw.mjs', import.meta.url).href);
const listAddress = pointPartsAtList(path.join(dir, 'parts.js'), 'rel-2026');
const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'stamp.mjs'), dir, 'test1'], { encoding: 'utf8' });
console.log((r.stdout || '').trim(), (r.stderr || '').trim());
const all0 = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? all0(path.join(d, e.name)) : [path.join(d, e.name)]));
const unstamped = [], glued = [];
const vendorJs = all0(path.join(dir, 'vendor')).filter((f) => f.endsWith('.js')).map((f) => path.relative(dir, f).split(path.sep).join('/'));
for (const f of [...files.filter((f) => f !== 'sw.js'), ...vendorJs]) {   // vendor files are stamped too: their own relative imports included   // sw.js's list names unstamped vendor files on purpose (checked below)
  const s = fs.readFileSync(path.join(dir, f), 'utf8');
  for (const m of s.matchAll(/(['"`])([^'"`\s]*?\.(?:js|json)(?:\?[^'"`\s]*)?)\1/g)) {
    const p = m[2];
    if (/^(https?:|\/\/|three(\/|$))/.test(p)) continue;
    if (/^\.(js|json)$/.test(p) || p.startsWith('.json') || p.startsWith('.js')) { glued.push(`${f}: ${m[0]}`); continue; }
    if (p.startsWith('files.json?lib=')) continue;   // the library list: versioned by the library release, not the commit
    if (!/\?v=test1$/.test(p)) unstamped.push(`${f}: ${m[0]}`);
  }
}
// sw.js's list: every app file the published site has, as the page asks for it; no set data, no library
const sw = fs.readFileSync(path.join(dir, 'sw.js'), 'utf8');
const listed = JSON.parse(sw.match(/const APP_FILES = (\[.*?\]);/)?.[1] || '[]');
const onDisk = (u) => fs.existsSync(path.join(dir, u.replace(/\?v=test1$/, '')));
const absent = listed.filter((u) => !onDisk(u) || /^(data|ldraw)\//.test(u));
const all = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? all(path.join(d, e.name)) : [path.join(d, e.name)]));
const site = all(dir).map((f) => path.relative(dir, f).split(path.sep).join('/'));
const appFiles = site.filter((f) => !/^(data|ldraw)\//.test(f) && f !== 'sw.js' && f !== 'index.html' && /\.(js|json|png|svg|webmanifest)$/.test(f) && !(f.startsWith('vendor/') && !f.endsWith('.js')));
const asked = new Set();   // every site URL the stamped files ask for, as written
for (const f of files) for (const m of fs.readFileSync(path.join(dir, f), 'utf8').matchAll(/(['"`])(?:\.\/)?([\w/.-]+\.(?:js|json)\?v=test1)\1/g)) if (!/^data\//.test(m[2])) asked.add(m[2]);
asked.delete('sw.js?v=test1');
const missing = appFiles.filter((f) => !listed.includes(f) && !listed.includes(f + '?v=test1'));
const wrongForm = [...asked].filter((u) => !listed.includes(u));
fs.rmSync(dir, { recursive: true, force: true });
const fails = [];
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) fails.push(what); };
check(!unstamped.length, `every site .js/.json URL stamped (${unstamped.length} not${unstamped.length ? ': ' + unstamped.join(', ') : ''})`);
check(listed[0] === './' && missing.length === 0, `sw.js lists every app file of the site (${listed.length} listed; missing: ${missing.join(', ') || 'none'})`);
check(!absent.length, `every listed file exists, and no set data or library file is listed (${absent.join(', ') || 'ok'})`);
check(asked.size > 5 && wrongForm.length === 0, `every stamped address the page asks for is listed with its stamp (${asked.size} addresses; not listed that way: ${wrongForm.join(', ') || 'none'})`);
check(early.status === 1 && /unversioned files\.json/.test(early.stderr), `stamping a site whose parts.js still asks for the unversioned list fails loudly (exit ${early.status})`);
check(listAddress === 'files.json?lib=rel-2026' && r.status === 0, `pointPartsAtList points it at ${listAddress}, then stamping succeeds (exit ${r.status})`);
check(!glued.length, `no URL glued from pieces (${glued.join(', ') || 'none'})`);
console.log(fails.length ? `FAIL (${fails.length})` : 'PASS');
process.exit(fails.length ? 1 : 0);
