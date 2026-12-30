import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../../platform/web/js/libs/library_godot_webgpu.js', import.meta.url), 'utf8');
const lo = source.indexOf('// Route only this module');
const hi = source.indexOf('// These are emdawnwebgpu', lo);
assert(lo > 0 && hi > lo);

function setup(make = () => {}) {
	const device = {};
	const stats = { failed: 0, trim_failed: 0 };
	const owner = { stats };
	const hold = { timer: 1 };
	const stream = { waiting: false };
	const doc = { hidden: false };
	const life = { ordinary: 0, accelerated: 0, queued: 0 };
	const original = () => life.ordinary++;
	const runner = () => life.accelerated++;
	const loop = { timingValue: 1, requestAnimationFrame: original, runner };
	const prime = (gpu, run) => {
		assert.equal(gpu, device);
		life.queued++;
		life.run = run;
		return true;
	};
	prime.warmBudget = () => true;
	const host = {
		__godotPrimeFrames: prime,
		__godotWebGPUWarmOwners: new WeakMap([[device, owner]]),
		__godotWebGPUStartup: { desktopQueue: true },
		__godotWebGPUPackStats: stats,
	};
	const state = { device, life, stats, owner, hold, stream, doc, loop, original, prime, host, xr: {} };
	make(state);
	vm.runInNewContext(source.slice(lo, hi), {
		device, MainLoop: loop, GodotWebGPUHold: hold, GodotWebGPUStream: stream,
		window: host, document: doc, GodotWebXR: state.xr,
	});
	state.step = () => loop.requestAnimationFrame(runner);
	return state;
}

test('host requires admission and is bounded to 32 schedule attempts', () => {
	const s = setup();
	for (let i = 0; i < 32; i++) {
		s.step();
		s.life.run();
	}
	s.step();
	assert.equal(s.life.accelerated, 32);
	assert.equal(s.life.ordinary, 1);
	assert.equal(s.loop.requestAnimationFrame, s.original);
	for (const configure of [
		s => { s.host.__godotWebGPUStartup.desktopQueue = false; },
		s => { delete s.prime.warmBudget; },
		s => s.host.__godotWebGPUWarmOwners.delete(s.device),
		s => { s.host.__godotXRSession = {}; },
	]) {
		const state = setup(configure);
		assert.equal(state.loop.requestAnimationFrame, state.original);
	}
});

test('handoff, suspension or device replacement restores ordinary RAF, including an already queued callback', () => {
	for (const revoke of [
		s => { s.hold.timer = 0; },
		s => { s.stream.waiting = true; },
		s => { s.doc.hidden = true; },
		s => { s.host.__godotXRSession = {}; },
		s => { s.xr.session = {}; },
		s => { s.loop.timingValue = 2; },
		s => { s.loop.runner = () => {}; },
		s => { s.stats.failed = 1; },
		s => { s.stats.trim_failed = 1; },
		s => { s.host.__godotWebGPUPackStats = {}; },
		s => { s.host.__godotPrimeFrames = () => false; },
		s => { s.prime.warmBudget = () => false; },
		s => { s.host.__godotWebGPUStartup = { desktopQueue: true }; },
		s => { s.host.__godotWebGPUWarmOwners.delete(s.device); },
	]) {
		const first = setup();
		revoke(first);
		first.step();
		assert.equal(first.life.ordinary, 1);
		assert.equal(first.life.queued, 0);
		const queued = setup();
		queued.step();
		revoke(queued);
		queued.life.run();
		assert.equal(queued.life.ordinary, 1);
		assert.equal(queued.life.accelerated, 0);
	}
});

test('first-frame signature path is independent of unprofiled host eligibility', () => {
	const s = setup(t => {
		t.owner.watch = {};
		t.host.__godotWebGPUStartup.desktopQueue = false;
		delete t.prime.warmBudget;
	});
	s.step();
	s.life.run();
	assert.equal(s.life.accelerated, 1);
});
