import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
// Exercise the actual production closure without test-only exports.
const source = fs.readFileSync(new URL('../../platform/web/js/engine/pipeline_pack.js', import.meta.url), 'utf8');
const entry = source.lastIndexOf("return { 'waitForInitial'");
assert(entry > 0);
const {
	primeCoveredFrames, initialSchedule, appendLateTrim, coveredFrame, paceFollow
} = Function(source.slice(0, entry) + 'return {primeCoveredFrames, initialSchedule, appendLateTrim, coveredFrame, paceFollow}; }());return WebGPUPipelinePack;')();
const install = primeCoveredFrames;

test('only a frozen, matching profile can defer noncritical rows', () => {
	const extra = { pack: 'base', sha: 'late' };
	const rows = [{}, {}, {}, {}];
	const plan = (deferred, sync = 1) => Object.freeze({
		pack: 'base', renderPlan: 'late', requests: 2, expected: 4 - deferred.length,
		schedule: Object.freeze({ sync, deferred: Object.freeze(deferred) }),
	});
	const valid = plan([3]);
	assert.equal(initialSchedule(valid, extra, rows), valid.schedule);
	for (const bad of [{ ...valid }, plan([1]), plan([4]), plan([3, 3]), plan([3], 3)]) {
		assert.equal(initialSchedule(bad, extra, rows), null);
	}
	assert.equal(initialSchedule(valid, { ...extra, sha: 'other' }, rows), null);
	assert.equal(initialSchedule(valid, extra, [...rows, {}]), null);
	rows[2].group = 'outside';
	assert.equal(initialSchedule(valid, extra, rows), null);
});

test('late shader overrides validate all stages before changing any module', () => {
	const desc = { vertex: { module: { m: 1 } } };
	const late = { entries: [{ desc }, { desc }], modules: ['original'] };
	const trim = { modules: ['base'], pipelines: {} };
	const pack = { modules: ['base'] };
	const codes = new Set();
	const stage = { vertex: { m: 0, entryPoint: 'vs' } };
	const info = { trim: { modules: ['specialized'], stages: [stage, { vertex: { m: 7, entryPoint: 'vs' } }] } };
	assert.equal(appendLateTrim(info, late, trim, pack, codes), false);
	assert.deepEqual(trim, { modules: ['base'], pipelines: {} });
	assert.equal(codes.size, 0);
	info.trim.stages[1] = stage;
	assert.equal(appendLateTrim(info, late, trim, pack, codes), true);
	assert.deepEqual(trim.modules, ['base', 'specialized']);
	assert.equal(trim.pipelines[-4097].vertex.m, 1);
	assert.deepEqual([...codes], ['original']);
});

function make(generation = 1) {
	const lost = Promise.withResolvers(),
		gpu = Object.assign(new EventTarget(), {
			lost: lost.promise
		});
	const owner = {
			stats: {}
		},
		startup = {},
		plan = {},
		doc = new EventTarget(),
		calls = [];
	const host = Object.assign(new EventTarget(), {
		document: doc,
		__godotReadyPlan: plan,
		__godotWebGPUWarmOwners: new WeakMap([
			[gpu, owner]
		]),
		__godotWebGPUStartup: startup,
		__godotWebGPUPackStats: owner.stats
	});
	const scene = {
		device: gpu,
		generation,
		current: () => true
	};
	const fence = Promise.withResolvers();
	gpu.queue = {
		onSubmittedWorkDone: () => {
			calls.push('queue');
			return fence.promise
		}
	};
	host.scheduler = {
		postTask: cb => Promise.resolve().then(cb)
	};
	const start = () => {
		install(host, gpu, owner, scene, plan);
		if (generation === 1 && startup.primeFrames) startup.primeFrames.runs = 2;
	};
	const run = () => host.__godotPrimeFrames(gpu, () => calls.push('frame'), () => calls.push('ordinary'));
	return {
		host,
		gpu,
		owner,
		scene,
		doc,
		calls,
		run,
		start,
		fence,
		lost,
		startup
	};
}
const tick = () => new Promise(ok => setImmediate(ok));
for (const [name, apply] of Object.entries({
		live: t => t.scene.current = () => false,
		hidden: t => t.doc.hidden = true,
		XR: t => t.host.__godotXRSession = {},
		plan: t => t.host.__godotReadyPlan = {},
		device: t => t.host.__godotWebGPUWarmOwners.delete(t.gpu),
		failed: t => t.owner.stats.failed = 1,
		page: t => t.host.dispatchEvent(new Event('pagehide')),
		error: t => t.gpu.dispatchEvent(new Event('uncapturederror')),
		lost: t => t.lost.resolve(),
		startup: t => t.host.__godotWebGPUStartup = {},
		timeout: t => t.startup.primeFrames.begin -= 1550,
		limit: t => t.startup.primeFrames.runs = 96,
		rejected: t => t.fence.reject(new Error('gone')),
		stale: t => t.scene.current = () => {
			throw Error('stale')
		}
	})) {
	test('covered callback retires once on ' + name, async () => {
		const t = make();
		t.start();
		assert(t.run());
		apply(t);
		t.fence.resolve();
		await tick();
		assert.deepEqual(t.calls, ['queue', 'ordinary']);
		assert(!t.host.__godotPrimeFrames);
	});
}
test('no ownership without frozen scene or when XR active', () => {
	const t = make();
	t.scene.current = () => false;
	t.start();
	assert(!t.host.__godotPrimeFrames);
	t.scene.current = () => true;
	t.host.__godotXRSession = {};
	t.start();
	assert(!t.host.__godotPrimeFrames);
});
test('startup fences each third iteration and returns scheduling on visibility', async () => {
	const t = make();
	t.start();
	assert(t.run());
	assert.deepEqual(t.calls, ['queue']);
	t.fence.resolve();
	await tick();
	t.scene.current = () => false;
	assert(!t.run());
	assert.deepEqual(t.calls, ['queue', 'frame']);
});
test('covered zone waits at third iteration and rejects stale owner', async () => {
	const t = make(2);
	t.start();
	for (let i = 0; i < 3; i++) {
		assert(t.run());
		await tick()
	}
	assert.deepEqual(t.calls, ['frame', 'frame', 'queue']);
	t.scene.current = () => false;
	t.fence.resolve();
	await tick();
	assert.equal(t.calls.at(-1), 'ordinary');
});
test('stalled fence and late completion schedule exactly one ordinary frame', async () => {
	const t = make();
	t.start();
	t.run();
	await new Promise(ok => setTimeout(ok, 230));
	t.fence.resolve();
	await tick();
	assert.deepEqual(t.calls, ['queue', 'ordinary']);
	assert.equal(t.startup.primeFrames.reason, 'fence');
});

test('warm budget is restricted to the verified initial cover', () => {
	const t = make();
	t.startup.desktopQueue = true;
	t.startup.marks = {
		main_pack_complete: 1
	};
	t.owner.watch = {};
	t.owner.expected = t.host.__godotReadyPlan.expected = 49;
	t.owner.stats.overlap_status = 'verified';
	t.start();
	const budget = t.host.__godotPrimeFrames.warmBudget;
	assert.equal(budget(), true);
	t.owner.watch = null;
	assert(!budget());
	t.owner.watch = {};
	t.host.__godotXRSession = {};
	assert(!budget());
	t.host.__godotXRSession = null;
	t.scene.current = () => false;
	assert(!budget());
	t.doc.dispatchEvent(new Event('visibilitychange'));
	assert(!budget());
	const u = make(2);
	u.startup.desktopQueue = true;
	u.start();
	assert(!u.host.__godotPrimeFrames.warmBudget);
	const v = make();
	v.start();
	assert(!v.host.__godotPrimeFrames.warmBudget);
});
test('first two covered frames yield without a fence, third frame waits', async () => {
	const t = make();
	t.start();
	t.startup.primeFrames.runs = 0;
	for (let i = 0; i < 3; i++) {
		assert(t.run());
		await tick()
	}
	assert.deepEqual(t.calls, ['frame', 'frame', 'queue']);
	t.doc.hidden = true;
	t.fence.resolve();
	await tick();
	assert.equal(t.calls.at(-1), 'ordinary');
});
test('invalidating a draining startup retires its callback once', async () => {
	const t = make();
	t.start();
	t.startup.primeFrames.runs = 0;
	t.host.__godotWebGPUPipelineTimings = [{
		index: 5
	}];
	assert(t.run());
	t.doc.hidden = true;
	await new Promise(r => setTimeout(r, 21));
	assert.deepEqual(t.calls, ['ordinary']);
});

test('worker-bound profiles decline a missing, stale or mutable worker pair before observing demand', () => {
	const correct = Object.freeze([8, 12]);
	for (const [expected, actual] of [
		[correct, undefined], [correct, Object.freeze([4, 12])], [correct, Object.freeze([8, 8])],
		[correct, [8, 12]], [[8, 12], correct], [Object.freeze([8]), correct],
		[Object.freeze(['8', 12]), correct], [Object.freeze([0, 12]), Object.freeze([0, 12])],
	]) {
		const owner = { stats: {} };
		const env = { __godotWebGPUStartup: { poolSizes: actual } };
		coveredFrame(env, {}, owner, { schedule: { workers: expected } });
		assert.equal(owner.stats.pool_mismatch, true);
		assert.equal(owner.watch, undefined);
		assert.equal(env.__firstFrameStats, undefined);
	}
});

function pacedCase(headroom = false, fakeIdle = null) {
	const host = new EventTarget();
	host.document = new EventTarget();
	let callback = null;
	host.requestAnimationFrame = fn => { callback = fn; return 1; };
	host.cancelAnimationFrame = () => { callback = null; };
	if (fakeIdle) Object.assign(host, fakeIdle);
	const step = () => {
		const fn = callback;
		callback = null;
		fn?.();
	};
	const stats = {}, calls = [];
	const state = { host, step, stats, calls, active: true, rows: Array.from({ length: 11 }, (_, i) => i) };
	paceFollow(host, state.rows, () => state.active, i => {
		calls.push(i);
		return Promise.resolve(true);
	}, () => {}, stats, headroom);
	return state;
}

test('paced startup issues a prefix immediately and at most one remaining job per frame', async () => {
	const t = pacedCase();
	assert.deepEqual(t.calls, [0, 1, 2, 3]);
	for (let i = 4; i < t.rows.length; i++) {
		t.step();
		assert.equal(t.calls.length, i + 1);
	}
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(t.calls, t.rows);
	assert.equal(t.stats.followCount, 11);
	assert.equal(t.stats.followBatches, 8);
	t.host.dispatchEvent(new Event('pagehide'));
	assert.equal(t.stats.followInterrupted, undefined);
});

test('interrupted speculative batches leave all unissued jobs for demand', async () => {
	for (const cancel of [
		t => { t.active = false; },
		t => { t.host.__godotXRSession = {}; },
		t => { t.host.document.hidden = true; },
		t => t.host.dispatchEvent(new Event('pagehide')),
		t => t.host.document.dispatchEvent(new Event('visibilitychange')),
	]) {
		const t = pacedCase();
		t.step();
		cancel(t);
		t.step();
		t.step();
		await new Promise(resolve => setImmediate(resolve));
		assert.deepEqual(t.calls, [0, 1, 2, 3, 4]);
		assert.equal(t.stats.followInterrupted, true);
		assert.equal(t.stats.followEnd, undefined);
	}
});

test('stale completion cannot publish a successful follow-up', async () => {
	const t = pacedCase();
	for (let i = 0; i < 7; i++) t.step();
	t.active = false;
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(t.stats.followCount, undefined);
	assert.equal(t.stats.followInterrupted, true);
});

test('bounded batches respect outstanding jobs and retain demand order', async () => {
	const t = pacedCase(true);
	assert.deepEqual(t.calls, []);
	t.step();
	t.step(); // unresolved prefix
	assert.deepEqual(t.calls, [0, 1, 2, 3]);
	await Promise.resolve();
	t.step();
	assert.equal(t.calls.length, 8);
	await Promise.resolve();
	t.step();
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(t.calls, t.rows);
	assert.equal(t.stats.followCount, 11);
});
test('hidden headroom work leaves the tail on demand', async () => {
	const t = pacedCase(true);
	t.step();
	t.host.document.hidden = true;
	await Promise.resolve();
	t.step();
	assert.equal(t.calls.length, 4);
	assert(t.stats.followInterrupted);
});

test('busy idle deadline defers and an XR transition drops the scheduled tail', async () => {
	let pending = null;
	const t = pacedCase(true, {
		requestIdleCallback(fn) { pending = fn; return 1; },
		cancelIdleCallback() { pending = null; },
	});
	t.step();
	pending({ timeRemaining: () => 1 });
	assert.deepEqual(t.calls, []);
	t.step();
	pending({ timeRemaining: () => 8 });
	assert.deepEqual(t.calls, [0, 1, 2, 3]);
	await Promise.resolve();
	t.step();
	t.host.__godotXRSession = {};
	pending({ timeRemaining: () => 8 });
	assert.equal(t.calls.length, 4);
	assert(t.stats.followInterrupted);
});
