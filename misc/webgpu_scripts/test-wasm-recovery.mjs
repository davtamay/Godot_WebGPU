// Real browser/transport regression: cut a response after headers, not a mocked fetch rejection.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const { chromium } = createRequire(path.join(process.cwd(), 'package.json'))('playwright');
// The files of the loader, in the order SCsub joins them.
const web = new URL('../../platform/web/', import.meta.url);
const files = fs.readFileSync(new URL('SCsub', web), 'utf8').match(/^engine = \[([^\]]*)\]/m)[1].match(/js\/engine\/\w+\.js/g);
const source = files.map(name => fs.readFileSync(new URL(name, web), 'utf8')).join('\n');
function leb(value) {
    const bytes = [];
    do { let byte = value & 127; value >>>= 7; if (value) byte |= 128; bytes.push(byte); } while (value);
    return bytes;
}
// An import-free module with a large custom section keeps streaming open long
// enough to abort after Chrome starts compiling. Deterministic random bytes
// prevent Gzip/Brotli from reducing this to a single tiny response.
const custom = Buffer.alloc(1024 * 1024);
let seed = 129;
for (let i = 1; i < custom.length; i++) {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; custom[i] = seed & 255;
}
const bytes = Buffer.concat([Buffer.from([0, 97, 115, 109, 1, 0, 0, 0, 0, ...leb(custom.length)]), custom]);
const gzip = zlib.gzipSync(bytes), brotli = zlib.brotliCompressSync(bytes);
const invalid = Buffer.from([0, 97, 115, 109, 2, 0, 0, 0]);
const needsImport = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 2, 10, 1, 3, 101, 110, 118, 2, 102, 110, 0, 0]);
const cases = [
    { name: 'normal', requests: 1, ok: true },
    { name: 'drop_once', drops: 1, requests: 2, ok: true },
    { name: 'drop_twice', drops: 2, requests: 3, ok: true },
    { name: 'reusable', drops: 1, reusable: true, requests: 2, ok: true },
    // A host without ranges sends the whole file every time: no attempt gets
    // further than the first, so the download stops after 8 idle attempts.
    { name: 'drop_always', drops: 100, requests: 10, ok: false },
    // A host with ranges: every response is cut at 64 KiB, yet each attempt
    // continues where the last stopped and the download completes. The
    // recovery after the streamed download broke continues from the bytes
    // that download received, so no byte is sent twice.
    { name: 'resume', drops: 100, range: true, requests: 17, ok: true },
    { name: 'resume_gzip', drops: 100, range: true, encoding: 'gzip', ok: true },
    // A connection that goes silent is closed and opened again.
    { name: 'stall', stalls: 1, requests: 2, ok: true },
    { name: 'server_busy', statuses: [503, 503], requests: 3, ok: true },
    // Fails at the headers, before the runtime is created: no retries.
    { name: 'not_found', statuses: [404, 404, 404], requests: 1, modules: 0, ok: false },
    // Offline before the first request: wait for the connection.
    { name: 'offline', offline: true, requests: 1, ok: true },
    { name: 'brotli', drops: 1, encoding: 'br', requests: 2, ok: true },
    { name: 'gzip', drops: 1, encoding: 'gzip', requests: 2, ok: true },
    { name: 'bad_wasm', invalid: true, requests: 1, ok: false },
    { name: 'drop_then_bad', drops: 1, invalid: true, requests: 2, ok: false },
    { name: 'link_error', requests: 1, ok: false },
    { name: 'compile_type_error', requests: 1, ok: false },
];
const requests = new Map(), served = new Map(), ranged = new Map();
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://local');
    const scenario = cases.find(c => c.name === url.pathname.split('/')[1]);
    if (scenario && /\.wasm(?:\.gz)?$/.test(url.pathname)) {
        const attempt = (requests.get(scenario.name) || 0) + 1;
        requests.set(scenario.name, attempt);
        const status = (scenario.statuses || [])[attempt - 1];
        if (status) {
            res.writeHead(status, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
            res.end('unavailable');
            return;
        }
        const drop = attempt <= (scenario.drops || 0);
        const stall = attempt <= (scenario.stalls || 0);
        let payload = scenario.encoding === 'gzip' ? gzip : scenario.encoding === 'br' ? brotli : bytes;
        if (scenario.invalid && !drop) payload = invalid;
        if (scenario.name === 'link_error') payload = needsImport;
        const headers = {
            'Content-Type': scenario.encoding === 'gzip' ? 'application/octet-stream' : 'application/wasm',
            'Cache-Control': 'no-store',
            ...(scenario.encoding === 'br' ? { 'Content-Encoding': 'br' } : {}),
            ...(scenario.range ? { 'ETag': '"v1"', 'Accept-Ranges': 'bytes' } : {}),
        };
        let start = 0;
        const range = /^bytes=(\d+)-$/.exec(req.headers.range || '');
        if (scenario.range && range && req.headers['if-range'] === '"v1"') {
            start = Number(range[1]);
            ranged.set(scenario.name, (ranged.get(scenario.name) || 0) + 1);
            headers['Content-Range'] = `bytes ${start}-${payload.length - 1}/${payload.length}`;
        }
        const body = payload.subarray(start);
        res.writeHead(start ? 206 : 200, { ...headers, 'Content-Length': body.length });
        const sent = drop || stall ? body.subarray(0, 65536) : body;
        served.set(scenario.name, (served.get(scenario.name) || 0) + sent.length);
        if (stall) res.write(sent); // and never finish
        else if (drop) {
            res.write(sent);
            setTimeout(() => res.destroy(), 150);
        } else res.end(sent);
        return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    res.end('<!doctype html><canvas></canvas>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const results = [];
let browser;
try {
    browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome', headless: true });
    for (const scenario of cases) {
        const context = await browser.newContext(), page = await context.newPage(), errors = [];
        try {
            page.on('pageerror', error => errors.push(String(error)));
            await page.goto(`http://127.0.0.1:${server.address().port}/${scenario.name}/index.html`);
            // Use the production Engine.init/preloader with a small Emscripten
            // stand-in. The real WebAssembly APIs and network remain untouched,
            // except for the explicit non-network TypeError negative control.
            await page.evaluate(name => {
                Object.defineProperty(navigator, 'gpu', { value: undefined });
                // Retry waits and the stall limit, 100 times shorter.
                window.realSetTimeout = setTimeout;
                const timeout = setTimeout, interval = setInterval;
                window.setTimeout = (f, ms, ...args) => timeout(f, ms >= 1000 ? ms / 100 : ms, ...args);
                window.setInterval = (f, ms, ...args) => interval(f, ms >= 1000 ? ms / 100 : ms, ...args);
                window.calls = { module: 0, instantiate: 0, fs: 0 };
                window.Godot = options => {
                    calls.module++;
                    return new Promise(resolve => options.instantiateWasm({}, () => {
                        calls.instantiate++;
                        resolve({ initFS: () => { calls.fs++; return Promise.resolve(); }, initConfig() {}, callMain() {} });
                    }));
                };
                if (name === 'compile_type_error') {
                    WebAssembly.compileStreaming = async response => {
                        await response.arrayBuffer();
                        throw new TypeError('Compiler failure with a complete body');
                    };
                }
            }, scenario.name);
            await page.addScriptTag({ content: source });
            if (scenario.offline) {
                await context.setOffline(true);
                setTimeout(() => context.setOffline(false), 1500);
            }
            const result = await page.evaluate(async ({ name, encoding, size, reusable }) => {
                const executable = '/' + name + '/payload';
                const engine = new Engine({ executable, experimentalWebGPU: true, unloadAfterInit: !reusable,
                    compression: encoding === 'gzip' ? 'gzip' : '', fileSizes: { [executable + '.wasm']: size } });
                let timeout;
                try {
                    await Promise.race([engine.init(executable), new Promise((_, reject) => {
                        timeout = realSetTimeout(() => reject(new Error('startup hung')), 15000);
                    })]);
                    const metrics = window.__godotWebGPUStartup;
                    if (reusable) {
                        await engine.start();
                        await engine.init(executable);
                    }
                    return { ok: true, calls, metrics };
                } catch (error) {
                    return { ok: false, error: String(error), calls, metrics: window.__godotWebGPUStartup };
                } finally { clearTimeout(timeout); }
            }, { ...scenario, size: bytes.length });
            Object.assign(result, { name: scenario.name, requests: requests.get(scenario.name), served: served.get(scenario.name), ranged: ranged.get(scenario.name) || 0, pageErrors: errors });
            results.push(result);
            assert.equal(result.ok, scenario.ok, JSON.stringify(result));
            if (scenario.requests) assert.equal(result.requests, scenario.requests, scenario.name);
            if (scenario.range) {
                // Each byte crossed the network about once: no attempt began again.
                const size = scenario.encoding === 'gzip' ? gzip.length : bytes.length;
                assert.ok(result.ranged >= 10, scenario.name + ' resumed with ranges');
                assert.equal(result.served, size, `${scenario.name}: every byte sent once`);
            }
            const initializations = scenario.reusable ? 2 : 1;
            assert.equal(result.calls.module, scenario.modules ?? initializations, 'Only the caller may request another runtime initialization');
            assert.equal(result.calls.instantiate, scenario.ok ? initializations : 0);
            assert.equal(result.calls.fs, scenario.ok ? initializations : 0);
            assert.deepEqual(errors, []);
            assert.doesNotMatch(result.error || '', /startup hung/);
            if (scenario.ok && (scenario.drops || scenario.stalls)) {
                assert.equal(result.metrics.wasm_recovery_mode, 'buffered');
                assert.match(result.metrics.wasm_recovery_reason, scenario.stalls ? /abort/i : /WebAssembly compilation aborted/);
                assert.ok(result.metrics.marks.wasm_recovery_start < result.metrics.marks.wasm_instantiate_start);
            }
            console.log(`PASS: ${scenario.name}, ${result.requests} requests (${result.ranged} resumed), ${result.served} bytes sent, ${result.calls.instantiate} instantiations`);
        } finally { await context.close(); }
    }
} finally {
    if (process.argv[2]) fs.writeFileSync(process.argv[2], JSON.stringify(results, null, 2));
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
}
