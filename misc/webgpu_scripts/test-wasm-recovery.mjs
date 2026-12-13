// Real browser/transport regression: cut a response after headers, not a mocked fetch rejection.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const { chromium } = createRequire(path.join(process.cwd(), 'package.json'))('playwright');
const source = ['features', 'preloader', 'pipeline_pack', 'startup', 'background_download', 'config', 'engine']
    .map(name => fs.readFileSync(new URL('../../platform/web/js/engine/' + name + '.js', import.meta.url), 'utf8')).join('\n');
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
    { name: 'drop_always', drops: 10, requests: 5, ok: false },
    { name: 'brotli', drops: 1, encoding: 'br', requests: 2, ok: true },
    { name: 'gzip', drops: 1, encoding: 'gzip', requests: 2, ok: true },
    { name: 'bad_wasm', invalid: true, requests: 1, ok: false },
    { name: 'drop_then_bad', drops: 1, invalid: true, requests: 2, ok: false },
    { name: 'link_error', requests: 1, ok: false },
    { name: 'compile_type_error', requests: 1, ok: false },
];
const requests = new Map();
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://local');
    const scenario = cases.find(c => c.name === url.pathname.split('/')[1]);
    if (scenario && /\.wasm(?:\.gz)?$/.test(url.pathname)) {
        const attempt = (requests.get(scenario.name) || 0) + 1;
        requests.set(scenario.name, attempt);
        const drop = attempt <= (scenario.drops || 0);
        let payload = scenario.encoding === 'gzip' ? gzip : scenario.encoding === 'br' ? brotli : bytes;
        if (scenario.invalid && !drop) payload = invalid;
        if (scenario.name === 'link_error') payload = needsImport;
        res.writeHead(200, {
            'Content-Type': scenario.encoding === 'gzip' ? 'application/octet-stream' : 'application/wasm',
            'Content-Length': payload.length, 'Cache-Control': 'no-store',
            ...(scenario.encoding === 'br' ? { 'Content-Encoding': 'br' } : {}),
        });
        if (drop) {
            res.write(payload.subarray(0, 65536));
            setTimeout(() => res.destroy(), 150);
        } else res.end(payload);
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
            const result = await page.evaluate(async ({ name, encoding, size, reusable }) => {
                const executable = '/' + name + '/payload';
                const engine = new Engine({ executable, experimentalWebGPU: true, unloadAfterInit: !reusable,
                    compression: encoding === 'gzip' ? 'gzip' : '', fileSizes: { [executable + '.wasm']: size } });
                let timeout;
                try {
                    await Promise.race([engine.init(executable), new Promise((_, reject) => {
                        timeout = setTimeout(() => reject(new Error('startup hung')), 15000);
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
            Object.assign(result, { name: scenario.name, requests: requests.get(scenario.name), pageErrors: errors });
            results.push(result);
            assert.equal(result.ok, scenario.ok, JSON.stringify(result));
            assert.equal(result.requests, scenario.requests, scenario.name);
            const initializations = scenario.reusable ? 2 : 1;
            assert.equal(result.calls.module, initializations, 'Only the caller may request another runtime initialization');
            assert.equal(result.calls.instantiate, scenario.ok ? initializations : 0);
            assert.equal(result.calls.fs, scenario.ok ? initializations : 0);
            assert.deepEqual(errors, []);
            assert.doesNotMatch(result.error || '', /startup hung/);
            if (scenario.ok && scenario.drops) {
                assert.equal(result.metrics.wasm_recovery_mode, 'buffered');
                assert.match(result.metrics.wasm_recovery_reason, /WebAssembly compilation aborted/);
                assert.ok(result.metrics.marks.wasm_recovery_start < result.metrics.marks.wasm_instantiate_start);
            }
            console.log(`PASS: ${scenario.name}, ${result.requests} requests, ${result.calls.instantiate} instantiations`);
        } finally { await context.close(); }
    }
} finally {
    if (process.argv[2]) fs.writeFileSync(process.argv[2], JSON.stringify(results, null, 2));
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
}
