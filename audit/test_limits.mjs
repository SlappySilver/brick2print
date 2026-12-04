// Check limits.js: device memory and worker count when the browser doesn't say (Safari, Firefox), and the up-front
// estimate that refuses a set before loading it.   node audit/test_limits.mjs
import { deviceMemoryGB, memoryForPageMB, workerCount, listNeedMB } from '../limits.js';

const fails = [];
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) fails.push(what); };
const iphone = { maxTouchPoints: 5, hardwareConcurrency: 6 }, desktopSafari = { maxTouchPoints: 0, hardwareConcurrency: 8 };
const android4 = { deviceMemory: 4, maxTouchPoints: 5, hardwareConcurrency: 8 };
check(deviceMemoryGB(iphone, true) === 3, `iPhone (no deviceMemory, touch) taken as ${deviceMemoryGB(iphone, true)} GB (want 3)`);
check(deviceMemoryGB(desktopSafari) === 8, `desktop Safari (no deviceMemory, no touch) taken as ${deviceMemoryGB(desktopSafari)} GB`);
check(workerCount(iphone, true) === 2, `iPhone gets ${workerCount(iphone, true)} workers (want 2)`);
check(workerCount(android4) === 2 && workerCount({ deviceMemory: 2, hardwareConcurrency: 8 }) === 1 && workerCount({ hardwareConcurrency: 16 }) === 4, 'workers: 4 GB -> 2, 2 GB -> 1, 16-core desktop -> 4');
// a phone that doesn't report memory gets a finite page budget (the old code made it unlimited, so no set was ever
// refused on an iPhone), and the up-front estimate refuses a big list there when the budget is small
check(Number.isFinite(memoryForPageMB(iphone, true)) && memoryForPageMB(iphone, true) === 1536, `iPhone page budget ${memoryForPageMB(iphone, true)} MB (want 1536, finite)`);
const rows11374 = 484, rows11926 = 21;
check(listNeedMB(rows11926) === 266 && listNeedMB(rows11374) === 613, `up-front estimate: 11926 ${listNeedMB(rows11926)} MB, 11374 ${listNeedMB(rows11374)} MB (11374 measured after loading: 608)`);
check(listNeedMB(rows11374) > memoryForPageMB({ deviceMemory: 1, maxTouchPoints: 5 }), `a 1 GB phone (${memoryForPageMB({ deviceMemory: 1, maxTouchPoints: 5 })} MB) refuses 11374 before loading`);
// touch laptop (Firefox, no deviceMemory): a pointer:coarse test, not maxTouchPoints, tells a phone from a PC
const touchLaptop = { maxTouchPoints: 10, hardwareConcurrency: 8 };
check(deviceMemoryGB(touchLaptop, false) === 8 && workerCount(touchLaptop, false) === 4 && memoryForPageMB(touchLaptop, false) === 4096, `touch laptop, fine pointer, no memory figure: ${deviceMemoryGB(touchLaptop, false)} GB, ${workerCount(touchLaptop, false)} workers (want 8 GB, 4)`);
check(deviceMemoryGB({ hardwareConcurrency: 6 }, true) === 3 && workerCount({ hardwareConcurrency: 6 }, true) === 2, 'phone (coarse pointer), no memory figure: 3 GB, 2 workers');
check(deviceMemoryGB({ deviceMemory: 4, maxTouchPoints: 0 }, true) === 4 && deviceMemoryGB({ deviceMemory: 8, maxTouchPoints: 5 }, false) === 8, 'a device that reports its memory is unchanged by the pointer test');
console.log(fails.length ? `FAIL (${fails.length})` : 'PASS');
process.exit(fails.length ? 1 : 0);
