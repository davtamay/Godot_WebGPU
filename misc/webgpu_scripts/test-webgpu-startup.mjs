import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = name => fs.readFileSync(new URL('../../platform/web/js/engine/' + name, import.meta.url), 'utf8');
const source = read('startup.js') + '\n' + read('split_engine.js');
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function test({ reusable = false, streaming = true, failure = '', mime = 'application/wasm' } = {}) {
    const device = deferred(), storage = deferred(), fsStarted = deferred();
    let clones = 0, gotBytes, receivedPaths;
    const response = new Response(new Uint8Array([0, 97, 115, 109]), { headers: { 'Content-Type': mime } });
    const clone = response.clone.bind(response);
    response.clone = () => { clones++; return clone(); };
    const module = { initFS(paths) { receivedPaths = paths; fsStarted.resolve(); return failure === 'fs' ? Promise.reject(new Error('fs')) : storage.promise; } };
    const compiledModule = {}, instance = {};
    let compileResponse;
    const compile = async bytes => {
        if (failure === 'wasm') throw new Error('wasm');
        gotBytes = [...new Uint8Array(bytes)];
        return compiledModule;
    };
    const context = {
        Response, URLSearchParams, performance, window: { location: { search: '' } }, WebAssembly: {
            compile,
            instantiate: async compiled => {
                assert.equal(compiled, compiledModule);
                if (failure === 'instantiate') throw new Error('instantiate');
                return instance;
            },
            ...(streaming ? { compileStreaming: async r => { compileResponse = r; return compile(await r.arrayBuffer()); } } : {}),
        },
        Godot: options => failure === 'module' ? Promise.reject(new Error('module')) : new Promise(resolve => {
            options.instantiateWasm({}, (actualInstance, actualModule) => {
                assert.equal(actualInstance, instance); assert.equal(actualModule, compiledModule); resolve(module);
            });
        }),
    };
    vm.runInNewContext(source + '\nthis.Startup=WebGPUStartup;', context);
    context.Startup.begin(true);
    const config = { unloadAfterInit: !reusable, persistentPaths: ['/userfs'], getModuleConfig: () => ({}) };
    const run = context.Startup.init(config, 'game', failure === 'download' ? Promise.reject(new Error('download')) : Promise.resolve(response), device.promise);
    if (failure) {
        await assert.rejects(Promise.race([run, new Promise((_, reject) => {
            const timer = setTimeout(() => reject(new Error('hung')), 1000); timer.unref();
        })]), new RegExp(`^Error: ${failure}$`));
        device.resolve(); storage.resolve();
        assert.ok(context.window.__godotWebGPUStartup.marks.init_failed >= 0);
        assert.match(context.window.__godotWebGPUStartup.error, new RegExp(failure));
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
    if (streaming && !reusable && mime === 'application/wasm') assert.equal(compileResponse, response, 'Preserve fetched Response identity');
    if (streaming) assert.equal(compileResponse.headers.get('content-type'), 'application/wasm');
    const marks = context.window.__godotWebGPUStartup.marks;
    for (const [a, b] of [['wasm_compile_start', 'wasm_compile_end'], ['wasm_compile_end', 'wasm_instantiate_start'], ['wasm_instantiate_start', 'wasm_instantiate_end'], ['module_ready', 'filesystem_start'], ['filesystem_start', 'filesystem_ready'], ['filesystem_ready', 'init_ready']]) {
        assert.ok(marks[a] <= marks[b], `${a} precedes ${b}`);
    }
    context.Startup.begin(false); context.Startup.mark('ignored');
    assert.equal(context.Startup.download('legacy'), null);
    if (reusable) assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], gotBytes);
    else assert.equal(response.bodyUsed, true);
}
await test(); await test({ reusable: true }); await test({ streaming: false });
await test({ mime: 'application/octet-stream' });
for (const failure of ['download', 'module', 'wasm', 'instantiate', 'fs']) await test({ failure });
console.log('PASS: fetched Response identity, reusable response, phase timings, parallel filesystem/device, MIME and streaming fallback, propagated failures');
