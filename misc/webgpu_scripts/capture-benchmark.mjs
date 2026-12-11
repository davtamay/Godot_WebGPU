// Repeat a declared gameplay route against a native export or served URL.
// All game-specific inputs and completion assertions live in the JSON profile.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { installStreamingProfile } from './profile-streaming.mjs';
import { installRenderPassProfile } from './profile-render-passes.mjs';
import { installFramePacingProfile } from './profile-frame-pacing.mjs';
import { summarizeFramePacing } from './summarize-frame-pacing.mjs';
import { installKeyboardRoute } from './keyboard-route.mjs';
import { AndroidBrowserSession, bounded } from './android-browser-session.mjs';

const [source, profileFile, output, dependencyRoot, deviceFile] = process.argv.slice(2);
assert.ok(source && profileFile && output && dependencyRoot,
    'Usage: node capture-benchmark.mjs EXPORT_DIR_OR_URL PROFILE_JSON NEW_OUTPUT_DIR PLAYWRIGHT_ROOT [ANDROID_DEVICE_JSON]');
const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
const deviceConfig = deviceFile && JSON.parse(fs.readFileSync(deviceFile, 'utf8'));
if (deviceConfig) assert.match(source, /^https:\/\//, 'Physical device runs require a served HTTPS export');
assert.ok(Number.isFinite(profile.duration_ms) && profile.duration_ms > 0 && profile.duration_ms <= 3600000);
assert.ok(Array.isArray(profile.steps) && Array.isArray(profile.expect_console) && profile.expect_console.length > 0);
const required = profile.expect_console.map(pattern => new RegExp(pattern));
let last = -1;
for (const step of profile.steps) {
    assert.ok(Number.isFinite(step.at_ms) && step.at_ms >= 0 && step.at_ms >= last && step.at_ms <= profile.duration_ms);
    last = step.at_ms;
    if (step.screenshot) assert.match(step.screenshot, /^[a-zA-Z0-9_-]+$/);
    if (step.keyboard_route) {
        assert.ok(Number.isFinite(step.keyboard_route.duration_ms) && step.keyboard_route.duration_ms >= 0);
        assert.ok(step.at_ms + step.keyboard_route.duration_ms <= profile.duration_ms, 'Keyboard route exceeds capture duration');
    }
    if (step.render_pass_capture) {
        assert.equal(typeof step.render_pass_capture.label, 'string');
        const count = step.render_pass_capture.encoders;
        assert.ok(Number.isInteger(count) && count > 0 && count <= 32, 'Render pass capture requires 1..32 encoders');
    }
    if (step.action) {
        assert.ok(['key', 'tap', 'click'].includes(step.action.type));
        if (step.action.type === 'key') assert.equal(typeof step.action.key, 'string');
        else assert.ok(Number.isFinite(step.action.x) && Number.isFinite(step.action.y));
        if (step.action.type === 'tap') assert.ok(profile.touch);
    }
}
const traceRenderPasses = profile.steps.some(step => step.render_pass_capture);
const keyboardRoutes = profile.steps.some(step => step.keyboard_route);
assert.ok(!fs.existsSync(output), 'Use a new output directory to preserve earlier evidence');
fs.mkdirSync(output, { recursive: true });
fs.writeFileSync(path.join(output, 'profile.json'), JSON.stringify(profile, null, 2));
const require = createRequire(path.join(path.resolve(dependencyRoot), 'package.json'));
const { chromium } = require('playwright');
let server, browser, url, localRoot, exportHashes;
const transfers = [], pendingTransfers = [], headerTimers = new Set();
let transferClock;
const network = profile.network;
if (network) {
    assert.ok(!/^https?:\/\//.test(source), 'Controlled transfer tests require a local immutable export');
    assert.ok(Number.isInteger(network.bytes_per_second) && network.bytes_per_second >= 16384 && network.bytes_per_second <= 100000000);
    assert.ok(Number.isInteger(network.latency_ms) && network.latency_ms >= 0 && network.latency_ms <= 10000);
    let tokens = 0, previous = performance.now();
    transferClock = setInterval(() => {
        const now = performance.now();
        tokens = Math.min(65536, tokens + network.bytes_per_second * (now - previous) / 1000); previous = now;
        let blocked = 0;
        while (tokens >= 1 && pendingTransfers.length && blocked < pendingTransfers.length) {
            const item = pendingTransfers.shift();
            if (item.res.destroyed) { item.row.aborted = true; continue; }
            if (item.res.writableNeedDrain) { pendingTransfers.push(item); blocked++; continue; }
            const count = Math.min(4096, Math.floor(tokens), item.body.length - item.row.sent);
            item.res.write(item.body.subarray(item.row.sent, item.row.sent + count));
            item.row.sent += count; tokens -= count; blocked = 0;
            if (item.row.sent === item.body.length) { item.row.end = Date.now(); item.res.end(); }
            else pendingTransfers.push(item);
        }
        if (!pendingTransfers.length) tokens = 0;
    }, 16);
}
const hashExport = root => {
    const hashes = {};
    const visit = directory => {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            const file = path.join(directory, entry.name);
            assert.ok(!entry.isSymbolicLink(), 'Export inventory must not contain links');
            if (entry.isDirectory()) visit(file);
            else if (entry.isFile()) hashes[path.relative(root, file).split(path.sep).join('/')] = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
        }
    };
    visit(root);
    return hashes;
};
if (/^https?:\/\//.test(source)) {
    url = new URL(source);
} else {
    const root = fs.realpathSync(source);
    localRoot = root;
    exportHashes = hashExport(root);
    const types = { '.html': 'text/html', '.js': 'application/javascript', '.wasm': 'application/wasm', '.png': 'image/png', '.json': 'application/json', '.svg': 'image/svg+xml' };
    server = http.createServer((req, res) => {
        try {
            if (req.method !== 'GET') { res.writeHead(405).end(); return; }
            const pathname = decodeURIComponent(new URL(req.url, 'http://local').pathname);
            if (pathname === '/favicon.ico') { res.writeHead(204).end(); return; }
            const file = path.resolve(root, '.' + pathname);
            if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404).end(); return; }
            const headers = { 'Content-Type': types[path.extname(file)] || 'application/octet-stream',
                'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cache-Control': 'no-store' };
            let served = file;
            if ((req.headers['accept-encoding'] || '').includes('br') && fs.existsSync(file + '.br')) {
                served += '.br'; headers['Content-Encoding'] = 'br';
            }
            if (network) {
                const body = fs.readFileSync(served);
                const row = { file: pathname, bytes: body.length, sent: 0, start: Date.now() }; transfers.push(row);
                const timer = setTimeout(() => {
                    headerTimers.delete(timer);
                    if (res.destroyed) { row.aborted = true; return; }
                    res.writeHead(200, headers);
                    pendingTransfers.push({ res, body, row });
                }, network.latency_ms);
                headerTimers.add(timer);
            } else {
                res.writeHead(200, headers);
                fs.createReadStream(served).on('error', () => res.destroy()).pipe(res);
            }
        } catch { res.writeHead(400).end(); }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    url = new URL(`http://127.0.0.1:${server.address().port}/game.html`);
}
for (const [key, value] of new URLSearchParams(profile.query || '')) url.searchParams.set(key, value);
const result = { passed: false, source, url: url.href, export_sha256: exportHashes, errors: [], network_failures: [], captures: [], messages: [] };
if (network) result.network = { ...network, scope: 'Aggregate response-body bandwidth across all export requests; additional latency per response; fresh context with service workers blocked', transfers };
const save = () => fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(result, null, 2));
let deadline, device, stopPoll, page;
const startupTimeout = profile.startup_timeout_ms || 210000;
assert.ok(Number.isFinite(startupTimeout) && startupTimeout > 0 && startupTimeout <= 900000);
let stop;
const stopped = new Promise((_, reject) => { stop = reason => reject(new Error(reason)); });
// Attach immediately so a signal during device setup cannot become unhandled.
stopped.catch(() => {});
const interrupt = () => stop('Benchmark interrupted; restoring device state');
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);
try {
    if (deviceConfig) {
        device = new AndroidBrowserSession(deviceConfig, save);
        result.device = device.report;
        page = await device.open(chromium);
    } else {
        browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome', headless: true });
        const context = await browser.newContext({ viewport: profile.viewport || { width: 1280, height: 720 }, hasTouch: !!profile.touch, serviceWorkers: 'block' });
        page = await context.newPage();
    }
    page.setDefaultTimeout(startupTimeout);
    stopPoll = setInterval(() => { if (fs.existsSync(path.join(output, 'STOP'))) stop('STOP requested; restoring device state'); }, 1000);
    page.on('pageerror', e => result.errors.push(String(e)));
    page.on('requestfailed', r => result.network_failures.push({ url: r.url(), error: r.failure() }));
    page.on('console', m => {
        const text = m.text(); result.messages.push({ time: Date.now(), text });
        if (m.type() === 'error' || /GPUValidationError|Invalid CommandBuffer|device was lost|SCRIPT ERROR|^ERROR:/.test(text)) result.errors.push(text);
    });
    // Observe frame acquisition; do not alter rendering, clocks, caches or readiness.
    await page.addInitScript(() => {
        window.__godotBenchmarkFrames = [];
        if (typeof GPUCanvasContext !== 'undefined') {
            const original = GPUCanvasContext.prototype.getCurrentTexture;
            GPUCanvasContext.prototype.getCurrentTexture = function (...args) {
                const texture = original.apply(this, args);
                window.__godotBenchmarkFrames.push(performance.now());
                return texture;
            };
        }
    });
    if (profile.trace_gpu_api) await page.addInitScript(installStreamingProfile);
    if (traceRenderPasses) await page.addInitScript(installRenderPassProfile);
    if (profile.frame_pacing) await page.addInitScript(installFramePacingProfile, profile.frame_pacing === true ? {} : profile.frame_pacing);
    if (keyboardRoutes) await page.addInitScript(installKeyboardRoute);
    await Promise.race([
        new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('Benchmark deadline exceeded')), profile.duration_ms + startupTimeout); }),
        (async () => {
            await page.goto(url.href);
            await page.waitForFunction(() => !!document.querySelector('canvas') && window.__godotWebGPUCompilesPending === 0
                && !document.getElementById('status') && !document.getElementById('godot-webgpu-preparing')
                && (window.__godotWebGPUPackPending === undefined || window.__godotWebGPUPackPending === 0));
            result.ready_ms = await page.evaluate(() => performance.now());
            result.pack_stats = await page.evaluate(() => window.__godotWebGPUPackStats || null);
            result.layout = await page.evaluate(() => {
                const canvas = document.querySelector('canvas');
                return { width: innerWidth, height: innerHeight, screen: [screen.width, screen.height],
                    dpr: devicePixelRatio, canvas: [canvas.width, canvas.height], rect: canvas.getBoundingClientRect().toJSON(), hidden: document.hidden };
            });
            if (device) {
                assert.ok(!result.layout.hidden, 'Device test must be visible');
                assert.ok(result.layout.width > result.layout.height, 'Landscape device required');
                assert.ok(result.layout.width >= result.layout.screen[0] * .8, 'Full-width device window required');
            }
            if (profile.expect_canvas_fill) assert.ok(Math.abs(result.layout.rect.width - result.layout.width) <= 1 &&
                Math.abs(result.layout.rect.height - result.layout.height) <= 1, 'Canvas must fill viewport');
            console.log(JSON.stringify({ ready_ms: result.ready_ms, compiled: result.pack_stats?.compiled,
                modules_reused: result.pack_stats?.modules_reused, layout: result.layout }));
            save();
            let metricsSession, metricsStart;
            if (profile.measure_task_cpu) {
                metricsSession = await page.context().newCDPSession(page);
                await metricsSession.send('Performance.enable', { timeDomain: 'threadTicks' });
                metricsStart = (await metricsSession.send('Performance.getMetrics')).metrics;
            }
            if (profile.frame_pacing) await page.evaluate(() => window.__godotFramePacingProfile.start());
            await page.locator('canvas').focus();
            const start = Date.now();
            for (const step of profile.steps) {
                const wait = start + step.at_ms - Date.now();
                if (wait > 0) await page.waitForTimeout(wait);
                if (step.screenshot) {
                    const begin = await page.evaluate(() => performance.now());
                    await page.screenshot({ path: path.join(output, step.screenshot + '.png') });
                    result.captures.push({ name: step.screenshot, begin_ms: begin, end_ms: await page.evaluate(() => performance.now()) });
                    console.log('CAPTURE', step.screenshot);
                }
                const a = step.action;
                if (a?.type === 'key') await page.keyboard.press(a.key);
                if (a?.type === 'tap') await page.touchscreen.tap(a.x, a.y);
                if (a?.type === 'click') await page.mouse.click(a.x, a.y);
                if (step.keyboard_route) {
                    const route = await page.evaluate(value => window.__godotKeyboardRoute.run(value), step.keyboard_route);
                    (result.keyboard_routes ??= []).push(route);
                }
                if (step.render_pass_capture) await page.evaluate(c => window.__godotRenderPassProfile.capture(c.label, c.encoders), step.render_pass_capture);
            }
            const remaining = start + profile.duration_ms - Date.now();
            if (remaining > 0) await page.waitForTimeout(remaining);
            if (metricsSession) {
                const after = (await metricsSession.send('Performance.getMetrics')).metrics;
                const metric = (list, name) => list.find(m => m.name === name)?.value;
                result.renderer_task_cpu = {
                    time_domain: 'threadTicks',
                    seconds: metric(after, 'TaskDuration') - metric(metricsStart, 'TaskDuration'),
                    elapsed_seconds: metric(after, 'Timestamp') - metric(metricsStart, 'Timestamp'),
                    scope: 'Renderer main-thread task CPU during the capture window; includes diagnostics and automation. Not GPU time or total application/process CPU.',
                };
                assert.ok(Number.isFinite(result.renderer_task_cpu.seconds) && result.renderer_task_cpu.seconds >= 0,
                    'Missing or invalid thread CPU metric');
                await metricsSession.detach();
            }
            result.frames_ms = await page.evaluate(start => window.__godotBenchmarkFrames.filter(t => t >= start), result.ready_ms);
            const gaps = result.frames_ms.slice(1).map((t, i) => t - result.frames_ms[i]).sort((a, b) => a - b);
            assert.ok(gaps.length > 30, 'Benchmark must render frames');
            const percentile = p => gaps[Math.min(gaps.length - 1, Math.floor((gaps.length - 1) * p))];
            result.frame_acquisition = { samples: gaps.length, p50_ms: percentile(.5), p95_ms: percentile(.95), p99_ms: percentile(.99), max_ms: gaps.at(-1), over_50_ms: gaps.filter(t => t > 50).length, over_100_ms: gaps.filter(t => t > 100).length };
            result.startup = await page.evaluate(() => window.__godotWebGPUStartup || null);
            result.driver_counters = await page.evaluate(() => window.__godotWebGPUPerf || null);
            if (result.driver_counters) assert.equal(result.driver_counters.sync_compiles_during_background, 0,
                'Gameplay must not overlap synchronous and background pipeline compilation');
            result.resources = await page.evaluate(() => performance.getEntriesByType('resource').map(r => ({
                name: r.name, end_ms: r.responseEnd, encoded: r.encodedBodySize, decoded: r.decodedBodySize, transfer: r.transferSize, worker_start: r.workerStart,
            })));
            if (profile.frame_pacing) {
                result.frame_pacing = await page.evaluate(() => window.__godotFramePacingProfile.finish());
                result.frame_pacing_summary = summarizeFramePacing(result.frame_pacing);
                fs.writeFileSync(path.join(output, 'frame-trace.json'), JSON.stringify(result.frame_pacing));
                fs.writeFileSync(path.join(output, 'frame-summary.json'), JSON.stringify(result.frame_pacing_summary, null, 2));
            }
            if (profile.trace_gpu_api) result.stream_profile = await page.evaluate(() => window.__godotStreamingProfile);
            if (traceRenderPasses) {
                await page.waitForFunction(() => !window.__godotRenderPassProfile.remaining && !window.__godotRenderPassProfile.inFlight, null, { timeout: 10000 });
                result.render_pass_profile = await page.evaluate(() => JSON.parse(JSON.stringify(window.__godotRenderPassProfile)));
                assert.deepEqual(result.render_pass_profile.errors, []);
                assert.ok(result.render_pass_profile.results.length > 0, 'Missing render pass samples');
                assert.ok(result.render_pass_profile.results.every(r => r.status === 'complete'), 'Failed render pass readback');
            }
            result.pipeline_timings = await page.evaluate(() => window.__godotWebGPUPipelineTimings || null);
            result.engine_reports = result.messages.filter(m => m.text.startsWith('ENGINE_BENCHMARK_RESULT ')).map(m => JSON.parse(m.text.slice('ENGINE_BENCHMARK_RESULT '.length)));
            result.requirements = required.map(regex => ({ pattern: regex.source, matched: result.messages.some(m => regex.test(m.text)) }));
            assert.ok(result.requirements.every(r => r.matched), 'Missing completion/coverage marker: ' + JSON.stringify(result.requirements.filter(r => !r.matched)));
            assert.deepEqual(result.errors, []);
            assert.deepEqual(result.network_failures, []);
            if (profile.reload_after_route) {
                assert.ok(device, 'Repeat load validation currently requires the device browser with service workers enabled');
                await page.reload({ waitUntil: 'domcontentloaded' });
                await page.waitForFunction(() => !!document.querySelector('canvas') && window.__godotWebGPUCompilesPending === 0 &&
                    !document.getElementById('status') && !document.getElementById('godot-webgpu-preparing') &&
                    (window.__godotWebGPUPackPending === undefined || window.__godotWebGPUPackPending === 0));
                result.repeat_load = await page.evaluate(() => ({ ready_ms: performance.now(), startup: window.__godotWebGPUStartup,
                    pack: window.__godotWebGPUPackStats, worker_controlled: !!navigator.serviceWorker.controller,
                    resources: performance.getEntriesByType('resource').map(r => ({ name: r.name, transfer: r.transferSize, worker_start: r.workerStart })) }));
                assert.ok(result.repeat_load.pack?.compiled > 0);
                assert.equal(result.repeat_load.pack.failed, 0);
                assert.deepEqual(result.errors, []);
                assert.deepEqual(result.network_failures, []);
            }
            if (localRoot) assert.deepEqual(hashExport(localRoot), exportHashes, 'Native export changed during the benchmark');
            result.passed = true;
        })(), stopped,
    ]);
} catch (error) {
    result.failure = String(error); process.exitCode = 1; console.error(error);
} finally {
    clearTimeout(deadline);
    clearInterval(stopPoll);
    clearInterval(transferClock);
    for (const timer of headerTimers) clearTimeout(timer);
    if (keyboardRoutes && page && !page.isClosed()) {
        try { await bounded(page.evaluate(() => window.__godotKeyboardRoute?.cancel()), 5000, 'Release route input'); }
        catch (error) { result.input_cleanup_error = String(error); result.passed = false; process.exitCode = 1; }
    }
    result.measurement_scope = 'Instrumented frame-acquisition intervals, not GPU execution/presentation time. Screenshot periods are included and reported separately. ' +
        (device ? 'Physical Android Chrome, real viewport and existing browser caches; no GPU clock control. Not a controlled performance comparison.' : 'Desktop, fresh browser context; service workers blocked.');
    save();
    if (device) {
        await device.close();
        if (device.report.cleanup_errors.length) { result.passed = false; process.exitCode = 1; }
    }
    if (browser) await bounded(browser.close(), 15000, 'Close test browser');
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    save();
    process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt);
    console.log(JSON.stringify({ passed: result.passed, frame_acquisition: result.frame_acquisition, failure: result.failure }));
}
