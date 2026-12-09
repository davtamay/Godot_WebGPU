// Run from a directory whose package.json provides Playwright.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(path.join(process.cwd(), 'package.json'));
const { chromium } = require('playwright');
const source = fs.readFileSync(new URL('../../platform/web/js/engine/pipeline_pack.js', import.meta.url), 'utf8');
const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<script>' + source + '\nwindow.Pack=WebGPUPipelinePack;</script>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
const errors = [];
try {
    browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome', headless: true });
    const page = await browser.newPage();
    page.on('pageerror', e => errors.push(String(e)));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const result = await page.evaluate(async () => {
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) throw new Error('WebGPU adapter required');
        const device = await adapter.requestDevice();
        const validation = [];
        device.addEventListener('uncapturederror', e => validation.push(e.error.message));
        window.__godotWebGPUPipelineKeys = '# engine smoke\n';
        Pack.record(device);
        const unused = device.createShaderModule({ code: '@compute @workgroup_size(1) fn main() {}' });
        device.createComputePipeline({ layout: 'auto', compute: { module: unused, entryPoint: 'main' } });
        const computeCode = 'override m:u32=0u; override p:u32=0u; @group(0) @binding(0) var<storage,read_write> v:array<u32>; @compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id:vec3u) { v[id.x]=42u+m+p+id.x; }';
        const cm = device.createShaderModule({ code: computeCode });
        const rm = device.createShaderModule({ code: '@vertex fn vs(@builtin(vertex_index) i:u32)->@builtin(position) vec4f { var p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3)); return vec4f(p[i],0,1); } @fragment fn fs()->@location(0) vec4f { return vec4f(0.25,0.5,0.75,1); }' });
        const group = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }] });
        const cl = device.createPipelineLayout({ bindGroupLayouts: [group] });
        const rl = device.createPipelineLayout({ bindGroupLayouts: [] });
        const cp = await device.createComputePipelineAsync({ layout: cl, compute: { module: cm, entryPoint: 'main', constants: {m:7,p:3} } });
        const rd = { layout: rl, vertex: { module: rm, entryPoint: 'vs' }, fragment: { module: rm, entryPoint: 'fs', targets: [{ format: 'rgba8unorm' }] } };
        const rp = device.createRenderPipeline(rd);
        const rp2 = await device.createRenderPipelineAsync({ ...rd, label: 'same descriptor' });
        async function draw(d, compute, render, bundleRender, bindingLayout = null) {
            const data = d.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            const read = d.createBuffer({ size: 256 * 8 + 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
            const texture = d.createTexture({ size: [8, 8], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
            const encoder = d.createCommandEncoder();
            const c = encoder.beginComputePass();
            c.setPipeline(compute);
            c.setBindGroup(0, d.createBindGroup({ layout: bindingLayout || compute.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: data } }] }));
            c.dispatchWorkgroups(4); c.end();
            const bundle = d.createRenderBundleEncoder({ colorFormats: ['rgba8unorm'] });
            bundle.setPipeline(bundleRender); bundle.draw(3);
            const r = encoder.beginRenderPass({ colorAttachments: [{ view: texture.createView(), loadOp: 'clear', storeOp: 'store' }] });
            r.setPipeline(render); r.draw(3); r.executeBundles([bundle.finish()]); r.end();
            encoder.copyTextureToBuffer({ texture }, { buffer: read, bytesPerRow: 256 }, [8, 8]);
            encoder.copyBufferToBuffer(data, 0, read, 256 * 8, 16);
            d.queue.submit([encoder.finish()]);
            await read.mapAsync(GPUMapMode.READ);
            const bytes = read.getMappedRange();
            const output = { pixel: Array.from(new Uint8Array(bytes, 0, 4)), values: Array.from(new Uint32Array(bytes, 256 * 8, 4)) };
            read.unmap(); read.destroy(); data.destroy(); texture.destroy();
            return output;
        }
        const first = await draw(device, cp, rp, rp2);
        let saved;
        const objectURL = URL.createObjectURL;
        URL.createObjectURL = value => { saved = value; return objectURL(value); };
        HTMLAnchorElement.prototype.click = function () {};
        __godotWebGPUSavePipelinePack();
        const text = await saved.text(), body = JSON.parse(text.split('\n')[1]);
        const replay = await (await navigator.gpu.requestAdapter()).requestDevice();
        replay.addEventListener('uncapturederror', e => validation.push(e.error.message));
        const pipelines = {};
        for (const [name, kind] of [['createRenderPipelineAsync', 'render'], ['createComputePipelineAsync', 'compute']]) {
            const create = replay[name].bind(replay);
            replay[name] = desc => create(desc).then(p => { pipelines[kind] = p; return p; });
        }
        window.fetch = async () => new Response(text);
        await Pack.compile(replay, 'recorded.pack');
        const until = performance.now() + 15000;
        while (__godotWebGPUPackPending > 0 && performance.now() < until) await new Promise(r => setTimeout(r, 10));
        if (__godotWebGPUPackPending !== 0) throw new Error('Pack compilation did not finish');
        const freshGroup = replay.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }] });
        const freshLayout = replay.createPipelineLayout({ bindGroupLayouts: [freshGroup] });
        const shared = await replay.createComputePipelineAsync({layout:freshLayout,compute:{module:replay.createShaderModule({code:computeCode}),entryPoint:'main',constants:{m:7,p:3}}});
        if (shared !== pipelines.compute || __godotWebGPUPackStats.reused !== 1) throw new Error('Prepared pipeline was not reused');
        const second = await draw(replay, shared, pipelines.render, pipelines.render, freshGroup);
        await replay.queue.onSubmittedWorkDone();
        device.destroy(); replay.destroy();
        return { first, second, validation, pipelines: body.pipelines.length, modules: body.modules.length };
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(result.validation, []);
    assert.equal(result.pipelines, 2);
    assert.equal(result.modules, 2);
    assert.deepEqual(result.first, result.second);
    assert.deepEqual(result.first.values, [52, 53, 54, 55]);
    for (const [i, value] of [64, 128, 191, 255].entries()) assert.ok(Math.abs(result.first.pixel[i] - value) <= 1, 'Expected UNORM color within one rounding step');
    console.log('PASS: actual WebGPU record/replay preserves rendered pixels and compute output; unused pipeline excluded; render bundles covered');
} finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
}
