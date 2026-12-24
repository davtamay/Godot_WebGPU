// Stage-1 loader smoke test for the WebGPU patch stack.
//
// Boots the built web template's loader (Engine.init(), no project) in
// headless Chromium and asserts:
//   - init() resolves with no pageerror (both with and without
//     experimentalWebGPU),
//   - Engine.isWebGPUAvailable is exposed and returns a boolean,
//   - the WebGL-fallback warning fires when experimentalWebGPU is enabled
//     but no WebGPU device can be acquired (and stays silent otherwise),
//   - a page that offers WebGPU is not made to create a WebGL context, and
//     one where neither can start says so instead of starting the engine.
//
// With mode `probe` it instead boots the wasm module directly (no engine
// start) in a Chromium launched with software-WebGPU flags, calls the
// exported _godot_webgpu_probe(), and asserts the presented clear color on
// the hidden probe canvas. A missing device is a failed probe.
//
// Usage: node loader-smoke.mjs <bin_dir> [loader|probe]
// Run from a directory whose node_modules provides `playwright` (CI runs it
// from platform/web after `npm i --no-save playwright`).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(path.join(process.cwd(), 'package.json'));
const { chromium } = require('playwright');

const binDir = path.resolve(process.argv[2] ?? 'bin');
const files = fs.readdirSync(binDir);
const wrappedJs = files.find((f) => f.endsWith('.wrapped.js'));
const wasm = files.find((f) => f.endsWith('.wasm'));
if (!wrappedJs || !wasm) {
	console.error(`loader-smoke: could not find *.wrapped.js and *.wasm in ${binDir} (found: ${files.join(', ')})`);
	process.exit(1);
}

function testPage(webgpu, requiresXR = false) {
	// The xr scenario needs navigator.xr present to exercise the adaptive
	// branch deterministically; shim it when the test browser lacks WebXR.
	const xrShim = requiresXR ? `
if (!('xr' in navigator)) {
	Object.defineProperty(navigator, 'xr', { value: {}, configurable: true });
}` : '';
	return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>loader-smoke</title></head>
<body>
<canvas id="canvas"></canvas>
<script>${xrShim}</script>
<script src="/godot.js"></script>
<script>
window.__smoke = { done: false, error: null };
const engine = new Engine({ 'experimentalWebGPU': ${webgpu}, 'requiresWebXR': ${requiresXR} });
engine.init('godot').then(function () {
	window.__smoke.done = true;
}).catch(function (e) {
	window.__smoke.error = String(e);
});
</script>
</body>
</html>`;
}

// WebGPU is offered but has no adapter, and WebGL is off.
const neitherPage = testPage(true).replace('<script></script>', `<script>
Object.defineProperty(navigator, 'gpu', { value: { requestAdapter: async () => null }, configurable: true });
window.__contexts = 0;
HTMLCanvasElement.prototype.getContext = function () { window.__contexts++; return null; };
</script>`);

// Use the same software Vulkan implementation for WebGPU and presentation.
// Selecting only the WebGPU adapter while enabling Vulkan compositing can
// drop the native instance as soon as a canvas submission reaches the GPU.
const PROBE_CHROMIUM_FLAGS = ['--enable-unsafe-webgpu', '--use-angle=swiftshader', '--use-vulkan=swiftshader', '--enable-features=Vulkan'];

// Must match PROBE_PATTERN_R/G/B in drivers/webgpu/webgpu_probe.cpp: the
// pattern uploaded through the staging path and copied over the cleared
// frame.
const PROBE_RGB = [230, 102, 26];
const TRIANGLE_RGB = [230, 51, 230];
// Instanced-quad stage: two quads pulling rect + color from a storage buffer
// (the canvas renderer's pattern). Colors match webgpu_probe.cpp.
const INST0_RGB = [51, 230, 76];
const INST1_RGB = [242, 217, 25];
const PROBE_TOLERANCE = 12;

const probePage = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>webgpu-probe</title></head>
<body>
<script src="/godot.js"></script>
<script>
window.__probe = { rc: null, error: null };
(async () => {
	try {
		let device = null;
		if (navigator.gpu) {
			const adapter = await navigator.gpu.requestAdapter();
			device = adapter ? await adapter.requestDevice() : null;
		}
		if (!device) {
			throw new Error('The probe environment cannot deliver a WebGPU device.');
		}
		window.__probe.gpuErrors = [];
		device.addEventListener('uncapturederror', (ev) => {
			window.__probe.gpuErrors.push(ev.error.message);
			console.error('GPU uncaptured error: ' + ev.error.message);
		});
		device.lost.then((info) => {
			// An intentionally destroyed device is not an error.
			if (info.reason !== 'destroyed') {
				window.__probe.gpuErrors.push('device lost: ' + info.message);
				console.error('GPU device lost: ' + info.message);
			}
		});
		const module = await Godot({ 'preinitializedWebGPUDevice': device });
		// Keep the owner alive until GPU completion and presentation are checked.
		window.__probeOwner = { module, device };
		const rc = module['_godot_webgpu_probe']();
		await device.queue.onSubmittedWorkDone();
		window.__probe.rc = rc;
	} catch (e) {
		window.__probe.error = String(e);
	}
})();
</script>
</body>
</html>`;

const routes = {
	'/godot.js': { file: path.join(binDir, wrappedJs), type: 'text/javascript' },
	'/godot.wasm': { file: path.join(binDir, wasm), type: 'application/wasm' },
	// The probe page boots the raw Godot() factory, where Emscripten resolves
	// the wasm by its original build filename instead of the loader-fetched
	// /godot.wasm; serve it under that name too.
	[`/${wasm}`]: { file: path.join(binDir, wasm), type: 'application/wasm' },
	'/on.html': { body: testPage(true), type: 'text/html' },
	'/off.html': { body: testPage(false), type: 'text/html' },
	'/xr.html': { body: testPage(true, true), type: 'text/html' },
	'/neither.html': { body: neitherPage, type: 'text/html' },
	'/probe.html': { body: probePage, type: 'text/html' },
};

const server = http.createServer((req, res) => {
	const route = routes[new URL(req.url, 'http://localhost').pathname];
	if (!route) {
		res.writeHead(404);
		res.end();
		return;
	}
	res.writeHead(200, {
		'Content-Type': route.type,
		'Cross-Origin-Opener-Policy': 'same-origin',
		'Cross-Origin-Embedder-Policy': 'require-corp',
		'Cache-Control': 'no-store',
	});
	res.end(route.body ?? fs.readFileSync(route.file));
});

function fail(msg) {
	console.error(`loader-smoke: FAIL: ${msg}`);
	process.exitCode = 1;
}

async function runScenario(browser, base, scenario) {
	const page = await browser.newPage();
	const consoleMessages = [];
	const pageErrors = [];
	page.on('console', (msg) => consoleMessages.push(msg.text()));
	page.on('pageerror', (err) => pageErrors.push(String(err)));

	await page.goto(`${base}/${scenario}.html`);
	await page.waitForFunction('window.__smoke.done || window.__smoke.error', null, { timeout: 120000 });

	const smoke = await page.evaluate('window.__smoke');
	if (!smoke.done) {
		fail(`[${scenario}] Engine.init() rejected: ${smoke.error}`);
	}
	if (pageErrors.length > 0) {
		fail(`[${scenario}] pageerror(s): ${pageErrors.join(' | ')}`);
	}

	const isAvailable = await page.evaluate('Engine.isWebGPUAvailable()');
	if (typeof isAvailable !== 'boolean') {
		fail(`[${scenario}] Engine.isWebGPUAvailable() returned ${typeof isAvailable}, expected boolean`);
	}

	// Predict whether this environment can actually deliver a WebGPU device,
	// then assert the fallback warning fired if and only if it should have.
	const canGetDevice = await page.evaluate(`(async () => {
		if (!navigator.gpu) { return false; }
		try {
			const adapter = await navigator.gpu.requestAdapter();
			return adapter ? !!(await adapter.requestDevice()) : false;
		} catch (e) { return false; }
	})()`);
	const fallbacks = consoleMessages.filter((m) => m.includes('falling back to WebGL'));
	const xrFallbacks = consoleMessages.filter((m) => m.includes('keeping the WebGL driver'));
	if (scenario === 'on' && !canGetDevice && fallbacks.length === 0) {
		fail('[on] WebGPU unavailable but no WebGL-fallback warning was logged');
	}
	if (scenario === 'on' && canGetDevice && fallbacks.length > 0) {
		fail(`[on] device available but fallback warning logged: ${fallbacks[0]}`);
	}
	if (scenario === 'off' && fallbacks.length > 0) {
		fail(`[off] unexpected WebGPU log with experimentalWebGPU disabled: ${fallbacks[0]}`);
	}
	if (scenario !== 'xr' && xrFallbacks.length > 0) {
		fail(`[${scenario}] unexpected WebXR driver fallback: ${xrFallbacks[0]}`);
	}
	if (scenario === 'xr') {
		const hasGPU = await page.evaluate(`'gpu' in navigator`);
		// With navigator.gpu present the XR-adaptive branch must keep WebGL
		// exactly once (the engine cannot render immersive sessions through
		// WebGPU yet); without it the plain unavailability warning fires
		// first and the XR branch is never reached.
		if (hasGPU && xrFallbacks.length !== 1) {
			fail(`[xr] expected exactly one WebXR driver-fallback warning, got ${xrFallbacks.length}`);
		}
		if (!hasGPU && fallbacks.length === 0) {
			fail('[xr] WebGPU unavailable but no fallback warning was logged');
		}
		const xrAvailable = await page.evaluate('Engine.isWebXRWebGPUAvailable()');
		if (typeof xrAvailable !== 'boolean') {
			fail(`[xr] Engine.isWebXRWebGPUAvailable() returned ${typeof xrAvailable}, expected boolean`);
		}
	}

	console.log(`loader-smoke: [${scenario}] init OK, isWebGPUAvailable=${isAvailable}, canGetDevice=${canGetDevice}, fallbackWarnings=${fallbacks.length}, xrFallbacks=${xrFallbacks.length}, pageErrors=0`);
	await page.close();
}

async function runNeither(browser, base) {
	const page = await browser.newPage();
	await page.goto(`${base}/neither.html`);
	await page.waitForFunction('window.__smoke.done || window.__smoke.error', null, { timeout: 120000 });
	const result = await page.evaluate(`(() => {
		const smoke = window.__smoke;
		const before = window.__contexts;
		const skipped = Engine.getMissingFeatures({ 'threads': false, 'webgpu': true });
		const contexts = window.__contexts - before;
		return { smoke, skipped, contexts, checked: Engine.getMissingFeatures({ 'threads': false }) };
	})()`);
	if (!/neither WebGPU nor WebGL 2/.test(result.smoke.error ?? '')) {
		fail(`[neither] expected a clear start-up error, got ${JSON.stringify(result.smoke)}`);
	}
	if (result.skipped.length !== 0 || result.contexts !== 0) {
		fail(`[neither] a page offering WebGPU was checked for WebGL: ${JSON.stringify(result)}`);
	}
	if (!result.checked.some((m) => m.startsWith('WebGL2'))) {
		fail('[neither] a WebGL page without WebGL reported nothing missing');
	}
	console.log(`loader-smoke: [neither] ${result.smoke.error}`);
	await page.close();
}

// Minimal PNG decode: inflate the IDAT stream and unfilter scanlines up to
// the requested row, then sample the pixel at fractional coordinates
// (0,0 = top-left, 0.5,0.5 = center). Assumes 8-bit non-interlaced RGB/RGBA,
// which is what compositor screenshots produce.
function samplePngPixel(buf, fx, fy) {
	const width = buf.readUInt32BE(16);
	const height = buf.readUInt32BE(20);
	const colorType = buf[25];
	const bpp = colorType === 6 ? 4 : (colorType === 2 ? 3 : 0);
	if (bpp === 0 || buf[24] !== 8 || buf[28] !== 0) {
		return null;
	}
	const idat = [];
	let pos = 8;
	while (pos < buf.length) {
		const len = buf.readUInt32BE(pos);
		const type = buf.toString('ascii', pos + 4, pos + 8);
		if (type === 'IDAT') {
			idat.push(buf.subarray(pos + 8, pos + 8 + len));
		}
		if (type === 'IEND') {
			break;
		}
		pos += 12 + len;
	}
	const raw = zlib.inflateSync(Buffer.concat(idat));
	const stride = width * bpp;
	const ty = Math.min(Math.floor(height * fy), height - 1);
	const tx = Math.min(Math.floor(width * fx), width - 1);
	let prev = Buffer.alloc(stride);
	const cur = Buffer.alloc(stride);
	for (let y = 0; y <= ty; y++) {
		const filter = raw[y * (stride + 1)];
		const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
		for (let i = 0; i < stride; i++) {
			const a = i >= bpp ? cur[i - bpp] : 0;
			const b = prev[i];
			const c = i >= bpp ? prev[i - bpp] : 0;
			let v = line[i];
			if (filter === 1) {
				v += a;
			} else if (filter === 2) {
				v += b;
			} else if (filter === 3) {
				v += (a + b) >> 1;
			} else if (filter === 4) {
				const p = a + b - c;
				const pa = Math.abs(p - a);
				const pb = Math.abs(p - b);
				const pc = Math.abs(p - c);
				v += pa <= pb && pa <= pc ? a : (pb <= pc ? b : c);
			}
			cur[i] = v & 0xff;
		}
		prev = Buffer.from(cur);
	}
	const o = tx * bpp;
	return [cur[o], cur[o + 1], cur[o + 2], bpp === 4 ? cur[o + 3] : 255];
}

// Keep submission, asynchronous errors and presentation in the same verdict.
async function runProbe(browser, base) {
	const problems = [];
	const problem = (msg) => problems.push(msg);
	const page = await browser.newPage();
	const consoleMessages = [];
	const pageErrors = [];
	page.on('console', (msg) => consoleMessages.push(msg.text()));
	page.on('pageerror', (err) => pageErrors.push(String(err)));

	await page.goto(`${base}/probe.html`);
	await page.waitForFunction('window.__probe.rc !== null || window.__probe.error !== null', null, { timeout: 120000 });

	let probe = await page.evaluate('window.__probe');
	if (probe.error !== null) {
		problem(`[probe] threw: ${probe.error}`);
		await page.close();
		return { problems };
	}
	if (probe.rc !== 0) {
		problem(`[probe] godot_webgpu_probe() returned stage ${probe.rc}; console: ${consoleMessages.slice(-5).join(' | ')}`);
		await page.close();
		return { problems };
	}
	if (!consoleMessages.some((m) => m.includes('WebGPU probe: OK'))) {
		problem('[probe] success marker not found in console output');
	}
	if (!consoleMessages.some((m) => m.includes('WebGPU probe: shader module OK'))) {
		problem('[probe] shader module marker not found in console output');
	}
	if (!consoleMessages.some((m) => m.includes('WebGPU probe: triangle OK'))) {
		problem('[probe] triangle marker not found in console output');
	}
	if (!consoleMessages.some((m) => m.includes('WebGPU probe: uniform set OK'))) {
		problem('[probe] uniform set marker not found in console output');
	}
	if (!consoleMessages.some((m) => m.includes('WebGPU probe: dynamic buffer OK'))) {
		problem('[probe] dynamic buffer marker not found in console output');
	}
	if (!consoleMessages.some((m) => m.includes('WebGPU probe: instanced quads OK'))) {
		problem('[probe] instanced quads marker not found in console output');
	}

	// Read back the presented pixels via a compositor screenshot. A 2D
	// drawImage of a WebGPU canvas reads the CURRENT texture, which is
	// expired (transparent) once the frame has been presented - the frame
	// itself only exists in the compositor, which screenshots capture.
	await page.evaluate(`new Promise((resolve) => {
		requestAnimationFrame(() => requestAnimationFrame(resolve));
	})`);
	const shot = await page.locator('#godot-webgpu-probe').screenshot();
	// (0,0) still shows the uploaded pattern; the drawn triangle owns the
	// canvas center.
	const cornerPixel = samplePngPixel(shot, 0, 0);
	const centerPixel = samplePngPixel(shot, 0.5, 0.5);
	// Both software and hardware probes must present the expected pixels.
	const checkPixel = (label, pixel, expected) => {
		if (pixel == null) {
			problem(`[probe] could not decode the probe canvas screenshot (${label})`);
			return;
		}
		const delta = Math.max(Math.abs(pixel[0] - expected[0]), Math.abs(pixel[1] - expected[1]), Math.abs(pixel[2] - expected[2]));
		if (delta > PROBE_TOLERANCE) {
			problem(`[probe] ${label} color mismatch: got rgb(${pixel[0]},${pixel[1]},${pixel[2]}), expected ~rgb(${expected.join(',')})`);
		}
	};
	checkPixel('pattern', cornerPixel, PROBE_RGB);
	checkPixel('triangle', centerPixel, TRIANGLE_RGB);
	// Instanced quads: left rect spans NDC x [-0.9,-0.5] (uv center 0.15),
	// right rect [0.5,0.9] (uv center 0.85); both span NDC y [-0.2,0.2].
	checkPixel('instanced quad 0', samplePngPixel(shot, 0.15, 0.5), INST0_RGB);
	checkPixel('instanced quad 1', samplePngPixel(shot, 0.85, 0.5), INST1_RGB);

	probe = await page.evaluate('window.__probe');
	if (pageErrors.length > 0) problem(`[probe] pageerror(s): ${pageErrors.join(' | ')}`);
	if (probe.gpuErrors?.length > 0) problem(`[probe] GPU validation error(s): ${probe.gpuErrors.join(' | ')}`);
	console.log(`loader-smoke: [probe] rc=0, GPU completed, corner=${JSON.stringify(cornerPixel)}, center=${JSON.stringify(centerPixel)}, problems=${problems.length}`);
	await page.close();
	return { problems };
}

const base = await new Promise((resolve) => {
	server.listen(0, '127.0.0.1', () => {
		resolve(`http://127.0.0.1:${server.address().port}`);
	});
});

const mode = process.argv[3] ?? 'loader';
// PROBE_CHANNEL=chrome runs the probe in an installed Chrome (real GPU) for
// local debugging instead of the bundled Chromium.
const launchOptions = mode === 'probe' ? { args: PROBE_CHROMIUM_FLAGS } : {};
if (mode === 'probe' && process.env.PROBE_CHANNEL) {
	launchOptions.channel = process.env.PROBE_CHANNEL;
	launchOptions.args = [];
}
try {
	if (mode === 'probe') {
		const browser = await chromium.launch(launchOptions);
		try {
			const result = await runProbe(browser, base);
			result.problems.forEach((msg) => fail(msg));
		} finally {
			await browser.close();
		}
	} else {
		const browser = await chromium.launch(launchOptions);
		try {
			await runScenario(browser, base, 'off');
			await runScenario(browser, base, 'on');
			await runScenario(browser, base, 'xr');
			await runNeither(browser, base);
		} finally {
			await browser.close();
		}
	}
} finally {
	server.close();
}

if (process.exitCode) {
	console.error('loader-smoke: FAILED');
} else {
	console.log('loader-smoke: OK');
}
