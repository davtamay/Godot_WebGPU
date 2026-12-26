// Draw the same export twice, with the exporter's shaders and with the
// module's, and compare the pictures.
//
//   node render-compare.mjs <template_dir> <baked.pck> <module.pck> <output_dir>
//
// <template_dir> is an unzipped WebGPU web template of the engine that made
// the packs. The second pack comes from exporting with MODULE_WGSL set to the
// output of verify.mjs (see corpus-dump.patch). Runs on SwiftShader, so both
// pictures come from the same deterministic rasterizer. Fails on a differing
// pixel, an error the first run does not have, a rejected shader or a blank picture.

import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';

const { chromium } = createRequire(import.meta.url)('playwright');
const [template, baked, fromModule, output] = process.argv.slice(2);
fs.mkdirSync(output, { recursive: true });

// Without the last flag Dawn rounds SwiftShader's texture limit down to 16,
// and a Forward+ export runs the Mobile renderer, whose shaders it lacks.
const FLAGS = ['--enable-unsafe-webgpu', '--use-angle=swiftshader', '--use-vulkan=swiftshader', '--enable-features=Vulkan',
	'--disable-dawn-features=tiered_adapter_limits'];
const TYPES = { '.js': 'text/javascript', '.wasm': 'application/wasm' };

async function draw(name, pack) {
	const sizes = { 'godot.wasm': fs.statSync(path.join(template, 'godot.wasm')).size, 'index.pck': fs.statSync(pack).size };
	const html = `<!DOCTYPE html><body style="margin:0"><canvas id="canvas" width="640" height="360"></canvas><script src="/godot.js"></script><script>
new Engine({ canvasResizePolicy: 0, experimentalWebGPU: true, fileSizes: ${JSON.stringify(sizes)} }).startGame({ executable: 'godot', mainPack: 'index.pck' })
	.catch((e) => console.error('startGame failed: ' + e));</script></body>`;
	const server = http.createServer((request, response) => {
		const file = request.url === '/index.pck' ? pack : path.join(template, path.basename(request.url));
		if (request.url === '/') {
			response.setHeader('Content-Type', 'text/html');
			response.end(html);
		} else if (fs.existsSync(file)) {
			response.setHeader('Content-Type', TYPES[path.extname(file)] ?? 'application/octet-stream');
			fs.createReadStream(file).pipe(response);
		} else {
			response.writeHead(404).end();
		}
	});
	await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
	const browser = await chromium.launch({ args: FLAGS });
	const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
	const errors = [];
	const log = [];
	page.on('console', (message) => {
		log.push(message.text());
		// The engine prints its warnings as console errors too, each followed
		// by a line that says where.
		if (message.type() === 'error' && !/favicon|404|^WARNING:|^ +at: /.test(message.text())) {
			errors.push(message.text());
		}
	});
	page.on('pageerror', (error) => errors.push(String(error)));
	await page.addInitScript(() => {
		window.shaders = [];
		window.rejected = [];
		const create = GPUDevice.prototype.createShaderModule;
		GPUDevice.prototype.createShaderModule = function (descriptor) {
			const module = create.call(this, descriptor);
			window.shaders.push(descriptor.code);
			module.getCompilationInfo().then((info) => window.rejected.push(...info.messages.filter((m) => m.type === 'error').map((m) => m.message)));
			return module;
		};
	});
	await page.goto(`http://127.0.0.1:${server.address().port}/`);
	// Materials appear as their pipelines finish: wait for a picture that has
	// stopped changing, and for the shaders that are still being created.
	let last = null;
	let same = 0;
	let created = 0;
	const limit = Date.now() + 240000;
	while (Date.now() < limit && same < 4) {
		await page.waitForTimeout(1500);
		const shot = await page.screenshot({ timeout: 60000 }).catch(() => null);
		if (!shot) {
			continue; // Still compiling: the browser had no time to draw.
		}
		const colors = await page.evaluate(async (data) => {
			const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
			const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
			context.drawImage(bitmap, 0, 0);
			return new Set(new Uint32Array(context.getImageData(0, 0, bitmap.width, bitmap.height).data.buffer)).size;
		}, shot.toString('base64'));
		const count = await page.evaluate(() => window.shaders.length);
		same = colors > 500 && last && shot.equals(last) && count === created ? same + 1 : 0;
		last = shot;
		created = count;
	}
	const { shaders, rejected } = await page.evaluate(() => ({ shaders: window.shaders, rejected: window.rejected }));
	fs.writeFileSync(path.join(output, `${name}.png`), last);
	fs.writeFileSync(path.join(output, `${name}.log`), log.join('\n'));
	await browser.close();
	server.close();
	return { picture: last, settled: same >= 4, errors, shaders, rejected };
}

// One at a time: each uses every core.
const a = await draw('baked', baked);
const b = await draw('module', fromModule);
const known = new Set(a.shaders);
const browser = await chromium.launch();
const page = await browser.newPage();
const difference = await page.evaluate(async (pictures) => {
	const [first, second] = await Promise.all(pictures.map(async (data) => {
		const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
		const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
		context.drawImage(bitmap, 0, 0);
		return context.getImageData(0, 0, bitmap.width, bitmap.height).data;
	}));
	let pixels = 0;
	let largest = 0;
	for (let i = 0; i < first.length; i += 4) {
		const d = Math.max(...[0, 1, 2].map((c) => Math.abs(first[i + c] - second[i + c])));
		pixels += d > 0;
		largest = Math.max(largest, d);
	}
	return { pixels, largest, colors: new Set(new Uint32Array(first.buffer)).size };
}, [a.picture.toString('base64'), b.picture.toString('base64')]);
await browser.close();

// What the ordinary export already complains about on this software GPU is not
// the module's doing.
const newErrors = b.errors.filter((error) => !a.errors.includes(error));
const report = {
	...difference,
	settled: [a.settled, b.settled],
	shaders: [a.shaders.length, b.shaders.length],
	text_not_in_baked: b.shaders.filter((code) => !known.has(code)).length,
	not_created: a.shaders.filter((code) => !b.shaders.includes(code)).length,
	rejected: [a.rejected.length, b.rejected.length],
	errors: [a.errors.length, b.errors.length],
	new_errors: newErrors.slice(0, 5),
};
console.log(JSON.stringify(report, null, 1));
process.exit(difference.pixels === 0 && a.settled && b.settled && !newErrors.length && !b.rejected.length ? 0 : 1);
