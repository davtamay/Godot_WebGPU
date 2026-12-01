// First-visit check: loads an export in a fresh browser profile (empty GPU
// shader cache, like a player's first visit) and counts pipelines created
// synchronously while background pipeline compiles were still running.
//
// On some phones (Adreno 830, Chrome 158) a large pipeline compiled
// synchronously next to background compiles blocks the page for ~25 s and
// can lose the device. Effect pipelines are created and bound in the same
// frame, so a few of those are unavoidable; scene pipelines (SceneForward*)
// must never be among them.
//
// Two loads per export:
//   with the export's recorded pipeline list: at most MAX_SYNC creates, none of
//     them scene pipelines;
//   with ?nopipelinekeys (a game that never recorded a list): no scene
//     pipelines either (the engine compiles them in the background at start-up).
//
// Usage (from a directory whose package.json provides playwright):
//   node cold-visit.mjs <export_dir> [seconds]
// Env: MAX_SYNC (default 4), BOOT_ARGS (extra Chrome flags), QUERY (extra URL
// parameters for both loads, for example nocompileskip as a negative control).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';

const require = createRequire(path.join(process.cwd(), 'package.json'));
const { chromium } = require('playwright');

const dir = path.resolve(process.argv[2] ?? '.');
const seconds = Number(process.argv[3] ?? 25);
const maxSync = Number(process.env.MAX_SYNC ?? 4);
const types = {
	'.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm',
	'.pck': 'application/octet-stream', '.png': 'image/png', '.json': 'application/json',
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

async function visit(query) {
	// launch() (not a persistent context) is a fresh profile each time, so the
	// browser's pipeline cache starts empty.
	const extra = (process.env.BOOT_ARGS ?? '').split(' ').filter(Boolean);
	const browser = await chromium.launch({ channel: 'chrome', headless: false, args: ['--force-high-performance-gpu', ...extra] });
	const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
	const sync = [];
	const problems = [];
	let asyncCreates = 0;
	await page.exposeFunction('__coldSync', (label) => sync.push(label));
	await page.exposeFunction('__coldAsync', () => asyncCreates++);
	page.on('console', (m) => {
		const t = m.text();
		if (/device was lost|compiled synchronously while/i.test(t)) problems.push(t.slice(0, 200));
	});
	page.on('pageerror', (e) => problems.push('pageerror: ' + String(e).slice(0, 200)));
	await page.addInitScript(() => {
		const D = GPUDevice.prototype;
		let pending = 0;
		for (const name of ['createRenderPipeline', 'createComputePipeline']) {
			const original = D[name];
			D[name] = function (d) {
				if (pending > 0) window.__coldSync(d.label || (d.layout && d.layout.label) || '?');
				return original.call(this, d);
			};
		}
		for (const name of ['createRenderPipelineAsync', 'createComputePipelineAsync']) {
			const original = D[name];
			D[name] = function (d) {
				pending++;
				window.__coldAsync();
				const p = original.call(this, d);
				const done = () => { pending--; };
				p.then(done, done);
				return p;
			};
		}
	});
	await page.goto(`${base}/index.html${query}`, { waitUntil: 'load' });
	await page.waitForTimeout(seconds * 1000);
	await browser.close();
	const byLabel = {};
	for (const label of sync) byLabel[label] = (byLabel[label] ?? 0) + 1;
	const scene = sync.filter((label) => label.startsWith('SceneForward')).length;
	return { count: sync.length, scene, byLabel, asyncCreates, problems };
}

if (!fs.existsSync(path.join(dir, 'index.pck'))) {
	console.log(`cold-visit: no index.pck in ${dir}`);
	process.exit(1);
}
let failed = false;
for (const [name, param, limit] of [['recorded list', '', maxSync], ['no list', 'nopipelinekeys', Infinity]]) {
	const params = [param, process.env.QUERY ?? ''].filter((p) => p.length > 0);
	const r = await visit(params.length > 0 ? `?${params.join('&')}` : '');
	const ok = r.scene === 0 && r.count <= limit && r.problems.length === 0 && r.asyncCreates > 0;
	if (!ok) failed = true;
	console.log(`cold visit (${name}): ${r.count} synchronous pipeline creates during background compiles`
		+ `${limit === Infinity ? '' : ` (max ${limit})`}, ${r.scene} of them scene pipelines (max 0),`
		+ ` ${r.asyncCreates} background compiles ${JSON.stringify(r.byLabel)} -> ${ok ? 'OK' : 'FAIL'}`);
	if (r.asyncCreates === 0) console.log('  no background compiles started: the page may not have booted');
	for (const p of r.problems) console.log('  ' + p);
}
server.close();
console.log(failed ? 'cold-visit: FAIL' : 'cold-visit: OK');
process.exit(failed ? 1 : 0);
