import assert from 'node:assert/strict';
import { atLimit, differences, drift, ratio, summarize } from './compare-time.mjs';

const runs = (...values) => values.map((v) => ({ problems: [], result: { interval: { median: v }, cpu: { median: v / 2 }, gpu: null, finished: { median: v } } }));
const slow = summarize(runs(10, 12, 11));
assert.deepEqual(slow.interval, { value: 11, low: 10, high: 12 });
assert.equal(slow.gpu, undefined);
assert.deepEqual(ratio(slow, summarize(runs(5, 6, 5.5)), 'interval'), { value: 2, clear: true });
assert.equal(ratio(slow, summarize(runs(9, 11, 13)), 'interval').clear, false);
assert.equal(ratio(summarize(runs(10)), summarize(runs(5)), 'interval').clear, false, 'one round is not enough');
assert.equal(ratio(slow, slow, 'gpu'), null);
assert.equal(summarize([...runs(5), { problems: ['x'] }]).rounds, 1);

assert.equal(atLimit(summarize(runs(8.3)), summarize(runs(8.5)), 8.3), true);
assert.equal(atLimit(summarize(runs(8.3)), summarize(runs(16.6)), 8.3), false);

const info = { objects: 500, random: '0.5', gpu: 'a', browser: 'b', width: 1000, height: 1000 };
assert.deepEqual(differences(info, { ...info, height: 1010 }), []);
assert.equal(differences(info, { ...info, height: 1100 }).length, 1);
assert.equal(differences(info, { ...info, height: undefined }).length, 1);
assert.equal(differences(info, { ...info, gpu: 'other' }).length, 1);

assert.ok(Math.abs(drift(runs(10, 11, 12)) - 0.2) < 1e-9);
assert.equal(drift(runs(10)), 0);
console.log('test-compare-time: OK');
