import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync(new URL('../../platform/web/js/engine/engine.js', import.meta.url), 'utf8');
const start = source.indexOf('const runtime = me.rtenv;', source.indexOf('Promise.all([streamed, rest])'));
const end = source.indexOf('if (streamed) {', start);
assert(start > 0 && end > start);
const run = Function('me', 'window', 'document', 'streamed', 'rest', 'WebGPUStartup', 'setTimeout',
	'return (async () => {' + source.slice(start, end) + '})();');

for (const [name, change] of Object.entries({
	covered: () => {},
	disabled: t => t.window.location.search = '',
	whole: t => t.streamed = null,
	split: t => t.rest = {},
	xr: t => t.me.config.requiresWebXR = true,
	immersive: t => t.window.__godotXRSession = {},
	hidden: t => t.document.hidden = true,
	stale: t => t.owner.stats = {},
	retired: t => t.owner.watch = null,
	replacedPlan: t => t.owner.scenePlan = {},
	mobile: t => t.window.__godotWebGPUStartup.desktopQueue = false,
	failed: t => t.stats.failed = 1,
	failedTrim: t => t.stats.trim_failed = 1,
	complete: t => t.window.__godotWebGPUPackPending = 0,
	wrongCount: t => t.owner.expected = 60,
	replacedRuntime: t => t.replace = true,
	replacedStartup: t => t.newOwner = true,
})) {
	test('scene turn / ' + name, async () => {
		const device = {};
		const stats = { overlap_status: 'verified' };
		const plan = { schedule: { scene_only: true }, expected: 49 };
		const owner = { watch: {}, stats, scenePlan: plan, expected: 49 };
		const window = {
			__godotWebGPUStartup: { desktopQueue: true }, __godotWebGPUPackStats: stats,
			__godotReadyPlan: plan, __godotWebGPUWarmOwners: new WeakMap([[device, owner]]),
			__godotWebGPUPackPending: 20, location: { search: '?scene_turn=1' },
		};
		const me = {
			rtenv: { preinitializedWebGPUDevice: device, streamedToFS() {} },
			config: { experimentalWebGPU: true },
		};
		const state = { me, window, document: { hidden: false }, stats, owner, streamed: {}, rest: null };
		change(state);
		const marks = [];
		const result = run(me, window, state.document, state.streamed, state.rest,
			{ mark: key => marks.push(key) }, (resume, ms) => {
				assert.equal(ms, 0);
				if (state.replace) me.rtenv = null;
				if (state.newOwner) window.__godotWebGPUStartup = {};
				resume();
			});
		if (state.replace || state.newOwner) {
			await assert.rejects(result, /Startup changed/);
			assert.deepEqual(marks, ['scene_turn_start']);
		} else {
			await result;
			assert.deepEqual(marks, name === 'covered' ? ['scene_turn_start', 'scene_turn_end'] : []);
		}
	});
}
