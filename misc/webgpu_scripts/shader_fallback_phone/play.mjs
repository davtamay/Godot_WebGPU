// Plays the packed phone test here, twice: the first visit compiles the
// shaders, the second takes them from the browser's cache. Unlike
// shader-fallback-smoke.mjs, where everything is there from the start, objects
// come one by one into a game that runs. The page judges itself; this passes
// when it does. SwiftShader's times say nothing about a phone.
//
// Usage: node play.mjs <directory written by pack.py> [output_dir]
// Run from a directory whose node_modules provides `playwright`.

import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';

const { chromium } = createRequire(path.join(process.cwd(), 'x.js'))('playwright');
const [directory, output = '.'] = process.argv.slice(2);
if (!directory) {
	console.error('usage: node play.mjs <directory written by pack.py> [output_dir]');
	process.exit(2);
}
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm' };
const server = http.createServer((request, response) => {
	const file = path.join(directory, path.basename(new URL(request.url, 'http://x').pathname) || 'index.html');
	if (!fs.existsSync(file)) {
		response.writeHead(404).end();
		return;
	}
	response.setHeader('Content-Type', TYPES[path.extname(file)] ?? 'application/octet-stream');
	fs.createReadStream(file).pipe(response);
});
await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
// Small, because SwiftShader draws slowly. A phone in the browser and in the
// Claude app, whose bars leave less height: what a place shows depends on it.
const HEIGHTS = process.env.HEIGHTS?.split(',').map(Number) ?? [458, 366];
fs.mkdirSync(output, { recursive: true });

const browser = await chromium.launch({ args: ['--enable-unsafe-webgpu', '--use-angle=swiftshader', '--use-vulkan=swiftshader', '--enable-features=Vulkan'] });
let failed = 0;
try {
	for (const height of HEIGHTS) {
		const page = await browser.newPage({ viewport: { width: 206, height } });
		// The limit of a phone for values passed between shader stages.
		await page.addInitScript(() => {
			Object.defineProperty(window.GPUSupportedLimits.prototype, 'maxInterStageShaderVariables', { get: () => 16 });
		});
		for (const visit of [1, 2]) {
			await page.goto(`http://127.0.0.1:${server.address().port}/index.html?nowarm`);
			const ended = await page.waitForFunction(() => window.phoneTest?.report, null, { timeout: 180000, polling: 500 }).then(() => true, () => false);
			await page.screenshot({ path: path.join(output, `phone-${height}-visit-${visit}.png`) });
			const report = await page.evaluate((done) => (done ? window.phoneTest.report : `no report: ${document.querySelector('main').innerText}`), ended);
			const passed = report.startsWith('Shader fallback phone test: PASSED')
				// Otherwise the visit did not test what it is for.
				&& report.includes(visit === 1 ? 'compiler downloaded' : 'shaders came from the browser');
			failed += !passed;
			console.log(`${passed ? 'PASS' : 'FAIL'}  206x${height}, visit ${visit}\n${report}\n`);
		}
		await page.context().close();
	}
} finally {
	await browser.close();
	server.close();
	server.closeAllConnections();
}
process.exit(failed ? 1 : 0);
