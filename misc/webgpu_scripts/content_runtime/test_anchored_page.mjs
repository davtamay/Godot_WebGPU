import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import vm from 'node:vm';

const page = vm.runInNewContext(readFileSync(new URL('./anchored_page.js', import.meta.url), 'utf8') +
 '\ngodotAnchoredPage', { AbortController });
const stats = () => ({ requests: 0, errors: 0, bytes: 0, verified: 0 });
const a = { n: 2, h: 'a'.repeat(64) }, b = { n: 1, h: 'b'.repeat(64) };
const data = x => new Uint8Array(x.n);
assert.throws(() => page({}, data, stats()));
assert.throws(() => page([a, { ...a, n: 3 }], data, stats()));
assert.throws(() => page({ '01': a }, data, stats()));
const log = stats();
let attempts = 0;
const p = page([a, b, a], async (item, c) => {
 if (item === a && !attempts++) { c.abort(); throw Error('timeout'); }
 return data(item);
}, log);
await p.promise;
assert(p.complete());
assert.equal(p.get(0), p.get(2));
assert.deepEqual(log, { requests: 3, errors: 0, bytes: 3, verified: 2 });
p.release();
assert(!p.complete() && !p.get(1));
const bad = stats();
const fail = page([a, b], async (item, c) => {
 if (item === b) c.abort();
 return data(item);
}, bad);
await assert.rejects(fail.promise);
assert(fail.error() && !fail.complete() && !fail.get(0));
assert.equal(bad.errors, 1);
assert.equal(bad.requests, 4);
let outstanding = 0, peak = 0;
const queue = Array.from('12345678', h => ({ h: h.repeat(64), n: 1 }));
const bounded = page(queue, async item => {
 peak = Math.max(peak, ++outstanding);
 await new Promise(resolve => setImmediate(resolve));
 outstanding--;
 return data(item);
}, stats());
await bounded.promise;
assert(bounded.complete() && peak === 3);
const cancel = page(queue, (item, owner) => new Promise(resolve => {
 owner.signal.addEventListener('abort', () => resolve(data(item)));
}), stats());
cancel.release();
await cancel.promise;
assert(!cancel.complete() && !cancel.get(0) && !cancel.error());
console.log('PASS anchored page validation, deduplication, isolated timeout, failure, bounded queue and cancellation');
