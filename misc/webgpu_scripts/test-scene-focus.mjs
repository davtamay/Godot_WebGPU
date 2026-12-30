import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// Execute the Emscripten bridge with controlled device and scene identities.
const src = fs.readFileSync(new URL('../../platform/web/js/libs/library_godot_webgpu.js', import.meta.url), 'utf8');
const start = src.indexOf('function () {', src.indexOf('godot_js_webgpu_pack_covers_warm:'));
const end = src.indexOf('\n\t},', start);
assert(start > 0 && end > start);
const check = Function('window', 'document', 'Module', 'return (' + src.slice(start, end + 3) + ')();');

function setup() {
	const device = {};
	const plan = { expected: 4, signature: 'draws', pixels: 'pixels', schedule: { scene_only: true } };
	const stats = { overlap_status: 'verified' };
	const owner = { expected: 4, requested: 3, watch: {}, stats, scenePlan: plan };
	const env = {
		__godotWebGPUWarmOwners: new WeakMap([[device, owner]]),
		__godotReadyPlan: plan,
		__godotWebGPUPackStats: stats,
		__godotWebGPUStartup: { desktopQueue: true },
		__godotPrimeFrames: { warmBudget: () => true },
		__firstFrameStats: { state: 'covered', signature: 'draws', pixels: 'pixels' },
	};
	const doc = { hidden: false };
	return { env, doc, owner, stats, plan, run: () => check(env, doc, { preinitializedWebGPUDevice: device }) };
}

test('focus only under the measured cover and after an exact reveal', () => {
	const t = setup();
	assert.equal(t.run(), 1);
	delete t.owner.watch;
	assert.equal(t.run(), 0);
	t.env.__firstFrameStats.state = 'verified-visible';
	assert.equal(t.run(), 1);
	t.env.__firstFrameStats.pixels = 'different';
	assert.equal(t.run(), 0);
	assert.equal(t.stats.sceneFocus, 2);
});

for (const [reason, update] of Object.entries({
	'wrong device': t => t.env.__godotWebGPUWarmOwners = new WeakMap(),
	'new profile': t => t.env.__godotReadyPlan = { ...t.plan },
	'new generation': t => t.env.__godotWebGPUPackStats = { ...t.stats },
	'failed trim': t => t.stats.trim_failed = 1,
	'ordinary': t => delete t.plan.schedule.scene_only,
	'unsupported': t => t.env.__godotWebGPUStartup.desktopQueue = false,
	'loss': t => t.env.__godotPrimeFrames.warmBudget = () => false,
	'hidden': t => t.doc.hidden = true,
	'XR': t => t.env.__godotXRSession = {},
})) {
	test('reject scene focus for ' + reason, () => {
		const t = setup();
		update(t);
		assert.equal(t.run(), 0);
	});
}
test('ordinary complete packs retain existing focus behavior', () => {
	const t = setup();
	delete t.owner.scenePlan;
	t.env.__godotWebGPUPackPending = 0;
	t.owner.requested = t.stats.compiled = t.stats.reused = t.owner.expected;
	assert.equal(t.run(), 1);
	assert(t.stats.focused);
});
