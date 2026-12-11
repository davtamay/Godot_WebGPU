// Real GPU test: preserve a two-region depth atlas and exact framebuffer bytes,
// exercise multiple command buffers, bounded readbacks, and existing timestamps.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { installRenderPassProfile } from './profile-render-passes.mjs';

const { chromium } = createRequire(path.join(path.resolve(process.argv[2]), 'package.json'))('playwright');
const server = http.createServer((req, res) => res.end('<!doctype html><title>GPU pass fixture</title>'));
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const outputs = [];
    for (const enabled of [false, true]) {
        const page = await browser.newPage();
        if (enabled) await page.addInitScript(installRenderPassProfile);
        await page.goto(`http://127.0.0.1:${server.address().port}/`);
        outputs.push(await page.evaluate(async enabled => {
            const adapter = await navigator.gpu.requestAdapter();
            if (!adapter?.features.has('timestamp-query')) throw Error('A real timestamp-query adapter is required');
            const device = await adapter.requestDevice({ requiredFeatures: ['timestamp-query'] });
            const errors = []; device.addEventListener('uncapturederror', e => errors.push(e.error.message));
            const code = `struct In { @builtin(position) p: vec4f }; @vertex fn vs(@builtin(vertex_index) i:u32)->In { var p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3)); return In(vec4f(p[i],0.5,1)); } @fragment fn fs()->@location(0) vec4f {return vec4f(0.25,0.5,0.75,1);}`;
            const module = device.createShaderModule({ code });
            const depth = device.createTexture({ size: [64, 64], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT });
            const color = device.createTexture({ size: [64, 64], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
            const dv = depth.createView(), cv = color.createView();
            const clear = device.createRenderPipeline({ label: 'Regional depth clear fixture', layout: 'auto', vertex: { module, entryPoint: 'vs' }, depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' } });
            const shade = await device.createRenderPipelineAsync({ label: 'Opaque fixture', layout: 'auto', vertex: { module, entryPoint: 'vs' }, fragment: { module, entryPoint: 'fs', targets: [{ format: 'rgba8unorm' }] }, depthStencil: { format: 'depth32float', depthWriteEnabled: false, depthCompare: 'less' } });
            const profile = globalThis.__godotRenderPassProfile;
            function encode(existing) {
                const encoder = device.createCommandEncoder();
                for (let i = 0; i < 2; i++) {
                    const pass = encoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: dv, depthClearValue: 1, depthLoadOp: i ? 'load' : 'clear', depthStoreOp: 'store' }, ...(existing ? { timestampWrites: { querySet: existing, beginningOfPassWriteIndex: i * 2, endOfPassWriteIndex: i * 2 + 1 } } : {}) });
                    pass.setPipeline(clear); pass.setViewport(i * 32, 0, 32, 64, i ? 0.75 : 0.25, i ? 0.75 : 0.25); pass.draw(3); pass.end();
                }
                const pass = encoder.beginRenderPass({ colorAttachments: [{ view: cv, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }], depthStencilAttachment: { view: dv, depthReadOnly: true } });
                pass.setPipeline(shade); pass.draw(3); pass.end();
                return encoder.finish();
            }
            if (enabled) profile.capture('bounded multi-buffer', 5);
            const buffers = Array.from({ length: 5 }, () => encode());
            const pendingBeforeSubmit = profile?.inFlight;
            device.queue.submit((function* () { yield* buffers; })());
            async function drain() {
                const deadline = performance.now() + 10000;
                while (profile?.inFlight) { if (performance.now() > deadline) throw Error('readback timeout'); await new Promise(r => setTimeout(r, 10)); }
            }
            await drain();
            // The fifth encoder was skipped while four readbacks were outstanding.
            device.queue.submit([encode()]); await drain();
            const read = device.createBuffer({ size: 64 * 64 * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
            const encoder = device.createCommandEncoder();
            encoder.copyTextureToBuffer({ texture: color }, { buffer: read, bytesPerRow: 256 }, [64, 64]); device.queue.submit([encoder.finish()]);
            await read.mapAsync(GPUMapMode.READ);
            const pixels = Array.from(new Uint8Array(read.getMappedRange())); read.unmap(); read.destroy();
            if (enabled) {
                profile.capture('preserve existing', 1);
                const ownQueries = device.createQuerySet({ type: 'timestamp', count: 4 });
                device.queue.submit([encode(ownQueries)]); await drain(); ownQueries.destroy();
            }
            await device.queue.onSubmittedWorkDone();
            const result = { enabled, adapter: { vendor: adapter.info.vendor, architecture: adapter.info.architecture }, pixels, errors, pendingBeforeSubmit, profile: profile ? JSON.parse(JSON.stringify(profile)) : null };
            depth.destroy(); color.destroy(); device.destroy();
            return result;
        }, enabled));
        await page.close();
    }
    assert.deepEqual(outputs[0].pixels, outputs[1].pixels);
    assert.deepEqual(outputs.map(o => o.errors), [[], []]);
    const { profile, pixels, pendingBeforeSubmit } = outputs[1];
    assert.deepEqual(pixels.slice((16 * 64 + 16) * 4, (16 * 64 + 16) * 4 + 4), [0, 0, 0, 255]);
    const lit = pixels.slice((16 * 64 + 48) * 4, (16 * 64 + 48) * 4 + 4);
    assert.equal(lit[0], 64); assert.ok(lit[1] === 127 || lit[1] === 128); assert.equal(lit[2], 191); assert.equal(lit[3], 255);
    assert.equal(pendingBeforeSubmit, 4); assert.ok(profile.skipped.busy > 0);
    assert.equal(profile.remaining, 0); assert.equal(profile.inFlight, 0);
    assert.equal(profile.skipped.existingTimestamps, 2); assert.deepEqual(profile.errors, []);
    assert.equal(profile.results.length, 6);
    assert.deepEqual(profile.results.map(r => r.rows.length), [3, 3, 3, 3, 3, 1]);
    for (const sample of profile.results) {
        assert.equal(sample.status, 'complete');
        for (const row of sample.rows) { assert.ok(Number.isFinite(row.gpu_ms) && row.gpu_ms >= 0); assert.equal(row.draws, 1); assert.equal(row.elements, 3); }
    }
    const rows = profile.results[0].rows;
    assert.equal(rows[0].depth.view.id, rows[1].depth.view.id);
    assert.equal(rows[1].depth.depthLoadOp, 'load'); assert.equal(rows[1].depth.depthStoreOp, 'store');
    assert.equal(rows[1].operation, rows[0].operation + 1);
    assert.equal(rows[0].pipelines[0].pipeline.label, 'Regional depth clear fixture');
    console.log(JSON.stringify({ passed: true, adapter: outputs[1].adapter, exactPixels: pixels.length, samples: profile.results.length, boundedReadbacks: pendingBeforeSubmit, existingTimestampsPreserved: profile.skipped.existingTimestamps, gpuErrors: 0 }));
} finally { await browser?.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
