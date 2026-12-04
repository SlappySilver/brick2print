// Brick measurements can't drift unnoticed: build a 2x4 brick (3001) and a 2x4 plate (3020) exactly as the page does
// (loadPart through a local copy of the LDraw library) and measure the finished mesh like a caliper, never reading
// parts.js's constants. Sizes are in millimetres.
//   node audit/test_dimensions.mjs              (LDRAW_DIR, else ../ldraw next to the repository, as test_loading.mjs)
//   node audit/test_dimensions.mjs --selftest   (also: change ONE constant of a temporary copy of parts.js at a time,
//                                                and require exactly that size's check to go red)
// Tolerance, every size: 0.02 mm. The mesh is exact to well under 0.001 mm (float32, welding at 4e-5 mm, coordinates
// written to 1e-4 LDU), while the smallest step anyone tunes these sizes in is 0.05 mm (parts.js, "fit test"), so
// 0.02 catches any deliberate or accidental change of one tuning step and cannot be tripped by number noise.
// Stud and tube cylinders are 96-sided: "across the flats" is the narrowest caliper width over all directions,
// "across the corners" the widest (they differ by 0.003 mm on a stud, far below the tolerance). The checks use the
// flats, which is the size parts.js documents.
// Left out (cannot be measured reliably from this mesh alone): the stud's open bottom and the tube wall's height
// (a tube is welded to the ceiling and ends at the floor plane, so its height is the hollow's depth, already checked
// for the plate); the brick's roof thickness (not a size we set; LDraw's own).
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import './polyfill.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.LDRAW_DIR || path.join(HERE, '..', '..', 'ldraw');   // else ldraw/ next to the repository
const TOL = 0.02;
const t0 = Date.now();
const server = http.createServer((req, res) => {
  const p = path.join(ROOT, decodeURIComponent(new URL(req.url, 'http://x/').pathname));
  fs.stat(p, (e, st) => {
    if (e || !st.isFile()) { res.writeHead(404, { Connection: 'close' }).end(); return; }
    res.writeHead(200, { 'Content-Length': st.size, Connection: 'close' });
    fs.createReadStream(p).pipe(res);
  });
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
server.unref();
const LIB = `http://127.0.0.1:${server.address().port}/`;
const NATIVE_FETCH = globalThis.fetch;   // each import of parts.js wraps fetch (and sets net.js's real fetch): start every build from the plain one

// ---- measuring: from verts (x, y, z mm) and tris (index triplets) only ----
const widths = (pts) => {   // caliper width over 384 directions: [narrowest (flats), widest (corners)]
  let lo = Infinity, hi = 0;
  for (let k = 0; k < 384; k++) {
    const c = Math.cos((Math.PI * k) / 384), s = Math.sin((Math.PI * k) / 384);
    let a = Infinity, b = -Infinity;
    for (const [x, y] of pts) { const d = x * c + y * s; a = Math.min(a, d); b = Math.max(b, d); }
    lo = Math.min(lo, b - a); hi = Math.max(hi, b - a);
  }
  return [lo, hi];
};
const gaps = (vals) => {   // distances between neighbouring distinct values (0.5 mm apart or less = the same)
  const s = [...vals].sort((a, b) => a - b), u = s.filter((v, i) => i === 0 || v - s[i - 1] > 0.5);
  return u.slice(1).map((v, i) => v - u[i]);
};
function measure(m) {
  const { verts: V, tris: T } = m, P = (i) => [V[3 * i], V[3 * i + 1], V[3 * i + 2]];
  const up = new Map(), down = new Map(), flatUp = [];   // horizontal faces: total area per height (µm key)
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < V.length; i += 3) { minX = Math.min(minX, V[i]); maxX = Math.max(maxX, V[i]); minY = Math.min(minY, V[i + 1]); maxY = Math.max(maxY, V[i + 1]); maxZ = Math.max(maxZ, V[i + 2]); }
  for (let t = 0; t < T.length; t += 3) {
    const p = [P(T[t]), P(T[t + 1]), P(T[t + 2])];
    const u = [0, 1, 2].map((k) => p[1][k] - p[0][k]), w = [0, 1, 2].map((k) => p[2][k] - p[0][k]);
    const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]], len = Math.hypot(...n);
    if (len < 1e-9 || Math.abs(n[2]) / len < 0.999 || Math.max(...p.map((q) => q[2])) - Math.min(...p.map((q) => q[2])) > 1e-3) continue;
    const key = Math.round(p[0][2] * 1000), map = n[2] > 0 ? up : down;
    map.set(key, (map.get(key) || 0) + len / 2);
    if (n[2] > 0 && Math.abs(p[0][2] - maxZ) < 1e-3) flatUp.push(T.slice(t, t + 3));
  }
  const biggest = (map, above) => [...map].filter(([k]) => k > above).sort((a, b) => b[1] - a[1])[0]?.[0] / 1000;
  const top = biggest(up, -1), ceiling = biggest(down, 100);   // the body's top face is the largest face facing up; the hollow's ceiling the largest facing down above the bottom
  // studs: connected groups of top-most faces
  const parent = new Map(), find = (a) => { while (parent.get(a) !== a) { parent.set(a, parent.get(parent.get(a))); a = parent.get(a); } return a; };
  for (const tri of flatUp) { for (const i of tri) if (!parent.has(i)) parent.set(i, i); parent.set(find(tri[1]), find(tri[0])); parent.set(find(tri[2]), find(tri[0])); }
  const groups = new Map();
  for (const i of parent.keys()) { const r = find(i); (groups.get(r) || groups.set(r, []).get(r)).push(P(i)); }
  const studs = [...groups.values()].map((pts) => ({ c: [0, 1].map((k) => pts.reduce((s, q) => s + q[k], 0) / pts.length), w: widths(pts) }));
  // slices: points where triangle edges cross a horizontal plane
  const sliceAt = (z) => {
    const pts = [];
    for (let t = 0; t < T.length; t += 3) for (const [a, b] of [[0, 1], [1, 2], [2, 0]]) {
      const A = P(T[t + a]), B = P(T[t + b]);
      if (A[2] !== B[2] && (A[2] - z) * (B[2] - z) <= 0) { const f = (z - A[2]) / (B[2] - A[2]); pts.push([A[0] + f * (B[0] - A[0]), A[1] + f * (B[1] - A[1])]); }
    }
    return pts;
  };
  const near = (pts, cx, cy, r0, r1) => pts.filter(([x, y]) => Math.hypot(x - cx, y - cy) > r0 && Math.hypot(x - cx, y - cy) < r1);
  // a stud is measured at its base and mid-height as well as its top (a tapered stud passes at the top alone)
  const baseSlice = sliceAt(top + 0.05), midSlice = sliceAt(top + (maxZ - top) / 2);
  for (const s of studs) { s.base = widths(near(baseSlice, s.c[0], s.c[1], 2, 3.2))[0]; s.mid = widths(near(midSlice, s.c[0], s.c[1], 2, 3.2))[0]; }
  // tubes sit in the middle of each 4-stud square. Length: the faces below the hollow's ceiling (studs stand above it) whose corners all lie 2.9-3.6 mm from that
  // middle (the tube's outer wall) span from the tube's bottom to its top. Diameters: a slice half way up the tube.
  const xs = [...new Set(studs.map((s) => s.c[0].toFixed(1)))].map(Number).sort((a, b) => a - b), ys = [...new Set(studs.map((s) => s.c[1].toFixed(1)))].map(Number).sort((a, b) => a - b);
  const tubes = [];
  for (let i = 0; i + 1 < xs.length; i++) for (let j = 0; j + 1 < ys.length; j++) {
    const cx = (xs[i] + xs[i + 1]) / 2, cy = (ys[j] + ys[j + 1]) / 2, zs = [];
    for (let t = 0; t < T.length; t += 3) {
      const q = [P(T[t]), P(T[t + 1]), P(T[t + 2])];
      if (q.every(([x, y, z]) => z < ceiling + 1e-3 &&  Math.hypot(x - cx, y - cy) > 2.9 && Math.hypot(x - cx, y - cy) < 3.6) && Math.abs(q[0][2] - q[1][2]) + Math.abs(q[1][2] - q[2][2]) > 1e-3) zs.push(...q.map((v) => v[2]));
    }
    if (!zs.length) continue;
    const lo = Math.min(...zs), hi = Math.max(...zs), mid = sliceAt((lo + hi) / 2), o = near(mid, cx, cy, 2.9, 3.6), h = near(mid, cx, cy, 2.2, 2.6);
    tubes.push({ bottom: lo, len: hi - lo, od: widths(o)[0], hole: h.length > 20 ? widths(h)[0] : NaN });
  }
  return { fx: maxX - minX, fy: maxY - minY, top, ceiling, studH: maxZ - top, studs, xs, ys, tubes, xGaps: gaps(studs.map((s) => s.c[0])), yGaps: gaps(studs.map((s) => s.c[1])) };
}
// the value of a list farthest from `want` (so one bad stud, tube or gap fails the check)
const far = (vals, want) => (vals.length ? vals.reduce((w, v) => (Math.abs(v - want) > Math.abs(w - want) ? v : w)) : NaN);

function checks(brick, plate) {
  const b = measure(brick), p = measure(plate), out = [];
  const add = (name, got, want, how) => out.push({ name, got, want, how });
  for (const [id, m] of [['3001 brick', b], ['3020 plate', p]]) {
    add(`${id} footprint length`, m.fx, 31.8, 'width of the whole mesh in x');
    add(`${id} footprint width`, m.fy, 15.8, 'width of the whole mesh in y');
    add(`${id} stud across flats`, m.studs.length === 8 ? far(m.studs.map((s) => s.w[0]), 5.0) : NaN, 5.0, `8 stud tops, narrowest caliper width (corners ${far(m.studs.map((s) => s.w[1]), 5.0).toFixed(3)})`);
    add(`${id} stud base width`, m.studs.length === 8 ? far(m.studs.map((s) => s.base), 5.0) : NaN, 5.0, 'narrowest caliper width of a slice 0.05 mm above the body top, per stud');
    add(`${id} stud mid-height width`, m.studs.length === 8 ? far(m.studs.map((s) => s.mid), 5.0) : NaN, 5.0, 'narrowest caliper width of a slice half way up the stud, per stud');
    add(`${id} stud height`, m.studH, 1.7, 'highest face minus the body top face (largest face facing up)');
    add(`${id} stud spacing x`, far(m.xGaps, 8.0), 8.0, 'centre to centre of neighbouring stud tops');
    add(`${id} stud spacing y`, far(m.yGaps, 8.0), 8.0, 'centre to centre of neighbouring stud tops');
  }
  add('3001 brick height', b.top, 9.6, 'body top face above the bottom plane');
  add('3020 plate height', p.top, 3.2, 'body top face above the bottom plane');
  add('3020 hollow depth', p.ceiling, 2.2, 'largest face facing down above the bottom plane');
  add('3020 roof thickness', p.top - p.ceiling, 1.0, 'plate top face minus hollow ceiling');
  for (const [id, m, len] of [['3001 brick', b, 8.0], ['3020 plate', p, 2.2]]) {
    const t3 = m.tubes.length === 3, of = (f, want) => (t3 ? far(m.tubes.map(f), want) : NaN);
    add(`${id} tube outside diameter`, of((t) => t.od, 6.51), 6.51, '3 tubes, narrowest caliper width of a slice half way up the tube');
    add(`${id} tube hole diameter`, of((t) => t.hole, 4.8), 4.8, '3 tubes, narrowest caliper width of the hole in the same slice');
    add(`${id} tube length`, of((t) => t.len, len), len, '3 tubes, highest minus lowest corner of the outer wall faces (floor to hollow ceiling)');
    add(`${id} tube bottom`, of((t) => t.bottom, 0), 0, '3 tubes, lowest corner of the outer wall faces above the bottom plane');
  }
  for (const o of out) o.ok = Math.abs(o.got - o.want) <= TOL;   // NaN fails
  return out;
}

// ---- building: the real parts.js, or a temporary copy with one number changed ----
async function build(partsUrl) {
  globalThis.fetch = NATIVE_FETCH;
  const m = await import(partsUrl);
  m.setLibrary(LIB);
  return [(await m.loadPart('3001')).mesh, (await m.loadPart('3020')).mesh];
}
const show = (list) => { for (const c of list) console.log(`${c.ok ? 'ok  ' : 'FAIL'} ${c.name}: measured ${c.got.toFixed(3)}, expected ${c.want} +/- ${TOL} (${c.how})`); };

const real = checks(...(await build(pathToFileURL(path.join(HERE, '..', 'parts.js')).href)));
show(real);
let failed = real.filter((c) => !c.ok).length;

if (process.argv.includes('--selftest')) {
  // each mutant moves one number by about one tuning step (0.05 mm on the size it sets) and must turn exactly the named sizes red
  const src = fs.readFileSync(path.join(HERE, '..', 'parts.js'), 'utf8');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dim-'));
  fs.symlinkSync(path.join(HERE, '..', 'node_modules'), path.join(tmp, 'node_modules'), 'junction');
  const mutants = [
    ['stud 5.00 -> 5.05 across', '(2.5 / LDU_MM)', '(2.525 / LDU_MM)', /stud (across flats|base width|mid-height width)/, true],
    ['stud 1.7 -> 1.75 high', '= 1.7 / LDU_MM', '= 1.75 / LDU_MM', /stud height/, true],
    ['tube 6.51 -> 6.56 across', '(3.255 / LDU_MM)', '(3.28 / LDU_MM)', /tube outside/, true],
    ['stud base ring only +0.05 across (tapered stud)', 'lo = ring(STUD_R, 0), hi', 'lo = ring(STUD_R + 0.0625, 0), hi', /stud (base|mid-height) width/, true],
    ['tube 1.6 -> 1.4 LDU high (top and bottom rings of both walls)', 'oHi = ring(TUBE_R, -4), iLo = ring(TUBE_HOLE_R, 0), iHi = ring(TUBE_HOLE_R, -4)', 'oHi = ring(TUBE_R, -3.5), iLo = ring(TUBE_HOLE_R, 0), iHi = ring(TUBE_HOLE_R, -3.5)', /tube (length|bottom)/, true],
    ['tube outer end ring moved 0.05 mm (drawn: 0.25 mm in the part)', 'oLo = ring(TUBE_R, 0),', 'oLo = ring(TUBE_R, -0.125),', /tube length/, true],
    ['tube hole 4.80 -> 4.85 across', '(2.4 / LDU_MM)', '(2.425 / LDU_MM)', /tube hole/, true],
    ['side gap 0.1 -> 0.125 each side', 'SIDE_GAP = 0.1,', 'SIDE_GAP = 0.125,', /footprint/, true],
    ['hollow grow 0.6 -> 0.65', 'HOLLOW_GROW = 0.6,', 'HOLLOW_GROW = 0.65,', /3020 (plate tube length|hollow depth|roof thickness)/, true],   // the plate tubes grow with its hollow,
    ['LDU 0.4 -> 0.41 (scales every size)', 'const LDU_MM = 0.4;', 'const LDU_MM = 0.41;', /brick height|plate height|spacing/, false],
  ];
  for (const [what, find, repl, red, exact] of mutants) {
    if (src.split(find).length !== 2) { console.log(`FAIL selftest ${what}: "${find}" not found exactly once in parts.js`); failed++; continue; }
    const dir = fs.mkdtempSync(path.join(tmp, 'm')), file = path.join(dir, 'parts.js');   // own folder: own copy of net.js, whose state parts.js sets
    fs.copyFileSync(path.join(HERE, '..', 'net.js'), path.join(dir, 'net.js'));
    fs.writeFileSync(file, src.replace(find, repl));
    const bad = checks(...(await build(pathToFileURL(file).href))).filter((c) => !c.ok).map((c) => `${c.name} ${c.got.toFixed(3)}`);
    const want = real.filter((c) => red.test(c.name)).map((c) => c.name);
    const ok = want.every((n) => bad.some((b) => b.startsWith(n + ' '))) && (!exact || bad.length === want.length);
    console.log(`${ok ? 'ok  ' : 'FAIL'} selftest ${what}: red = [${bad.join('; ')}]${exact ? '' : ' (at least these)'}; wanted [${want.join('; ')}]`);
    if (!ok) failed++;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`${failed ? 'FAIL' : 'PASS'} (${failed} failing, ${((Date.now() - t0) / 1000).toFixed(1)} s)`);
process.exit(failed ? 1 : 0);
