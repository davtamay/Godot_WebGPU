// Verify a normal engine PWA export, including optional pipeline-pack caching.
// Usage from a directory providing Playwright: node pwa-cache-smoke.mjs <export>
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(path.join(process.cwd(), 'package.json'));
const { chromium } = require('playwright');
const root = path.resolve(process.argv[2]);
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const config = JSON.parse(html.match(/const GODOT_CONFIG = (\{[^\n]+\});/)[1]);
assert.ok(config.serviceWorker, 'PWA must be enabled in the engine export');
const worker = fs.readFileSync(path.join(root, config.serviceWorker), 'utf8');
const files = JSON.parse(worker.match(/const CACHEABLE_FILES = (\[[^\n]+\]);/)[1]);
const required = JSON.parse(worker.match(/const CACHED_FILES = (\[[^\n]+\]);/)[1]);
assert.equal(required[0], config.executable + '.html', 'The worker navigation fallback uses the first required file');
assert.ok(required.includes(config.executable + '.png'), 'Cache the exported startup splash for offline visits');
const suffix = config.compression === 'gzip' ? '.gz' : '';
const expected = [config.executable + '.wasm' + suffix, config.executable + '.pck' + suffix];
if (config.pipelinePack) expected.push(config.pipelinePack + suffix);
assert.deepEqual(files.slice().sort(), expected.slice().sort(), 'Cache manifest follows the files actually exported and requested by the loader');
const prefix = worker.match(/const CACHE_PREFIX = '([^']+)';/)[1];
const version = worker.match(/const CACHE_VERSION = '([^']+)';/)[1];
const cacheName = prefix + version;
const requests = [];
const types = { '.html': 'text/html', '.js': 'application/javascript', '.wasm': 'application/wasm', '.json': 'application/json', '.png': 'image/png' };
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://local');
    const file = path.resolve(root, '.' + (url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname)));
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404).end(); return; }
    requests.push(url.pathname);
    const headers = { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store', 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };
    let served = file;
    if ((req.headers['accept-encoding'] || '').includes('br') && fs.existsSync(file + '.br')) { served += '.br'; headers['Content-Encoding'] = 'br'; }
    res.writeHead(200, headers); fs.createReadStream(served).pipe(res);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
const errors = [];
try {
    browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome', headless: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(String(e)));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    const url = `http://127.0.0.1:${server.address().port}/index.html?quality=high&fps=30&dynres=30&menucam=3`;
    await page.goto(url);
    await page.waitForFunction(() => document.querySelector('canvas') && window.__godotWebGPUCompilesPending === 0 && !document.getElementById('status') && !document.getElementById('godot-webgpu-preparing'), null, { timeout: 180000 });
    await page.evaluate(() => navigator.serviceWorker.ready);
    const stored = await page.evaluate(async ({ cacheName, files }) => {
        const cache = await caches.open(cacheName);
        const result = [];
        for (const name of files) {
            const response = await cache.match(new URL(name, location.href).href);
            if (!response) throw new Error('Not cached: ' + name);
            const bytes = await response.arrayBuffer();
            const hash = await crypto.subtle.digest('SHA-256', bytes);
            result.push({ name, bytes: bytes.byteLength, sha256: Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('') });
        }
        return result;
    }, { cacheName, files: files.concat(config.executable + '.png') });
    for (const entry of stored) {
        const bytes = fs.readFileSync(path.join(root, entry.name));
        assert.equal(entry.bytes, bytes.length);
        assert.equal(entry.sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
    }
    const before = requests.length;
    // Browser service-worker update checks can bypass page offline emulation.
    // Close the origin as well so a successful revisit proves cache-only boot.
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await context.setOffline(true);
    await page.goto(url + '&cached_repeat');
    await page.waitForFunction(() => document.querySelector('canvas') && window.__godotWebGPUCompilesPending === 0 && !document.getElementById('status') && !document.getElementById('godot-webgpu-preparing'), null, { timeout: 180000 });
    assert.equal(requests.length, before, 'Offline revisit makes no server requests');
    assert.ok(await page.evaluate(() => crossOriginIsolated && !!navigator.serviceWorker.controller));
    const resources = await page.evaluate(() => performance.getEntriesByType('resource').map(r => ({ name: new URL(r.name).pathname.slice(1), worker: r.workerStart, transfer: r.transferSize })));
    for (const file of files) assert.ok(resources.some(r => r.name === file && r.worker > 0 && r.transfer === 0), 'Served from the worker cache: ' + file);
    if (config.pipelinePack) assert.equal(await page.evaluate(() => window.__godotWebGPUPackPending), 0);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ passed: true, compression: config.compression || 'disabled', cached: stored, offline_revisit: true, origin_stopped: true, pipeline_pack: config.pipelinePack || null }));
} finally {
    await browser?.close();
    if (server.listening) await new Promise(resolve => server.close(resolve));
}
