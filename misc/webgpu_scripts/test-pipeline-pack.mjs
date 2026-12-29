import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// Exercise the recorder's WebGPU object relationships without a GPU. Browser
// replay separately checks that these descriptors still create real pipelines.
const source = fs.readFileSync(new URL('../../platform/web/js/engine/pipeline_pack.js', import.meta.url), 'utf8');
let blob;
const window = { __godotWebGPUPipelineKeys: '# engine test-build\n' };
const context = {
    window, Blob, console: { log() {} },
    navigator: { gpu: { getPreferredCanvasFormat: () => 'bgra8unorm' } },
    URL: { createObjectURL(value) { blob = value; return 'blob:recording'; } },
    document: { body: { appendChild() {} }, createElement: () => ({ click() {}, remove() {} }) },
};
vm.runInNewContext(source + '\nthis.Pack = WebGPUPipelinePack;', context);
const calls = [];
function device() {
    const d = { features: new Set(['shader-f16']) };
    const encoder = () => ({
        setPipeline(p) { assert.equal(p.device, d); calls.push(p); },
        beginRenderPass() { return encoder(); },
        beginComputePass() { return encoder(); },
    });
    for (const name of ['createShaderModule', 'createBindGroupLayout', 'createPipelineLayout', 'createRenderPipeline', 'createComputePipeline']) {
        d[name] = function (desc) { assert.equal(this, d); return { device: d, name, desc }; };
    }
    for (const name of ['createRenderPipelineAsync', 'createComputePipelineAsync']) {
        d[name] = function (desc) {
            assert.equal(this, d);
            return desc.label === 'reject' ? Promise.reject(new Error('compile failed')) : Promise.resolve({ device: d, name, desc });
        };
    }
    d.createCommandEncoder = d.createRenderBundleEncoder = function () { assert.equal(this, d); return encoder(); };
    return d;
}
const d = device();
context.Pack.record(d);
const unusedModule = d.createShaderModule({ code: 'unused shader' });
const unusedGroup = d.createBindGroupLayout({ entries: [{ binding: 9, visibility: 4, buffer: { type: 'uniform' } }] });
const unusedLayout = d.createPipelineLayout({ bindGroupLayouts: [unusedGroup] });
d.createComputePipeline({ layout: unusedLayout, compute: { module: unusedModule, entryPoint: 'unused' } });
await d.createRenderPipelineAsync({ layout: unusedLayout, vertex: { module: unusedModule, entryPoint: 'unused' } });
async function save() {
    const message = window.__godotWebGPUSavePipelinePack();
    const [header, body] = (await blob.text()).split('\n').map(JSON.parse);
    assert.equal(header.engine, 'test-build');
    assert.deepEqual(header.features, ['shader-f16']);
    return { message, body };
}
assert.deepEqual((await save()).body, { modules: [], bgls: [], pls: [], pipelines: [] }, 'Creation without binding does not add startup work');

const computeModule = d.createShaderModule({ code: 'compute shader' });
const vertexModule = d.createShaderModule({ code: 'vertex shader' });
const fragmentModule = d.createShaderModule({ code: 'fragment shader' });
const group = d.createBindGroupLayout({ label: 'ignored', entries: [{ binding: 0, visibility: 4, buffer: { type: 'storage' } }] });
const groupDuplicate = d.createBindGroupLayout({ entries: [{ visibility: 4, buffer: { type: 'storage' }, binding: 0 }] });
const layout = d.createPipelineLayout({ bindGroupLayouts: [group] });
const layoutDuplicate = d.createPipelineLayout({ bindGroupLayouts: [groupDuplicate] });
const compute = { layout, compute: { module: computeModule, entryPoint: 'main', constants: { m: 7, p: 3 } } };
const cp = d.createComputePipeline(compute);
const command = d.createCommandEncoder();
const pass = command.beginComputePass();
pass.setPipeline(cp);
pass.setPipeline(cp);
const cpDuplicate = await d.createComputePipelineAsync({ ...compute, label: 'duplicate', layout: layoutDuplicate });
pass.setPipeline(cpDuplicate);
const render = { layout, vertex: { module: vertexModule, entryPoint: 'main', buffers: [] }, fragment: { module: fragmentModule, entryPoint: 'main', targets: [{ format: 'bgra8unorm' }] } };
const rp = d.createRenderPipeline(render);
command.beginRenderPass({}).setPipeline(rp);
const bundle = d.createRenderBundleEncoder({ colorFormats: ['bgra8unorm'] });
const bundlePipeline = await d.createRenderPipelineAsync({ ...render, multisample: { count: 4 } });
bundle.setPipeline(bundlePipeline);
await assert.rejects(d.createComputePipelineAsync({ ...compute, label: 'reject' }), /compile failed/);
assert.equal(calls.length, 5, 'Every bind is forwarded unchanged, including duplicates');
assert.deepEqual(calls, [cp, cp, cpDuplicate, rp, bundlePipeline]);

const first = await save();
assert.equal(first.message, '3 pipelines, 3 shaders');
assert.deepEqual(first.body.modules, ['compute shader', 'vertex shader', 'fragment shader']);
assert.equal(first.body.bgls.length, 1);
assert.equal(first.body.pls.length, 1);
assert.deepEqual(first.body.pls, [[{ g: 0 }]]);
assert.deepEqual(first.body.pipelines[0].desc.compute.module, { m: 0 });
assert.deepEqual(first.body.pipelines[0].desc.compute.constants, { m: 7, p: 3 }, 'Compaction must not remap user constants');
assert.deepEqual(first.body.pipelines[1].desc.vertex.module, { m: 1 });
assert.deepEqual(first.body.pipelines[1].desc.fragment.module, { m: 2 });
assert.deepEqual(first.body.pipelines[2].desc.multisample, { count: 4 });
assert.ok(first.body.pipelines.every(p => p.desc.layout.p === 0));
assert.ok(!JSON.stringify(first.body).includes('unused'));

// Recording retains identities after a save; a later bind is added without
// changing earlier snapshots or leaking unused resources from another device.
const other = device();
const otherModule = other.createShaderModule({ code: 'other device' });
other.createCommandEncoder().beginComputePass().setPipeline(other.createComputePipeline({ layout: 'auto', compute: { module: otherModule } }));
const auto = await d.createComputePipelineAsync({ layout: 'auto', compute: { module: computeModule, entryPoint: 'other' } });
pass.setPipeline(auto);
const second = await save();
assert.equal(second.body.pipelines.length, 4);
assert.equal(second.body.pipelines[3].desc.layout, 'auto');
assert.equal(first.body.pipelines.length, 3);
assert.equal(second.body.modules.length, 3);
assert.deepEqual(second.body, (await save()).body, 'Repeated saves are stable');
const snapshot = window.__godotWebGPUGetPipelineRecording();
assert.equal(snapshot.pack, await blob.text());
assert.equal(snapshot.keys, window.__godotWebGPUPipelineKeys);
const prep = device();
context.Pack.record(prep, true);
const prepModule = prep.createShaderModule({ code: 'startup dependency' });
await prep.createComputePipelineAsync({ layout: 'auto', compute: { module: prepModule } });
assert.equal((await save()).body.pipelines.length, 1, 'Preparation recording includes successfully created dependencies without a bind');
await assert.rejects(prep.createComputePipelineAsync({ label: 'reject', layout: 'auto', compute: { module: prepModule } }));
assert.equal((await save()).body.pipelines.length, 1, 'Failed preparation is excluded');
console.log('PASS: bound sync/async compute, render passes, bundles, rejection, deduplication, reference compaction, incremental save and device isolation');

// A shader override called "label" affects the output. Only descriptor labels
// are metadata. Check both recording and runtime lookup against a real pack.
const variants = device();
context.Pack.record(variants, true);
const shaderCode = 'override label: u32 = 0u; @compute @workgroup_size(1) fn main() { let v = label; }';
function variantFactory(gpu) {
    const module = gpu.createShaderModule({ code: shaderCode });
    const layout = gpu.createPipelineLayout({ bindGroupLayouts: [] });
    return (value, label) => ({ label, layout, compute: { module, entryPoint: 'main', constants: { label: value } } });
}
const variant = variantFactory(variants);
variants.createComputePipeline(variant(1, 'debug'));
variants.createComputePipeline(variant(1, 'renamed'));
await variants.createComputePipelineAsync(variant(2, 'debug'));
const recorded = window.__godotWebGPUGetPipelineRecording().pack;
const savedVariants = JSON.parse(recorded.split('\n')[1]).pipelines;
assert.deepEqual(savedVariants.map(p => p.desc.compute.constants.label), [1, 2]);
const gpu = device();
context.URLSearchParams = URLSearchParams;
context.TextDecoder = TextDecoder;
context.performance = performance;
window.location = { search: '' };
await context.Pack.compile(gpu, 'variants', '', async () => new TextEncoder().encode(recorded));
const request = variantFactory(gpu);
for (const value of [1, 2, 3]) {
    const desc = request(value, 'runtime');
    assert.equal((await gpu.createComputePipelineAsync(desc)).desc.compute.constants.label, value);
    assert.equal(gpu.createComputePipeline(desc).desc.compute.constants.label, value);
}
assert.equal(window.__godotWebGPUPackStats.compiled, 2);
assert.equal(window.__godotWebGPUPackStats.reused, 4);
assert.equal(window.__godotWebGPUPackPending, 0);
console.log('PASS: exact variant keys, debug label deduplication and unknown variant fallback');

const renderVariants = device();
context.Pack.record(renderVariants, true);
function renderFactory(device) {
    const vertex = device.createShaderModule({ code: 'override label: f32 = 0.; @vertex fn vs() -> @builtin(position) vec4f { return vec4f(label, 0., 0., 1.); }' });
    const fragment = device.createShaderModule({ code: 'override label: f32 = 0.; @fragment fn fs() -> @location(0) vec4f { return vec4f(label, 0., 0., 1.); }' });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [] });
    return (x, red) => ({
        layout,
        vertex: { module: vertex, entryPoint: 'vs', constants: { label: x } },
        fragment: { module: fragment, entryPoint: 'fs', constants: { label: red }, targets: [{ format: 'bgra8unorm' }] },
    });
}
const makeRender = renderFactory(renderVariants);
for (const [x, red] of [[0, 0], [0, 1], [1, 0]]) {
    renderVariants.createRenderPipeline(makeRender(x, red));
}
const renderPack = window.__godotWebGPUGetPipelineRecording().pack;
const replayDevice = device();
await context.Pack.compile(replayDevice, 'render', '', async () => new TextEncoder().encode(renderPack));
const replayRender = renderFactory(replayDevice);
for (const [x, red] of [[0, 0], [0, 1], [1, 0], [1, 1]]) {
    const { desc } = await replayDevice.createRenderPipelineAsync(replayRender(x, red));
    assert.equal(desc.vertex.constants.label, x);
    assert.equal(desc.fragment.constants.label, red);
}
assert.equal(window.__godotWebGPUPackStats.reused, 3);
console.log('PASS: independent vertex and fragment overrides across render variants');

// A warmup hint belongs only to an exact pack on the current live device.
const lib = fs.readFileSync(new URL('../../platform/web/js/libs/library_godot_webgpu.js', import.meta.url), 'utf8');
const api = vm.runInNewContext('({' + lib.slice(lib.indexOf('godot_js_webgpu_pack_covers_warm__proxy:'), lib.indexOf('godot_js_webgpu_use_pipeline_gate__sig:')) + '})',
    Object.assign(context, { Module: {}, URLSearchParams }));
const eligible = api.godot_js_webgpu_pack_covers_warm;
assert.equal(eligible(), 0);
assert.equal(api.godot_js_webgpu_use_warm(), 1);
window.location.search = '?pack_focus=1';
assert.equal(api.godot_js_webgpu_use_warm(), 2);
window.location.search = '?pack_focus=1&nowarm';
assert.equal(api.godot_js_webgpu_use_warm(), 0);
window.location.search = '?pack_focus=1';
let resolveLoss;
const live = device();
context.Module.preinitializedWebGPUDevice = live;
live.lost = new Promise(resolve => { resolveLoss = resolve; });
const bytes = async () => new TextEncoder().encode(recorded);
await context.Pack.compile(live, 'exact', '', bytes, true);
const variantDesc = variantFactory(live);
for (const n of [1, 1, 3]) {
    await live.createComputePipelineAsync(variantDesc(n, 'demand'));
    assert.equal(eligible(), 0);
}
await live.createComputePipelineAsync(variantDesc(2, 'demand'));
assert.equal(eligible(), 1);
assert.equal((await live.createComputePipelineAsync(variantDesc(9, 'new demand'))).desc.compute.constants.label, 9);
context.Module.preinitializedWebGPUDevice = device();
assert.equal(eligible(), 0);
context.Module.preinitializedWebGPUDevice = live;
for (const flag of ['trim_failed', 'failed']) {
    window.__godotWebGPUPackStats[flag] = 1;
    assert.equal(eligible(), 0);
    window.__godotWebGPUPackStats[flag] = 0;
}
window.__godotWebGPUPackPending = 1;
assert.equal(eligible(), 0);
window.__godotWebGPUPackPending = 0;
assert.equal(eligible(), 1);
resolveLoss();
await live.lost;
assert.equal(eligible(), 0);
const replacement = device();
context.Module.preinitializedWebGPUDevice = replacement;
await context.Pack.compile(replacement, 'untracked', '', bytes, false);
assert.equal(eligible(), 0);
const incompatible = device();
incompatible.features.clear();
context.Module.preinitializedWebGPUDevice = incompatible;
await context.Pack.compile(incompatible, 'different features', '', bytes, true);
assert.equal(eligible(), 0);
console.log('PASS: full coverage required, fallback, device lifetime, incompatible features, and off path');

// Ready adoption requires a successful async pipeline on this same live device.
window.location.search = '?pack_focus=1&pack_adopt=1';
const ready = device();
let loseReady;
ready.lost = new Promise(resolve => { loseReady = resolve; });
const submitRender = ready.createRenderPipelineAsync.bind(ready);
let release;
const paused = new Promise(resolve => { release = resolve; });
ready.createRenderPipelineAsync = desc => paused.then(() => submitRender(desc));
await context.Pack.compile(ready, 'render', '', async () => new TextEncoder().encode(renderPack), true);
const getReady = window.__godotWebGPUWarmOwners.get(ready).readyRender;
const exact = renderFactory(ready);
assert.equal(getReady(exact(0, 0)), null);
release();
const complete = await ready.createRenderPipelineAsync(exact(0, 0));
assert.equal(getReady(exact(0, 0)), complete);
assert.equal(getReady(exact(1, 1)), null);
assert.equal(getReady({ ...exact(0, 0), layout: 'auto' }), null);
assert.equal(window.__godotWebGPUPackStats.adopted, 1);
loseReady();
await ready.lost;
assert.equal(getReady(exact(0, 0)), null);
console.log('PASS: same-device adoption, pending, distinct constant, auto layout and loss');

window.location.search = '?pack_focus=1&pack_groups=1&pack_adopt=1';
const training = device();
context.Pack.record(training, true);
const train = renderFactory(training);
training.createRenderPipeline(train(0, 0));
window.__godotWebGPUSetPipelineGroup('later');
training.createRenderPipeline(train(0, 0));
training.createRenderPipeline(train(1, 0));
const grouped = window.__godotWebGPUGetPipelineRecording().pack;
const content = async () => new TextEncoder().encode(grouped);
const game = device();
let loseGame;
game.lost = new Promise(resolve => { loseGame = resolve; });
await context.Pack.compile(game, 'groups', '', content, true);
const make = renderFactory(game);
const proof = window.__godotWebGPUWarmOwners.get(game);
assert.equal(proof.expected, 2);
assert.equal(window.__godotWebGPUPackStats.boot_submitted, 1);
assert.equal(proof.readyRender(make(1, 0)), null);
assert.equal(game.createRenderPipeline(make(1, 0)).desc.vertex.constants.label, 1);
const start = window.__godotWebGPUPrepareGroup;
assert.equal(await start('unknown'), false);
const later = start('later');
assert.equal(later, start('later'));
assert.equal(await later, true);
assert.equal(window.__godotWebGPUPackStats.groups_started, 1);
assert.equal(window.__godotWebGPUPackPending, 0);
assert.equal(proof.readyRender(make(1, 0)).desc.vertex.constants.label, 1);
loseGame();
await game.lost;
assert.equal(await start('later'), false);
assert.equal(window.__godotWebGPUPrepareGroup, undefined);
window.location.search = '?pack_focus=1';
await context.Pack.compile(device(), 'off', '', content, true);
assert.equal(window.__godotWebGPUPackStats.compiled, 2);
assert.equal(window.__godotWebGPUPrepareGroup, undefined);
console.log('PASS: first use, late demand, batch deduplication, loss and eager off path');

const holdApi = vm.runInNewContext('({' + lib.slice(lib.indexOf('godot_js_webgpu_use_pipeline_hold__sig:'), lib.indexOf('godot_js_webgpu_record_pipelines__sig:')) + '})',
    Object.assign(context, { GodotWebGPUHold: { clean_reveal: true }, GodotWebGPUStream: {}, document: { getElementById() { return null; } } }));
assert.equal(holdApi.godot_js_webgpu_use_pipeline_hold(), 1);
window.location.search = '?clean_reveal=1';
assert.equal(holdApi.godot_js_webgpu_use_pipeline_hold(), 2);
window.location.search += '&nopipelinehold';
assert.equal(holdApi.godot_js_webgpu_use_pipeline_hold(), 0);
const clean = holdApi.godot_js_webgpu_clean_reveal;
assert.equal(clean(), 0);
const seen = device();
context.Module.preinitializedWebGPUDevice = seen;
await context.Pack.compile(seen, 'eager', '', content, true);
assert.equal(clean(), 1);
for (const [k,bad,ok] of [['clean_reveal',false,true],['timer',2,0],['hold',1,0],['compiles',1,0]]) {
    context.GodotWebGPUHold[k] = bad;
    assert.equal(clean(), 0);
    context.GodotWebGPUHold[k] = ok;
}
context.GodotWebGPUStream.waiting = 1;
assert.equal(clean(), 0);
context.GodotWebGPUStream.waiting = 0;
window.__godotWebGPUPackPending = 1;
assert.equal(clean(), 0);
window.__godotWebGPUPackPending = 0;
assert.equal(clean(), 1);
window.__godotWebGPUPackStats.failed = 1;
assert.equal(clean(), 0);
console.log('PASS: clean presentation, explicit opt-in, pending work, loader, failed and wrong device');

// A changed preferred format must not authorize a pack as a warm owner.
// Only known offscreen rendering in a recorded, later-use group can wait.
{
    const flags = '?pack_focus=1&pack_adopt=1&pack_groups=1&pack_offscreen_groups=1&clean_reveal=1';
    const originalFormat = context.navigator.gpu.getPreferredCanvasFormat;
    window.location.search = flags;
    const recorder = device();
    context.Pack.record(recorder, true);
    const spec = (factory, id, fmt) => {
        const desc = factory(id, 0);
        desc.fragment.targets[0].format = fmt;
        return desc;
    };
    const draw = renderFactory(recorder);
    recorder.createRenderPipeline(spec(draw, 0, 'rgb10a2unorm')); // ungrouped boot
    recorder.createRenderPipeline(spec(draw, 1, 'bgra8unorm')); // incompatible canvas
    window.__godotWebGPUSetPipelineGroup('later');
    recorder.createRenderPipeline(spec(draw, 2, 'rgb10a2unorm'));
    recorder.createRenderPipeline(spec(draw, 3, 'rgba8unorm')); // current canvas
    recorder.createRenderPipeline(spec(draw, 4, 'rgba16float')); // potential HDR canvas
    const mixed = spec(draw, 5, 'rgb10a2unorm');
    mixed.fragment.targets.push({ format: 'rgba8unorm' });
    recorder.createRenderPipeline(mixed);
    const depth = spec(draw, 6, 'rgb10a2unorm');
    depth.fragment.targets = [];
    depth.depthStencil = {format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater'};
    recorder.createRenderPipeline(depth);
    const packet = window.__godotWebGPUGetPipelineRecording().pack;
    const data = async () => new TextEncoder().encode(packet);
    context.navigator.gpu.getPreferredCanvasFormat = () => 'rgba8unorm';
    const play = async (d, search = flags, tracked = true) => {
        window.location.search = search;
        context.Module.preinitializedWebGPUDevice = d;
        await context.Pack.compile(d, 'cross', '', data, tracked);
        return window.__godotWebGPUPackStats;
    };
    const dev = device();
    let destroy;
    dev.lost = new Promise(r => { destroy = r; });
    const stats = await play(dev);
    const owner = window.__godotWebGPUWarmOwners.get(dev);
    const make = renderFactory(dev);
    assert.equal(stats.compiled, 4);
    assert.equal(stats.offscreen_deferred, 2);
    assert.equal(owner.expected, 0);
    assert.equal(owner.readyRender(spec(make, 0, 'rgb10a2unorm')), null);
    assert.equal(clean(), 0);
    assert.equal(eligible(), 0);
    const early = spec(make, 2, 'rgb10a2unorm');
    assert.equal(dev.createRenderPipeline(early).desc, early);
    assert.equal((await dev.createRenderPipelineAsync(early)).desc, early);
    const liveCanvas = spec(make, 1, 'rgba8unorm');
    assert.equal((await dev.createRenderPipelineAsync(liveCanvas)).desc, liveCanvas);
    assert.equal(stats.reused, 0);
    const group = window.__godotWebGPUPrepareGroup;
    const work = group('later');
    assert.equal(group('later'), work);
    assert.equal(window.__godotWebGPUPackPending, 2);
    assert.equal(await work, true);
    assert.equal(window.__godotWebGPUPackPending, 0);
    assert.equal(stats.compiled, 6);
    assert.equal(owner.readyRender(early), null);
    assert.equal(stats.adopted, 0);
    assert.equal((await dev.createRenderPipelineAsync(early)).desc.fragment.targets[0].format, 'rgb10a2unorm');
    assert.equal(stats.reused, 1);
    assert.equal(eligible(), 0);
    assert.equal(clean(), 0);
    destroy();
    await dev.lost;
    assert.equal(await group('later'), false);
    assert.equal(owner.readyRender(early), null);

    const broken = device();
    const submit = broken.createRenderPipelineAsync;
    broken.createRenderPipelineAsync = function (desc) {
        return desc.vertex.constants.label === 2 ? Promise.reject(new Error('compile')) : submit.call(this, desc);
    };
    const fails = await play(broken);
    assert.equal(await window.__godotWebGPUPrepareGroup('later'), false);
    assert.equal(fails.failed, 1);
    const demand = spec(renderFactory(broken), 2, 'rgb10a2unorm');
    assert.equal(broken.createRenderPipeline(demand).desc, demand);
    assert.equal(window.__godotWebGPUPackPending, 0);

    const replaced = device();
    await play(replaced);
    const oldGroup = window.__godotWebGPUPrepareGroup;
    for (const [query, tracked] of [[flags, false], [flags.replace('pack_groups=1', 'pack_groups=0'), true],
        [flags.replace('offscreen_groups=1', 'offscreen_groups=0'), true], [flags + '&recordpipelines=prepare', true]]) {
        assert.equal((await play(device(), query, tracked)).compiled, 6);
        assert.equal(window.__godotWebGPUPrepareGroup, undefined);
        assert.equal(await oldGroup('later'), false);
    }
    const other = device();
    other.features.clear();
    assert.equal((await play(other)).compiled, 0);
    assert.equal(window.__godotWebGPUPrepareGroup, undefined);
    context.navigator.gpu.getPreferredCanvasFormat = originalFormat;
    const same = await play(device());
    assert.equal(same.compiled, 2);
    assert.equal(same.offscreen_deferred, undefined);
    assert.equal(await window.__godotWebGPUPrepareGroup('later'), true);
    assert.equal(same.compiled, 7);
    console.log('PASS: cross-format grouping, guarded demand, no adoption, failed batch, owner replacement and disabled paths');
}
