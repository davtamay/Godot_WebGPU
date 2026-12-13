// Background Fetch for first-visit downloads (platform/web/js/engine/
// background_download.js), with both service workers that answer it: the PWA
// worker every web export can ship (misc/dist/html/service-worker.js) and the
// partitioned-content worker. Checks one transfer per file, progress while it
// runs, completion after the tab closed and its worker stopped, a cached
// second visit, the ?nobgfetch path and a game embedded in another page.
// Usage: node test-background-download.mjs <playwright root> [chromium]
// Chrome must download in the background. Playwright's bundled Chromium offers
// the API but never downloads, so with it only the stall fallback is checked.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const {chromium} = createRequire(path.join(path.resolve(process.argv[2]), 'package.json'))('playwright');
const bundled = process.argv[3] === 'chromium';
const loader = fs.readFileSync(path.join(repo, 'platform/web/js/engine/background_download.js'), 'utf8');
const contentBootstrap = fs.readFileSync(path.join(here, 'content_runtime/content-bootstrap.js'), 'utf8');
const contentWorker = fs.readFileSync(path.join(here, 'content_runtime/content-service-worker.js'), 'utf8');
const pwaWorker = fs.readFileSync(path.join(repo, 'misc/dist/html/service-worker.js'), 'utf8');

const SIZE = 1 << 20;
const STALL_MS = 3000;
const runtimeBytes = Buffer.alloc(SIZE, 17), coreBytes = Buffer.alloc(SIZE, 23);
const runtimeDigest = createHash('sha256').update(runtimeBytes).digest('hex');
const background = [{file: 'runtime.wasm', bytes: SIZE, wire: SIZE}, {file: 'core.bin', bytes: SIZE, wire: SIZE}];

const workers = {
	content: contentWorker.replace('__CONFIG__', JSON.stringify({version: 'fixture', page: 'game.html', offline: 'offline.html', isolation: true,
		title: 'Fixture game', icon: '', backgroundStartMs: STALL_MS,
		files: ['game.html', 'loader.js', 'bootstrap.js', 'core.bin', 'offline.html', 'runtime.wasm'], shell: ['game.html', 'loader.js', 'bootstrap.js', 'offline.html'],
		runtime: {file: 'runtime.wasm', bytes: SIZE, sha256: runtimeDigest}, background})),
	pwa: pwaWorker.replaceAll('___GODOT_VERSION___', 'fixture').replaceAll('___GODOT_NAME___', 'fixture')
		.replaceAll('___GODOT_OFFLINE_PAGE___', 'offline.html').replaceAll('___GODOT_ENSURE_CROSSORIGIN_ISOLATION_HEADERS___', 'true')
		.replaceAll('___GODOT_CACHE___', JSON.stringify(['game.html', 'loader.js', 'offline.html']))
		.replaceAll('___GODOT_OPT_CACHE___', JSON.stringify(['runtime.wasm', 'core.bin']))
		.replaceAll('___GODOT_BACKGROUND___', JSON.stringify({files: background, title: 'Fixture game', icon: '', startMs: STALL_MS})),
};

// The engine's order (engine.js startGame): prepare, download, then finish.
const page = (variant) => `<script src="loader.js"></script>${variant === 'content' ? '<script src="bootstrap.js"></script>' : ''}<script>
window.log=[];window.progress=[];
const original=console.log;console.log=(...a)=>{log.push(a.join(' '));original(...a);};
const config={serviceWorker:'worker.js',backgroundDownload:true,onProgress:(c,t)=>progress.push([performance.now(),c,t])};
const engine={async startGame(){
 await GodotBackgroundDownload.prepare(config, 1);
 config.onProgress(0,2*${SIZE});
 const [runtime,core]=await Promise.all([fetch('runtime.wasm'),fetch('core.bin')]);
 window.bytes=(await runtime.arrayBuffer()).byteLength+(await core.arrayBuffer()).byteLength;
 config.onProgress(2*${SIZE},2*${SIZE});
 GodotBackgroundDownload.finish(config);
}};
${variant === 'content' ? "installGodotContentBootstrap(engine,{serviceWorker:'worker.js'},{prefetchPlan(){}});" : ''}
engine.startGame().then(()=>{window.done=performance.now();},e=>{window.failure=String(e);});
</script>`;

// Large files trickle out over about two seconds, so a test can act
// mid-download; under a "-slow" path over about twelve, and under "-drop" the
// first connection for each file is cut halfway.
const counts = new Map();
const server = http.createServer((req, res) => {
	const name = new URL(req.url, 'http://local').pathname;
	const variant = name.split('/')[1].split('-')[0];
	counts.set(name, (counts.get(name) || 0) + 1);
	res.setHeader('Cache-Control', 'no-store');
	res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
	res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
	const text = (type, body) => { res.setHeader('Content-Type', type); res.end(body); };
	if (name.endsWith('/game.html')) return text('text/html', page(variant));
	if (name.endsWith('/probe.html')) return text('text/html', 'probe');
	if (name.endsWith('/parent.html')) return text('text/html', '<iframe src="game.html"></iframe>');
	if (name.endsWith('/offline.html')) return text('text/html', 'offline');
	if (name.endsWith('/loader.js')) return text('text/javascript', loader);
	if (name.endsWith('/bootstrap.js')) return text('text/javascript', contentBootstrap);
	if (name.endsWith('/worker.js')) return text('text/javascript', workers[variant]);
	const body = name.endsWith('/runtime.wasm') ? runtimeBytes : name.endsWith('/core.bin') ? coreBytes : null;
	if (!body) { res.writeHead(404).end(); return; }
	res.writeHead(200, {'Content-Type': name.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream', 'Content-Length': body.length});
	let sent = 0;
	const step = body.length / 20;
	const cut = name.includes('-drop/') && counts.get(name) === 1;
	const timer = setInterval(() => {
		if (cut && sent >= body.length / 2) { clearInterval(timer); res.destroy(); return; }
		res.write(body.subarray(sent, sent + step)); sent += step;
		if (sent >= body.length) { clearInterval(timer); res.end(); }
	}, name.includes('-slow/') ? 600 : 100);
	req.on('close', () => clearInterval(timer));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

// Whether both files are stored where that worker's requests look.
const stored = (view, variant, scope) => view.evaluate(async ({variant, scope, digest}) => {
	const at = name => new URL(name, location.origin + scope).href;
	const runtime = variant === 'content' ? await (await caches.open('godot-runtime-v1')).match('/.godot-runtime/' + digest) : await caches.match(at('runtime.wasm'));
	const core = await caches.match(at('core.bin'));
	return !!runtime && !!core && (await core.arrayBuffer()).byteLength === 1 << 20;
}, {variant, scope, digest: runtimeDigest});
const finished = view => view.waitForFunction(() => window.done || window.failure, null, {timeout: 30000});
const started = log => log.some(line => line.includes('"background_download"'));

let browser;
try {
	browser = await chromium.launch({headless: process.env.HEADED !== '1', ...(bundled ? {} : {channel: 'chrome'})});
	for (const variant of ['pwa', 'content']) {
		if (bundled) {
			// The download never starts: after STALL_MS without progress it is
			// cancelled and the files load normally, once each.
			const context = await browser.newContext(), view = await context.newPage();
			await view.goto(`${base}/${variant}-stall/game.html`);
			await finished(view);
			assert.equal(await view.evaluate(() => window.failure), undefined, variant);
			assert.equal(await view.evaluate(() => window.bytes), 2 * SIZE);
			assert.ok(started(await view.evaluate(() => window.log)), variant);
			assert.ok(await view.evaluate(() => window.done) >= STALL_MS, 'the fallback waits for the stall limit');
			assert.equal(counts.get(`/${variant}-stall/runtime.wasm`), 1, variant);
			assert.equal(counts.get(`/${variant}-stall/core.bin`), 1, variant);
			await context.close();
			continue;
		}

		// 1. Cold visit: the background copy feeds the loader, one transfer per file.
		let context = await browser.newContext(), view = await context.newPage();
		const cold = `/${variant}-cold/`;
		await view.goto(base + cold + 'game.html');
		await finished(view);
		assert.equal(await view.evaluate(() => window.failure), undefined, variant);
		assert.equal(await view.evaluate(() => window.bytes), 2 * SIZE);
		assert.ok(started(await view.evaluate(() => window.log)), variant + ': ' + (await view.evaluate(() => window.log)).join('\n'));
		assert.equal(counts.get(cold + 'runtime.wasm'), 1, variant);
		assert.equal(counts.get(cold + 'core.bin'), 1, variant);
		const progress = await view.evaluate(() => window.progress), done = await view.evaluate(() => window.done);
		assert.ok(progress.some(([t, current, total]) => t < done && current > 0 && current < total), variant + ': progress must move before the files arrive: ' + JSON.stringify(progress));
		await view.waitForFunction(async () => !!await caches.match(new URL('offline.html', location.href).href), null, {timeout: 10000});
		assert.ok(await stored(view, variant, cold), variant);
		// A second visit starts from the cache, offline included.
		await context.setOffline(true);
		await view.reload();
		await finished(view);
		assert.equal(await view.evaluate(() => window.failure), undefined, variant + ' offline');
		assert.equal(counts.get(cold + 'core.bin'), 1, variant);
		assert.ok(!started(await view.evaluate(() => window.log)), variant + ': nothing left to download');
		await context.close();

		// 2. The tab closes mid-download and its worker stops (as a backgrounded
		// Android tab's can at any time): the browser finishes the download and
		// the worker, woken for it, stores the files.
		context = await browser.newContext();
		view = await context.newPage();
		const closed = `/${variant}-closed/`;
		await view.goto(base + closed + 'game.html');
		await view.waitForFunction(() => window.log.some(line => line.includes('"background_download"')), null, {timeout: 10000});
		await view.close();
		const probe = await context.newPage();
		await probe.goto(base + closed + 'probe.html');
		const devtools = await context.newCDPSession(probe);
		await devtools.send('ServiceWorker.enable');
		await devtools.send('ServiceWorker.stopAllWorkers');
		const deadline = Date.now() + 20000;
		while (!await stored(probe, variant, closed)) {
			assert.ok(Date.now() < deadline, variant + ': the closed tab\'s download must complete and be stored');
			await probe.waitForTimeout(250);
		}
		view = await context.newPage();
		await view.goto(base + closed + 'game.html');
		await finished(view);
		assert.equal(await view.evaluate(() => window.bytes), 2 * SIZE);
		assert.equal(counts.get(closed + 'runtime.wasm'), 1, variant + ': the reopened game starts from the stored copy');
		assert.equal(counts.get(closed + 'core.bin'), 1, variant);
		await context.close();

		// 3. A slow connection that keeps delivering: no time limit applies, and
		// the browser's download completes with one transfer per file.
		context = await browser.newContext();
		view = await context.newPage();
		await view.goto(`${base}/${variant}-slow/game.html`);
		await view.waitForFunction(() => window.done || window.failure, null, {timeout: 60000});
		assert.equal(await view.evaluate(() => window.failure), undefined, variant + ' slow');
		assert.equal(await view.evaluate(() => window.bytes), 2 * SIZE);
		assert.ok(await view.evaluate(() => window.done) > 10000, variant + ': the slow download really was slow');
		assert.ok(!(await view.evaluate(() => window.log)).some(line => line.includes('stalled')), variant + ': a progressing download is never cancelled');
		assert.equal(counts.get(`/${variant}-slow/runtime.wasm`), 1, variant);
		assert.equal(counts.get(`/${variant}-slow/core.bin`), 1, variant);
		await context.close();

		// 4. The connection drops halfway through each file: the game still starts.
		context = await browser.newContext();
		view = await context.newPage();
		await view.goto(`${base}/${variant}-drop/game.html`);
		await view.waitForFunction(() => window.done || window.failure, null, {timeout: 90000});
		assert.equal(await view.evaluate(() => window.failure), undefined, variant + ' drop');
		assert.equal(await view.evaluate(() => window.bytes), 2 * SIZE);
		// The browser reports the cut download complete; the worker keeps only
		// complete files, and a second background round fetches the rest.
		const dropLog = await view.evaluate(() => window.log);
		assert.ok(dropLog.some(line => line.includes('"background_download"') && /-1"/.test(line)), variant + ': a second background round: ' + dropLog.join('\n'));
		assert.equal(counts.get(`/${variant}-drop/runtime.wasm`), 2, variant);
		assert.equal(counts.get(`/${variant}-drop/core.bin`), 2, variant);
		await context.close();

		// 5. Embedded in another page: Chromium would start the download paused
		// (Android asks the user), so the game downloads the ordinary way.
		context = await browser.newContext();
		view = await context.newPage();
		await view.goto(`${base}/${variant}-embed/parent.html`);
		const game = view.frames().find(frame => frame !== view.mainFrame());
		await game.waitForFunction(() => window.done || window.failure, null, {timeout: 30000});
		assert.equal(await game.evaluate(() => window.bytes), 2 * SIZE, variant);
		assert.ok(!started(await game.evaluate(() => window.log)), variant + ': no background download from a frame');
		assert.equal(counts.get(`/${variant}-embed/core.bin`), 1, variant);
		await context.close();

		// 6. ?nobgfetch keeps the ordinary path.
		context = await browser.newContext();
		view = await context.newPage();
		await view.goto(`${base}/${variant}-plain/game.html?nobgfetch`);
		await finished(view);
		assert.equal(await view.evaluate(() => window.bytes), 2 * SIZE);
		assert.ok(!started(await view.evaluate(() => window.log)), variant);
		assert.equal(counts.get(`/${variant}-plain/core.bin`), 1, variant);
		await context.close();
	}
	console.log(bundled
		? 'BACKGROUND_DOWNLOAD_TEST passed (stall fallback only, both workers: this browser offers Background Fetch but does not download)'
		: 'BACKGROUND_DOWNLOAD_TEST passed, both workers: one transfer per file, progress while downloading, offline second visit, completion after the tab closed and its worker stopped, a slow connection, a dropped connection (fetched again in a second background round), embedded frame and ?nobgfetch paths');
} finally {
	await browser?.close();
	server.closeAllConnections();
	await new Promise(r => server.close(r));
}
