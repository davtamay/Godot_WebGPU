globalThis.requestAnimationFrame = cb => setImmediate(cb);
globalThis.cancelAnimationFrame = clearImmediate;
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
	createHash
} from 'node:crypto';
// Exercise the actual production closure without test-only exports.
const source = fs.readFileSync(new URL('../../platform/web/js/engine/pipeline_pack.js', import.meta.url), 'utf8');
const entry = source.lastIndexOf("return { 'waitForInitial'");
assert(entry > 0);
const {
	installRenderGroups,
	buildRenderGroup,
	gatePredictor
} = Function(source.slice(0, entry) + 'return {installRenderGroups,buildRenderGroup,gatePredictor}; }());return WebGPUPipelinePack;')();
const sha = b => createHash('sha256').update(b).digest('hex');

function setup(bounded = true, rows = 1, offscreen = false) {
	const header = {
		engine: 'a'.repeat(40),
		canvas: 'bgra8unorm',
		version: 1,
		features: ['shader-f16']
	};
	const layout = {},
		shader = {},
		template = {
			vertex: {
				entryPoint: 'main',
				module: 0,
				constants: {
					label: 1
				}
			},
			layout: 0
		};
	const body = {
		group: 'later',
		v: 1,
		base: 'b'.repeat(64),
		header,
		modules: ['A'],
		trim: ['B'],
		layouts: [
			[
				[]
			]
		],
		rows: [{
			d: template,
			stages: {
				vertex: {
					m: 0,
					entryPoint: 'cut'
				}
			}
		}]
	};
	for (let i = 1; i < rows; i++) body.rows.push({
		d: {
			...template,
			multisample: {
				mask: i
			}
		},
		stages: {}
	});
	const owner = {
		stats: {}
	};
	const env = Object.assign(new EventTarget(), {
		setTimeout,
		clearTimeout,
		location: {
			origin: 'https://a.invalid'
		},
		document: {
			baseURI: 'https://a.invalid/sub/'
		},
		crypto,
		__godotWebGPUPackStats: owner.stats
	});
	const manifest = env.__godotRenderGroups = {
		v: 1,
		base: body.base,
		groups: {}
	};
	const t = {
		owner,
		env,
		active: true,
		desc: {
			...template,
			vertex: {
				...template.vertex,
				module: shader
			},
			layout
		},
		layout,
		shader,
		headers: header,
		manifest,
		body,
		issued: [],
		reads: 0
	};
	t.sign = () => {
		const b = Buffer.from(JSON.stringify(body));
		manifest.groups.later = {
			sha: sha(b),
			bytes: b.length
		};
		t.payload = b
	};
	t.sign();
	env.fetch = async (url, {
		signal
	}) => {
		t.reads++;
		assert(!signal.aborted);
		await t.wait;
		return new Response(t.payload)
	};
	const device = {
		pushErrorScope() {},
		async popErrorScope() {
			return t.error
		},
		createBindGroupLayout(x) {
			return x
		},
		createPipelineLayout(x) {
			return x
		}
	};
	const builder = buildRenderGroup(device, x => x, async d => {
			t.issued.push(d);
			if (t.fail) throw Error();
			await t.compiling;
			return {
				d
			}
		},
		new WeakMap([
			[shader, 'A']
		]), new WeakMap([
			[layout, 'l[[]]']
		]), new WeakSet([layout]), new WeakSet([shader]));
	env.__godotGateProfile = {
		base: manifest.base,
		entries: {
			[manifest.groups.later.sha]: {
				ms: 4100,
				margin: 950
			}
		}
	};
	Object.assign(t, installRenderGroups(env, owner, manifest, header, 'index.pipelines.pack', () => t.active, builder, bounded, offscreen));
	t.run = (...a) => env.__godotWebGPUPrepareGroup(...a);
	t.stats = env.__godotRenderGroupStats;
	t.hint = (distance, epoch = 1) => env.__godotWebGPUApproach('later', distance, true, epoch);
	return t;
}
// Use the actual device wrapper to exercise an unexpected pipeline request
// after the group that deferred its original source has been evicted.
function moduleFixture(companion, enabled = true, lost = false) {
	const device = {}, stats = {}, native = [];
	const createModule = desc => {
		const module = { desc, getCompilationInfo: async () => ({ messages: ['driver'] }) };
		native.push(module);
		return module;
	};
	const begin = source.indexOf('const trimmedCodes = new Set();');
	const end = source.indexOf("wrapMethod(device, 'createBindGroupLayout'", begin);
	assert(begin > 0 && end > begin);
	const wrap = Function('device', 'companion', 'deferGroupModules', 'deviceLost', 'createModule', 'stats',
		'const hasGroups=true, extraEnabled=false, overlap=false, codes=new WeakMap(), allowedShaders=new WeakSet(), reusableModules=new Map();' +
		source.slice(begin, end) + 'return withModules;');
	return { device, native, stats, materialize: wrap(device, companion, enabled, lost, createModule, stats) };
}

test('only demanded and validated group sources qualify for module deferral', async () => {
	const t = setup();
	t.body.modules.push('unused');
	t.sign();
	t.env.__godotGateProfile.entries[t.manifest.groups.later.sha] = { ms: 4100, margin: 950 };
	sample(t, [4, 3.8, 3.6]);
	await until(() => t.stats.complete === 1);
	assert(!t.covers('A'));
	assert(await t.run('later'));
	assert(t.covers('A'));
	assert(!t.covers('B'));
	assert(!t.covers('unused'));
	t.env.__godotXRSession = {};
	assert(!t.covers('A'));
	delete t.env.__godotXRSession;
	t.manifest.groups.later.sha = '9'.repeat(64);
	assert(!t.covers('A'));
	t.shutdown();
	assert(!t.covers('A'));
});

test('unprepared variant after eviction creates the original once and keeps caller descriptors intact', async () => {
	const t = setup();
	assert(await t.run('later'));
	const { device, stats, native, materialize } = moduleFixture(t);
	const input = { code: 'A' };
	const module = device.createShaderModule(input);
	input.code = 'changed';
	assert.equal(native.length, 0);
	assert.equal(stats.group_modules_deferred, 1);
	t.shutdown();
	const different = { vertex: { module, entryPoint: 'other' } };
	const actual = materialize(different);
	assert.equal(actual.vertex.entryPoint, 'other');
	assert.equal(different.vertex.module, module);
	assert.equal(actual.vertex.module, native[0]);
	assert.equal(native[0].desc.code, 'A');
	assert.equal(materialize({ compute: { module } }).compute.module, native[0]);
	assert.deepEqual(await module.getCompilationInfo(), { messages: ['driver'] });
	assert.equal(native.length, 1);
});

test('diagnostics materialize a deferred source before any pipeline request', async () => {
	const t = setup();
	assert(await t.run('later'));
	const { device, native, materialize } = moduleFixture(t);
	const module = device.createShaderModule({ code: 'A', label: '' });
	assert.deepEqual(await module.getCompilationInfo(), { messages: ['driver'] });
	assert.equal(materialize({ fragment: { module } }).fragment.module, native[0]);
	assert.equal(native.length, 1);
	t.shutdown();
});

test('named, hinted, unknown, lost, unbounded and disabled requests stay native', async () => {
	const t = setup(), plain = setup(false);
	assert(await t.run('later'));
	assert(await plain.run('later'));
	const { device, native } = moduleFixture(t);
	for (const desc of [{code:'C'}, {code:'A',label:'named'}, {code:'A',compilationHints:[]}, {code:'A',extra:true}]) {
		assert.equal(device.createShaderModule(desc).desc, desc);
	}
	assert.equal(native.length, 4);
	for (const ctx of [moduleFixture(t, false), moduleFixture(t, true, true), moduleFixture(plain)]) {
		assert.equal(ctx.device.createShaderModule({code:'A'}), ctx.native[0]);
	}
	t.shutdown();
	plain.shutdown();
});

test('lazy single flight, compiled executable and exact stage constants', async () => {
	const t = setup();
	assert(!await t.run('else'));
	assert(!t.reads);
	const p = t.run('later');
	assert.equal(t.run('later'), p);
	assert(await p);
	assert.equal(t.reads, 1);
	assert.equal(t.lookup(t.desc).pipeline.d.vertex.module.code, 'B');
	assert(t.lookup({
		...t.desc,
		label: 'B'
	}));
	assert(!t.lookup({
		...t.desc,
		layout: {}
	}));
	assert(!t.lookup({
		...t.desc,
		layout: 'auto'
	}));
	assert(!t.lookup({
		...t.desc,
		vertex: {
			...t.desc.vertex,
			constants: {
				label: 2
			}
		}
	}));
	assert(!t.lookup({
		...t.desc,
		vertex: {
			...t.desc.vertex,
			module: {}
		}
	}));
	assert(!t.lookup({
		...t.desc,
		multisample: {
			count: 4
		}
	}));
	assert(!t.lookup({
		...t.desc,
		future: 1
	}));
	assert(await t.run('later'));
	assert.equal(t.issued.length, 1);
	t.env.__godotXRSession = true;
	assert(!t.lookup(t.desc));
	assert(!await t.run('later'));
	t.shutdown();
	assert(!t.lookup(t.desc));
	assert.equal(t.env.__godotWebGPUPrepareGroup, undefined)
});
for (const [k, change] of Object.entries({
		'stale': t => t.body.base = 'wrong',
		'other revision': t => t.body.header = {
			...t.headers,
			engine: 'other'
		},
		'canvas mismatch': t => t.body.header = {
			...t.headers,
			canvas: 'rgba8unorm'
		},
		'feature mismatch': t => t.body.header = {
			...t.headers,
			features: []
		},
		'bad layout': t => t.body.rows[0].d.layout = 3,
		'bad stage': t => t.body.rows[0].d.vertex.module = 2,
		'duplicate': t => t.body.rows.push(t.body.rows[0]),
		'count bound': t => t.body.rows = Array(129).fill(t.body.rows[0])
	})) test(k + ' -> ordinary', async () => {
	let t = setup();
	change(t);
	t.sign();
	assert(!await t.run('later'));
	assert(!t.lookup(t.desc));
	assert.equal(t.issued.length, 0)
});
for (const [k, change] of Object.entries({
		'corrupt': t => t.payload[3] ^= 16,
		'size': t => t.manifest.groups.later.bytes--,
		'cap': t => t.manifest.groups.later.bytes = 1e8,
		'validation': t => t.error = {
			message: 'bad'
		},
		'compile': t => t.fail = true
	})) test(k + ' -> retry', async () => {
	let t = setup();
	change(t);
	assert(!await t.run('later'));
	assert(!t.lookup(t.desc));
	t.sign();
	t.error = null;
	t.fail = false;
	assert(await t.run('later'));
	assert(t.lookup(t.desc));
});
test('cancel, reverse during fetch, reenter', async () => {
	let t = setup(),
		u = new AbortController(),
		p;
	const {
		promise,
		resolve
	} = Promise.withResolvers();
	t.wait = promise;
	p = t.run('later', u.signal);
	u.abort();
	assert(!await p);
	p = t.run('later');
	await t.run('other');
	resolve();
	assert(!await p);
	assert(await t.run('later'));
	assert.equal(t.issued.length, 1);
});
test('join survives first consumer cancellation', async () => {
	let t = setup(),
		ac = new AbortController();
	let a = t.run('later', ac.signal),
		b = t.run('later');
	ac.abort();
	assert(await a && await b);
	assert.equal(t.issued.length, 1)
});
for (const [k, change] of Object.entries({
		'lost': t => {
			t.active = false;
			t.shutdown()
		},
		'replaced': t => t.env.__godotWebGPUPackStats = {},
		'XR': t => t.env.__godotXRSession = {},
		'verifying': t => t.owner.watch = {}
	}))
	test(k + ' while pending cannot publish', async () => {
		let t = setup();
		const {
			promise,
			resolve
		} = Promise.withResolvers();
		t.compiling = promise;
		let p = t.run('later');
		while (!t.issued.length) await new Promise(r => setTimeout(r, 1));
		change(t);
		resolve();
		assert(!await p);
		assert(!t.lookup(t.desc))
	});

const tick = () => new Promise(r => setTimeout(r, 1));
async function until(condition) {
	for (let i = 0; i < 500; i++) {
		if (condition()) return;
		await tick()
	}
	assert.fail('did not settle')
}

function sample(t, distances, epoch = 1) {
	const old = performance.now;
	let clock = t.clock || 0;
	try {
		performance.now = () => clock;
		for (const d of distances) {
			clock += 100;
			t.hint(d, epoch)
		}
		t.clock = clock;
	} finally {
		performance.now = old
	}
}
test('no hook and baseline submission when off', async () => {
	const t = setup(false, 9);
	assert.equal(t.env.__godotWebGPUApproach, undefined);
	assert(await t.run('later'));
	assert.equal(t.issued.length, 9);
	t.shutdown()
});
test('idle, single approach, missed turn, teleport, unverified, stale calibration', async () => {
	const t = setup();
	sample(t, [6, 6, 6, 5.9, 6.1, 6.2, 6.3, 2, .5, 6, 6]);
	for (let i = 0; i < 6; i++) t.env.__godotWebGPUApproach('later', 6 - i, false, 1);
	t.env.__godotGateProfile.base = 'stale';
	sample(t, [7, 6.8, 6.6]);
	assert.equal(t.reads, 0);
	t.shutdown()
});
test('early at sprint speed, late at walking speed and no ready publication until demand', async () => {
	const t = setup(true, 15);
	sample(t, [9, 8.9, 8.8]);
	assert.equal(t.reads, 0);
	sample(t, [9, 8.6, 8.2, 7.8]);
	await until(() => t.stats.complete === 15);
	assert(t.stats.peak <= 6);
	assert.equal(t.stats.active, 0);
	assert(!t.lookup(t.desc));
	assert(await t.run('later'));
	assert(t.lookup(t.desc));
	assert.equal(t.stats.joins, 1);
	assert.equal(t.reads, 1);
	t.shutdown()
});
for (const how of ['reverse', 'idle', 'owner', 'XR', 'epoch', 'hidden', 'pagehide', 'replaced digest', 'ready lost']) {
	test(how + ' stops subsequent batches', async () => {
		const t = setup(true, 52),
			block = Promise.withResolvers();
		t.compiling = block.promise;
		sample(t, [5, 4.8, 4.6]);
		await until(() => t.issued.length === 6);
		if (how === 'reverse') sample(t, [5, 5.5]);
		if (how === 'idle') sample(t, Array(9).fill(4.6));
		if (how === 'owner') t.active = false;
		if (how === 'XR') t.env.__godotXRSession = true;
		if (how === 'epoch') sample(t, [4.4], 2);
		if (how === 'hidden') {
			t.env.document.hidden = true;
			sample(t, [6])
		}
		if (how === 'pagehide') t.env.dispatchEvent(new Event('pagehide'));
		if (how === 'replaced digest') t.manifest.groups.later.sha = '0'.repeat(64);
		if (how === 'ready lost') t.env.__godotWebGPUApproach('later', 4.4, false, 1);
		block.resolve();
		await until(() => !t.stats.active);
		await tick();
		assert.equal(t.issued.length, 6);
		assert.equal(t.stats.complete, 0);
		assert(!t.lookup(t.desc));
		assert.equal(t.stats.wasted, 6);
		assert.equal(t.stats.withdrawn, 46);
		assert.equal(t.stats.unusedBytes, t.payload.length);
		t.shutdown();
	})
}
function destination(t, name) {
	const group = { ...t.body, group: name, trim: [name] };
	const bytes = Buffer.from(JSON.stringify(group));
	const digest = sha(bytes);
	t.manifest.groups[name] = { sha: digest, bytes: bytes.length };
	t.env.__godotGateProfile.entries[digest] = { ms: 4100, margin: 950 };
	const original = t.env.fetch;
	t.env.fetch = async (url, options) => {
		if (!url.pathname.includes(digest)) return original(url, options);
		t.reads++;
		return new Response(t.corrupt ? Buffer.alloc(bytes.length) : bytes);
	};
	t.hint = (distance, epoch = 1) => t.env.__godotWebGPUApproach(name, distance, true, epoch);
}
test('two consecutive prepared crossings leave only the demanded table visible', async () => {
	const t = setup();
	assert(await t.run('later'));
	let active = 'B';
	for (const [i, name] of ['gallery', 'atrium'].entries()) {
		destination(t, name);
		sample(t, [4, 3.8, 3.6], i + 2);
		await until(() => t.stats.complete === i + 2);
		assert.equal(t.lookup(t.desc).pipeline.d.vertex.module.code, active);
		assert(await t.run(name));
		assert.equal(t.lookup(t.desc).pipeline.d.vertex.module.code, name);
		active = name;
	}
	assert.equal(t.stats.hints, 2);
	assert.equal(t.stats.joins, 2);
	assert.equal(t.stats.issued, 3);
	assert.equal(t.reads, 3);
	t.shutdown();
	assert(!t.lookup(t.desc));
});
test('one round trip reuses the previous group and evicts the older branch', async () => {
	const t = setup();
	assert(await t.run('later'));
	destination(t, 'gallery');
	assert(await t.run('gallery'));
	assert(await t.run('later'));
	assert.equal(t.reads, 2);
	assert.equal(t.stats.returns, 1);
	assert.equal(t.lookup(t.desc).pipeline.d.vertex.module.code, 'B');
	destination(t, 'atrium');
	assert(await t.run('atrium'));
	assert(await t.run('gallery'));
	assert.equal(t.reads, 4);
	assert.equal(t.stats.returns, 1);
	t.shutdown();
});
test('only a previously demanded exact stage may fill a gap on the way back', async () => {
	const t = setup();
	assert(await t.run('later'));
	const other = { ...t.desc, multisample: { mask: 5 } };
	t.body.rows[0].d = { ...t.body.rows[0].d, multisample: { mask: 5 } };
	destination(t, 'gallery');
	sample(t, [4, 3.8, 3.6], 2);
	await until(() => t.stats.complete === 2);
	assert(!t.lookup(other));
	assert(await t.run('gallery'));
	assert(await t.run('later'));
	assert(t.lookup(other));
	assert.equal(t.stats.returnHits, 1);
	t.manifest.groups.gallery.sha = '9'.repeat(64);
	assert(!t.lookup(other));
	assert(t.lookup(t.desc));
	t.shutdown();
});
test('failed hint and reversal keep the current table without a second fetch', async () => {
	const t = setup();
	assert(await t.run('later'));
	destination(t, 'gallery');
	t.corrupt = true;
	sample(t, [4, 3.8, 3.6], 2);
	await until(() => t.stats.fail === 1);
	assert.equal(t.lookup(t.desc).pipeline.d.vertex.module.code, 'B');
	t.corrupt = false;
	sample(t, [4, 3.8, 3.6], 3);
	await until(() => t.stats.complete === 2);
	sample(t, [4.2], 3);
	assert(await t.run('later'));
	assert.equal(t.lookup(t.desc).pipeline.d.vertex.module.code, 'B');
	assert.equal(t.stats.canceled, 1);
	assert.equal(t.reads, 3);
	t.shutdown();
});
test('foreground survives turn and avoids duplicate work', async () => {
	const t = setup(true, 18),
		block = Promise.withResolvers();
	t.compiling = block.promise;
	sample(t, [5, 4.8, 4.6]);
	await until(() => t.issued.length === 6);
	const joined = t.run('later');
	sample(t, [4.9, 5, 5.2]);
	block.resolve();
	assert(await joined);
	assert(t.lookup(t.desc));
	assert.equal(t.stats.starts, 1);
	assert.equal(t.stats.issued, 18);
	t.shutdown()
});
test('reentry cannot borrow occupied slots, late results never count as hits', async () => {
	const t = setup(true, 12),
		block = Promise.withResolvers();
	t.compiling = block.promise;
	sample(t, [5, 4.8, 4.6]);
	await until(() => t.issued.length === 6);
	sample(t, [5]);
	const next = t.run('later');
	await until(() => t.reads === 2);
	await tick();
	assert.equal(t.stats.active, 6);
	block.resolve();
	assert(await next);
	assert.equal(t.stats.issued, 18);
	assert.equal(t.stats.complete, 12);
	assert.equal(t.stats.peak, 6);
	assert.equal(t.stats.withdrawn, 6);
	t.shutdown();
});
test('stale generation after a completed hint removes the ready map', async () => {
	const t = setup(true, 12);
	sample(t, [5, 4.8, 4.6]);
	await until(() => !!t.stats.finished);
	sample(t, [4.4], 2);
	assert.equal(t.stats.wasted, 12);
	assert(await t.run('later'));
	assert.equal(t.reads, 2);
	t.shutdown()
});
test('compilation rejection stops further issue and allows fresh demand', async () => {
	const t = setup(true, 12);
	t.fail = true;
	assert(!await t.run('later'));
	assert.equal(t.issued.length, 6);
	assert.equal(t.stats.active, 0);
	t.fail = false;
	assert(await t.run('later'));
	assert.equal(t.stats.complete, 12);
	t.shutdown()
});

test('no more than one speculative issue until frame and no stale resume after abort', async () => {
	const old = requestAnimationFrame;
	let resume;
	try {
		globalThis.requestAnimationFrame = f => {
			resume = f;
			return null
		};
		const t = setup(true, 12);
		sample(t, [5, 4.8, 4.6]);
		await until(() => !!resume);
		assert.equal(t.stats.issued, 0);
		const first = resume;
		resume = null;
		first();
		await until(() => !!resume);
		assert.equal(t.stats.issued, 1);
		const cb = resume;
		resume = null;
		cb();
		await until(() => !!resume);
		assert.equal(t.stats.issued, 2);
		sample(t, [5]);
		resume();
		await tick();
		assert.equal(t.stats.issued, 2);
		assert.equal(t.stats.withdrawn, 10);
		assert.equal(t.stats.wasted, 2);
		t.shutdown()
	} finally {
		globalThis.requestAnimationFrame = old
	}
});

test('canvas mismatch accepts verified explicit offscreen groups only', async () => {
	for (const valid of [true, false]) {
		for (const fmt of (valid ? ['rgb10a2unorm', 'depth32float'] : ['rgba8unorm', 'bgra8unorm', 'unknown', null])) {
			const t = setup(true, 1, true);
			const d = t.body.rows[0].d;
			if (fmt === 'depth32float') d.depthStencil = { format: fmt };
			else if (fmt) d.fragment = { module: 0, entryPoint: 'main', targets: [{ format: fmt }] };
			t.sign();
			assert.equal(await t.run('later'), valid, String(fmt));
			assert.equal(t.issued.length, Number(valid));
		}
	}
	const t = setup(true, 2, true);
	t.body.rows[0].d.depthStencil = { format: 'depth32float' };
	t.body.rows[1].d.fragment = { targets: [{ format: 'rgb10a2unorm' }, { format: 'rgba8unorm' }] };
	t.sign();
	assert.equal(await t.run('later'), false);
	assert.equal(t.issued.length, 0);
});

test('driver adoption on a mismatched canvas never grants base pack coverage', async () => {
	const t = setup(true, 1, true);
	for (const d of [t.body.rows[0].d, t.desc]) d.depthStencil = { format: 'depth32float' };
	t.sign();
	const start = source.indexOf("proof['readyRender'] = function");
	const end = source.indexOf('\n\t\t\t};', start) + 6;
	assert(start > 0 && end > start);
	const proof = t.owner, stats = proof.stats;
	const scope = { __godotWebGPUPackStats: stats };
	Object.assign(stats, { adopted: 0, reused: 0, adopt_miss: 0 });
	proof.expected = 0;
	const use = (companion = t, lost = false) => {
		Function('proof','stats','window','deviceLost','companion','requested','lookup','exactOffscreen','motion', source.slice(start, end))
			(proof,stats,scope,lost,companion,() => {},() => assert.fail('base lookup'));
		return proof.readyRender(t.desc);
	};
	assert.equal(use(), null);
	assert(await t.run('later'));
	assert(use());
	assert.equal(proof.expected, 0);
	assert.equal(stats.offscreen_adopted, 1);
	assert.equal(use(t, true), null);
	assert.equal(use({ ...t, offscreenOnly: false }), null);
	proof.watch = {};
	assert.equal(use(), null);
	delete proof.watch;
	t.env.__godotXRSession = {};
	assert.equal(use(), null);
	delete t.env.__godotXRSession;
	t.shutdown();
	assert.equal(use(), null);
	assert.equal(stats.offscreen_adopted, 1);
});

test('desktop frozen hint yields interruptibly and joins real demand', async () => {
	const t = setup();
	t.env.__godotWebGPUStartup = { desktopQueue: true };
	t.env.__godotPrimeFrames = { warmBudget: () => true };
	let paused;
	const parked = new Promise(resolve => { paused = resolve; });
	t.env.setTimeout = (fn, ms) => {
		if (ms === 560) paused();
		return setTimeout(fn, ms);
	};
	const hint = t.run('later', undefined, true);
	await parked;
	assert.equal(t.stats.issued, 0);
	const demand = t.run('later');
	assert.equal(await demand, true);
	assert.equal(await hint, true);
	assert.equal(t.stats.joins, 1);
	assert.equal(t.stats.issued, 1);
	assert(t.stats.hintYield < 560);
});

test('cancel during a parked hint cannot start any GPU job', async () => {
	const t = setup();
	t.env.__godotWebGPUStartup = { desktopQueue: true };
	t.env.__godotPrimeFrames = { warmBudget: () => true };
	const controller = new AbortController();
	let paused;
	const parked = new Promise(resolve => { paused = resolve; });
	t.env.setTimeout = (fn, ms) => {
		if (ms === 560) paused();
		return setTimeout(fn, ms);
	};
	const hint = t.run('later', controller.signal, true);
	await parked;
	controller.abort();
	assert.equal(await hint, false);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(t.stats.issued, 0);
	assert.equal(t.stats.canceled, 1);
});

test('hidden, XR and unguarded hosts never park a group', async () => {
	for (const configure of [
		t => { t.env.__godotXRSession = {}; },
		t => { t.env.document.hidden = true; },
		t => { t.env.__godotPrimeFrames.warmBudget = () => false; },
		t => { t.env.__godotWebGPUStartup.desktopQueue = false; },
	]) {
		const t = setup();
		t.env.__godotWebGPUStartup = { desktopQueue: true };
		t.env.__godotPrimeFrames = { warmBudget: () => true };
		configure(t);
		assert.equal(await t.run('later', undefined, true), !t.env.__godotXRSession);
		assert.equal(t.stats.hintYield, undefined);
	}
});

test('a resident return survives a prediction reset but never overrides current lookup', async () => {
	const t = setup();
	assert(await t.run('later'));
	destination(t, 'garden');
	const building = t.run('garden', undefined, true, true);
	t.env.__godotWebGPUApproach('', 0, false, 2);
	assert(await building);
	t.env.__godotWebGPUApproach('', 0, false, 3);
	assert.equal(t.stats.canceled, 0);
	assert(await t.run('garden'));
	assert.equal(t.reads, 2);
	assert(await t.run('later'));
	assert.equal(t.reads, 2);
	t.shutdown();
});
test('a retained hint is bounded, cancelable and released on hide', async () => {
	const t = setup();
	assert(await t.run('later'));
	destination(t, 'garden');
	assert(await t.run('garden', undefined, true, true));
	t.env.document.hidden = true;
	t.env.__godotWebGPUApproach('', 0, false, 1);
	assert.equal(t.stats.canceled, 1);
	t.env.document.hidden = false;
	assert(await t.run('later'));
	const abort = new AbortController();
	const work = t.run('garden', abort.signal, true, true);
	abort.abort();
	assert.equal(await work, false);
	assert(await t.run('later'));
	assert(await t.run('garden', undefined, true, true));
	destination(t, 'cellar');
	assert(await t.run('cellar'));
	assert.equal(t.stats.canceled, 3);
	assert.equal(t.stats.fail, 0);
	t.shutdown();
});


function firstFrameFixture(offscreen = false) {
	const t = setup(true, 1, offscreen);
	if (offscreen) {
		t.body.rows[0].d.depthStencil = { format: 'depth32float' };
		t.sign();
	}
	let resume;
	const parked = new Promise(resolve => { resume = resolve; });
	t.env.__godotPrioritizeFirstFrame = true;
	t.env.__godotWebGPUStartup = {};
	t.env.__godotWebGPUCompilesPending = 3;
	t.env.document.getElementById = id => id === 'godot-webgpu-preparing';
	t.env.requestAnimationFrame = fn => setImmediate(fn);
	t.env.cancelAnimationFrame = clearImmediate;
	t.env.setTimeout = (fn, ms) => {
		if (ms === 2400) resume(fn);
		return setTimeout(fn, ms);
	};
	return {t, parked};
}

for (const mode of ['ready', 'demand', 'retired', 'timeout', 'uncovered', 'offscreen']) {
	test('first-scene priority releases verified group on ' + mode, async () => {
		const {t, parked} = firstFrameFixture(mode === 'offscreen');
		const ctrl = new AbortController();
		const hint = t.run('later', ctrl.signal, true);
		const wake = await parked;
		assert.equal(t.stats.issued, 0);
		if (mode === 'ready' || mode === 'offscreen') t.env.__godotWebGPUCompilesPending = 0;
		if (mode === 'demand') assert.equal(await t.run('later'), true);
		if (mode === 'retired') ctrl.abort();
		if (mode === 'timeout') wake();
		if (mode === 'uncovered') t.env.document.getElementById = () => null;
		assert.equal(await hint, mode !== 'retired');
		assert.equal(t.stats.issued, mode === 'retired' ? 0 : 1);
		if (mode !== 'retired') assert(t.stats.firstFrameYield >= 0);
	});
}
test('first-scene priority stays off without opt-in, cover, or hint', async () => {
	for (const mode of ['off','uncovered','actual']) {
		const {t}=firstFrameFixture();
		if (mode==='off') delete t.env.__godotPrioritizeFirstFrame;
		if (mode==='uncovered') t.env.document.getElementById=()=>null;
		assert.equal(await t.run('later', undefined, mode !== 'actual'), true);
		assert.equal(t.stats.firstFrameYield, undefined);
	}
});

test('a verified in-flight group may extend anticipation without exposing a speculative table', async () => {
	const t = setup();
	let finish;
	t.compiling = new Promise(resolve => { finish = resolve; });
	const pending = t.env.__godotWebGPUPrepareGroup.isPreparing;
	const job = t.run('later', undefined, true);
	assert.equal(pending('later', 1), false);
	await until(() => t.issued.length > 0);
	assert.equal(pending('later', 1), true);
	assert.equal(pending('other', 1), false);
	for (const count of [0, 2, 1.1, '1', null, Infinity]) assert.equal(pending('later', count), false);
	assert(!t.env.__godotWebGPUPrepareGroup.isPrepared('later', 1));
	assert(!t.lookup(t.desc));
	assert.equal(t.stats.joins, 0);
	const digest = t.manifest.groups.later.sha;
	t.manifest.groups.later.sha = '0'.repeat(64);
	assert(!pending('later', 1));
	t.manifest.groups.later.sha = digest;
	assert(pending('later', 1));
	t.env.document.hidden = true;
	assert.equal(pending('later', 1), false);
	t.env.document.hidden = false;
	t.env.__godotXRSession = {};
	assert.equal(pending('later', 1), false);
	delete t.env.__godotXRSession;
	finish();
	assert(await job);
	assert.equal(pending('later', 1), false);
	assert(!t.lookup(t.desc));
	assert(await t.run('later'));
	assert(t.lookup(t.desc));
});
test('an aborted or retired preparation cannot extend the input window', async () => {
	const t = setup();
	const controller = new AbortController();
	let finish;
	t.compiling = new Promise(resolve => { finish = resolve; });
	const job = t.run('later', controller.signal, true);
	await until(() => t.issued.length > 0);
	const pending = t.env.__godotWebGPUPrepareGroup.isPreparing;
	assert(pending('later', 1));
	t.active = false;
	assert(!pending('later', 1));
	t.active = true;
	controller.abort();
	assert(!pending('later', 1));
	finish();
	assert.equal(await job, false);
	assert(!t.lookup(t.desc));
});

function withApproach() {
	const t = setup();
	const depthStencil = { format: 'depth16unorm' };
	t.body.approach = {
		layouts: t.body.layouts, modules: ['A'], trim: [],
		rows: [{ d: { ...t.body.rows[0].d, depthStencil }, stages: {} }]
	};
	t.depth = { ...t.desc, depthStencil };
	return t;
}
test('a verified hint exposes only its exact completed depth pass before demand', async () => {
	const t = withApproach();
	t.sign();
	assert(await t.run('later', undefined, true));
	assert.equal(t.stats.complete, 1);
	assert.equal(t.stats.approachPrepared, 1);
	assert(!t.lookup(t.desc));
	assert(!t.lookup({ ...t.depth, depthStencil: { format: 'depth32float' } }));
	assert(t.lookup(t.depth)?.pipeline);
	assert.equal(t.stats.approachHits, 1);
	t.env.document.hidden = true;
	assert(!t.lookup(t.depth));
	t.shutdown();
});
for (const mode of ['desktop', 'color', 'demand', 'oversize', 'trim']) {
	test('optional depth work leaves ordinary group readiness intact on ' + mode, async () => {
		const t = withApproach();
		const plan = t.body.approach;
		if (mode === 'desktop') t.env.__godotWebGPUStartup = { desktopQueue: true };
		if (mode === 'color') plan.rows[0].d.fragment = { targets: [{ format: 'rgba8unorm' }] };
		if (mode === 'oversize') plan.rows = Array(25).fill(plan.rows[0]);
		if (mode === 'trim') plan.trim = ['B'];
		t.sign();
		assert(await t.run('later', undefined, mode !== 'demand'));
		assert.equal(t.stats.complete, 1);
		assert.equal(t.issued.length, 1);
		assert(!t.lookup(t.depth));
		assert(await t.run('later'));
		assert(t.lookup(t.desc)?.pipeline);
		t.shutdown();
	});
}

for (const action of ['demand', 'pagehide', 'new digest', 'device lost']) {
	test('a pending approach cannot publish after ' + action, async () => {
		const t = withApproach(), block = Promise.withResolvers();
		const group = t.body.approach, row = group.rows[0];
		for (let i = 1; i < 8; i++) group.rows.push({ d: { ...row.d, multisample: { mask: i } }, stages: {} });
		t.sign();
		t.compiling = block.promise;
		const hint = t.run('later', undefined, true);
		await until(() => t.issued.length === 2);
		await tick();
		assert.equal(t.issued.length, 2);
		assert(!t.lookup(t.depth));
		let join;
		if (action === 'demand') join = t.run('later');
		if (action === 'pagehide') t.env.dispatchEvent(new Event('pagehide'));
		if (action === 'new digest') t.manifest.groups.later.sha = '0'.repeat(64);
		if (action === 'device lost') t.active = false;
		block.resolve();
		await hint;
		if (join) {
			assert(await join);
			assert(t.lookup(t.desc)?.pipeline);
		}
		assert(!t.lookup(t.depth));
		assert.equal(t.issued.length, join ? 3 : 2);
		t.shutdown();
	});
}
test('an active frame deadline reduces speculative submissions to three', async () => {
	const t = setup(true, 10), block = Promise.withResolvers();
	const previous = globalThis.window;
	try {
		t.compiling = block.promise;
		globalThis.window = { godotScreenCadence: { pressured: () => true } };
		const hint = t.run('later', undefined, true);
		await until(() => t.issued.length >= 3);
		await tick();
		assert.equal(t.issued.length, 3);
		block.resolve();
		assert(await hint);
		assert.equal(t.stats.peak, 3);
		assert.equal(t.stats.complete, 10);
	} finally {
		block.resolve();
		if (previous === undefined) delete globalThis.window;
		else globalThis.window = previous;
		t.shutdown();
	}
});

test('a small verified return hint survives a detour without granting lookup rights', async () => {
	const t = setup();
	t.env.godotRetainReturn = true;
	t.env.godotTracePreparation = true;
	assert(await t.run('later'));
	destination(t, 'garden');
	assert(await t.run('garden', undefined, true, true));
	destination(t, 'cellar');
	assert(await t.run('cellar', undefined, true));
	assert(t.stats.retainedBytes > 0);
	assert.equal(t.lookup(t.desc).pipeline.d.vertex.module.code, 'B');
	assert(await t.run('cellar'));
	assert.equal(t.lookup(t.desc).pipeline.d.vertex.module.code, 'cellar');
	assert(await t.run('later'));
	assert(await t.run('garden'));
	assert.equal(t.lookup(t.desc).pipeline.d.vertex.module.code, 'garden');
	assert.equal(t.reads, 3);
	assert.equal(t.stats.returnReuses, 1);
	assert.equal(t.stats.retainedBytes, 0);
	assert.equal(t.stats.wasted, 0);
	assert(t.stats.training.every(s => s.rows.every(x => x.compile >= 0 && Number.isFinite(x.first))));
	t.shutdown();
});

for (const mode of ['digest', 'visibility', 'shutdown']) {
	test('retained return table is retired on ' + mode, async () => {
		const t = setup();
		t.env.godotRetainReturn = true;
		assert(await t.run('later'));
		destination(t, 'garden');
		assert(await t.run('garden', undefined, true, true));
		destination(t, 'cellar');
		assert(await t.run('cellar'));
		assert(t.stats.retainedBytes > 0);
		if (mode === 'digest') {
			t.manifest.groups.garden.sha = '0'.repeat(64);
			assert(await t.run('cellar'));
		} else if (mode === 'visibility') {
			t.env.document.hidden = true;
			assert(await t.run('cellar'));
		} else t.shutdown();
		assert.equal(t.stats.retainedBytes, 0);
		assert.equal(t.stats.wasted, 1);
		if (mode !== 'shutdown') t.shutdown();
	});
}

test('strict exporter ranking preserves every row and ignores malformed plans', async () => {
	for (const hint of [false, true]) for (const [rank, expected] of [[[2, 0, 1], [2, 0, 1]], [[2, 2, 1], [0, 1, 2]], [[1], [0, 1, 2]]]) {
		const t = setup(true, 3);
		t.body.preparationOrder = rank;
		t.sign();
		assert(await t.run('later', undefined, hint));
		assert.deepEqual(t.issued.map(d => d.multisample?.mask ?? 0), expected);
		assert.equal(t.stats.complete, 3);
		t.shutdown();
	}
});

test('immediate arrival uses only verified depth rows and never grants extra readiness', async () => {
	for (const ids of [[0], [], [-1], [1], [0, 0], ['0']]) {
		const t = withApproach();
		t.body.approach.arrival = ids;
		t.sign();
		assert(await t.run('later'));
		await tick();
		assert.equal(t.stats.complete, 1);
		assert.equal(t.env.__godotWebGPUPrepareGroup.isPrepared('later', 2), false);
		const expected = ids.length === 1 && ids[0] === 0;
		assert.equal(!!t.lookup(t.depth)?.pipeline, expected);
		assert.equal(t.stats.arrivalPrepared || 0, Number(expected));
		t.shutdown();
	}
});

test('a return prediction keeps the demanded depth table available only on an exact match', async () => {
	const t = withApproach();
	t.env.__godotWebGPUStartup = { desktopQueue: true };
	t.body.approach.arrival = [0];
	t.sign();
	assert(await t.run('later'));
	await tick();
	assert.equal(t.stats.arrivalPrepared, 1);
	destination(t, 'garden');
	assert(await t.run('garden', undefined, true));
	assert(t.lookup(t.depth)?.pipeline);
	assert(!t.lookup({ ...t.depth, depthStencil: { format: 'depth32float' } }));
	t.env.document.hidden = true;
	assert(!t.lookup(t.depth));
	t.shutdown();
});

test('a progressing hint survives its first timeout without losing its verified jobs', async () => {
	const t = setup(true, 3);
	const timers = new Set(), block = Promise.withResolvers();
	t.env.setTimeout = (fn, ms) => {
		if (ms !== 15000) return setTimeout(fn, ms);
		timers.add(fn);
		return fn;
	};
	t.env.clearTimeout = fn => { if (!timers.delete(fn)) clearTimeout(fn); };
	function expire() {
		assert.equal(timers.size, 1);
		const [fn] = timers;
		timers.delete(fn);
		fn();
	}
	let count = 0;
	Object.defineProperty(t, 'compiling', { get: () => ++count === 1 ? null : block.promise });
	try {
		const p = t.run('later', undefined, true);
		await until(() => t.issued.length === 3 && t.stats.active === 2);
		expire();
		assert.equal(t.stats.progressRenewals, 1);
		const demand = t.run('later');
		block.resolve();
		assert(await demand);
		assert(await p);
		assert.equal(t.reads, 1);
		assert.equal(t.stats.wasted, 0);
		assert.equal(timers.size, 0);
	} finally {
		block.resolve();
		t.shutdown();
	}
});

for (const state of ['stall', 'no-progress', 'hidden', 'demand', 'hard-limit']) {
	test('bounded idle timeout for ' + state, async () => {
		const t = setup(true, 6);
		const blocks = Array.from({ length: 6 }, () => Promise.withResolvers());
		let n = 0, timer;
		Object.defineProperty(t, 'compiling', { get: () => blocks[n++].promise });
		t.env.setTimeout = (fn, ms) => ms === 15000 ? (timer = fn) : setTimeout(fn, ms);
		t.env.clearTimeout = h => { if (h !== timer) clearTimeout(h); };
		try {
			const p = t.run('later', undefined, state !== 'demand');
			await until(() => t.issued.length === 6);
			for (let i = 0; i < (state === 'hard-limit' ? 3 : 1); i++) {
				if (state !== 'stall') {
					blocks[i].resolve();
					await until(() => t.stats.active === 5 - i);
				}
				if (state === 'hidden') t.env.document.hidden = true;
				timer();
			}
			if (state === 'no-progress') timer();
			assert.equal(await p, false);
			assert.equal(t.stats.progressRenewals || 0, state === 'hard-limit' ? 2 : state === 'no-progress' ? 1 : 0);
			assert(!t.lookup(t.desc));
		} finally {
			blocks.forEach(b => b.resolve());
			t.shutdown();
		}
	});
}

function depthTable(size, rows = 1) {
	const t = setup(true, rows);
	const depthStencil = { format: 'depth16unorm' };
	t.body.approach = {
		layouts: t.body.layouts, modules: ['A'], trim: [],
		rows: Array.from({length: size}, (_, mask) => ({
			d: { ...t.body.rows[0].d, depthStencil, multisample: { mask } }, stages: {}
		})),
		arrival: Array.from({length: size}, (_, i) => i)
	};
	return t;
}

test('arrival allows a complete bounded depth table, never a large partial or duplicate plan', async () => {
	for (const mode of ['all', 'partial', 'duplicate', 'large']) {
		const t = depthTable(mode === 'large' ? 25 : 23);
		if (mode === 'partial') t.body.approach.arrival.pop();
		if (mode === 'duplicate') t.body.approach.arrival[1] = 0;
		t.sign();
		assert(await t.run('later'));
		await tick();
		assert.equal(t.stats.complete, 1);
		assert.equal(t.stats.arrivalPrepared || 0, mode === 'all' ? 23 : 0);
		t.shutdown();
	}
});

test('a completed approach job renews a progressing hint before room submission', async () => {
	const t = depthTable(2);
	t.sign();
	const block = Promise.withResolvers();
	let timer, n = 0;
	t.env.setTimeout = (fn, ms) => ms === 15000 ? (timer = fn) : setTimeout(fn, ms);
	t.env.clearTimeout = token => { if (token !== timer) clearTimeout(token); };
	Object.defineProperty(t, 'compiling', { get: () => n++ ? block.promise : null });
	try {
		const work = t.run('later', undefined, true);
		await until(() => t.issued.length === 2);
		assert.equal(t.stats.issued, 0);
		timer();
		assert.equal(t.stats.progressRenewals, 1);
		block.resolve();
		assert(await work);
		assert.equal(t.stats.approachPrepared, 2);
		assert.equal(t.stats.complete, 1);
	} finally {
		block.resolve();
		t.shutdown();
	}
});

test('depth jobs can advance alongside room work within two of six total slots', async () => {
	const t = depthTable(3, 6);
	t.sign();
	const gates = Array.from({length: 9}, () => Promise.withResolvers());
	let n = 0;
	Object.defineProperty(t, 'compiling', { get: () => gates[n++].promise });
	try {
		const work = t.run('later');
		await until(() => t.issued.length === 6);
		const depthCount = () => t.issued.filter(d => d.depthStencil).length;
		assert.equal(depthCount(), 2);
		assert.equal(t.stats.active, 4);
		gates[0].resolve();
		await until(() => t.issued.length === 7);
		assert.equal(depthCount(), 3);
		assert.equal(t.stats.active, 4);
		assert(!t.stats.arrivalPrepared);
		gates.forEach(g => g.resolve());
		assert(await work);
		await tick();
		assert.equal(t.stats.complete, 6);
		assert.equal(t.stats.arrivalPrepared, 3);
	} finally {
		gates.forEach(g => g.resolve());
		t.shutdown();
	}
});
