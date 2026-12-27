// Usage: node test-compare-work.mjs
import assert from 'node:assert/strict';
import { GATED, UNSTABLE, compareScenes, compareWork } from './compare-work.mjs';

const base = Object.fromEntries(GATED.map((name) => [name, 1000000]));
const run = (change) => compareWork({ a: base }, { a: { ...base, ...change } });

assert.deepEqual(run({}), { worse: [], better: [], unstable: [] });
assert.equal(run({ draws: 1019999 }).worse.length, 0, 'inside the tolerance');
assert.match(run({ draws: 1030000 }).worse[0], /a: draws 1000000 -> 1030000 \(\+3\.0%\)/);
assert.equal(run({ draws: 900000 }).better.length, 1, 'less work never fails');
assert.equal(run({ draws: 900000 }).worse.length, 0);
assert.equal(compareWork({ a: { ...base, pipelines_created: 0 } }, { a: { ...base, pipelines_created: 1 } }).worse.length, 1, 'from zero');
assert.equal(compareWork({ a: { ...base, calls: 10 } }, { a: { ...base, calls: 14 } }).worse.length, 0, 'slack');
assert.match(compareWork({ a: base }, {}).worse[0], /did not run/);
assert.match(compareWork({}, { a: base }).worse[0], /not in the baseline/);
assert.match(run({ draws: undefined }).worse[0], /missing/);

const shaky = (change) => compareWork({ [UNSTABLE.scenes[0]]: base }, { [UNSTABLE.scenes[0]]: { ...base, ...change } });
assert.equal(shaky({ upload_bytes: 1700000 }).worse.length, 0, 'reported, not judged');
assert.match(shaky({ upload_bytes: 1700000 }).unstable[0], /upload_bytes 1000000 -> 1700000/);
assert.equal(shaky({ draws: 1030000 }).worse.length, 1, 'its other counts are judged');
assert.equal(shaky({ upload_bytes: undefined }).worse.length, 1, 'missing');
assert.equal(run({ upload_bytes: 1030000 }).worse.length, 1, 'other scenes are judged');

const scene = (triangles, random = '0.5') => ({ info: { objects: 5, random, width: 1, height: 1 }, result: { per_frame: { color_triangles: triangles } } });
assert.deepEqual(compareScenes(scene(100), scene(108)), []);
assert.equal(compareScenes(scene(100), scene(115)).length, 1);
assert.equal(compareScenes(scene(100), scene(100, '0.6')).length, 1);
console.log('test-compare-work: OK');
