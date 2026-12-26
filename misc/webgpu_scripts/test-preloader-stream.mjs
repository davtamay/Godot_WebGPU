import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = name => fs.readFileSync(new URL('../../platform/web/js/engine/' + name, import.meta.url), 'utf8');
const source = read('startup.js') + '\n' + read('first_images.js') + '\n' + read('preloader.js') + '\nthis.Startup=WebGPUStartup; this.Preload=Preloader;';
async function test({ gpu = true, raw = true, failure = false } = {}) {
    let controller;
    const response = new Response(new ReadableStream({ start(c) { controller = c; } }), { headers: { 'Content-Type': 'application/wasm' } });
    const frames = [];
    // A buffered download retries; every retry meets the same interruption.
    const fetch = async () => (failure && !raw && fetches++ ? new Response(new ReadableStream({ start(c) { c.error(new Error('interrupted')); } })) : response);
    let fetches = 0;
    const context = { window: {}, performance, Response, ReadableStream, ArrayBuffer, fetch, requestAnimationFrame: f => frames.push(f), setTimeout: f => setTimeout(f, 0), clearTimeout, setInterval, clearInterval };
    vm.runInNewContext(source, context);
    context.Startup.begin(gpu);
    const loader = new context.Preload();
    let progress;
    loader.setProgressFunc((loaded, total) => { progress = { loaded, total }; });
    const loaded = loader.loadPromise('test.wasm', 4, raw);
    const readResult = raw ? loaded.then(r => r.arrayBuffer()) : loaded;
    // Attach before rejecting the source, including the progress-clone branch.
    const checked = failure ? assert.rejects(readResult, /interrupted/) : readResult;
    await Promise.resolve(); await Promise.resolve();
    if (raw && gpu) assert.equal(await loaded, response, 'Native fetch response must reach the compiler');
    controller.enqueue(new Uint8Array([0, 97]));
    if (failure) controller.error(new Error('interrupted'));
    else { controller.enqueue(new Uint8Array([115, 109])); controller.close(); }
    const bytes = await checked;
    await new Promise(r => setTimeout(r, 10));
    if (!failure) {
        assert.deepEqual([...new Uint8Array(bytes)], [0, 97, 115, 109]);
        loader.animateProgress();
        assert.equal(frames.length, 1, 'Progress requests must coalesce');
        frames.shift()();
        assert.deepEqual(progress, { loaded: 4, total: 4 });
        assert.equal(frames.length, 0, 'Progress stops when all bodies finish');
    }
    if (gpu) {
        const rows = context.window.__godotWebGPUStartup.downloads;
        const row = rows.at(-1);
        if (failure) assert.match(row.error, /interrupted/);
        else { assert.equal(row.decoded_bytes, 4); assert.ok(row.body_end_ms >= row.headers_ms); }
    }
}
await test(); await test({ gpu: false }); await test({ raw: false });
await test({ failure: true }); await test({ raw: false, failure: true });
console.log('PASS: native streaming response, progress completion, legacy/buffered paths and body errors without hanging');
