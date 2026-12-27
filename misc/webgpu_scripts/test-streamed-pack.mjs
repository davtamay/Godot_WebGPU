// The main pack's early start (preloadStreamed in preloader.js), in a browser:
// the engine may start with the first part while the rest arrives, and every
// interrupted or impossible case still ends with the whole file.
// Usage: node test-streamed-pack.mjs [chrome|chromium]   (playwright from the working directory)
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const { chromium } = createRequire(path.join(process.cwd(), 'package.json'))('playwright');
const read = name => fs.readFileSync(new URL('../../platform/web/js/engine/' + name, import.meta.url), 'utf8');
const script = `${read('startup.js')}\n${read('first_images.js')}\n${read('preloader.js')}\nwindow.Preloader = Preloader;`;
const SIZE = 3000000, START = 400000, SCENE = 1000000, body = randomBytes(SIZE), packed = gzipSync(body);
let mode = '', requests = [];
const serviceWorker = fs.readFileSync(new URL('../dist/html/service-worker.js', import.meta.url), 'utf8')
    .replaceAll('___GODOT_VERSION___', '1').replaceAll('___GODOT_NAME___', 'test').replaceAll('___GODOT_OFFLINE_PAGE___', 'offline.html')
    .replaceAll('___GODOT_ENSURE_CROSSORIGIN_ISOLATION_HEADERS___', 'true').replaceAll('___GODOT_CACHE___', '["game.html","loader.js"]')
    .replaceAll('___GODOT_OPT_CACHE___', '["game.pck"]').replaceAll('___GODOT_BACKGROUND___', '{"files":[]}');

const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const headers = { 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cache-Control': 'no-store', 'Content-Type': 'text/html' };
    if (mode !== 'not isolated') headers['Cross-Origin-Opener-Policy'] = 'same-origin';
    if (mode === 'worker forbidden') headers['Content-Security-Policy'] = "worker-src 'self'";
    if (['/', '/game.html'].includes(url.pathname)) return response.writeHead(200, headers).end('<script src="loader.js"></script>');
    headers['Content-Type'] = 'text/javascript';
    if (url.pathname === '/loader.js') return response.writeHead(200, headers).end(script);
    if (url.pathname === '/worker.js') return response.writeHead(200, headers).end(serviceWorker);
    const gzip = url.pathname === '/game.pck.gz', file = gzip ? packed : body;
    if (mode === 'missing' || !/^\/game\.pck(\.gz)?$/.test(url.pathname) || (gzip && !mode.startsWith('gzip'))) return response.writeHead(404, headers).end();
    const from = Number(/bytes=(\d+)-/.exec(request.headers.range ?? '')?.[1] ?? 0);
    requests.push(`${url.pathname}@${from > 0 ? 'resumed' : 0}`);
    Object.assign(headers, { 'Content-Type': 'application/octet-stream', 'ETag': '"1"', 'Content-Length': file.length - from });
    if (from) headers['Content-Range'] = `bytes ${from}-${file.length - 1}/${file.length}`;
    response.writeHead(from ? 206 : 200, headers);
    // Pauses past the first part; "cut" breaks there, "cut early" before it.
    const pause = mode.includes('early') ? START / 4 : file.length / 2;
    response.write(file.subarray(from, Math.max(from, pause)));
    await new Promise(resolve => setTimeout(resolve, 300));
    if (mode.includes('cut') && requests.length === 1) return response.destroy();
    response.end(file.subarray(Math.max(from, pause)));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const channel = process.argv[2] ?? 'chrome';
const browser = await chromium.launch(channel === 'chromium' ? {} : { channel });
const PLAIN = '/game.pck@0', GZIP = '/game.pck.gz@0';
for (const [name, early, expected] of [
    ['plain', true, [PLAIN]],
    ['plain cut', true, [PLAIN, '/game.pck@resumed']],
    ['plain cut early', false, [PLAIN, '/game.pck@resumed']],
    ['gzip', true, [GZIP]],
    ['gzip cut', true, [GZIP, '/game.pck.gz@resumed']],
    ['not isolated', false, [PLAIN]],
    ['worker forbidden', false, [PLAIN]],
    // The game runs from its scene's part on; the worker gets the rest by itself.
    ['plain scene', true, [PLAIN]],
    ['plain scene cut', true, [PLAIN, '/game.pck@resumed']],
    ['gzip scene', true, [GZIP]],
    ['gzip scene cut', true, [GZIP, GZIP]],
    ['wrong size', true, null],
    ['missing', null, []],
]) {
    mode = name;
    requests = [];
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const result = await page.evaluate(async ([size, start, scene, gzip]) => {
        const loader = new window.Preloader();
        loader.setCompression(gzip ? 'gzip' : '');
        try {
            await loader.preloadStreamed('game.pck', 'game.pck', size, start, scene);
            const file = loader.preloadedFiles[0];
            const early = !!file.state;
            const arrived = early ? Atomics.load(file.state, 0) : size;
            if (early) await loader.streamed;
            const played = early ? Atomics.load(file.state, 0) : size;
            if (early) await loader.whole;
            const bytes = new Uint8Array(early ? file.bytes : file.buffer).slice();
            return { early, arrived, played, files: loader.preloadedFiles.length, sum: Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))).join() };
        } catch (error) {
            return { error: String(error) };
        }
    }, [name === 'wrong size' ? SIZE + 5 : SIZE, START, name.includes('scene') ? SCENE : 0, name.startsWith('gzip')]);
    if (early === null || expected === null) {
        assert.match(result.error ?? '', name === 'missing' ? /HTTP 404/ : /size the export recorded/, name);
    } else {
        const { createHash } = await import('node:crypto');
        assert.equal(result.error, undefined, name);
        assert.equal(result.early, early, `${name}: started early`);
        assert.equal(result.files, 1, name);
        if (early) assert.ok(result.arrived >= START && result.arrived < SIZE, `${name}: started with ${result.arrived} bytes`);
        assert.ok(name.includes('scene') ? result.played >= SCENE && result.played < SIZE : result.played === SIZE, `${name}: scene with ${result.played} bytes`);
        assert.equal(result.sum, Array.from(createHash('sha256').update(body).digest()).join(), `${name}: content`);
        assert.deepEqual(requests, expected, name);
    }
    await page.close();
    console.log('ok', name);
}

// An installed game has the pack stored after the first visit: the worker that streams it has to
// get it from there, not from the network.
mode = 'plain';
const context = await browser.newContext();
const page = await context.newPage();
await page.goto(`http://127.0.0.1:${server.address().port}/game.html`);
await page.evaluate(async () => {
    await navigator.serviceWorker.register('worker.js');
    await navigator.serviceWorker.ready;
    while (!await caches.match('game.pck')) await new Promise(resolve => setTimeout(resolve, 50));
});
requests = [];
for (const network of ['with', 'without']) {
    await context.setOffline(network === 'without');
    await page.reload();
    const again = await page.evaluate(async ([size, start]) => {
        const loader = new window.Preloader();
        await loader.preloadStreamed('game.pck', 'game.pck', size, start, 0);
        await loader.whole;
        return { controlled: !!navigator.serviceWorker.controller, early: !!loader.preloadedFiles[0].state };
    }, [SIZE, START]);
    assert.deepEqual(again, { controlled: true, early: true }, `second visit ${network} a network`);
    assert.deepEqual(requests, [], `second visit ${network} a network`);
    console.log('ok second visit', network, 'a network');
}
await browser.close();
server.close();
console.log('PASS: the engine starts with the first part of its pack, and always gets all of it');
