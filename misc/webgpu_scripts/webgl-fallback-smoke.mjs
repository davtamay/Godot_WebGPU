// The WebGL fallback must draw the same frames whether its scene shaders
// compile in parallel or one at a time (?noglparallel).
//
// Runs an export of webgl_fallback_fixture both ways with WebGPU hidden. The
// scene prints chosen frames as PNG, from the first on; every one must be
// the same. (Runs of one build now and then differ by one step of 255 in five
// pixels, so that much is allowed.) The parallel run must also compile fewer programs (only what is
// drawn) and still report the shader the driver rejects. The serial run also
// leaves Emscripten's per-frame getParameter() waits in (?glwaits); the other
// must not have any.
//
// Usage (from a directory whose package.json provides playwright):
//   node webgl-fallback-smoke.mjs <export_dir>
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';

const require = createRequire(path.join(process.cwd(), 'package.json'));
const { chromium } = require('playwright');

const FRAMES = 12;
const dir = path.resolve(process.argv[2] ?? '.');
const types = {
	'.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm',
	'.pck': 'application/octet-stream', '.png': 'image/png',
};
const server = http.createServer((req, res) => {
	const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
	const file = path.join(dir, rel === '/' ? 'index.html' : rel);
	if (!file.startsWith(dir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
		res.writeHead(404);
		res.end();
		return;
	}
	res.writeHead(200, {
		'Content-Type': types[path.extname(file)] ?? 'application/octet-stream',
		'Cross-Origin-Opener-Policy': 'same-origin',
		'Cross-Origin-Embedder-Policy': 'require-corp',
		'Cache-Control': 'no-store',
	});
	res.end(fs.readFileSync(file));
});
const base = await new Promise((resolve) => {
	server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
});

async function run(query) {
	const browser = await chromium.launch({
		channel: 'chrome', headless: false,
		args: ['--mute-audio', '--force_high_performance_gpu', '--disable-gpu-shader-disk-cache'],
	});
	try {
		const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
		const result = { shots: new Map(), log: [], programs: 0, waits: 0 };
		let finished;
		const done = new Promise((resolve) => {
			finished = resolve;
		});
		page.on('console', (message) => {
			const text = message.text();
			const shot = (/^SHOT (\d+) (.*)$/s).exec(text);
			if (shot) {
				result.shots.set(shot[1], shot[2]);
			} else if (text.startsWith('SHOT end')) {
				finished();
			} else {
				result.log.push(text);
			}
		});
		await page.addInitScript(() => {
			Object.defineProperty(Navigator.prototype, 'gpu', { get: () => undefined });
			// Chrome on Android does not offer it: the engine must not need it.
			const getSupportedExtensions = WebGL2RenderingContext.prototype.getSupportedExtensions;
			WebGL2RenderingContext.prototype.getSupportedExtensions = function () {
				return getSupportedExtensions.call(this).filter((name) => name !== 'KHR_parallel_shader_compile');
			};
			window.__programs = 0;
			const link = WebGL2RenderingContext.prototype.linkProgram;
			WebGL2RenderingContext.prototype.linkProgram = function (program) {
				window.__programs++;
				link.call(this, program);
			};
			window.__waits = 0;
			const getParameter = WebGL2RenderingContext.prototype.getParameter;
			WebGL2RenderingContext.prototype.getParameter = function (name) {
				window.__waits += name === this.SCISSOR_TEST ? 1 : 0;
				return getParameter.call(this, name);
			};
		});
		await page.goto(`${base}/index.html${query}`);
		await Promise.race([done, page.waitForTimeout(90000)]);
		result.programs = await page.evaluate(() => window.__programs);
		result.waits = await page.evaluate(() => window.__waits);
		return result;
	} finally {
		await browser.close();
	}
}

// Pixels that differ between two PNGs, and by how much at most.
async function difference(first, second) {
	const browser = await chromium.launch({ channel: 'chrome' });
	try {
		const page = await browser.newPage();
		return await page.evaluate(async (images) => {
			const [a, b] = await Promise.all(images.map(async (image) => {
				const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${image}`)).blob());
				const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
				context.drawImage(bitmap, 0, 0);
				return context.getImageData(0, 0, bitmap.width, bitmap.height).data;
			}));
			let pixels = a.length === b.length ? 0 : Infinity;
			let most = 0;
			for (let i = 0; i < a.length; i += 4) {
				const step = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]), Math.abs(a[i + 3] - b[i + 3]));
				pixels += step > 0 ? 1 : 0;
				most = Math.max(most, step);
			}
			return { pixels, most };
		}, [first, second]);
	} finally {
		await browser.close();
	}
}

const one = await run('?noglparallel&glwaits');
const all = await run('');
server.close();

const problems = [];
for (const [name, result] of [['one at a time', one], ['parallel', all]]) {
	if (result.shots.size !== FRAMES) {
		problems.push(`${name}: ${result.shots.size} of ${FRAMES} frames arrived`);
	}
	if (!result.log.some((text) => text.includes('Program linking failed'))) {
		problems.push(`${name}: the rejected shader was not reported`);
	}
}
for (const [frame, image] of one.shots) {
	const other = all.shots.get(frame);
	if (other && other !== image) {
		const { pixels, most } = await difference(image, other);
		if (pixels > 20 || most > 1) {
			problems.push(`frame ${frame} differs in ${pixels} pixels, by up to ${most}`);
		}
	}
}
if (new Set(one.shots.values()).size < 4) {
	problems.push('the frames do not change: the scene did not run');
}
if (all.programs >= one.programs) {
	problems.push(`parallel run linked ${all.programs} programs, one at a time ${one.programs}`);
}
if (all.waits !== 0 || one.waits === 0) {
	problems.push(`frames that asked getParameter(SCISSOR_TEST): ${all.waits}, with ?glwaits ${one.waits}`);
}
for (const problem of problems) {
	console.log(`FAIL ${problem}`);
}
console.log(problems.length ? 'webgl-fallback-smoke: FAILED' : `webgl-fallback-smoke: OK (${FRAMES} frames the same, ${all.programs} programs instead of ${one.programs})`);
process.exit(problems.length ? 1 : 0);
