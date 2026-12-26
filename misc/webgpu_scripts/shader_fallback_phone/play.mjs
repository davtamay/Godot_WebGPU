// Play an export of build.sh in Chromium on a software GPU: do the three
// objects with materials that the export lacks appear?
//
//   node play.mjs <export_dir>
//
// Needs playwright. Says nothing about speed; for that, open it on a phone.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright';

const directory = path.resolve(process.argv[2]);
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm' };

const server = http.createServer((request, response) => {
	const name = path.basename(new URL(request.url, 'http://localhost').pathname) || 'index.html';
	const file = path.join(directory, name);
	if (!fs.existsSync(file)) {
		response.writeHead(404).end();
		return;
	}
	response.writeHead(200, {
		'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream',
		'Cache-Control': 'no-store',
		// For threads.
		'Cross-Origin-Opener-Policy': 'same-origin',
		'Cross-Origin-Embedder-Policy': 'require-corp',
	});
	fs.createReadStream(file).pipe(response);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

const browser = await chromium.launch({
	args: ['--enable-unsafe-webgpu', '--use-angle=swiftshader', '--use-vulkan=swiftshader', '--enable-features=Vulkan', '--disable-dawn-features=tiered_adapter_limits'],
});
const page = await browser.newPage({ viewport: { width: 240, height: 480 } });
const log = [];
page.on('console', (message) => log.push(message.text()));
page.on('pageerror', (error) => log.push(String(error)));
let result = null;
try {
	await page.goto(`http://127.0.0.1:${server.address().port}/?crowd=8`);
	await page.waitForFunction(() => window.checkResult, null, { timeout: 300000, polling: 500 });
	result = await page.evaluate(() => window.checkResult);
	assert.equal(result.error, undefined);
	assert.deepEqual(result.objects.map(({ name, appeared }) => [name, appeared]), [['Coated ball', true], ['Waving pillar', true], ['Glowing box', true]]);
	assert.equal(result.false_start, undefined, 'an object was seen before it was there');
	assert.equal(result.module.length, 1, 'the module is loaded once');
	assert.ok(result.variants.length >= 3 && result.variants.every(({ error }) => !error), 'the browser compiled the missing shaders');
	console.log(`${directory}: OK`, result.objects.map(({ name, ms }) => `${name} ${Math.round(ms)} ms`).join(', '));
} catch (error) {
	console.error(error, JSON.stringify(result), log.slice(-30).join('\n'));
	process.exitCode = 1;
} finally {
	await browser.close();
	server.closeAllConnections();
	server.close();
}
