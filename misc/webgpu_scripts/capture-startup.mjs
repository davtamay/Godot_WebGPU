// Browser half of prepare-startup.py. Profiles contain data/actions, never injected game code.
// The mode "reference" plays the same routes on an export without a recording and notes what
// they reached: the classes the game created and the scenes it showed. It and "verify" save the
// profile's screenshots beside the result file, in a folder of its name.
// With frames per second as the last argument the routes are played on the steady clock, see
// steady-clock.mjs. CHROME_CHANNEL and BOOT_ARGS choose the browser and its flags, for example a software GPU.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { PageProblems } from './page-problems.mjs';
import { RouteClock } from './steady-clock.mjs';

const [directory, profilePath, mode, destination, dependencyRoot, timeoutSeconds = '240', steadyFps = '0'] = process.argv.slice(2);
assert.ok(['reference', 'record', 'prepare', 'verify'].includes(mode));
const root = fs.realpathSync(directory), timeout = Number(timeoutSeconds) * 1000;
assert.ok(Number.isFinite(timeout) && timeout > 0);
const fps = Number(steadyFps);
assert.ok(Number.isInteger(fps) && fps >= 0);
const profile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
const require = createRequire(path.join(path.resolve(dependencyRoot), 'package.json'));
const { chromium } = require('playwright');
const html = fs.readFileSync(path.join(root, 'game.html'), 'utf8');
const config = JSON.parse(html.match(/const GODOT_CONFIG = (\{[^\n]+\});/)[1]);
assert.ok(config.experimentalWebGPU, 'The preset must enable WebGPU');
if (mode === 'prepare' || mode === 'verify') assert.ok(config.pipelinePack, 'The export must contain the matching pipeline pack');
const types = { '.html': 'text/html', '.js': 'application/javascript', '.wasm': 'application/wasm', '.json': 'application/json', '.png': 'image/png' };
const server = http.createServer((req, res) => {
    try {
        if (req.method !== 'GET') { res.writeHead(405).end(); return; }
        const pathname = decodeURIComponent(new URL(req.url, 'http://local').pathname);
        if (pathname === '/favicon.ico') { res.writeHead(204).end(); return; }
        const file = path.resolve(root, '.' + pathname);
        if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404).end(); return; }
        const headers = { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store',
            'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };
        if (mode === 'reference' && pathname === '/game.html') {
            // Verbose output names every resource the game loads.
            res.writeHead(200, headers); res.end(html.replace(/"args":\[/, (start) => start + '"--verbose"' + (config.args.length ? ',' : ''))); return;
        }
        let served = file;
        if ((req.headers['accept-encoding'] || '').includes('br') && fs.existsSync(file + '.br')) {
            served += '.br'; headers['Content-Encoding'] = 'br';
        }
        res.writeHead(200, headers); fs.createReadStream(served).pipe(res);
    } catch { res.writeHead(400).end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const results = [], loaded = new Set();
const screenshots = destination.replace(/\.json$/, '');
let browser;
// Not in animation frames: the steady clock may hold them.
const POLL = { polling: 50 };
const shown = () => !!document.querySelector('canvas')
    && !document.getElementById('status') && !document.getElementById('godot-webgpu-preparing');
const ready = () => !!document.querySelector('canvas') && window.__godotWebGPUCompilesPending === 0
    && !document.getElementById('status') && !document.getElementById('godot-webgpu-preparing')
    && (window.__godotWebGPUPackPending === undefined || window.__godotWebGPUPackPending === 0);
try {
    browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome', headless: true,
        args: (process.env.BOOT_ARGS || '').split(' ').filter(Boolean) });
    for (const scenario of profile) {
        assert.ok(scenario && typeof scenario === 'object' && typeof scenario.name === 'string');
        const query = new URLSearchParams(scenario.query || '');
        assert.ok(!query.has('recordpipelines'), 'The workflow owns recording mode');
        if (mode === 'reference') query.set('recordclasses', '');
        else if (mode !== 'verify') query.set('recordpipelines', mode === 'prepare' ? 'prepare' : 'fresh');
        const context = await browser.newContext({ viewport: scenario.viewport || { width: 1280, height: 720 },
            hasTouch: !!scenario.touch, serviceWorkers: mode === 'verify' ? 'allow' : 'block' });
        const page = await context.newPage(), problems = new PageProblems(), clock = new RouteClock(page, fps);
        await clock.install();
        page.setDefaultTimeout(timeout);
        page.on('pageerror', error => problems.add(String(error)));
        page.on('console', message => {
            if (mode === 'reference') {
                const resource = message.text().match(/^Completed load for: '(.*?)' remapped /);
                if (resource) { loaded.add(resource[1]); return; }
            }
            problems.message(message.type(), message.text(), message.location().url);
        });
        const url = `${origin}/game.html?${query}`;
        const result = { name: scenario.name, mode, query: query.toString() };
        results.push(result);
        let timer, step = 'the start';
        try {
            await Promise.race([new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Route "${scenario.name}" took longer than ${timeout / 1000} s; it was at ${step}`)), timeout); }), (async () => {
                await page.goto(url);
                await page.waitForFunction(shown, null, POLL);
                result.shown_ms = await clock.now();
                await page.waitForFunction(ready, null, POLL);
                result.ready_ms = await clock.now();
                if (mode !== 'prepare') {
                    await clock.begin();
                    for (const [index, action] of (scenario.actions || []).entries()) {
                        step = `action ${index + 1}, ${action.type} ${action.name ?? action.key ?? action.ms ?? ''}`.trim();
                        switch (action.type) {
                        case 'wait': assert.ok(action.ms >= 0); await clock.wait(action.ms); break;
                        case 'key': await clock.press(action.key, action.ms ?? 0); break;
                        case 'click': await page.mouse.click(action.x, action.y); break;
                        case 'tap': await page.touchscreen.tap(action.x, action.y); break;
                        case 'resize': await page.setViewportSize({ width: action.width, height: action.height }); break;
                        case 'screenshot':
                            if (mode === 'record') break;
                            await page.waitForFunction(ready, null, POLL);
                            fs.mkdirSync(screenshots, { recursive: true });
                            await page.screenshot({ path: path.join(screenshots, action.name + '.png') });
                            break;
                        default: throw new Error(`Unsupported coverage action: ${action.type}`);
                        }
                    }
                    step = 'the end of the route';
                    await clock.wait(scenario.duration_ms ?? 1000);
                    await page.waitForFunction(ready, null, POLL);
                }
                result.stats = await page.evaluate(() => window.__godotWebGPUPackStats || null);
                result.driver_counters = await page.evaluate(() => window.__godotWebGPUPerf || null);
                result.pipeline_timings = await page.evaluate(() => window.__godotWebGPUPipelineTimings || null);
                result.startup = await page.evaluate(() => window.__godotWebGPUStartup || null);
                result.resources = await page.evaluate(() => performance.getEntriesByType('resource').map(r => ({
                    name: new URL(r.name).pathname.slice(1), end_ms: r.responseEnd, encoded: r.encodedBodySize, decoded: r.decodedBodySize, transfer: r.transferSize,
                })));
                result.gpu = await page.evaluate(async () => {
                    const info = (await navigator.gpu.requestAdapter())?.info;
                    return info ? [info.vendor, info.architecture, info.description].filter(Boolean).join(' ') : null;
                });
                if (mode === 'reference') {
                    // The engine publishes new classes every 60 drawn frames, and a game can draw every second one.
                    await clock.frames(150);

                    result.classes = await page.evaluate(() => (window.__godotRecordedClasses || '').split('\n').filter(Boolean));
                    result.loaded = [...loaded].sort();
                    result.scenes = await page.evaluate(() => window.__godotRecordedScenes || null);
                    assert.ok(result.classes.length > 0 && result.scenes, 'The template must record classes and scenes (?recordclasses)');
                } else if (mode !== 'record') {
                    assert.ok(result.stats?.compiled > 0, 'Prepared pipelines must compile');
                    assert.equal(result.stats.failed, 0, 'Preparation must not fail silently');
                }
                if (mode === 'verify' && result.driver_counters) {
                    assert.equal(result.driver_counters.sync_compiles_during_background, 0,
                        'Prepared interaction coverage must avoid synchronous/background compile overlap');
                }
                if (mode === 'record' || mode === 'prepare') {
                    result.recording = await page.evaluate(() => window.__godotWebGPUGetPipelineRecording());
                } else if (mode === 'verify' && config.serviceWorker) {
                    step = 'the check that it starts without a network';
                    await page.evaluate(() => navigator.serviceWorker.ready);
                    const worker = fs.readFileSync(path.join(root, config.serviceWorker), 'utf8');
                    const files = [...JSON.parse(worker.match(/const CACHEABLE_FILES = (\[[^\n]+\]);/)[1]),
                        ...JSON.parse(worker.match(/const CACHED_FILES = (\[[^\n]+\]);/)[1])];
                    const cacheName = worker.match(/const CACHE_PREFIX = '([^']+)';/)[1] + worker.match(/const CACHE_VERSION = '([^']+)';/)[1];
                    const stored = await page.evaluate(async ({ files, cacheName }) => {
                        const cache = await caches.open(cacheName), rows = [];
                        for (const name of files) {
                            const response = await cache.match(new URL(name, location.href).href);
                            if (!response) throw new Error('Not cached: ' + name);
                            const hash = await crypto.subtle.digest('SHA-256', await response.arrayBuffer());
                            rows.push({ name, sha256: Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('') });
                        }
                        return rows;
                    }, { files, cacheName });
                    for (const item of stored) assert.equal(item.sha256, crypto.createHash('sha256').update(fs.readFileSync(path.join(root, item.name))).digest('hex'));
                    await context.setOffline(true);
                    await page.goto(url);
                    await page.waitForFunction(ready, null, POLL);
                    assert.ok(await page.evaluate(() => !!navigator.serviceWorker.controller));
                    result.cached_ready_ms = await clock.now();
                    result.cached_startup = await page.evaluate(() => window.__godotWebGPUStartup || null);
                    result.cached_pipeline_timings = await page.evaluate(() => window.__godotWebGPUPipelineTimings || null);
                    const cachedResources = await page.evaluate(() => performance.getEntriesByType('resource').map(r => ({
                        name: new URL(r.name).pathname.slice(1), transfer: r.transferSize, worker: r.workerStart,
                    })));
                    const suffix = config.compression === 'gzip' ? '.gz' : '';
                    for (const file of [config.executable + '.wasm', config.executable + '.pck', config.pipelinePack]) {
                        assert.ok(cachedResources.some(r => r.name === file + suffix && r.transfer === 0 && r.worker > 0), 'Offline asset must come from the worker: ' + file);
                    }
                    result.cache_verified = stored;
                }
                if (problems.total) throw new Error(problems.summary());
            })()]);
        } catch (error) {
            // Keep partial transfer/initialization evidence when readiness
            // fails, not only after a successful startup.
            try { result.failure_startup = await page.evaluate(() => window.__godotWebGPUStartup || null); } catch { /* Page may already be closed. */ }
            throw error;
        } finally {
            clearTimeout(timer);
            Object.assign(result, { errors: problems.errors(), warnings: problems.warnings(), messages: problems.messages, messages_dropped: problems.messagesDropped });
            fs.writeFileSync(destination, JSON.stringify(results, null, 2));
            await context.close();
        }
    }
    console.log(`PASS: ${mode}, ${results.length} scenarios`);
} finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
}
