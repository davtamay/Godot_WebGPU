// Repeat a declared gameplay route against a native export or served URL.
// All game-specific inputs and completion assertions live in the JSON profile.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { installStreamingProfile } from './profile-streaming.mjs';

const [source, profileFile, output, dependencyRoot] = process.argv.slice(2);
assert.ok(source && profileFile && output && dependencyRoot,
    'Usage: node capture-benchmark.mjs EXPORT_DIR_OR_URL PROFILE_JSON NEW_OUTPUT_DIR PLAYWRIGHT_ROOT');
const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
assert.ok(Number.isFinite(profile.duration_ms) && profile.duration_ms > 0 && profile.duration_ms <= 3600000);
assert.ok(Array.isArray(profile.steps) && Array.isArray(profile.expect_console) && profile.expect_console.length > 0);
const required = profile.expect_console.map(pattern => new RegExp(pattern));
let last = -1;
for (const step of profile.steps) {
    assert.ok(Number.isFinite(step.at_ms) && step.at_ms >= 0 && step.at_ms >= last && step.at_ms <= profile.duration_ms);
    last = step.at_ms;
    if (step.screenshot) assert.match(step.screenshot, /^[a-zA-Z0-9_-]+$/);
    if (step.action) {
        assert.ok(['key', 'tap', 'click'].includes(step.action.type));
        if (step.action.type === 'key') assert.equal(typeof step.action.key, 'string');
        else assert.ok(Number.isFinite(step.action.x) && Number.isFinite(step.action.y));
        if (step.action.type === 'tap') assert.ok(profile.touch);
    }
}
assert.ok(!fs.existsSync(output), 'Use a new output directory to preserve earlier evidence');
fs.mkdirSync(output, { recursive: true });
fs.writeFileSync(path.join(output, 'profile.json'), JSON.stringify(profile, null, 2));
const require = createRequire(path.join(path.resolve(dependencyRoot), 'package.json'));
const { chromium } = require('playwright');
let server, browser, url, localRoot, exportHashes;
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
            res.writeHead(200, headers);
            fs.createReadStream(served).on('error', () => res.destroy()).pipe(res);
        } catch { res.writeHead(400).end(); }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    url = new URL(`http://127.0.0.1:${server.address().port}/game.html`);
}
for (const [key, value] of new URLSearchParams(profile.query || '')) url.searchParams.set(key, value);
const result = { passed: false, source, url: url.href, export_sha256: exportHashes, errors: [], network_failures: [], captures: [], messages: [] };
let deadline;
try {
    browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome', headless: true });
    const context = await browser.newContext({ viewport: profile.viewport || { width: 1280, height: 720 }, hasTouch: !!profile.touch, serviceWorkers: 'block' });
    const page = await context.newPage();
    page.setDefaultTimeout(180000);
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
    await Promise.race([
        new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('Benchmark deadline exceeded')), profile.duration_ms + 210000); }),
        (async () => {
            await page.goto(url.href);
            await page.waitForFunction(() => !!document.querySelector('canvas') && window.__godotWebGPUCompilesPending === 0
                && !document.getElementById('status') && !document.getElementById('godot-webgpu-preparing')
                && (window.__godotWebGPUPackPending === undefined || window.__godotWebGPUPackPending === 0));
            result.ready_ms = await page.evaluate(() => performance.now());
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
            }
            const remaining = start + profile.duration_ms - Date.now();
            if (remaining > 0) await page.waitForTimeout(remaining);
            result.frames_ms = await page.evaluate(start => window.__godotBenchmarkFrames.filter(t => t >= start), result.ready_ms);
            const gaps = result.frames_ms.slice(1).map((t, i) => t - result.frames_ms[i]).sort((a, b) => a - b);
            assert.ok(gaps.length > 30, 'Benchmark must render frames');
            const percentile = p => gaps[Math.min(gaps.length - 1, Math.floor((gaps.length - 1) * p))];
            result.frame_acquisition = { samples: gaps.length, p50_ms: percentile(.5), p95_ms: percentile(.95), p99_ms: percentile(.99), max_ms: gaps.at(-1), over_50_ms: gaps.filter(t => t > 50).length, over_100_ms: gaps.filter(t => t > 100).length };
            result.startup = await page.evaluate(() => window.__godotWebGPUStartup || null);
            if (profile.trace_gpu_api) result.stream_profile = await page.evaluate(() => window.__godotStreamingProfile);
            result.pipeline_timings = await page.evaluate(() => window.__godotWebGPUPipelineTimings || null);
            result.engine_reports = result.messages.filter(m => m.text.startsWith('ENGINE_BENCHMARK_RESULT ')).map(m => JSON.parse(m.text.slice('ENGINE_BENCHMARK_RESULT '.length)));
            result.requirements = required.map(regex => ({ pattern: regex.source, matched: result.messages.some(m => regex.test(m.text)) }));
            assert.ok(result.requirements.every(r => r.matched), 'Missing completion/coverage marker: ' + JSON.stringify(result.requirements.filter(r => !r.matched)));
            assert.deepEqual(result.errors, []);
            assert.deepEqual(result.network_failures, []);
            if (localRoot) assert.deepEqual(hashExport(localRoot), exportHashes, 'Native export changed during the benchmark');
            result.passed = true;
        })(),
    ]);
} catch (error) {
    result.failure = String(error); process.exitCode = 1; console.error(error);
} finally {
    clearTimeout(deadline);
    result.measurement_scope = 'Instrumented desktop frame-acquisition intervals, not GPU execution/presentation time or physical phone results. Screenshot periods are included and reported separately. Fresh browser context; service workers blocked.';
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(result, null, 2));
    await browser?.close();
    if (server) await new Promise(resolve => server.close(resolve));
    console.log(JSON.stringify({ passed: result.passed, frame_acquisition: result.frame_acquisition, failure: result.failure }));
}
