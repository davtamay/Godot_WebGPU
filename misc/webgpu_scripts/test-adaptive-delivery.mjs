import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = ['features', 'config', 'adaptive', 'engine'].map(name =>
	fs.readFileSync(new URL('../../platform/web/js/engine/' + name + '.js', import.meta.url), 'utf8')).join('\n');
const digest = 'a'.repeat(64);
function boot({ support, hardware = {}, mode = 'vr', binding = true, search = '', override = {}, reverse = false, active = false } = {}) {
	const data = { sessions: [], adapters: [], packs: [], warm: [], modules: 0 };
	const gpu = { requestAdapter: async options => {
		data.adapters.push(options);
		return { requestDevice: async () => ({ lost: new Promise(() => {}) }) };
	} };
	const nav = { hardwareConcurrency: 12, gpu, ...hardware };
	if (support) nav.xr = { isSessionSupported(name) { data.sessions.push(name); return support(name); },
		requestSession() { assert.fail('must never launch XR automatically'); } };
	const window = { location: { search }, __godotXRSession: active };
	if (binding) window.XRGPUBinding = class {};
	const context = {
		window, navigator: nav, URLSearchParams, document: { hidden: false }, requestAnimationFrame() {},
		clearTimeout, setTimeout: (fn, n) => { const t = setTimeout(fn, n); if (n === 3000) t.unref(); return t; },
		Preloader: class {
			setCompression() {}
			setProgressFunc() {}
			loadPromise() { return Promise.resolve(); }
			preloadStreamed(...args) { data.packs.push(args); return Promise.resolve(); }
		},
		WebSplitEngine: { isRecording: () => false }, WebGPUStartup: {
			begin() { window.__godotWebGPUStartup = {}; }, mark() {},
			init(config, path, response, device) { data.modules++; return device.then(() => ({})); },
		},
		WebGPUPipelinePack: { share() {}, compile(...args) { data.warm.push([args[1], args[6]]); } },
	};
	vm.runInNewContext(source + '\nthis.make = Engine;', context);
	const engine = new context.make({ experimentalWebGPU: true, webgpuAdaptive: mode, requiresWebXR: true,
		webgpuPrepareDevice: true, webgpuInitialUpload: true, webgpuStreamParts: true, mainPackParts: ['a', 'b'],
		pipelinePack: 'flat.pack', xrPipelinePack: 'stereo.pack', xrPipelinePackSHA256: digest, ...override });
	const load = () => engine.preloadMainPack('game.pck');
	const init = () => engine.init('game');
	const done = Promise.all(reverse ? [load(), init()] : [init(), load()]);
	return { data, engine, done, window };
}

test('one decision while WASM starts, even for parallel manual loading in reverse order', async () => {
	let respond;
	const { engine, data, done, window } = boot({ support: () => new Promise(r => { respond = r; }), reverse: true });
	await Promise.resolve();
	assert.equal(data.modules, 1);
	assert.equal(engine.getWebDeliveryProfile(), null);
	assert.deepEqual(data.sessions, ['immersive-vr']);
	assert.deepEqual(data.adapters, []);
	assert.deepEqual(data.packs, []);
	respond(false);
	await done;
	assert.deepEqual(data.warm, [['flat.pack', '']]);
	assert.equal(data.adapters.length, 1);
	assert(!data.adapters[0].xrCompatible);
	assert.equal(data.packs[0][6], 3);
	assert.deepEqual(data.packs[0][5], ['a', 'b']);
	assert(window.__godotWebGPUStartup.uploadDevices);
	assert(Object.isFrozen(engine.getWebDeliveryProfile()));
});
for (const [name, result, expected] of [
	['VR', () => true, 'supported'], ['error', () => { throw Error(); }, 'unknown'],
	['rejection', async () => { throw Error(); }, 'unknown'], ['missing value', () => undefined, 'unknown'],
	['hung', () => new Promise(() => {}), 'timeout'],
]) {
	test('preserves XR on ' + name, async () => {
		const { data, engine, done, window } = boot({ support: result });
		await done;
		assert.deepEqual(data.sessions, ['immersive-vr']);
		assert.equal(engine.getWebDeliveryProfile().support, expected);
		assert.equal(data.adapters.length, 1);
		assert(data.adapters[0].xrCompatible);
		assert.deepEqual(data.warm, [['stereo.pack', digest]]);
		assert.equal(data.packs[0][5], null);
		assert(!window.__godotWebGPUStartup.uploadDevices);
	});
}
test('an existing session wins even without a new support check', async () => {
	const { data, done } = boot({ active: true, support: () => false });
	await done;
	assert.deepEqual(data.sessions, []);
	assert(data.adapters[0].xrCompatible);
});
test('a supported AR mode can finish while VR is pending, without a valid XR recording', async () => {
	const { data, done, engine } = boot({ mode: 'either', support: n => n === 'immersive-ar' ? true : new Promise(() => {}),
		override: { xrPipelinePackSHA256: 'corrupt' } });
	await done;
	assert.deepEqual(data.sessions, ['immersive-vr', 'immersive-ar']);
	assert.deepEqual(data.warm, []);
	assert.equal(engine.getWebDeliveryProfile().support, 'supported');
});
test('a late support result cannot replace a chosen adapter', async () => {
	let respond;
	const { engine, done, data } = boot({ mode: 'ar', support: () => new Promise(r => { respond = r; }) });
	await done;
	respond(false);
	await Promise.resolve();
	assert.deepEqual(data.sessions, ['immersive-ar']);
	assert.equal(engine.getWebDeliveryProfile().support, 'timeout');
	assert.equal(data.adapters.length, 1);
	assert(engine.config.requiresWebXR);
});
test('reduced worker and pack budgets never increase preset sizes', async () => {
	for (const [hardware, workers, slots] of [
		[{ hardwareConcurrency: 4 }, 3, 2], [{ hardwareConcurrency: 2 }, 1, 2],
		[{ deviceMemory: 4 }, 4, 2], [{ deviceMemory: 2 }, 4, 1],
		[{ connection: { saveData: true } }, 4, 1], [{ maxTouchPoints: 10 }, 4, 3],
	]) {
		const { data, done, engine } = boot({ hardware });
		await done;
		assert.equal(data.packs[0][6], slots);
		assert.equal(engine.config.godotPoolSize, workers);
		assert.equal(engine.config.emscriptenPoolSize, 8);
		assert.equal(engine.getWebDeliveryProfile().support, 'absent');
	}
});
test('fixed XR export avoids negotiation', async () => {
	const { data, done, engine } = boot({ mode: '', support: () => false });
	await done;
	assert.deepEqual(data.sessions, []);
	assert(data.adapters[0].xrCompatible);
	assert.equal(engine.getWebDeliveryProfile(), null);
});

test('explicit screen launch skips a mobile VR bridge without losing pack streaming', async () => {
	const { data, engine, done } = boot({ mode: 'screen', support: () => true, binding: false });
	await done;
	assert.deepEqual(data.sessions, []);
	assert.equal(engine.getWebDeliveryProfile().support, 'screen');
	assert.equal(engine.getWebDeliveryProfile().xrCompatible, false);
	assert.equal(engine.getWebDeliveryProfile().driver, 'webgpu');
	assert.equal(data.adapters.length, 1);
	assert(!data.adapters[0].xrCompatible);
	assert.deepEqual(data.packs[0][5], ['a', 'b']);
	assert.deepEqual(data.warm, [['flat.pack', '']]);
});

test('a live immersive session takes priority over a screen launch request', async () => {
	const { data, engine, done } = boot({ mode: 'screen', active: true });
	await done;
	assert.equal(engine.getWebDeliveryProfile().support, 'active');
	assert.equal(engine.getWebDeliveryProfile().xrCompatible, true);
	assert.deepEqual(data.warm, [['stereo.pack', digest]]);
});

for (const [caseName, override, search, immersive, expected] of [
	['default', {}, '', false, true],
	['flat without GPU time consumers', { webgpuTimestampQueries: false }, '', false, false],
	['explicit capture', { webgpuTimestampQueries: false }, '?trace_gpu=1', false, true],
	['XR host', { webgpuTimestampQueries: false }, '', true, true],
]) {
	test('timestamp feature selection ' + caseName, async () => {
		let actual;
		const gpu = { requestAdapter: async () => ({
			features: new Set(['timestamp-query', 'shader-f16']),
			requestDevice: async options => {
				actual = options.requiredFeatures;
				return { lost: new Promise(() => {}) };
			},
		}) };
		await boot({ support: () => immersive, hardware: { gpu }, search, override }).done;
		assert.equal(actual.includes('timestamp-query'), expected);
		assert(actual.includes('shader-f16'));
	});
}
