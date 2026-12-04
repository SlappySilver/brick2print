// The LDraw library's file list for parts.js.
//   publish:  node scripts/list_ldraw.mjs <site>/ldraw <library release> <site>/parts.js
//   local:    node scripts/list_ldraw.mjs --local <library folder>      (the list only; for a local copy and tests)
// Writes <library folder>/files.json: every file under it, as a path relative to it ("parts/3001.dat",
// "p/4-4cyli.dat", "LDConfig.ldr"), sorted. parts.js then asks the server only for files that exist, in the right
// folder, first time; a name not in the list is the library's real "not found". GitHub Pages sends it compressed.
// The publish form also points the built parts.js at files.json?lib=<release> (pointPartsAtList): an address that
// changes only with the library, so browsers and sw.js keep it for good. It stops with an error if anything is
// missing: without the rename the site would fetch the 0.8 MB list afresh on every page and worker.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PLACEHOLDER = "const LIST = 'files.json';";

/** Write <dir>/files.json; returns the number of files listed. */
export function writeList(dir) {
  if (!fs.existsSync(path.join(dir, 'LDConfig.ldr'))) throw new Error(`${dir} is not an LDraw library (no LDConfig.ldr)`);
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  const files = walk(dir).map((f) => path.relative(dir, f).split(path.sep).join('/')).filter((f) => f !== 'files.json').sort();
  fs.writeFileSync(path.join(dir, 'files.json'), JSON.stringify(files));
  return files.length;
}

/** Point a built copy of parts.js at files.json?lib=<release>. Returns that address; throws if the release is empty
 *  or parts.js doesn't hold the placeholder exactly once (already pointed, or changed). */
export function pointPartsAtList(partsJs, release) {
  const tag = String(release || '').replace(/[^A-Za-z0-9-]/g, '');
  if (!tag) throw new Error('no library release given: the list address must carry it');
  const src = fs.readFileSync(partsJs, 'utf8');
  if (src.split(PLACEHOLDER).length !== 2) throw new Error(`${partsJs} must contain ${PLACEHOLDER} exactly once`);
  const address = `files.json?lib=${tag}`;
  fs.writeFileSync(partsJs, src.replace(PLACEHOLDER, `const LIST = '${address}';`));
  return address;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  try {
    if (args[0] === '--local' && args.length === 2) {
      console.log(`files.json: ${writeList(args[1])} files (local: parts.js left as it is)`);
    } else if (args.length === 3 && args[0] !== '--local') {
      const [dir, release, partsJs] = args;
      const n = writeList(dir);
      console.log(`files.json: ${n} files, ${fs.statSync(path.join(dir, 'files.json')).size} bytes; parts.js asks for ${pointPartsAtList(partsJs, release)}`);
    } else {
      throw new Error('usage: node scripts/list_ldraw.mjs <site>/ldraw <library release> <site>/parts.js   (or --local <library folder>)');
    }
  } catch (e) { console.error(e.message); process.exit(1); }
}
