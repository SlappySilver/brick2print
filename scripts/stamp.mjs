// Stamp the published site's own script and data URLs with the commit, so browsers never mix a
// cached old file with a new one after an update.   node scripts/stamp.mjs _site <version>
//
// Every quoted string in the site's .js and .html files that is a whole site-relative path to a .js or .json
// file gets ?v=<version>, whatever uses it: import, fetch, getJSON, fetchRetry, new Worker, src=. (Matching only
// some callers left getJSON('data/index.json') and fetchRetry('parts.js') unstamped, 2026-11-23.) Library
// names (three, three/addons/...), full URLs and vendor/ are left alone. audit/test_stamp.mjs checks the result.
import fs from 'node:fs';
import path from 'node:path';

const [dir, ver] = process.argv.slice(2);
// quotes include backticks: data/sets/${bucket(sn)}.json is a template literal
export const SITE_PATH = /(['"`])((?:\.{1,2}\/)*(?:[\w${}()-]+\/)*[\w${}()-]+\.(?:js|json))\1/g;
const isLibrary = (p) => /^three(\/|$)/.test(p);
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
// The service worker's list of app files (sw.js APP_FILES): every published file the page can ask for, written the
// way the page asks for it (with ?v= where this script stamped it), so the installed app has one version's files.
// Set data and the LDraw library are left out: they are saved as they are used, never fetched wholesale.
export function appFiles(dir, stamped, ver) {
  const rel = (f) => path.relative(dir, f).split(path.sep).join('/');
  const files = walk(dir).map(rel).filter((f) => !/^(data|ldraw)\//.test(f) && f !== 'sw.js' && f !== 'index.html'
    && (/\.(js|json|png|svg|webmanifest)$/.test(f)) && !(f.startsWith('vendor/') && !/\.(js|json)$/.test(f)));
  return ['./', ...files.map((f) => (stamped.has(f) ? `${f}?v=${ver}` : f))];
}
if (dir) {
  // a site with a library must have had parts.js pointed at the versioned list first (scripts/list_ldraw.mjs)
  if (fs.existsSync(path.join(dir, 'ldraw')) && fs.readFileSync(path.join(dir, 'parts.js'), 'utf8').includes("const LIST = 'files.json';")) {
    console.error("parts.js still asks for an unversioned files.json: run scripts/list_ldraw.mjs <site>/ldraw <release> <site>/parts.js before stamping");
    process.exit(1);
  }
  let n = 0;
  const stamped = new Set();
  for (const f of walk(dir).filter((f) => /\.(js|html)$/.test(f) && !path.relative(dir, f).split(path.sep).some((d) => d === 'ldraw' || d === 'data'))) {
    const s = fs.readFileSync(f, 'utf8');
    const from = path.posix.dirname(path.relative(dir, f).split(path.sep).join('/'));   // vendor files import relative to themselves
    const t = s.replace(SITE_PATH, (m, q, p) => (isLibrary(p) ? m : (stamped.add(path.posix.normalize(path.posix.join(from, p))), `${q}${p}?v=${ver}${q}`)));
    if (t !== s) { fs.writeFileSync(f, t); n++; }
  }
  const sw = path.join(dir, 'sw.js');
  if (fs.existsSync(sw)) {
    const src = fs.readFileSync(sw, 'utf8');
    if (!src.includes('const APP_FILES = [];')) throw new Error('sw.js has no empty APP_FILES list to fill');
    const list = appFiles(dir, stamped, ver);
    fs.writeFileSync(sw, src.replace('const APP_FILES = [];', `const APP_FILES = ${JSON.stringify(list)};`));
    console.log(`sw.js lists ${list.length} app files`);
  }
  console.log(`stamped ${n} files with ?v=${ver}`);
}
