import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../platform/web/js/engine/startup.js', import.meta.url), 'utf8');
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function test({ reusable = false, streaming = true, failure = '' } = {}) {
    const device = deferred(), storage = deferred(), fsStarted = deferred();
    let clones = 0, gotBytes, receivedPaths;
    const response = new Response(new Uint8Array([0, 97, 115, 109]));
    const clone = response.clone.bind(response);
    response.clone = () => { clones++; return clone(); };
    const module = { initFS(paths) { receivedPaths = paths; fsStarted.resolve(); return failure === 'fs' ? Promise.reject(new Error('fs')) : storage.promise; } };
    const instantiate = async bytes => {
        if (failure === 'wasm') throw new Error('wasm');
        gotBytes = [...new Uint8Array(bytes)];
        return { instance: {}, module: {} };
    };
    const context = {
        Response, WebAssembly: { instantiate, ...(streaming ? { instantiateStreaming: async r => instantiate(await r.arrayBuffer()) } : {}) },
        Godot: options => failure === 'module' ? Promise.reject(new Error('module')) : new Promise(resolve => {
            options.instantiateWasm({}, () => resolve(module));
        }),
    };
    vm.runInNewContext(source + '\nthis.Startup=WebGPUStartup;', context);
    const config = { unloadAfterInit: !reusable, persistentPaths: ['/userfs'], getModuleConfig: () => ({}) };
    const run = context.Startup.init(config, 'game', failure === 'download' ? Promise.reject(new Error('download')) : Promise.resolve(response), device.promise);
    if (failure) {
        await assert.rejects(Promise.race([run, new Promise((_, reject) => {
            const timer = setTimeout(() => reject(new Error('hung')), 1000); timer.unref();
        })]), new RegExp(`^Error: ${failure}$`));
        device.resolve(); storage.resolve();
        return;
    }
    await fsStarted.promise; // FS starts before the device is available.
    assert.deepEqual(receivedPaths, ['/userfs']);
    assert.equal(clones, reusable ? 1 : 0);
    storage.resolve();
    const gpu = {}; device.resolve(gpu);
    assert.equal(await run, module);
    assert.equal(module.preinitializedWebGPUDevice, gpu);
    assert.deepEqual(gotBytes, [0, 97, 115, 109]);
    if (reusable) assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], gotBytes);
    else assert.equal(response.bodyUsed, true);
}
await test(); await test({ reusable: true }); await test({ streaming: false });
for (const failure of ['download', 'module', 'wasm', 'fs']) await test({ failure });
console.log('PASS: one-shot streaming, retained reusable response, parallel filesystem/device startup, fallback instantiation and propagated failures');
