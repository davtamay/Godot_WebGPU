import assert from 'node:assert/strict';
import { test } from 'node:test';
import './xr-frame-meter.js';
function setup(period) {
	const samples = [];
	const session = { frameRate: 72, visibilityState: 'visible' };
	const meter = new GodotXRFrameMeter(r => samples.push(r), period);
	const tick = (n, views = 2, target = true) => meter.push(session, n * 1000 / 72, 2, views, target, 'webgpu', 1048576);
	return { meter, samples, session, tick };
}
test('two missed refresh intervals in a single long gap', () => {
	const { meter, samples, tick } = setup();
	tick(0); tick(1); tick(4); tick(5, 0, false);
	meter.sampleMemory({ buffers: 20, textures: 40, js: undefined });
	meter.sampleMemory({ buffers: 10, textures: 41 });
	meter.flush();
	const r = samples[0];
	assert.deepEqual([r.missed, r.slots, r.p50, r.p95, r.stereo, r.noTarget], [2, 5, 13.89, 41.67, 3, 1]);
	assert.deepEqual(r.bytes, { wasm: 1048576, buffers: 20, textures: 41 });
});
test('hidden time and refresh changes split samples', () => {
	const { meter, samples, session, tick } = setup();
	tick(0); tick(1);
	session.visibilityState = 'hidden'; tick(2);
	session.visibilityState = 'visible'; tick(501); tick(502);
	delete session.frameRate; tick(503); tick(504);
	meter.flush();
	assert.deepEqual(samples.map(r => [r.reason, r.intervals, r.missed]), [['hidden', 1, 0], ['refresh', 1, 0], ['end', 1, null]]);
});
test('charge an attachment stall to the new zone', () => {
	const { meter, samples, tick } = setup();
	tick(0); tick(1); meter.flush('zone'); tick(7); meter.flush();
	assert.deepEqual(samples.map(r => r.missed), [0, 5]);
});
test('no gap or double count at window boundaries', () => {
	const { meter, samples, tick } = setup(25);
	tick(0); tick(1); tick(2); tick(3); tick(4); meter.flush();
	assert.deepEqual(samples.map(r => [r.frames, r.fps, r.slots]), [[3, 72, 2], [2, 72, 2]]);
});

test('successive late callbacks count separately from skipped slots', () => {
	const { meter, samples, tick } = setup();
	[0, 2, 5, 6, 9].forEach(n => tick(n));
	meter.flush();
	const r = samples[0];
	assert.deepEqual([r.lateIntervals, r.missed, r.longestLateRun, r.maxSkipped, r.budgetMs], [3, 5, 2, 2, 13.89]);
});
test('new session, binding and backward clock do not fabricate stalls', () => {
	const { meter, samples, session, tick } = setup();
	tick(0); tick(1); tick(-40); tick(5); tick(6);
	const other = { ...session };
	meter.push(other, 900, 1, 2, true, 'webgpu', 1024);
	meter.push(other, 1800, 1, 2, true, 'webgl', 1024);
	meter.flush();
	assert.deepEqual(samples.map(r => [r.reason, r.badClock, r.missed]), [['session', 1, 0], ['binding', 0, null], ['end', 0, null]]);
});
test('unknown rate leaves slot costs unknown', () => {
	const { meter, samples, session, tick } = setup();
	delete session.frameRate;
	tick(0); tick(12); meter.flush();
	for (const k of ['lateIntervals','missed','longestLateRun','maxSkipped','budgetMs']) assert.equal(samples[0][k], null);
});
