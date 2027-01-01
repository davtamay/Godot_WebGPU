import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
const source = fs.readFileSync(new URL('../../platform/web/js/engine/pipeline_pack.js', import.meta.url), 'utf8');
const entry = source.lastIndexOf("return { 'waitForInitial'");
assert(entry > 0);
const build = Function(source.slice(0, entry) + 'return buildRenderGroup; }());return WebGPUPipelinePack;')();

function fixture(share = true) {
	const made = { modules: 0, groups: 0, layouts: 0, pipelines: 0 };
	const stats = { bounded: true, issued: 0, active: 0, peak: 0, complete: 0 };
	const device = {
		createBindGroupLayout(entries) { made.groups++; return { entries }; },
		createPipelineLayout(desc) { made.layouts++; return { ...desc }; },
		pushErrorScope() {},
		async popErrorScope() { return this.error; }
	};
	const run = build(device, x => { made.modules++; return { ...x }; },
		async x => { made.pipelines++; return { ...x }; },
		new WeakMap(), new WeakMap(), new WeakSet(), new WeakSet(), share);
	const submit = (code, layout = [[]], base = 'x', current = () => true, approachOnly = false) =>
		run({ group: 'g', base, modules: ['original'], trim: [code], layouts: [layout],
			rows: [{ d: { layout: 0, vertex: { module: 0, entryPoint: 'main' } },
				stages: { vertex: { m: 0, entryPoint: 'cut' } } }] },
		stats, current, { abort: new AbortController(), hint: false, issued: 0, approachOnly });
	return { made, device, stats, submit };
}

test('reuse exact post-trim source and full ordered layout only on this device and base', async () => {
	const a = fixture();
	assert((await a.submit('one')).covers('original'));
	await a.submit('detour', [[], []]);
	await a.submit('one');
	assert.deepEqual(a.made, { modules: 2, groups: 1, layouts: 2, pipelines: 3 });
	await a.submit('one', [[]], 'z');
	assert.deepEqual(a.made, { modules: 3, groups: 2, layouts: 3, pipelines: 4 });
	const b = fixture();
	await b.submit('one');
	assert.equal(b.made.modules, 1);
	const c = fixture(false);
	await c.submit('one');
	await c.submit('one');
	assert.equal(c.made.modules, 2);
	assert.equal(c.stats.sharedInputs, undefined);
});

test('failed, retired and approach-only jobs never publish', async () => {
	const a = fixture();
	a.device.error = new Error('invalid');
	assert(!await a.submit('one'));
	a.device.error = null;
	assert(!await a.submit('one', [[]], 'x', () => !a.made.pipelines));
	await a.submit('one', [[]], 'x', undefined, true);
	await a.submit('one');
	assert.equal(a.made.modules, 3);
	assert.equal(a.stats.sharedInputs.length, 1);
});

test('bounded history, source units and recency eviction', async () => {
	const a = fixture();
	for (let i = 0; i < 97; i++) await a.submit(String(i));
	await a.submit('0');
	assert.equal(a.made.modules, 98);
	await a.submit('y'.repeat(4 * 1024 * 1024 + 1));
	assert.equal(a.stats.sharedInputs.length, 16);
	assert(a.stats.sharedInputs.every(x => x.retainedUnits <= 4 * 1024 * 1024));
});
