#!/usr/bin/env node
// Checks platform/web/js/engine/first_images.js against pixels unpacked by libwebp.
// usage: node test-first-images.mjs PLAYWRIGHT_PROJECT_ROOT PACK EXPECTED.json
// EXPECTED.json lists the SHA-256 of the RGBA pixels of every opaque WebP image of at
// least 128 pixels in the pack; see test-first-images.py, which writes it and runs this.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const [root, pack, expectedFile] = process.argv.slice(2);
const { chromium } = createRequire(path.resolve(root) + '/')('playwright');
const script = new URL('../../platform/web/js/engine/first_images.js', import.meta.url);
const routes = {
	'/': ['text/html', Buffer.from('<script src="first_images.js"></script>')],
	'/first_images.js': ['text/javascript', fs.readFileSync(script)],
	'/game.pck': ['application/octet-stream', fs.readFileSync(pack)],
};
const server = http.createServer((request, response) => {
	const [type, body] = routes[request.url] || ['text/plain', null];
	response.writeHead(body ? 200 : 404, { 'Content-Type': type });
	response.end(body || '');
}).listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const browser = await chromium.launch();
try {
	const page = await browser.newPage();
	await page.goto(`http://127.0.0.1:${server.address().port}/`);
	const { stats, hashes } = await page.evaluate(async () => {
		const bytes = new Uint8Array(await (await fetch('/game.pck')).arrayBuffer());
		const follow = WebFirstImages.follow();
		for (let there = 1000; there < bytes.length + 1000; there += 65536) {
			follow(bytes, Math.min(there, bytes.length));
		}
		await WebFirstImages.ready();
		const hashes = [];
		for (const pixels of WebFirstImages.unpacked.values()) {
			const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', pixels));
			hashes.push([...digest].map((byte) => byte.toString(16).padStart(2, '0')).join(''));
		}
		return { stats: WebFirstImages.stats, hashes };
	});
	const expected = JSON.parse(fs.readFileSync(expectedFile, 'utf8'));
	const missing = expected.filter((hash) => !hashes.includes(hash));
	const extra = hashes.filter((hash) => !expected.includes(hash));
	console.log(JSON.stringify({ expected: expected.length, unpacked: hashes.length, missing: missing.length, extra: extra.length, failed: stats.failed }));
	process.exitCode = missing.length || extra.length || stats.failed ? 1 : 0;
} finally {
	await browser.close();
	server.close();
}
